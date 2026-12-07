"""
背景除去のマスク補正、フレーム展開、合成とエンコード。
"""

from collections.abc import Callable
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from app.services.anime_matte import RefineAnimeMatteFrame
from app.services.models import BEN3Model, RMBGModel
from app.services.processes import ProcessManager


type Progress = Callable[..., None]


class MediaProcessor:
    """
    背景除去モデルのマスク補正と動画の合成を実行する。
    """

    def __init__(self, processes: ProcessManager) -> None:
        """
        ジョブ専用の子プロセス管理を受け取る。

        Args:
            processes (ProcessManager): ジョブ専用の子プロセス管理
        """
        self.processes = processes

    def run_ffmpeg(self, command: list[str]) -> None:
        """
        FFmpeg をジョブの取り消しに追随させて実行する。

        Args:
            command (list[str]): FFmpeg の引数
        """
        self.processes.run(command)

    def apply_mask(self, image: Image.Image, mask: Image.Image) -> Image.Image:
        """
        RGB 画像へアルファマスクを適用する。

        Args:
            image (Image.Image): マスクを適用する入力画像
            mask (Image.Image): L モードのアルファマスク

        Returns:
            Image.Image: アルファチャンネル付きの出力画像
        """

        # 画像と動画で同じ合成処理を使い、動画側ではマスクの安定化も行う
        rgb_image = image.convert('RGB')
        transparent_image = rgb_image.copy()
        transparent_image.putalpha(mask)

        return transparent_image

    def build_initial_mask_from_cutout(
        self,
        cutout_path: str,
        initial_frame_size: tuple[int, int],
        mask_mode: str,
    ) -> Image.Image:
        """
        添付された切り抜き済み画像やマスク画像から MatAnyone2 用の初期マスクを作る。

        Args:
            cutout_path (str): 添付された切り抜き済み画像またはマスク画像のパス
            initial_frame_size (tuple[int, int]): 先頭フレームの画像サイズ
            mask_mode (str): `Auto` / `Alpha channel` / `White foreground` / `Black foreground`

        Returns:
            Image.Image: MatAnyone2 に渡す L モードの初期マスク
        """

        cutout_image = Image.open(cutout_path)
        alpha_mask: Image.Image | None = None

        # alpha が全面 255 のマスク画像では alpha を読むと全面前景になるため、実際に濃淡がある場合だけ採用する
        if 'A' in cutout_image.getbands():
            alpha_array = np.array(cutout_image.getchannel('A'), dtype=np.uint8)
            alpha_range = int(alpha_array.max()) - int(alpha_array.min())
            alpha_white_ratio = float((alpha_array > 245).mean())
            if alpha_range > 8 and alpha_white_ratio < 0.98:
                alpha_mask = Image.fromarray(alpha_array)

        # 明示指定された場合は、alpha か白黒マスクのどちらを読むかをユーザー操作に従わせる
        if mask_mode == 'Alpha channel' and alpha_mask is not None:
            initial_mask = alpha_mask
        elif mask_mode == 'Black foreground':
            initial_mask = Image.fromarray(255 - np.array(cutout_image.convert('L'), dtype=np.uint8))
        elif mask_mode == 'White foreground':
            initial_mask = cutout_image.convert('L')
        else:
            # 自動判定では、透明 PNG は alpha を優先し、全面 opaque の白黒マスクは明度を読む
            ## 白背景に黒前景のマスクは高輝度が大半になるため、前景が小さい前提で反転する
            if alpha_mask is not None:
                initial_mask = alpha_mask
            else:
                luminance_array = np.array(cutout_image.convert('L'), dtype=np.uint8)
                high_ratio = float((luminance_array > 127).mean())
                low_ratio = float((luminance_array <= 127).mean())
                if high_ratio > 0.75 and low_ratio > 0.01:
                    luminance_array = 255 - luminance_array
                initial_mask = Image.fromarray(luminance_array)

        # MatAnyone2 は先頭フレームと同じ解像度のマスクを期待するため、添付画像のサイズを合わせる
        if initial_mask.size != initial_frame_size:
            initial_mask = initial_mask.resize(initial_frame_size)

        return initial_mask.convert('L')

    def stabilize_video_mask(
        self,
        current_mask: Image.Image,
        previous_mask: Image.Image | None,
        temporal_stability: float,
        edge_stability: float,
        small_object_stability: float,
        small_object_max_area: int,
    ) -> Image.Image:
        """
        動画フレームのアルファマスクを前フレーム参照で安定化する。

        Args:
            current_mask (Image.Image): 現在フレームの RMBG 生マスク
            previous_mask (Image.Image | None): 前フレームの補正済みマスク
            temporal_stability (float): 全体の時間方向平滑化の強さ
            edge_stability (float): 輪郭付近の時間方向平滑化の強さ
            small_object_stability (float): 小さな前景領域の粘りの強さ
            small_object_max_area (int): 小物として扱う連結領域の最大ピクセル数

        Returns:
            Image.Image: 補正済みの L モードアルファマスク
        """

        # 先頭フレームは比較対象がないため、RMBG の判断をそのまま採用する
        if previous_mask is None:
            return current_mask

        current_mask_array = np.array(current_mask, dtype=np.float32)
        previous_mask_array = np.array(previous_mask, dtype=np.float32)

        # 0/255 に近い確信度の高い領域は触りすぎず、境界値に近い場所だけ前フレームを混ぜる
        ## 小物の点滅は中間値付近で起きやすいため、全画面を平均するより残像が出にくい
        uncertainty_weight = 1.0 - (np.abs(current_mask_array - 127.5) / 127.5)
        uncertainty_weight = np.clip(uncertainty_weight, 0.0, 1.0)

        # 輪郭付近は1フレームごとの差が視覚的に目立つため、勾配が強い場所だけ追加で粘らせる
        horizontal_gradient = cv2.Sobel(current_mask_array, cv2.CV_32F, 1, 0, ksize=3)
        vertical_gradient = cv2.Sobel(current_mask_array, cv2.CV_32F, 0, 1, ksize=3)
        edge_weight = np.sqrt((horizontal_gradient**2) + (vertical_gradient**2))
        edge_weight = np.clip(edge_weight / 96.0, 0.0, 1.0)

        # 小物はフレームごとに前景/背景の判断が揺れやすいので、連結領域単位で前フレームを少し残す
        ## 現在か前回のどちらかで前景寄りだった領域を候補にして、急に消える小物の点滅を抑える
        small_object_weight = np.zeros_like(current_mask_array, dtype=np.float32)
        small_object_max_area = int(small_object_max_area)

        # 面積上限が 0 の場合は、小物だけを特別扱いする処理を切る
        if small_object_max_area > 0:
            foreground_union = ((current_mask_array > 32) | (previous_mask_array > 32)).astype(np.uint8)
            connected_count, connected_labels, connected_stats, _ = cv2.connectedComponentsWithStats(
                foreground_union,
                connectivity=8,
            )

            for connected_index in range(1, connected_count):
                component_area = int(connected_stats[connected_index, cv2.CC_STAT_AREA])
                # 小物扱いの上限を超える主要被写体は、残像を避けるため全体平滑化と輪郭補正だけに任せる
                if component_area <= small_object_max_area:
                    small_object_weight[connected_labels == connected_index] = 1.0

        # 3つの補正を足し合わせるが、強くしすぎると残像になるため上限を設ける
        blend_weight = (
            (temporal_stability * uncertainty_weight)
            + (edge_stability * edge_weight * uncertainty_weight)
            + (small_object_stability * small_object_weight * uncertainty_weight)
        )
        blend_weight = np.clip(blend_weight, 0.0, 0.92)

        stabilized_mask_array = current_mask_array * (1.0 - blend_weight) + previous_mask_array * blend_weight
        stabilized_mask_array = np.clip(stabilized_mask_array, 0, 255).astype(np.uint8)

        return Image.fromarray(stabilized_mask_array)

    def extract_video_frames(self, video_path: str | Path, frames_folder: Path) -> None:
        """
        入力動画を PNG 連番へ展開する。

        Args:
            video_path (str | Path): 入力動画パス
            frames_folder (Path): 展開先ディレクトリ
        """

        # 映像ストリームだけを PNG に展開する
        ## 音声を保持する場合は、エンコード時に元動画から読み出す
        frames_folder.mkdir(parents=True, exist_ok=True)
        self.run_ffmpeg(
            [
                'ffmpeg',
                '-y',
                '-i',
                str(video_path),
                '-map',
                '0:v:0',
                '-vsync',
                '0',
                str(frames_folder / '%08d.png'),
            ],
        )

    def extract_first_video_frame(self, video_path: str | Path, output_path: Path) -> None:
        """
        入力動画の先頭フレームを PNG として取り出す。

        Args:
            video_path (str | Path): 入力動画パス
            output_path (Path): 保存先 PNG パス
        """

        # MatAnyone2 は先頭フレームのマスクを起点に伝播するため、RMBG 用の代表フレームも先頭に合わせる
        output_path.parent.mkdir(parents=True, exist_ok=True)
        self.run_ffmpeg(
            [
                'ffmpeg',
                '-y',
                '-i',
                str(video_path),
                '-map',
                '0:v:0',
                '-frames:v',
                '1',
                str(output_path),
            ],
        )

    def encode_transparent_webp(self, frames_folder: Path, output_path: Path, fps: float) -> None:
        """
        透過 PNG 連番からアニメーション WebP を作成する。

        Args:
            frames_folder (Path): 透過 PNG 連番のディレクトリ
            output_path (Path): 出力 WebP パス
            fps (float): 出力 fps
        """

        # WebP は透過を扱えてブラウザ互換性も高いため、透過動画の既定値にしている
        self.run_ffmpeg(
            [
                'ffmpeg',
                '-y',
                '-framerate',
                f'{fps:.6f}',
                '-i',
                str(frames_folder / '%08d.png'),
                '-loop',
                '0',
                '-c:v',
                'libwebp_anim',
                '-lossless',
                '1',
                '-an',
                str(output_path),
            ],
        )

    def encode_transparent_apng(self, frames_folder: Path, output_path: Path, fps: float) -> None:
        """
        透過 PNG 連番から APNG を作成する。

        Args:
            frames_folder (Path): 透過 PNG 連番のディレクトリ
            output_path (Path): 出力 APNG パス
            fps (float): 出力 fps
        """

        # APNG は透過を残したいが WebP を避けたい環境向けの選択肢として残す
        self.run_ffmpeg(
            [
                'ffmpeg',
                '-y',
                '-framerate',
                f'{fps:.6f}',
                '-i',
                str(frames_folder / '%08d.png'),
                '-plays',
                '0',
                '-f',
                'apng',
                '-an',
                str(output_path),
            ],
        )

    def encode_h264_mp4(
        self,
        frames_folder: Path,
        output_path: Path,
        fps: float,
        background_color: tuple[int, int, int],
        audio_source: str | Path | None = None,
    ) -> None:
        """
        RGB PNG 連番から H.264 MP4 を作成する。

        Args:
            frames_folder (Path): RGB PNG 連番のディレクトリ
            output_path (Path): 出力 MP4 パス
            fps (float): 出力 fps
            background_color (tuple[int, int, int]): MP4 の余白に使う背景色
            audio_source (str | Path | None): 音声を引き継ぐ入力動画 (None で無音)
        """

        # H.264 はアルファを持てないため、合成済み RGB フレームだけを入力する
        ## `yuv420p` に変換して、一般的なプレイヤーや動画編集ソフトで開きやすくする
        command = [
            'ffmpeg',
            '-y',
            '-framerate',
            f'{fps:.6f}',
            '-i',
            str(frames_folder / '%08d.png'),
        ]
        # 元動画の音声がある場合は、その映像に対応する音声も出力へ引き継ぐ
        if audio_source is not None:
            command.extend(['-i', str(audio_source), '-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'aac', '-shortest'])
        else:
            command.append('-an')
        # yuv420p の寸法を偶数にそろえ、奇数の場合は右端と下端に最大1ピクセルの余白を足す
        ## 余白はフレームの合成に使った背景色で塗る
        pad_color = f'0x{background_color[0]:02x}{background_color[1]:02x}{background_color[2]:02x}'
        command.extend(
            [
                '-vf',
                f'pad=ceil(iw/2)*2:ceil(ih/2)*2:color={pad_color}',
                '-c:v',
                'libx264',
                '-crf',
                '18',
                '-pix_fmt',
                'yuv420p',
                '-movflags',
                '+faststart',
                str(output_path),
            ],
        )
        self.run_ffmpeg(command)

    def process_video_frame_folder(
        self,
        models: RMBGModel | BEN3Model,
        source_frames_folder: Path,
        transparent_frames_folder: Path,
        composited_frames_folder: Path,
        background_color: tuple[int, int, int],
        output_format: str,
        temporal_stability: float,
        edge_stability: float,
        small_object_stability: float,
        small_object_max_area: int,
        progress: Progress,
    ) -> None:
        """
        展開済みフレームを背景除去モデルに通して出力用フレームへ変換する。

        Args:
            models (RMBGModel | BEN3Model): フレームごとに推論する背景除去モデル
            source_frames_folder (Path): 入力 PNG 連番のディレクトリ
            transparent_frames_folder (Path): 透過 PNG の保存先ディレクトリ
            composited_frames_folder (Path): 背景合成 PNG の保存先ディレクトリ
            background_color (tuple[int, int, int]): MP4 出力時の背景色
            output_format (str): ユーザーが選んだ出力形式
            temporal_stability (float): 全体の時間方向平滑化の強さ
            edge_stability (float): 輪郭付近の時間方向平滑化の強さ
            small_object_stability (float): 小さな前景領域の粘りの強さ
            small_object_max_area (int): 小物として扱う連結領域の最大ピクセル数
            progress (Progress): ジョブの進捗通知
        """

        # 展開済みフレームを名前順で処理し、FFmpeg の `%08d.png` 入力に戻せる番号で保存する
        frame_paths = sorted(source_frames_folder.glob('*.png'))
        total_frames = len(frame_paths)
        if total_frames == 0:
            raise ValueError('No video frames were extracted.')

        transparent_frames_folder.mkdir(parents=True, exist_ok=True)

        # MP4 のときだけ RGB 合成フレームを作り、透過形式では余分な中間ファイルを増やさない
        should_make_mp4_frames = output_format == 'H.264 MP4'
        if should_make_mp4_frames is True:
            composited_frames_folder.mkdir(parents=True, exist_ok=True)

        previous_stabilized_mask: Image.Image | None = None

        for frame_index, frame_path in enumerate(frame_paths, start=1):
            # 1フレームずつ推論して、長い動画でも処理位置が見えるようにする
            progress(frame_index / total_frames, desc=f'Processing frame {frame_index}/{total_frames}')
            frame_image = Image.open(frame_path).convert('RGB')
            raw_mask = models.predict_mask(frame_image)
            stabilized_mask = self.stabilize_video_mask(
                current_mask=raw_mask,
                previous_mask=previous_stabilized_mask,
                temporal_stability=temporal_stability,
                edge_stability=edge_stability,
                small_object_stability=small_object_stability,
                small_object_max_area=small_object_max_area,
            )
            transparent_frame = self.apply_mask(frame_image, stabilized_mask)
            transparent_frame.save(transparent_frames_folder / f'{frame_index:08d}.png')
            previous_stabilized_mask = stabilized_mask

            # MP4 用は選択した単色背景に合成して、H.264 が扱える RGB に落とす
            if should_make_mp4_frames is True:
                background = Image.new('RGB', transparent_frame.size, background_color)
                background.paste(transparent_frame, mask=transparent_frame.getchannel('A'))
                background.save(composited_frames_folder / f'{frame_index:08d}.png')

    def build_frames_from_alpha(
        self,
        source_frames_folder: Path,
        alpha_frames_folder: Path,
        transparent_frames_folder: Path,
        composited_frames_folder: Path,
        background_color: tuple[int, int, int],
        output_format: str,
        progress: Progress,
        should_refine_anime_lines: bool = False,
    ) -> None:
        """
        MatAnyone2 の alpha 連番を出力用フレームへ変換する。

        Args:
            source_frames_folder (Path): 入力動画から展開した RGB フレーム
            alpha_frames_folder (Path): MatAnyone2 が出力した alpha 連番
            transparent_frames_folder (Path): 透過 PNG の保存先ディレクトリ
            composited_frames_folder (Path): 背景合成 PNG の保存先ディレクトリ
            background_color (tuple[int, int, int]): MP4 出力時の背景色
            output_format (str): ユーザーが選んだ出力形式
            progress (Progress): ジョブの進捗通知
            should_refine_anime_lines (bool): 元フレームの RGB でアニメの主線と輪郭の色を補正するかどうか
        """

        def ListNumberedFrames(folder: Path) -> list[Path]:
            """
            連番 PNG をファイル名の数値の順に並べ、番号が欠けずに連続していることを確認する。
            名前の文字列で並べると、桁数が4桁から5桁へ増える 10000 番以降が 1001 番より前に並び、別のフレームのアルファを合成してしまう。

            Args:
                folder (Path): 連番 PNG のディレクトリ

            Returns:
                list[Path]: 番号の小さい順に並べた連番 PNG
            """

            frame_paths = list(folder.glob('*.png'))
            # 番号以外の名前のファイルが混ざると、フレームとの対応を決められない
            if any(path.stem.isdigit() is False for path in frame_paths):
                raise ValueError(f'Frame file names in {folder.name} must be numbers.')
            frame_paths.sort(key=lambda path: int(path.stem))
            numbers = [int(path.stem) for path in frame_paths]
            # 途中の番号が欠けていると、それ以降のフレームが1つずつずれて合成される
            if numbers and numbers != list(range(numbers[0], numbers[0] + len(numbers))):
                raise ValueError(f'Frame numbers in {folder.name} are not consecutive.')
            return frame_paths

        # 元フレームは FFmpeg が1から、MatAnyone2 のアルファは0から番号を振るため、番号の値ではなく数値の順で対応付ける
        source_frame_paths = ListNumberedFrames(source_frames_folder)
        alpha_frame_paths = ListNumberedFrames(alpha_frames_folder)
        total_frames = len(source_frame_paths)
        if len(alpha_frame_paths) == 0:
            raise ValueError('MatAnyone2 alpha frames are empty.')
        # 枚数が違うと、どのフレームのアルファが欠けたのか分からないまま合成がずれる
        if len(alpha_frame_paths) != total_frames:
            raise ValueError(
                f'The alpha frame count ({len(alpha_frame_paths)}) does not match the source frame count ({total_frames}).'
            )

        transparent_frames_folder.mkdir(parents=True, exist_ok=True)
        should_make_mp4_frames = output_format == 'H.264 MP4'
        if should_make_mp4_frames is True:
            composited_frames_folder.mkdir(parents=True, exist_ok=True)

        for frame_index in range(total_frames):
            # MatAnyone2 の alpha を元動画フレームに適用し、既存の動画エンコード処理へ渡せる PNG に戻す
            progress(frame_index / total_frames, desc=f'Compositing frame {frame_index + 1}/{total_frames}')
            frame_image = Image.open(source_frame_paths[frame_index]).convert('RGB')
            alpha_mask = Image.open(alpha_frame_paths[frame_index]).convert('L')
            if alpha_mask.size != frame_image.size:
                alpha_mask = alpha_mask.resize(frame_image.size)

            # 主線の補正を使う場合は、元フレームの RGB でアルファと境界の色を補正したストレート RGBA にする
            if should_refine_anime_lines is True:
                transparent_frame = Image.fromarray(RefineAnimeMatteFrame(np.array(frame_image), np.array(alpha_mask)))
            else:
                transparent_frame = self.apply_mask(frame_image, alpha_mask)
            # 出力形式に必要な連番だけを保存し、大きな PNG の書き込み量を抑える
            if should_make_mp4_frames is False:
                output_frame_path = transparent_frames_folder / f'{frame_index + 1:08d}.png'
                transparent_frame.save(output_frame_path, compress_level=1)

            # MP4 用は alpha を単色背景へ合成し、通常の H.264 として書き出せる状態にする
            if should_make_mp4_frames is True:
                background = Image.new('RGB', transparent_frame.size, background_color)
                background.paste(transparent_frame, mask=transparent_frame.getchannel('A'))
                background.save(composited_frames_folder / f'{frame_index + 1:08d}.png', compress_level=1)
