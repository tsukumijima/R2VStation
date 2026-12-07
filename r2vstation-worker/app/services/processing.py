"""素材ツールの処理を実行し、結果を一時ファイルへ書き出す。"""

import os
import re
import shutil
import sys
from fractions import Fraction
from pathlib import Path
from typing import Annotated

import av
import cv2
import numpy as np
from huggingface_hub.constants import HF_HUB_CACHE
from numpy.typing import NDArray
from PIL import Image
from pydantic import BaseModel, Field

from app.schemas import (
    AnimeMatteOptions,
    ColorDeburnOptions,
    ImageAnimeDehaloOptions,
    ImageOptions,
    MatAnyoneOptions,
    SAMOptions,
    SAMPreviewOptions,
    ToolOptions,
    VideoAnimeDehaloOptions,
    VideoRMBGOptions,
)
from app.services.anime_dehalo import ApplyAnimeDehalo, ResolveAnimeDehaloSettings
from app.services.anime_matte import ANIME_MATTE_MAXIMUM_SIDE, BuildAnimeMatte
from app.services.color_deburn import DeburnColors
from app.services.media import MediaProcessor, Progress
from app.services.models import BEN3Model, RMBGModel
from app.services.processes import ProcessingCancelled, ProcessManager


MATANYONE2_FOLDER = Path(__file__).resolve().parents[2] / 'tools' / 'MatAnyone2'
BACKGROUND_COLORS = {
    'BB (Blue Background)': (0, 0, 255),
    'GB (Green Background)': (0, 255, 0),
    'RB (Red Background)': (255, 0, 0),
}
SIXTEEN_BIT_GRAYSCALE_MODES = ('I;16', 'I;16L', 'I;16B', 'I;16N')


def NormalizeImageTo8Bit(image: Image.Image) -> Image.Image:
    """
    16ビットのグレースケール画像を含め、明るさの範囲と透過色 (tRNS) を保った8ビットの RGB または RGBA 画像へ変換する。

    Pillow は16ビットのグレースケール PNG を `I;16` 系のモードで開き、`convert('RGB')` や `convert('RGBA')` で 256 以上の値をすべて 255 にして白飛びさせる。
    0〜65535 の階調を 257 で割って 0〜255 へ換算し、透過色は8ビットへ丸める前の16ビットの値で照合することで、隣の階調の不透明な画素と区別する。

    Args:
        image (Image.Image): 入力画像

    Returns:
        Image.Image: 透過情報を持つ入力では RGBA、不透明な入力では RGB の8ビット画像
    """

    if image.mode in SIXTEEN_BIT_GRAYSCALE_MODES:
        levels = np.asarray(image, dtype=np.uint16)
        gray = np.rint(levels.astype(np.float32) / 257).astype(np.uint8)
        # 透過色 (tRNS) は8ビットへ丸める前の16ビットの値で照合し、隣の階調の不透明な画素を透明にしない
        transparency = image.info.get('transparency')
        if isinstance(transparency, int):
            rgba = np.empty((*gray.shape, 4), dtype=np.uint8)
            rgba[:, :, :3] = gray[:, :, None]
            rgba[:, :, 3] = np.where(levels == transparency, 0, 255).astype(np.uint8)
            return Image.fromarray(rgba)
        rgb = np.repeat(gray[:, :, None], 3, axis=-1)
        return Image.fromarray(rgb)
    if image.has_transparency_data is True:
        return image.convert('RGBA')
    return image.convert('RGB')


class VideoStream(BaseModel):
    """
    FFprobe が返す映像ストリーム。
    """

    avg_frame_rate: Annotated[str, Field(description='平均フレームレートの分数表記')]
    r_frame_rate: Annotated[str, Field(description='公称フレームレートの分数表記')]


class VideoProbe(BaseModel):
    """
    FFprobe のフレームレート照会結果。
    """

    streams: Annotated[list[VideoStream], Field(description='照会した映像ストリーム')]


class MaterialProcessor:
    """
    背景除去、色ムラ除去、撮影馴染み補正、動画マット、対象指定による切り抜きをジョブ内で実行する。
    SAM 3.1 と MatAnyone2 の子プロセスを起動する前には、この Worker が保持する RMBG 2.0 と BEN3 を解放して GPU メモリを空ける。
    """

    def __init__(self, rmbg: RMBGModel, ben3: BEN3Model, processes: ProcessManager, progress: Progress) -> None:
        """
        Worker が共有する背景除去モデル、子プロセス管理、進捗通知を受け取る。

        Args:
            rmbg (RMBGModel): RMBG 2.0
            ben3 (BEN3Model): BEN3
            processes (ProcessManager): 子プロセス管理
            progress (Progress): 進捗通知
        """

        self.rmbg = rmbg
        self.ben3 = ben3
        self.processes = processes
        self.progress = progress
        self.media = MediaProcessor(processes)
        # ジョブの終了時に最後の使用時刻を更新するため、このジョブで推論したモデルを記録する
        self.used_models: list[RMBGModel | BEN3Model] = []

    def probe_fps(self, source: Path) -> float:
        """
        元動画のフレームレートを平均値、公称値の順で取得する。

        Args:
            source (Path): 入力動画

        Returns:
            float: 出力フレームレート (取得できない場合は 30fps)
        """

        result = self.processes.run(
            [
                'ffprobe',
                '-v',
                'error',
                '-select_streams',
                'v:0',
                '-show_entries',
                'stream=avg_frame_rate,r_frame_rate',
                '-of',
                'json',
                str(source),
            ]
        )
        probe = VideoProbe.model_validate_json(result)
        # 平均フレームレートを優先し、未定義なら公称値を使う
        for rate in [probe.streams[0].avg_frame_rate, probe.streams[0].r_frame_rate]:
            # `0/0` などで変換に失敗した場合は、次の候補へ進む
            try:
                fps = float(Fraction(rate))
            except (ValueError, ZeroDivisionError):
                continue
            # 正の値だけを出力フレームレートとして採用する
            if fps > 0:
                return fps
        return 30.0

    def predict_anime_matte(
        self,
        image: Image.Image,
        should_decontaminate: bool,
        is_white_background: bool = False,
    ) -> NDArray[np.uint8]:
        """
        RMBG 2.0 と BEN3 の両方で推論し、アニメの主線を保持したストレート RGBA を作る。
        透過済みの画像では、元から透明な領域と半透明の度合いを出力のアルファへ引き継ぐ。

        Args:
            image (Image.Image): 入力画像
            should_decontaminate (bool): 輪郭の半透明画素に混ざった背景色を取り除くかどうか
            is_white_background (bool): 白背景の素材として、前景コア内部を保護しつつ境界帯の白フチを輝度から透過するかどうか

        Returns:
            NDArray[np.uint8]: 入力と同じ解像度の H×W×4 のストレート RGBA
        """

        # 主線の検出に使う OpenCV の remap() は扱える画像の一辺に上限があるため、時間のかかる推論より前に寸法を確認する
        if max(image.size) > ANIME_MATTE_MAXIMUM_SIDE:
            raise ValueError(
                f'アニメの主線を保持する背景除去は、縦横とも {ANIME_MATTE_MAXIMUM_SIDE}px 以下の画像で実行してください。'
            )
        self.used_models.extend([self.rmbg, self.ben3])
        # 16ビットのグレースケール PNG も白飛びや透過色欠落を防いで8ビットへ正規化してから処理する
        normalized = NormalizeImageTo8Bit(image)
        # 両モデルには透過情報を外した RGB を渡して前景の確信度だけを求め、入力のアルファはマットを組み立てた後に1回だけ掛ける
        ## モデルの出力へ先に入力のアルファを掛けると、半透明の塗り (アルファ 100 など) の確信度が主線や塗りを判定するしきい値を下回り、前景ごと透明になる
        rgb = np.array(normalized.convert('RGB'))
        rgb_image = Image.fromarray(rgb)
        rmbg = np.array(self.rmbg.predict_mask(rgb_image))
        ben3 = np.array(self.ben3.predict_mask(rgb_image))
        rgba = BuildAnimeMatte(
            rgb,
            rmbg,
            ben3,
            should_decontaminate=should_decontaminate,
            is_white_background=is_white_background,
        )
        # 透過済みの入力では、前景の確信度から求めたアルファに入力のアルファを掛け、元の透明度を引き継ぐ
        if normalized.has_transparency_data is True:
            source_alpha = np.array(normalized.convert('RGBA').getchannel('A'))
            alpha = (rgba[:, :, 3].astype(np.uint32) * source_alpha + 127) // 255
            rgba[:, :, 3] = alpha.astype(np.uint8)
            # PNG の半透明画素の RGB は背景色を含まないストレート RGB のため、背景色を取り除く補正をせず入力の RGB を使う
            translucent = (source_alpha > 0) & (source_alpha < 255) & (alpha > 0)
            rgba[translucent, :3] = rgb[translucent]
        return rgba

    def run_sam(self, source: Path, frames: Path, output: Path, options: SAMOptions, fps: float) -> Path:
        """
        SAM の追跡とマット処理を独立したプロセスで実行する。

        Args:
            source (Path): 入力動画
            frames (Path): 入力フレーム
            output (Path): マスクの保存先
            options (SAMOptions): 対象と追跡の設定
            fps (float): 入力フレームレート

        Returns:
            Path: アルファマスクの保存先
        """

        def OnLine(line: str) -> None:
            """
            推論プロセスの進捗をジョブへ渡す。

            Args:
                line (str): 標準出力の1行
            """

            match = re.match(r'Completed frame: (\d+)/(\d+)', line)
            # SAM が通知するフレーム数を全体の進捗へ割り当てる
            if match is not None:
                self.progress(0.15 + 0.6 * int(match[1]) / int(match[2]), desc=line.strip())

        # 子プロセスの SAM 3.1 と MatAnyone2 が GPU メモリを使えるよう、この Worker が保持する RMBG 2.0 と BEN3 を先に解放する
        self.rmbg.unload()
        self.ben3.unload()
        self.processes.run(
            [
                sys.executable,
                '-u',
                '-m',
                'app.services.sam_masks',
                '--video',
                str(source),
                '--frames',
                str(frames),
                '--output',
                str(output),
                '--method',
                options.method,
                '--prompt',
                options.prompt.strip(),
                '--fps',
                str(fps),
                '--scene-threshold',
                str(options.scene_threshold),
                '--reset-seconds',
                str(options.reset_seconds),
                '--max-size',
                str(options.max_size),
            ],
            cwd=Path(__file__).resolve().parents[2],
            on_line=OnLine,
        )
        return output / 'alpha'

    def run_matanyone(self, frames: Path, mask: Path, output: Path, options: MatAnyoneOptions) -> Path:
        """
        MatAnyone2 の推論スクリプトで初期マスクを動画全体へ伝播させる。

        Args:
            frames (Path): 入力動画から展開した連番フレームのディレクトリ
            mask (Path): 初期マスク
            output (Path): 推論結果の保存先
            options (MatAnyoneOptions): 初期化と解像度の設定

        Returns:
            Path: アルファマスクの保存先
        """

        checkpoint_folder = Path(HF_HUB_CACHE) / 'matanyone2'
        checkpoint_folder.mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        env['PYTHONPATH'] = os.pathsep.join(filter(None, [str(MATANYONE2_FOLDER), env.get('PYTHONPATH')]))
        with Image.open(mask) as image:
            max_size = options.max_size if 0 < options.max_size < min(image.size) else -1
        erode_kernel = options.erode_kernel
        dilate_kernel = options.dilate_kernel
        # 主線保持の初期マスクは原寸の連続アルファで、細い主線と髪の隙間を画素単位で持つ
        ## 収縮と膨張は前景を二値化してカーネルより狭い隙間を塗り潰し、縮小推論は 1px の主線を潰すため、どちらも外して原寸の連続アルファのまま渡す
        if options.use_anime_line_refinement is True:
            erode_kernel = 0
            dilate_kernel = 0
            max_size = -1
        # 子プロセスの MatAnyone2 が GPU メモリを使えるよう、初期マスクの作成に使った RMBG 2.0 と BEN3 を先に解放する
        self.rmbg.unload()
        self.ben3.unload()
        self.processes.run(
            [
                sys.executable,
                '-u',
                str(MATANYONE2_FOLDER / 'inference_matanyone2.py'),
                '-i',
                str(frames),
                '-m',
                str(mask),
                '-o',
                str(output),
                '-w',
                str(options.warmup_frames),
                '-e',
                str(erode_kernel),
                '-d',
                str(dilate_kernel),
                '--suffix',
                'matanyone2',
                '--save_image',
                '--max_size',
                str(max_size),
            ],
            cwd=checkpoint_folder,
            env=env,
        )
        return next(output.glob('*/pha'))

    def process_anime_dehalo_image(self, source: Path, output: Path, options: ImageAnimeDehaloOptions) -> None:
        """
        画像の透明度とビット深度を保持しながら RGB を補正し、PNG に保存する。

        Args:
            source (Path): 入力画像
            output (Path): 結果 PNG の保存先
            options (ImageAnimeDehaloOptions): 適用範囲と補正値
        """

        settings = ResolveAnimeDehaloSettings(options)
        alpha: NDArray[np.uint8 | np.uint16] | None = None
        rgb: NDArray[np.uint8 | np.uint16]
        with Image.open(source) as image:
            is_sixteen_bit_png = False
            # 補正なしの PNG はカラーモードや透過色も含めて入力ファイルをそのまま返す
            if image.format == 'PNG':
                if settings.is_identity is True:
                    shutil.copyfile(source, output)
                    return
                # PNG の IHDR からビット深度を読み、Pillow が8ビット化する RGB や RGBA も原寸の階調で読み込む
                with source.open('rb') as input_file:
                    is_sixteen_bit_png = input_file.read(25)[24] == 16

            if is_sixteen_bit_png is True:
                pixels = cv2.imdecode(np.fromfile(source, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
                if pixels is None:
                    raise ValueError('16ビット PNG を読み込めませんでした。')
                levels = np.asarray(pixels, dtype=np.uint16)
                transparency = image.info.get('transparency')
                # 透過色は階調を丸める前の値で照合し、近い階調の不透明な画素と区別する
                if levels.ndim == 2:
                    rgb = np.repeat(levels[..., None], 3, axis=-1)
                    if isinstance(transparency, int):
                        alpha = np.where(levels == transparency, 0, 65535).astype(np.uint16)
                else:
                    rgb = levels[..., 2::-1].copy()
                    if levels.shape[-1] == 4:
                        alpha = levels[..., 3]
            else:
                normalized = NormalizeImageTo8Bit(image)
                if normalized.has_transparency_data is True:
                    rgba = np.asarray(normalized, dtype=np.uint8)
                    rgb = rgba[..., :3]
                    alpha = rgba[..., 3]
                else:
                    rgb = np.asarray(normalized, dtype=np.uint8)

        # 透過済みの入力ではアルファを使い、不透明な入力では BEN3 のアルファを適用量にする
        mask_alpha: NDArray[np.float32] | None = None
        max_value = np.iinfo(rgb.dtype).max
        if options.mask_mode == 'foreground' and settings.is_identity is False:
            if alpha is not None and int(alpha.min()) * 255 < 250 * max_value:
                mask_alpha = alpha.astype(np.float32) / np.float32(max_value)
            else:
                self.progress(0.05, desc='Detecting foreground')
                self.used_models.append(self.ben3)
                rgb_image = Image.fromarray(np.rint(rgb.astype(np.float32) * (255.0 / max_value)).astype(np.uint8))
                mask = self.ben3.predict_mask(rgb_image)
                mask_alpha = np.asarray(mask, dtype=np.float32) / 255.0

        self.progress(0.6, desc='Correcting image')
        # 適用範囲にかかわらず、出力の透明度には元画像のアルファを添える
        corrected = ApplyAnimeDehalo(rgb, settings, mask_alpha)
        if max_value == 65535:
            bgr = corrected[..., ::-1]
            pixels = bgr if alpha is None else np.dstack((bgr, alpha))
            is_encoded, encoded = cv2.imencode('.png', pixels)
            if is_encoded is False:
                raise RuntimeError('16ビット PNG を書き出せませんでした。')
            output.write_bytes(encoded.tobytes())
        else:
            pixels = corrected if alpha is None else np.dstack((corrected, alpha))
            Image.fromarray(pixels).save(output)

    def process_anime_dehalo_video(self, source: Path, output: Path, options: VideoAnimeDehaloOptions) -> None:
        """
        FFmpeg のデコーダーとエンコーダーを接続し、フレームと音声を順に MP4 へ書き出す。

        Args:
            source (Path): 入力動画
            output (Path): 結果 MP4 の保存先
            options (VideoAnimeDehaloOptions): 適用範囲、補正値、音声の指定
        """

        settings = ResolveAnimeDehaloSettings(options)
        previous_mask: Image.Image | None = None
        should_predict_mask = options.mask_mode == 'foreground' and settings.is_identity is False
        if should_predict_mask is True:
            self.used_models.append(self.ben3)

        # MP4 のヘッダーに回転を書けるよう、音声の書き出しより先に表示方向を取得する
        ## 映像より先に音声が続く入力でも、冒頭の音声パケットを RAM に蓄積せずに順にコピーできる
        with av.open(str(source), 'r') as probe:
            if len(probe.streams.video) == 0:
                raise ValueError('入力に映像ストリームがありません。')
            frame = next(probe.decode(video=0), None)
            if frame is None:
                raise ValueError('入力の映像フレームを読み込めませんでした。')
            rotation = frame.rotation
            del frame

        with (
            av.open(str(source), 'r') as input_video,
            av.open(str(output), 'w', options={'movflags': '+faststart'}) as result,
        ):
            video = input_video.streams.video[0]
            rate = video.average_rate or video.guessed_rate or Fraction(30)
            time_base = video.time_base or 1 / rate
            encoder = result.add_stream('libx264', rate=rate, options={'crf': '17'})
            # yuv420p の偶数制約に合わせ、奇数辺は末尾の画素を1列または1行だけ延長する
            encoder.width = video.width + video.width % 2
            encoder.height = video.height + video.height % 2
            encoder.pix_fmt = 'yuv420p'
            encoder.codec_context.time_base = time_base
            encoder.codec_context.sample_aspect_ratio = video.sample_aspect_ratio or Fraction(1)
            encoder.set_display_rotation(rotation)
            audio_streams = input_video.streams.audio if options.should_keep_audio is True else ()
            audio_outputs = {stream.index: result.add_stream_from_template(stream) for stream in audio_streams}
            total_frames = video.frames or max(1, round((video.duration or 0) * time_base * rate))
            frame_count = 0
            last_pts = -1

            # 映像と音声を入力順に読み、音声の圧縮データはそのまま出力へ渡す
            for packet in input_video.demux(video, *audio_streams):
                if self.processes.cancel.is_set() is True:
                    raise ProcessingCancelled()
                if packet.stream.index in audio_outputs:
                    if packet.size > 0:
                        packet.stream = audio_outputs[packet.stream.index]
                        result.mux(packet)
                    continue

                for frame in video.decode(packet):
                    self.progress(
                        min(0.95, 0.05 + 0.9 * frame_count / total_frames),
                        desc=f'Correcting video frame {frame_count + 1}',
                    )
                    rgb = np.asarray(frame.to_ndarray(format='rgb24'), dtype=np.uint8)
                    mask_alpha: NDArray[np.float32] | None = None
                    if should_predict_mask is True:
                        current_mask = self.ben3.predict_mask(Image.fromarray(rgb))
                        previous_mask = self.media.stabilize_video_mask(
                            current_mask,
                            previous_mask,
                            temporal_stability=0.32,
                            edge_stability=0.42,
                            small_object_stability=0.55,
                            small_object_max_area=1800,
                        )
                        mask_alpha = np.asarray(previous_mask, dtype=np.float32) / 255.0

                    rgb = ApplyAnimeDehalo(rgb, settings, mask_alpha)
                    if rgb.shape[:2] != (encoder.height, encoder.width):
                        rgb = np.pad(
                            rgb,
                            ((0, encoder.height - rgb.shape[0]), (0, encoder.width - rgb.shape[1]), (0, 0)),
                            mode='edge',
                        )
                    corrected = av.VideoFrame.from_ndarray(rgb, format='rgb24')
                    # 可変フレームレートの入力も元の表示時刻を使い、時刻がないフレームだけ公称間隔で進める
                    corrected.time_base = time_base
                    if frame.pts is not None:
                        corrected.pts = round(frame.pts * (frame.time_base or time_base) / time_base)
                        corrected.duration = round(frame.duration * (frame.time_base or time_base) / time_base)
                    else:
                        corrected.pts = last_pts + max(1, round(1 / (rate * time_base))) if frame_count > 0 else 0
                    last_pts = corrected.pts
                    result.mux(encoder.encode(corrected))
                    frame_count += 1

            self.progress(0.98, desc='Finishing MP4')
            result.mux(encoder.encode())

    def run(self, source: Path, folder: Path, options: ToolOptions, initial_cutout: Path | None) -> list[Path]:
        """
        指定された素材ツールを実行し、結果ファイルの一覧を返す。

        Args:
            source (Path): 入力ファイル
            folder (Path): ジョブの作業先
            options (ToolOptions): 素材ツールの設定
            initial_cutout (Path | None): MatAnyone2 の任意の初期マスク

        Returns:
            list[Path]: 結果と補助ファイル
        """

        self.progress(0.02, desc='Preparing input')
        # 画像は元解像度のアルファ付き PNG で返す
        if isinstance(options, ImageOptions):
            with Image.open(source) as image:
                # 16ビットのグレースケール PNG も白飛びや透過色欠落を防いで8ビットへ正規化してから推論する
                normalized = NormalizeImageTo8Bit(image)
                # 透過画像の入力では、どちらのモデルも元の透明度を掛けたアルファを返し、元から透明な領域を透明のまま残す
                model = self.ben3 if options.tool == 'image-ben3' else self.rmbg
                self.used_models.append(model)
                result = self.media.apply_mask(normalized, model.predict_mask(normalized))
                output = folder / 'result.png'
                result.save(output)
            return [output]

        # アニメの主線保持では、RMBG 2.0 と BEN3 の両方のアルファと元の RGB から RGBA を組み立てる
        if isinstance(options, AnimeMatteOptions):
            with Image.open(source) as image:
                rgba = self.predict_anime_matte(
                    image,
                    options.should_decontaminate,
                    is_white_background=options.is_white_background,
                )
            output = folder / 'result.png'
            Image.fromarray(rgba).save(output)
            return [output]

        # 色ムラ除去はアルファを入力のまま保ち、不透明な塗りの RGB だけを補正した元解像度の PNG で返す
        if isinstance(options, ColorDeburnOptions):

            def OnDeburnProgress(fraction: float) -> None:
                """
                色ムラ除去の進み具合をジョブへ渡し、取り消しが要求されていれば処理を中断する。

                Args:
                    fraction (float): 色ムラ除去の全体に対する進み具合 (0〜1)
                """

                self.progress(0.05 + 0.9 * fraction, desc='Removing color unevenness')

            output = folder / 'result.png'
            with Image.open(source) as image:
                # 適用量が0の指定では補正せず、PNG の入力はビット深度とカラーモードを含めてファイルをそのまま返す
                if options.strength == 0 and image.format == 'PNG':
                    shutil.copyfile(source, output)
                    return [output]
                rgba = np.array(NormalizeImageTo8Bit(image).convert('RGBA'))
            corrected = DeburnColors(
                rgba,
                preset=options.preset,
                strength=options.strength,
                on_progress=OnDeburnProgress,
            )
            Image.fromarray(corrected).save(output)
            return [output]

        # 撮影馴染み補正は背景のある素材を直接扱い、動画もフレームの連番を作らず処理する
        if isinstance(options, ImageAnimeDehaloOptions):
            output = folder / 'result.png'
            self.process_anime_dehalo_image(source, output, options)
            return [output]
        if isinstance(options, VideoAnimeDehaloOptions):
            output = folder / 'result.mp4'
            self.process_anime_dehalo_video(source, output, options)
            return [output]

        fps = self.probe_fps(source)
        frames, transparent, composited = (folder / name for name in ['source', 'transparent', 'composited'])
        extras: list[Path] = []
        # プレビューも同じキューに載せ、動画処理と GPU を取り合わないようにする
        if isinstance(options, SAMPreviewOptions):
            frames.mkdir()
            frame = frames / '00000001.png'
            self.processes.run(
                [
                    'ffmpeg',
                    '-y',
                    '-ss',
                    str(options.preview_seconds),
                    '-i',
                    str(source),
                    '-frames:v',
                    '1',
                    str(frame),
                ]
            )
            if frame.exists() is False:
                raise ValueError('指定した時刻にフレームがありません。動画内の時刻を指定してください。')
            sam_options = SAMOptions(tool='sam3', method='frame', prompt=options.prompt, scene_threshold=0)
            alpha = self.run_sam(source, frames, folder / 'masks', sam_options, fps)
            mask = folder / 'mask.png'
            with Image.open(alpha / frame.name) as image:
                image.save(mask)
            with Image.open(frame) as image, Image.open(mask) as mask_image:
                preview = Image.new('RGB', image.size, BACKGROUND_COLORS[options.mp4_background])
                preview.paste(image, mask=mask_image.convert('L'))
                output = folder / 'preview.png'
                preview.save(output)
            return [mask, output]

        self.media.extract_video_frames(source, frames)
        color = BACKGROUND_COLORS[options.mp4_background]
        # フレームごとの背景除去では各フレームに推論と時間方向の補正を適用する
        if isinstance(options, VideoRMBGOptions):
            model = self.ben3 if options.tool == 'video-ben3' else self.rmbg
            self.used_models.append(model)
            self.media.process_video_frame_folder(
                model,
                frames,
                transparent,
                composited,
                color,
                options.output_format,
                options.temporal_stability,
                options.edge_stability,
                options.small_object_stability,
                options.small_object_max_area,
                self.progress,
            )
        else:
            should_refine_anime_lines = False
            # 初期マスクの添付がある場合は RMBG による自動作成より優先する
            if isinstance(options, MatAnyoneOptions):
                with Image.open(frames / '00000001.png') as first:
                    if initial_cutout is not None:
                        mask_image = self.media.build_initial_mask_from_cutout(
                            str(initial_cutout), first.size, options.initial_mask_mode
                        )
                    elif options.use_anime_line_refinement is True:
                        # 先頭フレームだけを主線保持マットにし、細い主線と髪の隙間を原寸のまま初期マスクへ渡す
                        self.progress(0.06, desc='Building anime line matte')
                        matte = self.predict_anime_matte(first, should_decontaminate=False)
                        mask_image = Image.fromarray(matte[:, :, 3])
                    else:
                        self.used_models.append(self.rmbg)
                        mask_image = self.rmbg.predict_mask(first)
                should_refine_anime_lines = options.use_anime_line_refinement
                mask = folder / 'initial_mask.png'
                mask_image.save(mask)
                extras.append(mask)
                self.progress(0.16, desc='Running MatAnyone2')
                # MatAnyone2 が認識する動画形式に依存せず、展開済みの連番フレームを渡す
                alpha = self.run_matanyone(frames, mask, folder / 'matanyone2', options)
            else:
                alpha = self.run_sam(source, frames, folder / 'masks', options, fps)
                extras.append(folder / 'masks' / 'processing.json')
            self.media.build_frames_from_alpha(
                frames,
                alpha,
                transparent,
                composited,
                color,
                options.output_format,
                self.progress,
                should_refine_anime_lines,
            )

        self.progress(0.98, desc='Encoding output video')
        # 出力形式を選び、SAM の MP4 では設定に応じて音声も引き継ぐ
        if options.output_format == 'Transparent WebP':
            output = folder / 'result.webp'
            self.media.encode_transparent_webp(transparent, output, fps)
        elif options.output_format == 'Transparent APNG':
            output = folder / 'result.apng'
            self.media.encode_transparent_apng(transparent, output, fps)
        else:
            output = folder / 'result.mp4'
            audio = source if isinstance(options, SAMOptions) and options.should_keep_audio is True else None
            self.media.encode_h264_mp4(composited, output, fps, color, audio)
        return [output, *extras]
