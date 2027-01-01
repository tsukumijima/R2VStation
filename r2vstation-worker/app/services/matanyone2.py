"""MatAnyone2 による動画のアルファマット推論ランナー。"""

import argparse
import warnings
from collections.abc import Callable
from pathlib import Path

import cv2
import imageio
import numpy as np
import torch
import torch.nn.functional as functional
import tqdm
from huggingface_hub.constants import HF_HUB_CACHE
from matanyone2.inference.inference_core import InferenceCore
from matanyone2.utils.device import get_default_device, safe_autocast_decorator
from matanyone2.utils.download_util import load_file_from_url
from matanyone2.utils.get_default_model import get_matanyone2_model
from matanyone2.utils.inference_utils import gen_dilate, gen_erosion, read_frame_from_videos
from PIL import Image


PRETRAIN_MODEL_URL = 'https://github.com/pq-yang/MatAnyone2/releases/download/v1.0.0/matanyone2.pth'


@torch.inference_mode()
@safe_autocast_decorator()
def RunMatAnyone2(
    input_path: Path,
    mask_path: Path,
    output_path: Path,
    warmup_frames: int = 10,
    erode_kernel: int = 10,
    dilate_kernel: int = 10,
    suffix: str = '',
    should_save_image: bool = False,
    max_size: int = -1,
) -> None:
    """
    初期マスクを動画全体へ伝播させ、前景動画とアルファマットを書き出す。

    Args:
        input_path (Path): 入力動画ファイルまたは連番フレームのディレクトリ
        mask_path (Path): 先頭フレームの初期マスク画像
        output_path (Path): 推論結果の保存先ディレクトリ
        warmup_frames (int): 先頭フレームのウォームアップ反復回数
        erode_kernel (int): 初期マスクの収縮カーネルサイズ
        dilate_kernel (int): 初期マスクの膨張カーネルサイズ
        suffix (str): 出力ファイル名とディレクトリ名に付ける接尾辞
        should_save_image (bool): 各フレームの連番画像を書き出すか
        max_size (int): 短辺のリサイズ上限 (-1 はリサイズ無効)
    """

    warnings.filterwarnings('ignore')
    device = get_default_device()

    # 重みは Hugging Face キャッシュ配下の matanyone2/pretrained_models/ に保存する
    model_dir = Path(HF_HUB_CACHE) / 'matanyone2' / 'pretrained_models'
    model_dir.mkdir(parents=True, exist_ok=True)
    checkpoint_path = load_file_from_url(PRETRAIN_MODEL_URL, str(model_dir))

    # MatAnyone2 のモデルをロードし、親の Worker が状態を表示できるよう通知する
    matanyone2_model = get_matanyone2_model(checkpoint_path, device)
    print('Loaded model: MatAnyone2', flush=True)

    processor = InferenceCore(matanyone2_model, cfg=matanyone2_model.cfg)

    # 連番画像の入力はフレームを推論の直前に1枚ずつ読み込み、動画の長さに比例して RAM を使わないようにする
    ## 全フレームを float32 で一括に読み込むと、1080p では1フレームあたり約 25MB になり、数百フレームの動画で RAM を使い切る
    read_frame: Callable[[int], torch.Tensor]
    if input_path.is_dir() is True:
        video_name = input_path.name
        frame_paths = sorted(input_path.iterdir())
        fps = 24
        num_frames = len(frame_paths)

        def ReadDirectoryFrame(index: int) -> torch.Tensor:
            """
            連番ディレクトリから指定フレームを RGB の CHW float32 テンソルで読み込む。

            Args:
                index (int): フレーム番号

            Returns:
                torch.Tensor: 0〜255 の範囲を持つ CHW float32 テンソル
            """

            frame = cv2.imread(str(frame_paths[index]))
            if frame is None:
                raise ValueError(f'Failed to read frame: {frame_paths[index]}')
            rgb = frame[..., [2, 1, 0]]
            return torch.from_numpy(np.ascontiguousarray(rgb)).permute(2, 0, 1).float()

        read_frame = ReadDirectoryFrame
    else:
        vframes, fps, num_frames, video_name = read_frame_from_videos(str(input_path))

        def ReadVideoFrame(index: int) -> torch.Tensor:
            """
            動画ファイルから読み込んだ指定フレームを float32 テンソルで返す。

            Args:
                index (int): フレーム番号

            Returns:
                torch.Tensor: 0〜255 の範囲を持つ CHW float32 テンソル
            """

            return vframes[index].float()

        read_frame = ReadVideoFrame

    # 先頭フレームを warmup_frames 回繰り返してから動画のフレームを順に渡す
    total_steps = num_frames + warmup_frames

    # 短辺が上限を超える場合のみ、アスペクト比を保ったリサイズ先サイズを計算する
    new_size: tuple[int, int] | None = None
    if max_size > 0:
        height, width = read_frame(0).shape[-2:]
        min_side = min(height, width)
        if min_side > max_size:
            new_height = int(height / min_side * max_size)
            new_width = int(width / min_side * max_size)
            new_size = (new_height, new_width)
            print(f'Resize to {new_height}x{new_width} for processing...')

    output_path.mkdir(parents=True, exist_ok=True)
    if suffix != '':
        video_name = f'{video_name}_{suffix}'
    fgr_dir = output_path / video_name / 'fgr'
    pha_dir = output_path / video_name / 'pha'
    if should_save_image is True:
        fgr_dir.mkdir(parents=True, exist_ok=True)
        pha_dir.mkdir(parents=True, exist_ok=True)

    with Image.open(mask_path) as mask_image:
        mask_array = np.array(mask_image.convert('L'))

    green_background = (np.array([120, 255, 155], dtype=np.float32) / 255).reshape((1, 1, 3))
    objects = [1]

    # 指定された場合のみ初期マスクへ膨張・収縮を適用する
    if dilate_kernel > 0:
        mask_array = gen_dilate(mask_array, dilate_kernel, dilate_kernel)
    if erode_kernel > 0:
        mask_array = gen_erosion(mask_array, erode_kernel, erode_kernel)

    mask_tensor = torch.from_numpy(mask_array).float().to(device)
    if new_size is not None:
        mask_tensor = functional.interpolate(
            mask_tensor.unsqueeze(0).unsqueeze(0),
            size=new_size,
            mode='nearest',
        )[0, 0]

    # 推論結果も動画へ1フレームずつ追記し、全フレームの結果を RAM に溜めない
    fgr_writer = imageio.get_writer(str(output_path / f'{video_name}_fgr.mp4'), fps=fps, quality=7)
    pha_writer = imageio.get_writer(str(output_path / f'{video_name}_pha.mp4'), fps=fps, quality=7)
    try:
        for step_index in tqdm.tqdm(range(total_steps)):
            image = read_frame(max(0, step_index - warmup_frames))
            if new_size is not None:
                image = functional.interpolate(image.unsqueeze(0), size=new_size, mode='area')[0]

            image_np = np.array(image.permute(1, 2, 0))
            image_input = (image / 255.0).float().to(device)

            if step_index == 0:
                output_prob = processor.step(image_input, mask_tensor, objects=objects)
                output_prob = processor.step(image_input, first_frame_pred=True)
            elif step_index <= warmup_frames:
                output_prob = processor.step(image_input, first_frame_pred=True)
            else:
                output_prob = processor.step(image_input)

            mask_tensor = processor.output_prob_to_mask(output_prob)
            alpha = mask_tensor.unsqueeze(2).cpu().numpy()
            composite = image_np / 255.0 * alpha + green_background * (1 - alpha)

            # ウォームアップ区間を除いた実フレームのみを出力する
            if step_index >= warmup_frames:
                composite_uint8 = np.round(np.clip(composite * 255.0, 0, 255)).astype(np.uint8)
                alpha_uint8 = np.round(np.clip(alpha * 255.0, 0, 255)).astype(np.uint8)
                fgr_writer.append_data(composite_uint8)
                pha_writer.append_data(alpha_uint8)
                if should_save_image is True:
                    # 入力の連番と同じ8桁で番号を埋め、10000 フレーム目以降も名前の順とフレームの順を一致させる
                    frame_number = f'{step_index - warmup_frames:08d}.png'
                    cv2.imwrite(str(fgr_dir / frame_number), composite_uint8[..., [2, 1, 0]])
                    cv2.imwrite(str(pha_dir / frame_number), alpha_uint8)
    finally:
        fgr_writer.close()
        pha_writer.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Run MatAnyone2 video matting.')
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--mask', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--warmup', type=int, default=10)
    parser.add_argument('--erode-kernel', type=int, default=10)
    parser.add_argument('--dilate-kernel', type=int, default=10)
    parser.add_argument('--suffix', type=str, default='')
    parser.add_argument('--save-image', action='store_true', default=False)
    parser.add_argument('--max-size', type=int, default=-1)
    args = parser.parse_args()
    RunMatAnyone2(
        input_path=args.input,
        mask_path=args.mask,
        output_path=args.output,
        warmup_frames=args.warmup,
        erode_kernel=args.erode_kernel,
        dilate_kernel=args.dilate_kernel,
        suffix=args.suffix,
        should_save_image=args.save_image,
        max_size=args.max_size,
    )
