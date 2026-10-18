"""背景除去モデルの遅延ロードとアイドル時の解放。"""

import gc
from time import monotonic
from typing import Any

from PIL import Image

from app import logging


class RMBGModel:
    """
    遅延ロードとアイドル時の解放を行う RMBG モデルと画像の前処理。
    """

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
        prediction_image = transforms.ToPILImage()(predictions[0].squeeze())
        self.last_used = monotonic()
        return prediction_image.resize(rgb_image.size)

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
        gc.collect()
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
