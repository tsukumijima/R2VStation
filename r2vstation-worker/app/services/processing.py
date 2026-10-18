"""素材ツールの処理を実行し、結果を一時ファイルへ書き出す。"""

import os
import re
import sys
from fractions import Fraction
from pathlib import Path
from typing import Annotated

from huggingface_hub.constants import HF_HUB_CACHE
from PIL import Image
from pydantic import BaseModel, Field

from app.schemas import ImageOptions, MatAnyoneOptions, SAMOptions, SAMPreviewOptions, ToolOptions, VideoRMBGOptions
from app.services.media import MediaProcessor, Progress
from app.services.models import RMBGModel
from app.services.processes import ProcessManager


MATANYONE2_FOLDER = Path(__file__).resolve().parents[2] / 'tools' / 'MatAnyone2'
BACKGROUND_COLORS = {
    'BB (Blue Background)': (0, 0, 255),
    'GB (Green Background)': (0, 255, 0),
    'RB (Red Background)': (255, 0, 0),
}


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
    画像と動画の背景除去、動画マット、対象指定による切り抜きをジョブ内で実行する。
    """

    def __init__(self, models: RMBGModel, processes: ProcessManager, progress: Progress) -> None:
        """
        ジョブ内で使うモデル、子プロセス管理、進捗通知を受け取る。

        Args:
            models (RMBGModel): 背景除去モデル
            processes (ProcessManager): 子プロセス管理
            progress (Progress): 進捗通知
        """

        self.models = models
        self.processes = processes
        self.progress = progress
        self.media = MediaProcessor(models, processes)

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
                str(options.erode_kernel),
                '-d',
                str(options.dilate_kernel),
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
                result = self.media.apply_mask(image, self.models.predict_mask(image))
                output = folder / 'result.png'
                result.save(output)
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
        # RMBG は各フレームに推論と時間方向の補正を適用する
        if isinstance(options, VideoRMBGOptions):
            self.media.process_video_frame_folder(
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
            # 初期マスクの添付がある場合は RMBG による自動作成より優先する
            if isinstance(options, MatAnyoneOptions):
                with Image.open(frames / '00000001.png') as first:
                    mask_image = (
                        self.media.build_initial_mask_from_cutout(
                            str(initial_cutout), first.size, options.initial_mask_mode
                        )
                        if initial_cutout is not None
                        else self.models.predict_mask(first)
                    )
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
                frames, alpha, transparent, composited, color, options.output_format, self.progress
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
