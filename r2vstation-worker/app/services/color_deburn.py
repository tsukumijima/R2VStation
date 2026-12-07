"""
生成画像の平坦な塗りに現れる色ムラと縞模様を、主線・瞳・ハイライトを保ったまま均一にする。

GPT-Image で描いたセル塗りの平坦面には、数 px の細かな色の揺れと、30〜90px 周期の横縞が乗る。
輝度と色差を別々の許容幅で比べる YCbCr のバイラテラルフィルタを、中域 (短周期のムラ) と広域 (長周期の縞) の2段で掛け、色の近い画素だけで平均して塗り分けの境界を越えずに均す。
主線・色境界 (輝度か色差が急に変わる位置)・線が密集した細部 (瞳・まつ毛・髪飾り・衣装の柄)・急な階調・頬の赤みは補正の重みを下げて元の画素を残し、主線や色境界を挟んだ隣の塗りの色は平均に含めない。
アルファチャンネルは変更せず、ほぼ不透明な画素だけを補正するため、背景を除去した画像では輪郭の半透明画素に影響しない。
"""

import math
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

import cv2
import numpy as np
from numpy.typing import NDArray
from scipy import ndimage


ColorDeburnPresetName = Literal['standard', 'gentle']


@dataclass(frozen=True, slots=True)
class ColorDeburnPreset:
    """
    YCbCr のバイラテラルフィルタの許容幅・反復回数・混合率の組。
    半径は検証に使った短辺 941px の画像での値で、入力の短辺に比例して拡縮する。
    """

    # 近傍を平均に含める輝度の差の標準偏差 (8ビット階調)
    luma_sigma: float
    # 近傍を平均に含める色差 (Cb と Cr) の差の標準偏差 (8ビット階調)
    chroma_sigma: float
    # 短周期のムラを均す中域パスの反復回数
    medium_passes: int
    # 30〜90px 周期の縞を均す広域パスの探索半径 (0 で広域パスを省く)
    broad_radius: int
    # 平滑化した輝度を混ぜる割合 (1 に近いほど陰影の揺れまで平らにする)
    luma_blend: float
    # 平滑化した色差を混ぜる割合
    chroma_blend: float


# standard は GPT-Image の着せ替え画像2枚で、平坦部の色差の標準偏差を 1.01→0.41 と 0.97→0.42 へ、横縞の指標を 0.35→0.11 と 0.33→0.13 へ下げた値
## gentle は輝度の混合を半分以下に抑え、環境光の勾配や陰影を残したまま色差の揺れを主に均す
PRESETS: dict[ColorDeburnPresetName, ColorDeburnPreset] = {
    'standard': ColorDeburnPreset(
        luma_sigma=5.4,
        chroma_sigma=8.5,
        medium_passes=2,
        broad_radius=76,
        luma_blend=0.97,
        chroma_blend=1.0,
    ),
    'gentle': ColorDeburnPreset(
        luma_sigma=3.2,
        chroma_sigma=7.5,
        medium_passes=1,
        broad_radius=56,
        luma_blend=0.45,
        chroma_blend=0.95,
    ),
}
# 平滑化の半径と、線・細部を検出するカーネルの大きさを決めた検証画像の短辺
REFERENCE_SHORT_SIDE = 941
# 中域パスの探索半径と標本の間隔
MEDIUM_RADIUS = 24
MEDIUM_STRIDE = 3
# 広域パスの標本の間隔
BROAD_STRIDE = 8
# 量子化の段差だけを馴染ませる三角分布のディザの振幅 (8ビット階調) と乱数の種
DITHER_AMPLITUDE = 0.14
DITHER_SEED = 1217
# 補正の対象にするほぼ不透明な画素のアルファの下限 (この値を超える画素を補正する)
OPAQUE_ALPHA = 240


def DeburnColors(
    rgba: NDArray[np.uint8],
    *,
    preset: ColorDeburnPresetName = 'standard',
    strength: float = 1.0,
    on_progress: Callable[[float], None] | None = None,
) -> NDArray[np.uint8]:
    """
    ストレート RGBA の不透明な塗りから、生成画像に特有の色ムラと縞模様を取り除く。
    アルファと、アルファが 240 以下の画素・補正の重みが0の画素の RGB は入力とビット単位で一致する。

    Args:
        rgba (NDArray[np.uint8]): H×W×4 の8ビットのストレート RGBA
        preset (ColorDeburnPresetName): 許容幅と混合率の組 (standard は GPT-Image 向けの検証済みの値)
        strength (float): 混合率に掛ける 0〜1 の適用量 (0 で入力と同じ画像を返す)
        on_progress (Callable[[float], None] | None): 平滑化の走査の区切りごとに 0〜1 の進み具合を受け取る関数 (例外を送出すると処理を中断する)

    Returns:
        NDArray[np.uint8]: 入力と同じ解像度の H×W×4 のストレート RGBA
    """

    if rgba.ndim != 3 or rgba.shape[2] != 4 or not rgba.size or rgba.dtype != np.uint8:
        raise ValueError('Expected a non-empty uint8 RGBA image.')

    def Smoothstep(value: NDArray[np.floating]) -> NDArray[np.float32]:
        """
        0〜1 に収めた値をエルミートの3次式で滑らかにつなぐ。

        Args:
            value (NDArray[np.floating]): 正規化した値

        Returns:
            NDArray[np.float32]: 0〜1 の重み
        """

        clamped = np.clip(value, 0, 1)
        return (clamped * clamped * (3 - 2 * clamped)).astype(np.float32, copy=False)

    def OddSize(radius: float) -> int:
        """
        基準解像度での半径を入力の解像度へ拡縮し、カーネルの奇数の一辺にする。

        Args:
            radius (float): 基準解像度での半径

        Returns:
            int: 3以上の奇数のカーネルの一辺
        """

        return 2 * max(1, round(radius * scale)) + 1

    def ToYCbCr(rgb: NDArray[np.float32]) -> list[NDArray[np.float32]]:
        """
        RGB を JPEG と同じ係数の YCbCr へ変換する。

        Args:
            rgb (NDArray[np.float32]): H×W×3 の RGB (0〜255)

        Returns:
            list[NDArray[np.float32]]: Y・Cb・Cr (0〜255)
        """

        red, green, blue = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
        return [
            (0.299 * red + 0.587 * green + 0.114 * blue).astype(np.float32, copy=False),
            (-0.168736 * red - 0.331264 * green + 0.5 * blue + 128).astype(np.float32, copy=False),
            (0.5 * red - 0.418688 * green - 0.081312 * blue + 128).astype(np.float32, copy=False),
        ]

    def LocalRange(channels: list[NDArray[np.float32]]) -> NDArray[np.float32]:
        """
        3×3 の近傍の輝度と色差の幅から、色境界と鋭いハイライトの縁を補正から外す重みを求める。
        輝度がほぼ同じで色味だけが違う塗り (肌と金髪、色違いの衣装の布など) の境界も、色差の幅で色境界として捉える。

        Args:
            channels (list[NDArray[np.float32]]): Y・Cb・Cr

        Returns:
            NDArray[np.float32]: 1 で補正しない色境界の重み
        """

        kernel = np.ones((3, 3), dtype=np.uint8)
        widths = [
            cv2.dilate(channel, kernel, borderType=cv2.BORDER_REPLICATE)
            - cv2.erode(channel, kernel, borderType=cv2.BORDER_REPLICATE)
            for channel in channels
        ]
        luma_edge = np.clip((widths[0] - 7.5) / 9.5, 0, 1)
        # 平坦な塗りの色の揺れでは Cb と Cr の幅の合成が 3.5 前後に収まり、隣の塗りとの色境界では 10 を超えるため、5〜10 の間で重みを上げる
        chroma_edge = np.clip((np.hypot(widths[1], widths[2]) - 5) / 5, 0, 1)
        return np.maximum(luma_edge, chroma_edge).astype(np.float32, copy=False)

    def ChromaContinuity(channels: list[NDArray[np.float32]]) -> NDArray[np.float32]:
        """
        色差の勾配の向きが線状にそろって続く境界を、3×3 の近傍の幅では拾えない弱い色差の境界まで含めて求める。
        `(180, 150, 120)` と `(172, 153, 127)` のように輝度が同じで色差の差が 7 程度しかない塗りの境界は、3×3 の幅が平坦な塗りの揺れと重なるため、境界の向きの連続性で区別する。
        Cb と Cr の勾配から作る構造テンソルの固有値の平方根の差は、向きのそろった勾配だけを残し、向きがばらばらな画素ごとの揺れを打ち消す。
        さらに細かいぼかしと粗いぼかしでの値の差をとり、ぼかしの幅で勾配が変わらない数十 px 周期の緩やかな縞を除いて、鋭い段差だけを残す。

        Args:
            channels (list[NDArray[np.float32]]): Y・Cb・Cr

        Returns:
            NDArray[np.float32]: 1 で補正しない、線状に続く色境界の重み
        """

        # 基準解像度より小さい画像でもぼかしの幅を1画素より細くすると、段差の勾配が画素の格子で頭打ちになって値が下がるため、基準解像度の幅を下限にする
        tensor_scale = max(1.0, scale)
        strengths: list[NDArray[np.float32]] = []
        orientations: list[tuple[NDArray[np.float32], NDArray[np.float32], NDArray[np.float32]]] = []
        for sigma in (0.7, 2.5):
            # 勾配の外積の xx・yy・xy 成分を Cb と Cr で合計する
            products = [np.zeros(channels[0].shape, dtype=np.float32) for _ in range(3)]
            for channel in channels[1:]:
                blurred = cv2.GaussianBlur(channel, (0, 0), sigma * tensor_scale, borderType=cv2.BORDER_REPLICATE)
                gradient_x = np.asarray(cv2.Sobel(blurred, cv2.CV_32F, 1, 0, ksize=3, scale=0.125), dtype=np.float32)
                gradient_y = np.asarray(cv2.Sobel(blurred, cv2.CV_32F, 0, 1, ksize=3, scale=0.125), dtype=np.float32)
                products[0] += gradient_x * gradient_x
                products[1] += gradient_y * gradient_y
                products[2] += gradient_x * gradient_y
            # 勾配の外積を境界に沿う範囲で平均し、境界の向きがそろっているほど大きい固有値と小さい固有値の差が開く
            tensor_xx, tensor_yy, tensor_xy = (
                np.asarray(
                    cv2.GaussianBlur(product, (0, 0), 1.5 * tensor_scale, borderType=cv2.BORDER_REPLICATE),
                    dtype=np.float32,
                )
                for product in products
            )
            spread = np.sqrt(np.square(tensor_xx - tensor_yy) + 4 * np.square(tensor_xy))
            larger = 0.5 * (tensor_xx + tensor_yy + spread)
            smaller = np.maximum(0.5 * (tensor_xx + tensor_yy - spread), 0)
            strengths.append(np.sqrt(larger) - np.sqrt(smaller))
            orientations.append((tensor_xx - tensor_yy, 2 * tensor_xy, spread))
        # 段差の勾配はぼかしの幅に反比例して小さくなるため、拡大率を掛けて解像度によらない値にする
        ## 試験画像では、平坦な塗りの揺れは 0.08 以下、振幅 6 階調で周期 30px の強い縞は 0.15 以下、色差 7 の段差は 0.78 以上になるため、0.3〜0.6 の間で重みを上げる
        sharpness = (strengths[0] - strengths[1]) * tensor_scale
        # 構造テンソルの値は境界から数 px 離れても残り、強い色境界ほど保護の帯が広がって脇の縞を均せなくなる
        ## 3×3 の近傍の色差の幅が平坦な塗りの揺れ (3.5 前後) を超える画素に限り、保護を境界に接する画素へ収める
        kernel = np.ones((3, 3), dtype=np.uint8)
        widths = [
            cv2.dilate(channel, kernel, borderType=cv2.BORDER_REPLICATE)
            - cv2.erode(channel, kernel, borderType=cv2.BORDER_REPLICATE)
            for channel in channels[1:]
        ]
        chroma_width = np.hypot(widths[0], widths[1])
        is_on_boundary = np.clip((chroma_width - 3.5) / 2, 0, 1)
        step = np.clip((sharpness - 0.3) / 0.3, 0, 1).astype(np.float32, copy=False)

        # 近い間隔で平行に繰り返す弱い段差は、生成画像の段差状の縞として保護を外す
        ## 単独の塗り分けの境界は法線方向に平行な段差を持たず、2本の境界で挟んだ細い帯の境界も片側に1本しか持たない
        ## 段差状の縞の段差は、両側に平行な段差を持つか、縞の端でも片側に等間隔で2本以上の平行な段差が続く
        ## 段差の向きは構造テンソルの倍角 (cos 2θ・sin 2θ) で表し、隣の段差との向きの一致を勾配の符号によらず内積で測る
        difference, product, spread = orientations[0]
        safe_spread = np.maximum(spread, 1e-6)
        double_cos = difference / safe_spread
        double_sin = product / safe_spread
        # 主線や強い色境界は塗りの輪郭であり縞ではないため、縞の段差として数えない
        ## 構造テンソルの値は境界から数 px 外まで残るため、強い境界を膨張させた範囲を除く
        luma_width = cv2.dilate(channels[0], kernel, borderType=cv2.BORDER_REPLICATE) - cv2.erode(
            channels[0], kernel, borderType=cv2.BORDER_REPLICATE
        )
        strong_edge = np.maximum(np.clip((luma_width - 7.5) / 9.5, 0, 1), np.clip((chroma_width - 10) / 5, 0, 1))
        strong_size = 2 * round(4 * tensor_scale) + 1
        strong_edge = cv2.dilate(strong_edge, np.ones((strong_size, strong_size), dtype=np.uint8))
        weak_step = step * (1 - strong_edge)
        field_cos = (weak_step * double_cos).astype(np.float32, copy=False)
        field_sin = (weak_step * double_sin).astype(np.float32, copy=False)
        periodic = np.zeros(step.shape, dtype=np.float32)
        # 保護の重みが0でない境界の画素だけで、法線方向の平行な段差を調べる
        rows, columns = np.nonzero((step > 0) & (is_on_boundary > 0))
        if rows.size > 0:
            angle = 0.5 * np.arctan2(product[rows, columns], difference[rows, columns])
            normal_x, normal_y = np.cos(angle), np.sin(angle)
            center_cos, center_sin = double_cos[rows, columns], double_sin[rows, columns]
            # 30〜90px 周期の縞の段差の間隔 (半周期) を含む 8〜48px と、その2倍の 96px までを、段差の帯の幅より狭い 2px おきに調べる
            distances = np.arange(8, 97, 2) * tensor_scale
            parallel: dict[int, list[NDArray[np.float32]]] = {}
            for direction in (1, -1):
                parallel[direction] = []
                for distance in distances:
                    coordinates = [rows + direction * distance * normal_y, columns + direction * distance * normal_x]
                    neighbor_cos = ndimage.map_coordinates(field_cos, coordinates, order=1, mode='constant', cval=0)
                    neighbor_sin = ndimage.map_coordinates(field_sin, coordinates, order=1, mode='constant', cval=0)
                    parallel[direction].append(
                        (neighbor_cos * center_cos + neighbor_sin * center_sin).astype(np.float32)
                    )
            # 段差の間隔は 48px までとし、その先の値は縞の端で2本目の段差を探すときだけ使う
            nearest_count = int(np.searchsorted(distances, 48 * tensor_scale, side='right'))
            nearest = {direction: np.max(values[:nearest_count], axis=0) for direction, values in parallel.items()}
            score = np.minimum(nearest[1], nearest[-1])
            for values in parallel.values():
                for index in range(nearest_count):
                    # 距離 d の段差に続き、距離 2d の前後 2px にも平行な段差があれば、片側に等間隔で並ぶ縞の端とみなす
                    ## 添字 i の距離は 8+2i なので、その2倍の 16+4i は添字 4+2i にあたる
                    double_index = 2 * index + 4
                    following = np.max(values[max(0, double_index - 1) : double_index + 2], axis=0)
                    np.maximum(score, np.minimum(values[index], following), out=score)
            # 平行な段差の強さが 0.3〜0.7 の間で保護を外していく
            periodic[rows, columns] = np.clip((score - 0.3) / 0.4, 0, 1)
        return (step * (1 - periodic) * is_on_boundary).astype(np.float32, copy=False)

    def Bilateral(
        channels: list[NDArray[np.float32]],
        sample_weight: NDArray[np.float32],
        barrier: NDArray[np.bool_],
        radius: int,
        stride: int,
        check_spacing: int,
        luma_sigma: float,
        chroma_sigma: float,
        progress_start: float,
        progress_span: float,
    ) -> list[NDArray[np.float32]]:
        """
        標本の間隔を空けた YCbCr のバイラテラルフィルタで、主線や色境界を挟まない色の近い近傍だけの加重平均を求める。

        Args:
            channels (list[NDArray[np.float32]]): Y・Cb・Cr
            sample_weight (NDArray[np.float32]): 近傍として平均に使う重み (補正の対象外と線の画素は小さい)
            barrier (NDArray[np.bool_]): 平均の範囲を区切る主線・色境界・急な階調・補正の対象外の画素
            radius (int): 探索半径
            stride (int): 標本の間隔
            check_spacing (int): 中心から近傍までの線分の上で境界を確かめる間隔 (境界の帯の幅より狭くする)
            luma_sigma (float): 輝度の差の標準偏差
            chroma_sigma (float): 色差の差の標準偏差
            progress_start (float): このパスを始める時点の全体の進み具合
            progress_span (float): このパスが全体の進み具合に占める幅

        Returns:
            list[NDArray[np.float32]]: 平滑化した Y・Cb・Cr (平均に使える近傍がない画素は元の値)
        """

        height, width = sample_weight.shape
        # 画像の外は鏡像で埋め、近傍の重みは0にして画像の外の色を平均に含めない
        padded = [
            cv2.copyMakeBorder(channel, radius, radius, radius, radius, cv2.BORDER_REFLECT_101) for channel in channels
        ]
        padded_weight = cv2.copyMakeBorder(sample_weight, radius, radius, radius, radius, cv2.BORDER_CONSTANT, value=0)
        padded_passable = np.pad(~barrier, radius, constant_values=False)
        spatial_factor = 1 / (2 * max(1.0, radius * 0.75) ** 2)
        luma_factor = 1 / (2 * luma_sigma * luma_sigma)
        chroma_factor = 1 / (2 * chroma_sigma * chroma_sigma)
        sums = [np.zeros((height, width), dtype=np.float32) for _ in channels]
        weight_sum = np.zeros((height, width), dtype=np.float32)
        row_offsets = range(-radius, radius + 1, stride)

        for row_index, row_offset in enumerate(row_offsets):
            # 1080p の画像では1パスに数秒かかるため、近傍の1行を走査するごとに進み具合を通知し、取り消しを受け付ける
            if on_progress is not None:
                on_progress(progress_start + progress_span * row_index / len(row_offsets))
            for column_offset in range(-radius, radius + 1, stride):
                rows = slice(radius + row_offset, radius + row_offset + height)
                columns = slice(radius + column_offset, radius + column_offset + width)
                neighbors = [channel[rows, columns] for channel in padded]
                neighbor_weight = padded_weight[rows, columns]

                # 輝度と色差の差を別々の許容幅で正規化し、塗り分けの境界を越える近傍ほど重みを0に近づける
                exponent = neighbors[0] - channels[0]
                np.square(exponent, out=exponent)
                exponent *= -luma_factor
                chroma_difference = np.square(neighbors[1] - channels[1])
                chroma_difference += np.square(neighbors[2] - channels[2])
                chroma_difference *= chroma_factor
                exponent -= chroma_difference

                # 指数が -14 以下の近傍 (重みが 1e-6 未満) と、補正の対象外か保護の重みが最大の近傍は平均に含めない
                is_valid = (exponent > -14) & (neighbor_weight > 0.05)

                # 中心から近傍までの線分の上に境界があれば、主線を飛び越えた隣の塗りの近傍として平均に含めない
                ## 境界の帯より狭い間隔で線分の上の点を調べ、近傍そのものも含めて境界の画素に当たるかを確かめる
                steps = max(1, math.ceil(math.hypot(row_offset, column_offset) / check_spacing))
                for step in range(1, steps + 1):
                    row_step = round(row_offset * step / steps)
                    column_step = round(column_offset * step / steps)
                    is_valid &= padded_passable[
                        radius + row_step : radius + row_step + height,
                        radius + column_step : radius + column_step + width,
                    ]
                np.maximum(exponent, -14, out=exponent)
                weight = np.exp(exponent, out=exponent)
                weight *= neighbor_weight
                weight *= np.float32(np.exp(-(row_offset**2 + column_offset**2) * spatial_factor))
                weight *= is_valid

                for total, neighbor in zip(sums, neighbors, strict=True):
                    total += neighbor * weight
                weight_sum += weight

        has_neighbors = weight_sum > 1e-6
        safe_weight_sum = np.where(has_neighbors, weight_sum, 1)
        return [
            np.where(has_neighbors, total / safe_weight_sum, channel)
            for total, channel in zip(sums, channels, strict=True)
        ]

    settings = PRESETS[preset]
    output = rgba.copy()
    luma_blend = min(1.0, settings.luma_blend * strength)
    chroma_blend = min(1.0, settings.chroma_blend * strength)
    opaque = rgba[:, :, 3] > OPAQUE_ALPHA
    left, top, width, height = cv2.boundingRect(opaque.astype(np.uint8))
    # 適用量が0の指定と、補正できる不透明な画素がない画像は入力をそのまま返す
    if max(luma_blend, chroma_blend) <= 0 or width == 0:
        return output

    # 以降の処理は不透明な画素を囲む矩形だけで実行し、背景を除去した画像の処理時間を抑える
    ## 線と色境界の検出が矩形の端で途切れないよう、検出に使うカーネルより広い余白を付ける
    scale = max(0.5, min(rgba.shape[:2]) / REFERENCE_SHORT_SIDE)
    padding = OddSize(16)
    window = (
        slice(max(0, top - padding), min(rgba.shape[0], top + height + padding)),
        slice(max(0, left - padding), min(rgba.shape[1], left + width + padding)),
    )
    original_rgb = rgba[window][:, :, :3].astype(np.float32)
    region = opaque[window]
    region_weight = region.astype(np.float32)
    window_height, window_width = region.shape
    red, green, blue = original_rgb[:, :, 0], original_rgb[:, :, 1], original_rgb[:, :, 2]
    original_channels = ToYCbCr(original_rgb)
    original_luma = original_channels[0]

    # 暗い主線は閉処理との差 (Black-Hat) で検出し、2〜3px 幅の線まで拾う
    ## 混色防止の遮断壁・近傍除外と、出力差分を戻す際の保護マスクを分離する
    ## 太いボックス膨張を出力保護に使うと主線の外側に元色の帯が残り平坦面との境目が偽境界として浮き出るため、3×3 の最小限の膨張に留める
    blackhat = np.maximum.reduce(
        [
            cv2.morphologyEx(
                original_luma,
                cv2.MORPH_BLACKHAT,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (OddSize(radius), OddSize(radius))),
            )
            for radius in (2, 3)
        ]
    )
    line = Smoothstep((blackhat - 11.5) / 8.2)
    line_dilated = cv2.dilate(line, np.ones((3, 3), dtype=np.uint8), borderType=cv2.BORDER_REPLICATE)
    line_sample_protect = np.clip(line_dilated * 2.2, 0, 1).astype(np.float32, copy=False)
    line_output_core = np.clip(line_dilated, 0, 1).astype(np.float32, copy=False)

    # 瞳・まつ毛・髪飾り・衣装の柄のように線と色境界や多色細部が密集した領域は、内側の淡いグラデーションごと補正を弱める
    ## 主線そのものは line_sample_protect と barrier で保護・遮断されているため、主線だけの密度で幅の狭い単色帯 (前髪や髪先など) まで巻き込まないようにする
    ## ボックス平均では孤立したハイライト周りに四角い保護の境目が出るため、ガウシアン平滑で等方かつ滑らかに遷移させる
    original_range = LocalRange(original_channels)
    non_line_detail = original_range * (1 - line_sample_protect)
    detail_sigma = 6.0 * scale
    non_line_density = np.asarray(
        cv2.GaussianBlur(non_line_detail, (0, 0), detail_sigma, borderType=cv2.BORDER_REPLICATE),
        dtype=np.float32,
    )
    non_line_edge_protect = Smoothstep((non_line_density - 0.08) / 0.14)

    # 非主線画素の局所的な色差標準偏差を求め、主線で細かく区切られた多色細部 (瞳・髪飾り・柄など) も保護する
    all_detail_density = np.asarray(
        cv2.GaussianBlur(np.maximum(line, original_range), (0, 0), detail_sigma, borderType=cv2.BORDER_REPLICATE),
        dtype=np.float32,
    )
    non_line_mask = (region & (line_sample_protect < 0.5)).astype(np.float32)
    mask_mean = np.maximum(
        np.asarray(
            cv2.GaussianBlur(non_line_mask, (0, 0), detail_sigma, borderType=cv2.BORDER_REPLICATE), dtype=np.float32
        ),
        1e-6,
    )
    chroma_variances: list[NDArray[np.float32]] = []
    for channel in original_channels[1:]:
        channel_mean = (
            np.asarray(
                cv2.GaussianBlur(channel * non_line_mask, (0, 0), detail_sigma, borderType=cv2.BORDER_REPLICATE),
                dtype=np.float32,
            )
            / mask_mean
        )
        channel_mean_sq = (
            np.asarray(
                cv2.GaussianBlur(
                    channel * channel * non_line_mask, (0, 0), detail_sigma, borderType=cv2.BORDER_REPLICATE
                ),
                dtype=np.float32,
            )
            / mask_mean
        )
        chroma_variances.append(np.maximum(channel_mean_sq - channel_mean * channel_mean, 0).astype(np.float32))
    chroma_std = np.sqrt(chroma_variances[0] + chroma_variances[1])
    multicolor_protect = Smoothstep((all_detail_density - 0.16) / 0.16) * Smoothstep((chroma_std - 6.0) / 5.0)
    detail_protect = np.maximum(non_line_edge_protect, multicolor_protect)

    # 内側に線のない瞳の階調や頬の赤みの縁のように、1px あたり1階調を超えて明るさが変わる意図した階調を保護する
    ## 通常のガウシアンぼかしでは主線やハイライトの強い段差が数 px 外側の平坦面へ滲み出して偽境界を作るため、バイラテラル平滑でエッジを跨がずに平坦面のノイズだけを抑える
    smoothed_luma = cv2.bilateralFilter(original_luma, OddSize(3), 12.0, 1.5 * scale)
    gradient = np.hypot(
        cv2.Sobel(smoothed_luma, cv2.CV_32F, 1, 0, ksize=3, scale=0.125),
        cv2.Sobel(smoothed_luma, cv2.CV_32F, 0, 1, ksize=3, scale=0.125),
    )
    gradient_protect = Smoothstep((gradient - 0.8) / 0.8)

    # 頬の赤みのような意図したグラデーションが周りの肌の色へ均されないよう、周囲より赤みの強い明るい肌を保護する
    ## 4分の1に縮小した赤みの中央値を周囲の基準にし、広い範囲の中央値を短時間で求める
    red_excess = red - green
    small_size = (max(1, window_width // 4), max(1, window_height // 4))
    small_median = ndimage.median_filter(cv2.resize(red_excess, small_size, interpolation=cv2.INTER_AREA), size=9)
    local_median = cv2.resize(small_median, (window_width, window_height), interpolation=cv2.INTER_LINEAR)
    is_light_skin = (original_luma > 135) & (red > blue + 12) & region
    cheek_protect = np.clip((red_excess - local_median - 4) / 8, 0, 1) * is_light_skin

    # 3×3 の近傍の幅では平坦な塗りの揺れと区別できない弱い色差の境界も、線状に続いていれば色境界として保護する
    chroma_continuity = ChromaContinuity(original_channels)

    # 主線・色境界・急な階調を、平均に使う近傍の範囲を区切る境界にする
    ## 標本の間隔を空けた探索は幅 2px の主線を飛び越えるため、明るさが同じで色味だけが近い隣の塗り (肌と金髪など) の色を拾ってにじませる
    ## 画像全体で連結した領域に分けると、離れた場所にある主線の切れ目1つで隣の塗りと同じ領域になるため、近傍ごとに間の線分を調べる
    ## 色境界の帯は 2px 程度の幅しかないため、線分の上は原寸で 2px おき、半分に縮小した広域パスでは 1px おきに調べる
    barrier = (
        (line_sample_protect >= 0.5) | (original_range >= 0.5) | (chroma_continuity >= 0.5) | (gradient_protect >= 0.5)
    )
    barrier |= ~region

    # 中域パスで細かな色の揺れと短周期の縞を均し、最後に広域パスで長周期の縞を均す
    medium_pass = (round(MEDIUM_RADIUS * scale), max(1, round(MEDIUM_STRIDE * scale)), settings.luma_sigma, False)
    passes: list[tuple[int, int, float, bool]] = [medium_pass] * settings.medium_passes
    if settings.broad_radius > 0:
        passes.append(
            (round(settings.broad_radius * scale), max(1, round(BROAD_STRIDE * scale)), settings.luma_sigma * 0.9, True)
        )

    current_rgb = original_rgb.copy()
    for index, (radius, stride, luma_sigma, is_broad_pass) in enumerate(passes):
        channels = ToYCbCr(current_rgb)
        # 各パスは全体の進み具合を等分して受け持つ
        progress_start = index / len(passes)
        progress_span = 1 / len(passes)

        # 近傍標本からの除外には主線とそのアンチエイリアス縁を確実に外す sample_protect を使う
        current_range = LocalRange(channels)
        sample_protect = np.maximum.reduce(
            [current_range, chroma_continuity, line_sample_protect, detail_protect, gradient_protect, cheek_protect]
        )
        sample_weight = (region_weight * np.clip(1 - sample_protect * 0.95, 0, 1)).astype(np.float32, copy=False)

        # 出力へ差分を戻す際の保護は、境界の芯を保ったまま外側へ滑らかにガウシアン減衰させ、平坦面との境目に偽の縁取りを作らない
        edge_core_protect = np.maximum.reduce([current_range, chroma_continuity, line_output_core, gradient_protect])
        edge_smooth_protect = np.asarray(
            cv2.GaussianBlur(edge_core_protect, (0, 0), 1.2 * scale, borderType=cv2.BORDER_REPLICATE),
            dtype=np.float32,
        )
        output_protect = np.maximum.reduce([edge_core_protect, edge_smooth_protect, detail_protect, cheek_protect])

        # 広域パスは長周期の縞だけが対象のため、半分に縮小した画像で平滑化して処理時間を約4分の1にする
        ## 縮小した画像では平滑化による変化量だけを原寸へ戻し、元の解像度の細部を保つ
        if is_broad_pass is True and min(window_height, window_width) >= 64:
            half_size = (max(1, window_width // 2), max(1, window_height // 2))
            half_channels = [
                np.asarray(cv2.resize(channel, half_size, interpolation=cv2.INTER_AREA), dtype=np.float32)
                for channel in channels
            ]
            # 縮小した境界は、元の 2×2 の画素に1つでも境界があれば境界として残し、細い主線を途切れさせずに縮小する
            smoothed = Bilateral(
                half_channels,
                np.asarray(cv2.resize(sample_weight, half_size, interpolation=cv2.INTER_AREA), dtype=np.float32),
                np.asarray(cv2.resize(barrier.astype(np.uint8) * 255, half_size, interpolation=cv2.INTER_AREA)) > 0,
                max(2, radius // 2),
                max(1, stride // 2),
                1,
                luma_sigma,
                settings.chroma_sigma,
                progress_start,
                progress_span,
            )
            changes = [
                cv2.resize(smoothed_channel - channel, (window_width, window_height), interpolation=cv2.INTER_LINEAR)
                for smoothed_channel, channel in zip(smoothed, half_channels, strict=True)
            ]
        else:
            smoothed = Bilateral(
                channels,
                sample_weight,
                barrier,
                radius,
                stride,
                2,
                luma_sigma,
                settings.chroma_sigma,
                progress_start,
                progress_span,
            )
            changes = [smoothed_channel - channel for smoothed_channel, channel in zip(smoothed, channels, strict=True)]

        # 平滑化した値との差だけを混合率に応じて RGB へ戻し、変化量が0の画素は元の RGB をそのまま保つ
        luma_change = changes[0] * ((1 - output_protect) * luma_blend * region_weight)
        cb_change = changes[1] * ((1 - output_protect) * chroma_blend * region_weight)
        cr_change = changes[2] * ((1 - output_protect) * chroma_blend * region_weight)
        current_rgb[:, :, 0] += luma_change + 1.402 * cr_change
        current_rgb[:, :, 1] += luma_change - 0.344136 * cb_change - 0.714136 * cr_change
        current_rgb[:, :, 2] += luma_change + 1.772 * cb_change

        # 最後のパスでは、平らにした塗りの量子化の段差だけを小さな三角分布のディザで馴染ませる
        ## 乱数の種を固定し、同じ入力からは常に同じ画像を返す
        if index == len(passes) - 1:
            generator = np.random.default_rng(DITHER_SEED)
            dither = generator.random((window_height, window_width, 3), dtype=np.float32)
            dither -= generator.random((window_height, window_width, 3), dtype=np.float32)
            is_flat = ~barrier & (output_protect < 0.5)
            current_rgb += dither * (DITHER_AMPLITUDE * is_flat[:, :, None])
        np.clip(current_rgb, 0, 255, out=current_rgb)

    output[window][:, :, :3] = np.rint(current_rgb).astype(np.uint8)
    return output
