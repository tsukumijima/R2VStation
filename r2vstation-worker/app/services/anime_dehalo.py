"""アニメ調の画像と動画フレームに適用する撮影馴染み補正。"""

from dataclasses import dataclass, fields

import cv2
import numpy as np
from numpy.typing import NDArray

from app.schemas import AnimeDehaloOptions, AnimeDehaloPreset


@dataclass(frozen=True)
class AnimeDehaloSettings:
    """
    プリセットと上書きから確定した撮影馴染み補正の設定。
    """

    dehalo_strength: float
    edge_softness: float
    gamma: float
    saturation: float
    line_warmth: float

    @property
    def is_identity(self) -> bool:
        """
        画素を一切補正しない指定かを判定する。

        Returns:
            bool: すべての補正が無効なら True
        """

        return (
            self.dehalo_strength == 0
            and self.edge_softness == 0
            and self.gamma == 1
            and self.saturation == 1
            and self.line_warmth == 0
        )


ANIME_DEHALO_PRESETS: dict[AnimeDehaloPreset, AnimeDehaloSettings] = {
    'day': AnimeDehaloSettings(dehalo_strength=0.90, edge_softness=0.16, gamma=0.88, saturation=1.10, line_warmth=0.0),
    'night': AnimeDehaloSettings(
        dehalo_strength=0.85, edge_softness=0.14, gamma=0.96, saturation=1.06, line_warmth=0.0
    ),
    'reference': AnimeDehaloSettings(
        dehalo_strength=0.95, edge_softness=0.18, gamma=0.85, saturation=1.14, line_warmth=0.0
    ),
}

LUMA_WEIGHTS = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def ResolveAnimeDehaloSettings(options: AnimeDehaloOptions) -> AnimeDehaloSettings:
    """
    プリセットに明示された補正値を重ねる。

    Args:
        options (AnimeDehaloOptions): 検証済みの処理設定

    Returns:
        AnimeDehaloSettings: 各補正の適用値
    """

    preset = ANIME_DEHALO_PRESETS[options.preset]
    overrides = options.model_dump(include={field.name for field in fields(preset)}, exclude_none=True)
    return AnimeDehaloSettings(**(vars(preset) | overrides))


def ApplyAnimeDehalo[Pixel: np.uint8 | np.uint16](
    rgb: NDArray[Pixel],
    settings: AnimeDehaloSettings,
    mask_alpha: NDArray[np.float32] | None = None,
) -> NDArray[Pixel]:
    """
    白ハロー、主線の色、ガンマ、彩度を順に補正する。

    Args:
        rgb (NDArray[Pixel]): 8または16ビットの RGB 画像
        settings (AnimeDehaloSettings): 各補正の適用値
        mask_alpha (NDArray[np.float32] | None): 画素ごとの適用量 (0〜1)。None は画面全体

    Returns:
        NDArray[Pixel]: 入力と同じ解像度・ビット深度の RGB 画像
    """

    # 補正なしの指定では正規化と量子化も省き、入力の全画素をそのまま返す
    if settings.is_identity is True:
        return rgb

    # 空間フィルターのしきい値は8ビットの輝度差を基準にし、入力のビット深度によらず 0〜255 で計算する
    max_value = np.iinfo(rgb.dtype).max
    corrected = rgb.astype(np.float32) * (255.0 / max_value)
    if settings.dehalo_strength > 0 or settings.edge_softness > 0 or settings.line_warmth > 0:
        luma = corrected @ LUMA_WEIGHTS
        local_median = cv2.medianBlur(luma, 5)
        square = cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5))

        # 暗い主線芯と明暗差の大きなエッジから、補正候補となる周囲の帯を求める
        line_core = np.clip((cv2.dilate(luma, square) - luma - 14.0) / 28.0, 0.0, 1.0)
        horizontal = cv2.Sobel(luma, cv2.CV_32F, 1, 0, ksize=1, scale=0.5)
        vertical = cv2.Sobel(luma, cv2.CV_32F, 0, 1, ksize=1, scale=0.5)
        gradient = cv2.magnitude(horizontal, vertical)

        # 小さく強いハイライトと、瞳や髪の描き込みのようにエッジが密集する領域の補正量を抑える
        highlight = np.clip((luma - local_median - 22.0) / 25.0, 0.0, 1.0)
        edge_density = cv2.GaussianBlur(np.minimum(gradient / 30.0, 1.0), (0, 0), 5.5)
        dense_protection = np.clip((edge_density - 0.36) / 0.22, 0.0, 1.0)
        allow = 1.0 - np.maximum(highlight, dense_protection)

        # 周囲の中央値を超える明部だけを対象とし、段差の直後にある正常な塗りや主線芯を保つ
        if settings.dehalo_strength > 0 or settings.edge_softness > 0:
            strong_edge = np.clip((gradient - 12.0) / 24.0, 0.0, 1.0)
            outer = cv2.dilate(np.maximum(line_core, 0.75 * strong_edge), square)
            outer = cv2.GaussianBlur(outer, (0, 0), 0.7) * (1.0 - line_core) * allow
            reference = 0.55 * local_median + 0.45 * cv2.GaussianBlur(luma, (0, 0), 1.15)
            overshoot = np.maximum(luma - reference, 0.0)
            rim_guard = 1.0 - np.clip((overshoot - 26.0) / 18.0, 0.0, 1.0)
            weight = outer * rim_guard * np.clip((luma - local_median) / 4.0, 0.0, 1.0)
            luma_delta = -settings.dehalo_strength * weight * overshoot

            # 外側の明るい肩だけを滑らかにし、暗い側の画素は維持する
            if settings.edge_softness > 0:
                dehaloed = luma + luma_delta
                shoulder = cv2.GaussianBlur(dehaloed, (0, 0), 0.65)
                shoulder = np.maximum(shoulder, np.minimum(reference, luma))
                luma_delta += settings.edge_softness * weight * np.minimum(shoulder - dehaloed, 0.0)
            corrected += luma_delta[..., None]

        # 幅のある暗い塗りを除き、周囲に明るい塗りがある細い主線芯だけを茶灰色へ寄せる
        if settings.line_warmth > 0:
            bright_neighbor = np.clip((cv2.dilate(luma, square) - 95.0) / 45.0, 0.0, 1.0)
            thin_core = np.clip((local_median - luma - 18.0) / 30.0, 0.0, 1.0)
            core_density = cv2.GaussianBlur(line_core, (0, 0), 5.0)
            eye_protection = np.clip((core_density - 0.24) / 0.16, 0.0, 1.0)
            core_weight = thin_core * bright_neighbor * np.minimum(allow, 1.0 - eye_protection)

            # 暗い芯を除いた周囲の色を参照し、明るい場所には控えめな暖色を足す
            fill_weight = np.maximum(1.0 - 1.4 * line_core, 0.0) + 1e-4
            fill_rgb = cv2.GaussianBlur(corrected * fill_weight[..., None], (0, 0), 2.8)
            fill_rgb /= cv2.GaussianBlur(fill_weight, (0, 0), 2.8)[..., None]
            daylight = np.clip((fill_rgb @ LUMA_WEIGHTS - 110.0) / 60.0, 0.0, 1.0)
            warm_bias = np.array([6.5, 1.5, -3.5], dtype=np.float32)
            shift = settings.line_warmth * (fill_rgb - corrected + daylight[..., None] * warm_bias)

            # 主線の濃さを保つため、色は地色に近づけながら輝度の持ち上がりを最大18階調に抑える
            lift = shift @ LUMA_WEIGHTS
            shift += (np.clip(lift, -4.0, 18.0) - lift)[..., None]
            corrected += core_weight[..., None] * shift

    # 逆ガンマと彩度は量子化を挟まず、正規化した RGB に順番に掛ける
    corrected /= 255.0
    np.clip(corrected, 0.0, 1.0, out=corrected)
    if settings.gamma != 1.0:
        np.power(corrected, settings.gamma, out=corrected)
    if settings.saturation != 1.0:
        luma = corrected @ LUMA_WEIGHTS
        corrected = luma[..., None] + settings.saturation * (corrected - luma[..., None])
        np.clip(corrected, 0.0, 1.0, out=corrected)

    # マスクの半透明値で元の色と連続的に混ぜ、適用量0の画素は入力値を直接引き継ぐ
    corrected *= max_value
    if mask_alpha is not None:
        corrected = rgb + mask_alpha[..., None] * (corrected - rgb)
    result = np.rint(corrected).astype(rgb.dtype)
    if mask_alpha is not None:
        result[mask_alpha == 0] = rgb[mask_alpha == 0]
    return result
