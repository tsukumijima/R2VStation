"""SAM 3.1 による動画切り抜きと MatAnyone2 への初期マスク供給。"""

import argparse
import gc
import importlib
import json
import os
import re
import sys
import threading
from itertools import pairwise
from pathlib import Path

import cv2
import numpy as np
import torch
from huggingface_hub.constants import HF_HUB_CACHE
from PIL import Image

from app.services.processes import ProcessManager


MATANYONE2_FOLDER = Path(__file__).resolve().parents[2] / 'tools' / 'MatAnyone2'


def ForwardLine(line: str) -> None:
    """
    推論プロセスの標準出力を親プロセスへ中継する。

    Args:
        line (str): 推論プロセスの出力
    """

    print(line, end='', flush=True)


def CreateVideoMasks(
    video_path: Path,
    source_folder: Path,
    output_folder: Path,
    method: str,
    prompt: str,
    fps: float,
    scene_threshold: float,
    reset_seconds: float,
    max_size: int,
) -> None:
    """
    カットごとに対象を指定し、元動画と同じ枚数のマスク画像を作る。

    Args:
        video_path (Path): カット検出に使う入力動画
        source_folder (Path): 元動画の PNG 連番
        output_folder (Path): マスクの連番画像と処理条件の保存先
        method (str): video / frame / matting の処理方式
        prompt (str): 切り抜く対象の英語の説明
        fps (float): 入力動画のフレームレート
        scene_threshold (float): カット検出の閾値 (0 で無効)
        reset_seconds (float): 対象を指定し直す間隔 (0 でカット時だけ)
        max_size (int): MatAnyone2 が処理する画像の短辺上限
    """

    processes = ProcessManager(threading.Event())
    frame_paths = sorted(source_folder.glob('*.png'))
    if len(frame_paths) == 0:
        raise ValueError('No source frames were found.')
    output_folder.mkdir(parents=True, exist_ok=True)
    alpha_folder = output_folder / 'alpha'
    alpha_folder.mkdir()
    sam_mask_folder = output_folder / 'sam_masks'
    if method == 'matting':
        sam_mask_folder.mkdir()

    # FFmpeg のカット検出で、人物や構図が切り替わる前後の追跡を独立させる
    boundaries = {0, len(frame_paths)}
    if scene_threshold > 0 and len(frame_paths) > 1:
        result = processes.run(
            [
                'ffmpeg',
                '-hide_banner',
                '-loglevel',
                'error',
                '-i',
                str(video_path),
                '-vf',
                f"select='gt(scene,{scene_threshold})',metadata=print:file=-",
                '-an',
                '-f',
                'null',
                '-',
            ],
            is_new_session=False,
        )
        for timestamp in re.findall(r'pts_time:([\d.]+)', result):
            frame_index = round(float(timestamp) * fps)
            if 0 < frame_index < len(frame_paths):
                boundaries.add(frame_index)

    # 長いカットで追跡が崩れる素材では、指定間隔で対象を取り直せる
    if reset_seconds > 0:
        interval = max(1, round(reset_seconds * fps))
        boundaries.update(range(interval, len(frame_paths), interval))
    shot_boundaries = sorted(boundaries)

    # FlashAttention 3 専用の拡張を要さず、PyTorch の SDPA で推論する
    ## 公開ラッパーの start_session は未対応の offload_state_to_cpu を渡すため、モデルの API を直接使う
    ## https://github.com/facebookresearch/sam3/blob/7f473cfd983d5eb43040ff608f66bff0d7bdcb53/sam3/model/sam3_base_predictor.py
    # SAM は Linux 専用の依存なので、推論用プロセスの起動時に読み込む
    sam_builder = importlib.import_module('sam3.model_builder')
    predictor = sam_builder.build_sam3_multiplex_video_predictor(
        use_fa3=False,
        use_rope_real=False,
        async_loading_frames=False,
    )
    model = predictor.model
    # 高解像度動画でも検出時のメモリを抑え、他のモデルと同じ GPU で処理する
    model.batched_grounding_batch_size = 1
    print('Loaded model: SAM 3.1', flush=True)
    initial_masks: list[Path | None] = []
    matting_start_frames: list[int] = []
    shot_folders: list[Path] = []
    with torch.inference_mode(), torch.autocast('cuda', dtype=torch.bfloat16):
        for shot_index, (start, end) in enumerate(pairwise(shot_boundaries)):
            print(f'Processing shot: {shot_index + 1}, frames: {start}..{end - 1}', flush=True)
            shot_folder = output_folder / f'shot_{shot_index:04d}'
            shot_folder.mkdir()
            shot_folders.append(shot_folder)

            # 元のフレーム画像をシンボリックリンクで参照し、画像の複製を抑える
            for local_index, frame_path in enumerate(frame_paths[start:end]):
                (shot_folder / f'{local_index:08d}.png').symlink_to(frame_path.resolve())

            if method == 'frame':
                # 毎フレーム独立に判定し、追跡に起因する欠損と比較できるようにする
                for frame_index in range(start, end):
                    state = model.init_state(
                        resource_path=str(frame_paths[frame_index]),
                        offload_video_to_cpu=True,
                    )
                    _, outputs = model.add_prompt(state, frame_idx=0, text_str=prompt)
                    masks = outputs['out_binary_masks']
                    alpha = np.any(masks, axis=0).astype(np.uint8) * 255
                    Image.fromarray(alpha).save(alpha_folder / frame_paths[frame_index].name)
                    del state
                    print(f'Completed frame: {frame_index + 1}/{len(frame_paths)}', flush=True)
                continue

            state = model.init_state(
                resource_path=str(shot_folder),
                offload_video_to_cpu=True,
                async_loading_frames=False,
            )
            model.add_prompt(state, frame_idx=0, text_str=prompt)
            initial_mask_path = None
            matting_start_frame = 0

            if method in ['video', 'matting']:
                # 全対象のマスクを合成し、途中で現れる同じ種類の対象も動画検出で拾う
                for frame_index, outputs in model.propagate_in_video(state, start_frame_idx=0):
                    alpha = np.any(outputs['out_binary_masks'], axis=0).astype(np.uint8) * 255
                    mask_folder = alpha_folder if method == 'video' else sam_mask_folder
                    Image.fromarray(alpha).save(mask_folder / frame_paths[start + frame_index].name)
                    # 対象が途中から現れるカットでは、最初に検出したフレームをマット処理の起点にする
                    if method == 'matting' and initial_mask_path is None and np.any(alpha):
                        initial_mask_path = output_folder / f'initial_mask_{shot_index:04d}.png'
                        Image.fromarray(alpha).save(initial_mask_path)
                        matting_start_frame = frame_index
                    print(f'Completed frame: {start + frame_index + 1}/{len(frame_paths)}', flush=True)
            initial_masks.append(initial_mask_path)
            matting_start_frames.append(matting_start_frame)
            del state
            gc.collect()

    # マット処理に入る前に SAM のモデルを解放し、MatAnyone2 用の GPU メモリを確保する
    del model, predictor
    gc.collect()
    torch.cuda.empty_cache()
    print('Unloaded model: SAM 3.1', flush=True)

    if method == 'matting':
        for shot_index, (start, end) in enumerate(pairwise(shot_boundaries)):
            initial_mask_path = initial_masks[shot_index]
            matting_start = start + matting_start_frames[shot_index] if initial_mask_path is not None else end
            # 対象が現れる前のフレームには、SAM が出力した透明なマスクを使う
            for frame_path in frame_paths[start:matting_start]:
                (alpha_folder / frame_path.name).symlink_to((sam_mask_folder / frame_path.name).resolve())
            # 対象のいないカットは全フレームを透明なマスクとして出力する
            if initial_mask_path is None:
                print(f'Skipping matting for empty shot: {shot_index + 1}', flush=True)
                print(f'Completed frame: {end}/{len(frame_paths)}', flush=True)
                continue
            shot_folder = shot_folders[shot_index]
            # 初期マスクと入力画像の開始位置を揃え、対象が現れたフレームから連番を振り直す
            if matting_start > start:
                shot_folder = output_folder / f'matting_input_{shot_index:04d}'
                shot_folder.mkdir()
                for local_index, frame_path in enumerate(frame_paths[matting_start:end]):
                    (shot_folder / f'{local_index:08d}.png').symlink_to(frame_path.resolve())
            # 公式スクリプトは連番画像の入力に対応しているため、動画への再エンコードを挟まずに渡す
            with Image.open(frame_paths[start]) as image:
                effective_max_size = max_size if 0 < max_size < min(image.size) else -1
            matting_folder = output_folder / f'matting_{shot_index:04d}'
            env = os.environ.copy()
            env['PYTHONPATH'] = os.pathsep.join(filter(None, [str(MATANYONE2_FOLDER), env.get('PYTHONPATH')]))
            # 重みのダウンロードは公式スクリプトに任せ、モデルのキャッシュへ保存する
            checkpoint_folder = Path(HF_HUB_CACHE) / 'matanyone2'
            checkpoint_folder.mkdir(parents=True, exist_ok=True)
            processes.run(
                [
                    sys.executable,
                    str(MATANYONE2_FOLDER / 'inference_matanyone2.py'),
                    '-i',
                    str(shot_folder.resolve()),
                    '-m',
                    str(initial_mask_path.resolve()),
                    '-o',
                    str(matting_folder.resolve()),
                    '-w',
                    '10',
                    '-e',
                    '0',
                    '-d',
                    '0',
                    '--save_image',
                    '--max_size',
                    str(effective_max_size),
                ],
                cwd=checkpoint_folder,
                env=env,
                on_line=ForwardLine,
                is_new_session=False,
            )
            matte_paths = sorted(next(matting_folder.glob('*/pha')).glob('*.png'))
            if len(matte_paths) != end - matting_start:
                raise ValueError(f'MatAnyone2 frame count differs in shot {shot_index}.')
            for frame_path, matte_path in zip(frame_paths[matting_start:end], matte_paths):
                # SAM の人物領域の内側を不透明に保ち、服や足がマット処理で欠ける場合を補う
                ## 境界付近は距離に応じて補完量を減らし、髪や指先の半透明部分を残す
                with Image.open(sam_mask_folder / frame_path.name) as sam_image:
                    sam_mask = np.array(sam_image.convert('L'))
                with Image.open(matte_path) as matte_image:
                    matte = np.array(matte_image.convert('L').resize((sam_mask.shape[1], sam_mask.shape[0])))
                edge_width = max(1.0, min(sam_mask.shape) / 720 * 2)
                distance = cv2.distanceTransform((sam_mask > 0).astype(np.uint8), cv2.DIST_L2, 5)
                opaque_core = np.clip(distance / edge_width, 0, 1) * 255
                alpha = np.maximum(matte, opaque_core.astype(np.uint8))
                Image.fromarray(alpha).save(alpha_folder / frame_path.name, compress_level=1)
            print(f'Completed frame: {end}/{len(frame_paths)}', flush=True)

    # 元動画のフレーム数とマスク画像の枚数を照合し、不一致があればエラーとする
    if len(list(alpha_folder.glob('*.png'))) != len(frame_paths):
        raise ValueError('The output mask count does not match the input frame count.')
    metadata = {
        'method': method,
        'prompt': prompt,
        'fps': fps,
        'frames': len(frame_paths),
        'shot_boundaries': shot_boundaries,
        'scene_threshold': scene_threshold,
        'reset_seconds': reset_seconds,
        'max_size': max_size,
        'numpy': np.__version__,
        'torch': torch.__version__,
        'protect_foreground': method == 'matting',
    }
    (output_folder / 'processing.json').write_text(json.dumps(metadata, indent=2), encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Create video masks with SAM 3.1.')
    parser.add_argument('--video', type=Path, required=True)
    parser.add_argument('--frames', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--method', choices=['video', 'frame', 'matting'], default='matting')
    parser.add_argument('--prompt', default='person')
    parser.add_argument('--fps', type=float, required=True)
    parser.add_argument('--scene-threshold', type=float, default=0.3)
    parser.add_argument('--reset-seconds', type=float, default=0)
    parser.add_argument('--max-size', type=int, default=720)
    args = parser.parse_args()
    CreateVideoMasks(
        args.video,
        args.frames,
        args.output,
        args.method,
        args.prompt,
        args.fps,
        args.scene_threshold,
        args.reset_seconds,
        args.max_size,
    )
