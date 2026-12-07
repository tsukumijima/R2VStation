"""背景除去モデルの遅延ロードとアイドル時の解放。"""

import ctypes
import gc
import sys
from time import monotonic
from typing import TYPE_CHECKING, Any

from PIL import Image, ImageChops

from app import logging


if TYPE_CHECKING:
    from app.services.ben3 import BEN3Predictor


def ReleaseUnusedMemory() -> None:
    """
    参照のなくなった Python オブジェクトを回収し、Linux では glibc が保持している空きメモリを OS へ返す。
    glibc の malloc は free() した領域をプロセス内に残して再利用に備えるため、モデルや大きな画像の配列を解放しても待機中の RSS が下がらない。
    malloc_trim(0) はヒープの空きページを OS へ返し、次のジョブまで使わない RAM をほかのプロセスが使えるようにする。
    """

    gc.collect()
    # malloc_trim() は glibc の関数のため、Linux でだけ呼ぶ
    if sys.platform != 'linux':
        return
    # musl のように glibc でない C ライブラリでは libc.so.6 か malloc_trim() がないため、返却を省いてモデルの解放は続ける
    try:
        ctypes.CDLL('libc.so.6').malloc_trim(0)
    except (OSError, AttributeError) as ex:
        logging.debug('Skipped returning freed memory to the OS.', exc_info=ex)


class RMBGModel:
    """
    遅延ロードとアイドル時の解放を行う RMBG モデルと画像の前処理。
    """

    name = 'RMBG-2.0'

    def __init__(self) -> None:
        """
        起動時はモデルも CUDA コンテキストも作らない。
        """

        self.model: Any = None
        self.transform: Any = None
        self.last_used = monotonic()

    def predict_mask(self, image: Image.Image) -> Image.Image:
        """
        1024px の正方形に変換して推論し、元解像度のマスクを返す。

        Args:
            image (Image.Image): 入力画像

        Returns:
            Image.Image: L モードのアルファマスク
        """
        # CPU での起動とヘルスチェックのため、重い依存は初回推論まで読み込まない
        import torch
        from torchvision import transforms
        from transformers import AutoModelForImageSegmentation

        if torch.cuda.is_available() is False:
            raise RuntimeError('CUDA GPU is not available.')
        # モデルの取得先とキャッシュには Hugging Face の標準設定を使う
        if self.model is None:
            torch.set_float32_matmul_precision('high')
            model = AutoModelForImageSegmentation.from_pretrained('briaai/RMBG-2.0', trust_remote_code=True)
            model.to('cuda').eval()
            self.model = model
            self.transform = transforms.Compose(
                [
                    transforms.Resize((1024, 1024)),
                    transforms.ToTensor(),
                    transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
                ]
            )
            logging.info('Loaded RMBG-2.0.')
        rgb_image = image.convert('RGB')
        input_images = self.transform(rgb_image).unsqueeze(0).to('cuda')
        with torch.no_grad():
            predictions = self.model(input_images)[-1].sigmoid().cpu()
        prediction_image = transforms.ToPILImage()(predictions[0].squeeze()).resize(rgb_image.size)
        self.last_used = monotonic()
        # 透過画像を再処理するときも、元から透明な領域は透明のまま返す
        if image.has_transparency_data:
            prediction_image = ImageChops.multiply(prediction_image, image.convert('RGBA').getchannel('A'))
        return prediction_image

    def unload(self) -> None:
        """
        モデルの参照と PyTorch が保持する GPU メモリを解放する。
        """

        # 未使用の Worker では torch を読み込む必要がない
        if self.model is None:
            return
        # 推論に使ったときだけ CUDA のキャッシュを解放する
        import torch

        self.model = None
        self.transform = None
        # モデルの参照を回収してから、PyTorch が保持する GPU メモリと glibc が保持する RAM を返す
        ReleaseUnusedMemory()
        torch.cuda.empty_cache()
        logging.info('Unloaded RMBG-2.0.')

    @staticmethod
    def has_gpu() -> bool:
        """
        CUDA 対応 GPU が利用できるか調べる。

        Returns:
            bool: CUDA 対応 GPU の有無
        """
        # ヘルスチェックで初めて照会するまで torch を読み込まない
        import torch

        return torch.cuda.is_available()


class BEN3Model:
    """BEN3 を最初の推論でロードし、ジョブの間だけ共有する。"""

    name = 'BEN3'

    def __init__(self) -> None:
        """モデルの参照とアイドル時間の計測を初期化する。"""

        self.model: BEN3Predictor | None = None
        self.last_used = monotonic()

    def predict_mask(self, image: Image.Image) -> Image.Image:
        """
        GPU 上の BEN3 で入力画像のアルファを求める。

        Args:
            image (Image.Image): 入力画像

        Returns:
            Image.Image: 元解像度の L モードのアルファマスク
        """

        # ワーカー起動時は PyTorch と DINOv3 を読み込まず、BEN3 のジョブで初めて読み込む
        if self.model is None:
            if RMBGModel.has_gpu() is False:
                raise RuntimeError('CUDA GPU is not available.')
            from app.services.ben3 import BEN3Predictor

            self.model = BEN3Predictor()
            logging.info('Loaded BEN3.')
        return self.model.predict_mask(image)

    def unload(self) -> None:
        """BEN3 の参照と PyTorch の空き GPU メモリキャッシュを解放する。"""

        # ロード済みの場合だけ CUDA キャッシュを解放する
        if self.model is not None:
            import torch

            self.model = None
            # 循環参照が保持するテンソルも回収してから、CUDA キャッシュと glibc が保持する RAM を解放する
            ReleaseUnusedMemory()
            torch.cuda.empty_cache()
            logging.info('Unloaded BEN3.')
