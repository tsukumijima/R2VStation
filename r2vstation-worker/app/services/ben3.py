"""
公開版 BEN3 の DINOv3 エンコーダーと DPT デコーダーでアルファマスクを推論する。
モデル定義は PramaLLC/BEN3 と ComfyUI-BEN3 に基づく。ライセンスは licenses/BEN3/ を参照。
"""

import cv2
import numpy as np
import torch
import torch.nn.functional as functional
from huggingface_hub import hf_hub_download
from PIL import Image, ImageChops
from safetensors.torch import load_file
from torch import Tensor, nn
from transformers import DINOv3ViTConfig, DINOv3ViTModel


IMAGE_SIZE = 1024
PATCH_SIZE = 16


class BEN3Network(nn.Module):
    """
    公開版の重みに対応する推論モデル。
    エンコーダーは Transformers を使い、3候補のマスクと各候補のスコアを返すデコーダーをここで組み立てる。
    https://github.com/PramaLLC/BEN3/blob/852e1a702beec9ab1d2fed2f09c9e36899f14c4e/src/ben3/model.py
    """

    def __init__(self) -> None:
        """公開版のチェックポイントと同じ構成で各層を初期化する。"""

        super().__init__()
        self.encoder = DINOv3ViTModel(
            DINOv3ViTConfig(
                patch_size=PATCH_SIZE,
                hidden_size=768,
                intermediate_size=3072,
                num_hidden_layers=12,
                num_attention_heads=12,
                hidden_act='gelu',
                attention_dropout=0.0,
                initializer_range=0.02,
                layer_norm_eps=1e-5,
                rope_theta=100.0,
                image_size=224,
                num_channels=3,
                query_bias=True,
                key_bias=False,
                value_bias=True,
                proj_bias=True,
                mlp_bias=True,
                layerscale_value=1.0,
                drop_path_rate=0.0,
                use_gated_mlp=False,
                num_register_tokens=4,
                pos_embed_shift=None,
                pos_embed_jitter=None,
                pos_embed_rescale=2.0,
            )
        )
        # `encoder` と `seg_head` は公開チェックポイントのキーの接頭辞で、この名前のまま重みを読み込む
        self.seg_head = DPTDecoder()

    def forward(self, image: Tensor) -> tuple[Tensor, Tensor]:
        """
        解像度の異なる特徴をデコーダーへ渡し、マスク候補とスコアを求める。

        Args:
            image (Tensor): ImageNet の統計量で正規化した RGB テンソル

        Returns:
            tuple[Tensor, Tensor]: マスクのロジットと候補ごとのスコア
        """

        outputs = self.encoder(pixel_values=image, output_hidden_states=True, return_dict=True)
        hidden_states = outputs.hidden_states
        assert hidden_states is not None
        # 学習時と同じ層から、分類トークンとレジスタトークンを除いた画像パッチを取り出す
        first_patch = 1 + self.encoder.config.num_register_tokens
        features = [hidden_states[index][:, first_patch:] for index in (2, 5, 8, 11)]
        height, width = image.shape[-2:]
        return self.seg_head.forward(features, height // PATCH_SIZE, width // PATCH_SIZE)


class DPTDecoder(nn.Module):
    """4段階の特徴を融合し、マスク候補3枚と候補選択スコアを生成する。"""

    def __init__(self) -> None:
        """公開チェックポイントのキーに合わせて射影、融合、出力の各層を作る。"""

        super().__init__()
        channels = (256, 512, 1024, 1024)
        # `projects`・`resize_layers`・`scratch`・`mask_head`・`classifier_head` の属性名は、公開チェックポイントのキーと一致させる
        self.projects = nn.ModuleList(nn.Conv2d(768, channel, 1) for channel in channels)
        self.resize_layers = nn.ModuleList(
            [
                nn.ConvTranspose2d(256, 256, 4, stride=4),
                nn.ConvTranspose2d(512, 512, 2, stride=2),
                nn.Identity(),
                nn.Conv2d(1024, 1024, 3, stride=2, padding=1),
            ]
        )
        # 番号付きのモジュール名を維持し、公式モデルのデコーダーの重みをそのまま読めるようにする
        self.scratch = nn.ModuleDict(
            {
                f'layer{index}_rn': nn.Conv2d(channel, 256, 3, padding=1, bias=False)
                for index, channel in enumerate(channels, start=1)
            }
        )
        self.scratch.update({f'refinenet{index}': FeatureFusionBlock() for index in range(1, 5)})
        self.mask_head = MultiMaskHead()
        self.classifier_head = nn.Sequential(
            nn.AdaptiveAvgPool2d(1),
            nn.Flatten(),
            nn.Linear(256, 64),
            nn.ReLU(inplace=True),
            nn.Linear(64, 3),
        )

    def forward(self, features: list[Tensor], patch_height: int, patch_width: int) -> tuple[Tensor, Tensor]:
        """
        画像パッチを空間の特徴マップへ戻し、粗い解像度から順に融合する。

        Args:
            features (list[Tensor]): エンコーダーの4層から取得したパッチの特徴
            patch_height (int): 縦方向のパッチ数
            patch_width (int): 横方向のパッチ数

        Returns:
            tuple[Tensor, Tensor]: マスクのロジットと候補ごとのスコア
        """

        pyramid: list[Tensor] = []
        # 各段のトークン列を2次元へ戻し、その段の解像度とチャンネル数へ変換する
        for index, tokens in enumerate(features):
            feature = tokens.transpose(1, 2).reshape(tokens.shape[0], tokens.shape[2], patch_height, patch_width)
            projected = self.projects[index](feature)
            resized = self.resize_layers[index](projected)
            pyramid.append(self.scratch[f'layer{index + 1}_rn'](resized))
        # 解像度の低い特徴に、解像度の高い位置情報を段階的に加える
        coarse = self.scratch['refinenet4'](pyramid[3], size=pyramid[2].shape[-2:])
        middle = self.scratch['refinenet3'](coarse, pyramid[2], size=pyramid[1].shape[-2:])
        fine = self.scratch['refinenet2'](middle, pyramid[1], size=pyramid[0].shape[-2:])
        fused: Tensor = self.scratch['refinenet1'](fine, pyramid[0])
        return self.mask_head.forward(
            fused, (patch_height * PATCH_SIZE, patch_width * PATCH_SIZE)
        ), self.classifier_head(fused)


class ResidualConvUnit(nn.Module):
    """DPT の融合層で使う2層の残差畳み込み。"""

    def __init__(self) -> None:
        """学習時の畳み込みとバッチ正規化を初期化する。"""

        super().__init__()
        self.conv1 = nn.Conv2d(256, 256, 3, padding=1)
        self.bn1 = nn.BatchNorm2d(256)
        self.conv2 = nn.Conv2d(256, 256, 3, padding=1)
        self.bn2 = nn.BatchNorm2d(256)

    def forward(self, features: Tensor) -> Tensor:
        """
        畳み込みで得た差分を入力へ加える。

        Args:
            features (Tensor): 入力の特徴マップ

        Returns:
            Tensor: 残差を加算した特徴マップ
        """

        residual = self.bn1(self.conv1(functional.relu(features)))
        residual = self.bn2(self.conv2(functional.relu(residual)))
        return features + residual


class FeatureFusionBlock(nn.Module):
    """隣の段の特徴を合成し、次に融合する段の解像度へ拡大する。"""

    def __init__(self) -> None:
        """重みのキーに合わせて残差ブロックと出力層を作る。"""

        super().__init__()
        # 属性名は公開チェックポイントの state_dict のキー (DPT の原実装に由来する `resConfUnit1` などの綴り) と一致させ、重みを変換せずに読み込む
        self.resConfUnit1 = ResidualConvUnit()
        self.resConfUnit2 = ResidualConvUnit()
        self.out_conv = nn.Conv2d(256, 256, 1)

    def forward(self, features: Tensor, skip: Tensor | None = None, *, size: tuple[int, ...] | None = None) -> Tensor:
        """
        隣の段の特徴を加算して補間する。

        Args:
            features (Tensor): ここまで融合した特徴マップ
            skip (Tensor | None): この段で加える特徴マップ
            size (tuple[int, ...] | None): 出力の高さと幅 (省略時は縦横2倍)

        Returns:
            Tensor: 融合して拡大した特徴マップ
        """

        # 最も粗い段のみ、融合する前の特徴から処理を始める
        if skip is not None:
            features = features + self.resConfUnit1.forward(skip)
        features = self.resConfUnit2.forward(features)
        features = functional.interpolate(
            features,
            size=size,
            scale_factor=2 if size is None else None,
            mode='bilinear',
            align_corners=False,
        )
        return self.out_conv(features)


class MultiMaskHead(nn.Module):
    """共有の特徴マップから、異なる3つのマスク候補を生成する。"""

    def __init__(self) -> None:
        """候補に共通する畳み込みと各候補の出力層を作る。"""

        super().__init__()
        self.output_conv1 = nn.Conv2d(256, 128, 3, padding=1)
        self.upsample_2x = nn.Sequential(
            nn.ConvTranspose2d(128, 64, 4, stride=2, padding=1),
            nn.ReLU(inplace=True),
            nn.Conv2d(64, 64, 3, padding=1),
            nn.ReLU(inplace=True),
        )
        self.mask_heads = nn.ModuleList(
            nn.Sequential(nn.Conv2d(64, 32, 3, padding=1), nn.ReLU(inplace=True), nn.Conv2d(32, 1, 1)) for _ in range(3)
        )

    def forward(self, features: Tensor, size: tuple[int, int]) -> Tensor:
        """
        特徴マップを推論解像度に拡大し、マスクのロジットを算出する。

        Args:
            features (Tensor): 融合後の特徴マップ
            size (tuple[int, int]): 推論時の高さと幅

        Returns:
            Tensor: 候補3枚のロジット
        """

        features = self.upsample_2x(self.output_conv1(features))
        features = functional.interpolate(features, size=size, mode='bilinear', align_corners=False)
        return torch.cat([head(features) for head in self.mask_heads], dim=1)


class BEN3Predictor:
    """Hugging Face の safetensors を CUDA へロードし、元解像度のマスクを生成する。"""

    def __init__(self) -> None:
        """FP16 の重みを取得し、すべてのテンソルがモデル定義に対応することを確認する。"""

        self.network = BEN3Network()
        checkpoint = hf_hub_download(
            repo_id='StudioYebisu-ship-it/BEN3-safetensors-ComfyUI',
            filename='ben3_fp16.safetensors',
            revision='daa332318560b94800483f8670cbaf0c5dd1c4e9',
        )
        state_dict = load_file(checkpoint)
        # Transformers 5.x は DINOv3 のエンコーダー層を model.layer 以下へ格納する
        # Transformers 4.x 向けの重みを、現在のモデル定義が持つキーに合わせる
        if 'encoder.model.layer.0.norm1.weight' in self.network.state_dict():
            for key in tuple(state_dict):
                if key.startswith('encoder.layer.'):
                    state_dict[key.replace('encoder.layer.', 'encoder.model.layer.', 1)] = state_dict.pop(key)
        self.network.load_state_dict(state_dict, strict=True)
        self.network.to(device='cuda', dtype=torch.float16).eval()
        self.mean = torch.tensor([0.485, 0.456, 0.406], device='cuda').view(1, 3, 1, 1)
        self.standard_deviation = torch.tensor([0.229, 0.224, 0.225], device='cuda').view(1, 3, 1, 1)

    @torch.inference_mode()
    def predict_mask(self, image: Image.Image) -> Image.Image:
        """
        最も確信度が高い候補を入力画像と同じ解像度のアルファへ変換する。

        Args:
            image (Image.Image): 入力画像

        Returns:
            Image.Image: L モードのアルファマスク
        """

        # 公式実装と同じ Lanczos 補間と ImageNet の正規化で推論入力へ変換する
        rgb = cv2.resize(np.asarray(image.convert('RGB')), (IMAGE_SIZE, IMAGE_SIZE), interpolation=cv2.INTER_LANCZOS4)
        tensor = torch.from_numpy(rgb).permute(2, 0, 1).unsqueeze(0).to(device='cuda', dtype=torch.float32) / 255
        normalized = (tensor - self.mean) / self.standard_deviation
        with torch.autocast(device_type='cuda', dtype=torch.float16):
            logits, scores = self.network.forward(normalized)
        best_mask = logits[:, scores.argmax(dim=1)].float().sigmoid()
        mask = functional.interpolate(best_mask, size=(image.height, image.width), mode='bilinear', align_corners=False)
        alpha = Image.fromarray(mask[0, 0].mul(255).round().byte().cpu().numpy())
        # 透過画像を再処理するときも、元から透明な領域は透明のまま返す
        if image.has_transparency_data:
            alpha = ImageChops.multiply(alpha, image.convert('RGBA').getchannel('A'))
        return alpha
