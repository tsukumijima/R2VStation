"""
色ムラ除去が平坦な塗りの縞を均し、主線・瞳のような細部・アルファ・半透明画素を入力のまま保つことを、合成画像と HTTP のジョブで検証する。
合成画像は、生成画像の色ムラを模した周期 40px の横縞と画素ごとの小さな色の揺れを単色の塗りへ重ねて作る。
"""

import io
import json
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient
from numpy.typing import NDArray
from PIL import Image

from app.app import app
from app.services.color_deburn import DeburnColors


def MakeStripedFill(height: int, width: int, color: tuple[int, int, int]) -> NDArray[np.float32]:
    """
    生成画像の色ムラを模した、横縞と細かな色の揺れが乗った単色の塗りを作る。

    Args:
        height (int): 画像の高さ
        width (int): 画像の幅
        color (tuple[int, int, int]): 塗りの RGB

    Returns:
        NDArray[np.float32]: H×W×3 の RGB (0〜255)
    """

    # 赤と青を逆向きに揺らす周期 40px の横縞と、画素ごとの ±1 階調の揺れを重ねる
    stripe = np.sin(np.arange(height, dtype=np.float32) * 2 * np.pi / 40)[:, None]
    generator = np.random.default_rng(7)
    rgb = np.empty((height, width, 3), dtype=np.float32)
    rgb[:] = color
    rgb[:, :, 0] += 2 * stripe
    rgb[:, :, 2] -= 2 * stripe
    rgb += generator.uniform(-1, 1, size=rgb.shape).astype(np.float32)
    return rgb


def ToRGBA(rgb: NDArray[np.float32], alpha: NDArray[np.uint8] | None = None) -> NDArray[np.uint8]:
    """
    0〜255 の RGB とアルファを8ビットの RGBA にまとめる。

    Args:
        rgb (NDArray[np.float32]): H×W×3 の RGB
        alpha (NDArray[np.uint8] | None): H×W のアルファ (None で全面を不透明にする)

    Returns:
        NDArray[np.uint8]: H×W×4 の RGBA
    """

    rgba = np.full((*rgb.shape[:2], 4), 255, dtype=np.uint8)
    rgba[:, :, :3] = np.clip(np.rint(rgb), 0, 255).astype(np.uint8)
    if alpha is not None:
        rgba[:, :, 3] = alpha
    return rgba


def StripeAmplitude(rgba: NDArray[np.uint8], rows: slice, columns: slice) -> float:
    """
    指定した範囲で、行ごとの赤と青の差の平均が行の間でどれだけ揺れるかを求める。

    Args:
        rgba (NDArray[np.uint8]): H×W×4 の RGBA
        rows (slice): 測る行の範囲
        columns (slice): 測る列の範囲

    Returns:
        float: 行ごとの平均の標準偏差 (横縞が平らになるほど0に近い)
    """

    patch = rgba[rows, columns, :3].astype(np.float32)
    return float((patch[:, :, 0] - patch[:, :, 2]).mean(axis=1).std())


def test_flattens_stripes_without_shifting_or_mixing_neighboring_fills() -> None:
    # 色の違う2つの塗りを並べ、縞だけが消えて塗りの平均色と境界が変わらないことを確かめる
    rgb = np.concatenate(
        [MakeStripedFill(300, 200, (150, 160, 200)), MakeStripedFill(300, 200, (220, 190, 90))],
        axis=1,
    )
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    for columns in (slice(20, 170), slice(230, 380)):
        interior = (slice(20, 280), columns)
        assert StripeAmplitude(result, *interior) < 0.35 * StripeAmplitude(rgba, *interior)
        mean_shift = np.abs(result[interior].astype(np.float32).mean(axis=(0, 1)) - rgba[interior].mean(axis=(0, 1)))
        assert mean_shift.max() < 1
    assert np.array_equal(result[:, 199:201], rgba[:, 199:201])


def test_keeps_fills_on_both_sides_of_a_thin_line_from_bleeding() -> None:
    # 明るさがほぼ同じで色味だけが近い肌と金髪の塗りを、幅 2px の主線で隔てる
    rgb = np.concatenate(
        [MakeStripedFill(300, 200, (227, 186, 180)), MakeStripedFill(300, 200, (220, 196, 160))],
        axis=1,
    )
    rgb[:, 199:201] = (45, 35, 55)
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    # 主線のすぐ脇の塗りが、主線の向こう側の塗りの色へ寄らないことを確かめる
    for columns in (slice(189, 197), slice(203, 211)):
        band = (slice(20, 280), columns)
        mean_shift = np.abs(result[band].astype(np.float32).mean(axis=(0, 1)) - rgba[band].mean(axis=(0, 1)))
        assert mean_shift.max() < 1


def test_keeps_fills_of_equal_brightness_apart_without_a_line() -> None:
    # 輝度がほぼ同じで色味だけが違う2つの塗りを、主線を挟まずに直接隣り合わせる
    rgb = np.concatenate(
        [MakeStripedFill(300, 200, (180, 150, 120)), MakeStripedFill(300, 200, (168, 154, 131))],
        axis=1,
    )
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    # 色境界のすぐ脇の塗りが、境界の向こう側の塗りの色へ寄らないことを確認する
    for columns in (slice(192, 199), slice(201, 208)):
        band = (slice(20, 280), columns)
        mean_shift = np.abs(result[band].astype(np.float32).mean(axis=(0, 1)) - rgba[band].mean(axis=(0, 1)))
        assert mean_shift.max() < 1


def test_keeps_weakly_different_fills_of_equal_brightness_apart_along_a_continuous_boundary() -> None:
    # 色差の差が 7 程度しかない同じ明るさの塗りを、主線を挟まずに直線の境界で隣り合わせる
    ## 3×3 の近傍の色差の幅は平坦な塗りの揺れと重なるため、境界の連続性で守れていないと境界の両脇の色が混ざる
    rgb = np.concatenate(
        [MakeStripedFill(300, 200, (180, 150, 120)), MakeStripedFill(300, 200, (172, 153, 127))],
        axis=1,
    )
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    # 境界に接する左右2列ずつの塗りが、境界の向こう側の塗りの色へ寄らない
    ## 保護がないと境界に接する列が 1 階調以上ずれるが、数列の平均では薄まって見えないため、1列ずつ比べる
    for column in range(198, 202):
        band = (slice(20, 280), column)
        mean_shift = np.abs(result[band].astype(np.float32).mean(axis=0) - rgba[band].mean(axis=0))
        assert mean_shift.max() < 0.5, (column, mean_shift)
    # 境界から離れた塗りの縞は均される
    for columns in (slice(20, 170), slice(230, 380)):
        interior = (slice(20, 280), columns)
        assert StripeAmplitude(result, *interior) < 0.35 * StripeAmplitude(rgba, *interior)


def test_flattens_periodic_stepped_stripes_while_keeping_a_weak_isolated_boundary() -> None:
    # 色差の差が 7 程度しかない同じ明るさの塗りを縦の直線の境界で隣り合わせ、両方の塗りへ周期 60px の段差状の横縞を重ねる
    ## 縞の段差も弱い色差の境界と同じく向きのそろった鋭い段差のため、単独の境界と区別しないと縞が保護されて残る
    rgb = np.concatenate(
        [MakeStripedFill(300, 200, (180, 150, 120)), MakeStripedFill(300, 200, (172, 153, 127))],
        axis=1,
    )
    rows = np.arange(300)
    step = np.where((rows // 30) % 2 == 0, 3, -3).astype(np.float32)[:, None]
    rgb[:, :, 0] += step
    rgb[:, :, 2] -= step
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    # 段差状の縞は、縞の端の段差まで含めて均される
    for columns in (slice(20, 170), slice(230, 380)):
        interior = (slice(20, 280), columns)
        assert StripeAmplitude(result, *interior) < 0.15 * StripeAmplitude(rgba, *interior)

    # 単独の縦の境界を挟んで接する2列の色の差は、入力のまま保たれる
    ## 縞を均すと境界の脇の列は両側とも同じ向きにわずかに動くため、1列ずつの変化ではなく境界をまたぐ色の差で比べる
    ## 境界の保護がないと、隣の塗りの色が混ざって色の差が 2 階調以上縮む
    def BoundaryGap(image: NDArray[np.uint8]) -> NDArray[np.float32]:
        """
        単独の縦の境界を挟んで接する2列の平均色の差を求める。

        Args:
            image (NDArray[np.uint8]): H×W×4 の RGBA

        Returns:
            NDArray[np.float32]: 境界の左の列から右の列を引いた RGB の差
        """

        band = image[20:280, :, :3].astype(np.float32)
        return band[:, 199].mean(axis=0) - band[:, 200].mean(axis=0)

    gap_change = np.abs(BoundaryGap(result) - BoundaryGap(rgba))
    assert gap_change.max() < 1, gap_change


def test_stops_midway_when_progress_callback_raises() -> None:
    # 進捗の通知で例外を送出すると、補正を最後まで続けずに中断する
    rgba = ToRGBA(MakeStripedFill(300, 300, (150, 160, 200)))
    fractions: list[float] = []

    class Cancelled(Exception):
        """進捗の通知から送出する取り消し。"""

    def OnProgress(fraction: float) -> None:
        """
        通知された進み具合を記録し、全体の途中で取り消す。

        Args:
            fraction (float): 色ムラ除去の全体に対する進み具合
        """

        fractions.append(fraction)
        if fraction >= 0.3:
            raise Cancelled()

    with pytest.raises(Cancelled):
        DeburnColors(rgba, on_progress=OnProgress)
    assert 0.3 <= fractions[-1] < 1


def test_keeps_alpha_and_translucent_pixels_bit_identical() -> None:
    # 不透明な円の外側に半透明の縁と、任意の RGB を持つ透明な背景を置く
    rgb = MakeStripedFill(300, 300, (150, 160, 200))
    rows, columns = np.indices((300, 300))
    distance = np.hypot(rows - 150, columns - 150)
    alpha = np.where(distance <= 100, 255, np.where(distance <= 110, 128, 0)).astype(np.uint8)
    rgb[distance > 110] = np.random.default_rng(3).uniform(0, 255, size=(int(np.count_nonzero(distance > 110)), 3))
    rgba = ToRGBA(rgb, alpha)
    result = DeburnColors(rgba)

    assert np.array_equal(result[:, :, 3], alpha)
    assert np.array_equal(result[alpha <= 240], rgba[alpha <= 240])
    assert StripeAmplitude(result, slice(110, 190), slice(110, 190)) < 0.35 * StripeAmplitude(
        rgba, slice(110, 190), slice(110, 190)
    )


def test_keeps_dark_lines_and_eye_like_details_unchanged() -> None:
    # 縞の乗った塗りに、暗い主線と、輪郭・瞳孔・ハイライト・内側の階調を持つ瞳のような細部を描く
    rgb = MakeStripedFill(300, 400, (230, 205, 195))
    rgb[:, 60:62] = (45, 35, 55)
    rows, columns = np.indices((300, 400))
    distance = np.hypot(rows - 150, columns - 250)
    iris = distance < 22
    rgb[iris] = np.stack(
        [40 + (rows[iris] - 128) * 1.8, 110 + (rows[iris] - 128) * 2.2, 90 + (rows[iris] - 128) * 1.4],
        axis=1,
    )
    rgb[(distance >= 22) & (distance < 25)] = (35, 25, 40)
    rgb[np.hypot(rows - 150, (columns - 250) * 1.6) < 7] = (20, 30, 25)
    rgb[np.hypot(rows - 141, columns - 258) < 4] = (255, 255, 255)
    rgba = ToRGBA(rgb)
    result = DeburnColors(rgba)

    assert np.array_equal(result[:, 59:63], rgba[:, 59:63])
    assert np.array_equal(result[distance < 25], rgba[distance < 25])
    assert StripeAmplitude(result, slice(20, 280), slice(100, 200)) < 0.35 * StripeAmplitude(
        rgba, slice(20, 280), slice(100, 200)
    )


def test_flattens_stripes_inside_a_narrow_line_bounded_band() -> None:
    # 基準解像度 (短辺 941px) 相当で、幅 2px の主線に両脇を挟まれた幅 16px の細い単色帯 (髪先モデル) を作る
    ## 周囲の主線密度だけで細部保護が上がると帯の内部が補正されず縞が残るため、中央の不透明領域で低減を確かめる
    rgb = MakeStripedFill(941, 941, (240, 220, 210))
    rgb[:, 462:478] = MakeStripedFill(941, 16, (80, 70, 100))
    rgb[:, 460:462] = (30, 25, 40)
    rgb[:, 478:480] = (30, 25, 40)
    alpha = np.zeros((941, 941), dtype=np.uint8)
    alpha[350:590, 380:560] = 255
    rgba = ToRGBA(rgb, alpha)
    result = DeburnColors(rgba)

    # 細い単色帯の内部の縞が十分に低減され、主線そのものと隣の塗りへのにじみがないことを確認する
    interior = (slice(380, 560), slice(465, 475))
    assert StripeAmplitude(result, *interior) < 0.30 * StripeAmplitude(rgba, *interior)
    mean_shift = np.abs(result[interior].astype(np.float32).mean(axis=(0, 1)) - rgba[interior].mean(axis=(0, 1)))
    assert mean_shift.max() < 1
    assert np.array_equal(result[380:560, 460:462], rgba[380:560, 460:462])
    assert np.array_equal(result[380:560, 478:480], rgba[380:560, 478:480])


def test_keeps_multicolor_fine_details_and_highlights_protected() -> None:
    # 基準解像度 (短辺 941px) 相当で、狭い領域に複数色・ハイライト・暗い線が密集した瞳と多色細部モデルを作る
    ## 虹彩内の階調は勾配保護の閾値より緩やか (約 0.5 階調/px) にし、detail_protect が効いていることを確かめる
    rgb = MakeStripedFill(941, 941, (235, 210, 200))
    rows, columns = np.indices((941, 941))
    distance = np.hypot(rows - 470, columns - 470)
    iris = distance < 22
    rgb[iris] = np.stack(
        [60 + (rows[iris] - 448) * 0.4, 130 + (rows[iris] - 448) * 0.5, 110 + (rows[iris] - 448) * 0.4],
        axis=1,
    )
    rgb[(distance >= 22) & (distance < 25)] = (35, 25, 40)
    pupil = np.hypot(rows - 470, (columns - 470) * 1.4) < 7
    primary_highlight = np.hypot(rows - 462, columns - 477) < 4
    secondary_highlight = np.hypot(rows - 480, columns - 463) < 3
    rgb[pupil] = (25, 30, 35)
    rgb[primary_highlight] = (255, 255, 255)
    rgb[secondary_highlight] = (230, 255, 240)
    alpha = np.zeros((941, 941), dtype=np.uint8)
    alpha[350:590, 350:590] = 255
    rgba = ToRGBA(rgb, alpha)
    result = DeburnColors(rgba)

    # 瞳孔・ハイライト・輪郭は入力のまま保たれ、虹彩全体の平均差分も小さく溶けないことを確認する
    assert np.array_equal(result[pupil], rgba[pupil])
    assert np.array_equal(result[primary_highlight], rgba[primary_highlight])
    assert np.array_equal(result[secondary_highlight], rgba[secondary_highlight])
    detail_diff = np.abs(result[distance < 25, :3].astype(np.float32) - rgba[distance < 25, :3].astype(np.float32))
    assert detail_diff.mean() < 0.5
    # 細部から離れた平坦な塗りの縞は従来どおり低減される
    assert StripeAmplitude(result, slice(370, 570), slice(370, 420)) < 0.35 * StripeAmplitude(
        rgba, slice(370, 570), slice(370, 420)
    )


def test_avoids_false_boundary_step_just_outside_dark_line_at_high_resolution() -> None:
    # 2K 相当 (scale = 2.0) の解像度で、横縞の乗った平坦な塗りの中央に幅 3px の暗い主線を置く
    ## 出力保護の膨張が太すぎるか勾配保護が主線から外側へ滲み出すと、主線から 3〜6px 外側に元色の帯が残り平坦面との間に偽境界の段差が生じる
    rgb = MakeStripedFill(1882, 1882, (100, 85, 130))
    rgb[:, 940:943] = (35, 25, 45)
    alpha = np.zeros((1882, 1882), dtype=np.uint8)
    alpha[820:1060, 820:1060] = 255
    rgba = ToRGBA(rgb, alpha)
    result = DeburnColors(rgba)

    # 主線そのものは入力のまま保たれる
    assert np.array_equal(result[840:1040, 940:943], rgba[840:1040, 940:943])

    # 主線のすぐ外側 (3〜6px) でも横縞が十分に均され、外側の平坦面との間に不連続な段差 (偽境界) が生じないことを確認する
    rows = slice(850, 1030)
    for near_columns, far_columns in ((slice(934, 938), slice(910, 926)), (slice(946, 950), slice(958, 974))):
        assert StripeAmplitude(result, rows, near_columns) < 0.45 * StripeAmplitude(rgba, rows, near_columns)
        near_profile = result[rows, near_columns, :3].astype(np.float32).mean(axis=1)
        far_profile = result[rows, far_columns, :3].astype(np.float32).mean(axis=1)
        # 各行で主線のすぐ外側と平坦面の色差が小さく、元色の帯が残る段差がないことを確かめる
        assert float(np.abs(near_profile - far_profile).max()) < 1.5


def test_returns_input_when_there_is_nothing_to_correct() -> None:
    # 適用量が0の指定と、不透明な画素がない画像は入力をそのまま返す
    rgba = ToRGBA(MakeStripedFill(120, 160, (150, 160, 200)))
    assert np.array_equal(DeburnColors(rgba, strength=0), rgba)
    transparent = rgba.copy()
    transparent[:, :, 3] = 200
    assert np.array_equal(DeburnColors(transparent), transparent)


def test_zero_strength_job_returns_png_input_file_unchanged() -> None:
    # 8ビットの RGBA へ変換すると階調が失われる 16ビットのグレースケール PNG を、適用量0で送る
    gray = (np.arange(64 * 64, dtype=np.uint16).reshape(64, 64) * 13).astype(np.uint16)
    source = io.BytesIO()
    Image.fromarray(gray).save(source, format='PNG')

    with TestClient(app) as client:
        created = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': json.dumps({'tool': 'image-color-deburn', 'strength': 0})},
        )
        assert created.status_code == 202
        job = created.json()
        deadline = time.monotonic() + 60
        while job['status'] in ('queued', 'running') and time.monotonic() < deadline:
            time.sleep(0.1)
            job = client.get(f'/api/jobs/{job["id"]}').json()
        assert job['status'] == 'succeeded', job
        response = client.get(job['files'][0]['url'])

    # ビット深度とカラーモードを含めて、入力と同じファイルを受け取る
    assert response.content == source.getvalue()


def test_sixteen_bit_grayscale_job_keeps_brightness_when_correcting() -> None:
    # 暗い灰色と明るい灰色を左右に並べた 16ビットのグレースケール PNG を、適用量1で送る
    ## 8ビットの RGBA へそのまま変換すると、256 以上の値がすべて 255 になって全面が白飛びする
    gray = np.full((96, 128), 64 * 257, dtype=np.uint16)
    gray[:, 64:] = 192 * 257
    source = io.BytesIO()
    Image.fromarray(gray).save(source, format='PNG')

    with TestClient(app) as client:
        created = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': json.dumps({'tool': 'image-color-deburn', 'strength': 1})},
        )
        assert created.status_code == 202
        job = created.json()
        deadline = time.monotonic() + 60
        while job['status'] in ('queued', 'running') and time.monotonic() < deadline:
            time.sleep(0.1)
            job = client.get(f'/api/jobs/{job["id"]}').json()
        assert job['status'] == 'succeeded', job
        response = client.get(job['files'][0]['url'])

    # 16ビットの階調を 0〜255 へ換算した明るさのまま、不透明な8ビットの RGBA で返る
    result = np.array(Image.open(io.BytesIO(response.content)).convert('RGBA')).astype(np.int16)
    assert np.all(result[:, :, 3] == 255)
    assert np.all(np.abs(result[:, :60, :3] - 64) <= 1)
    assert np.all(np.abs(result[:, 68:, :3] - 192) <= 1)


def test_sixteen_bit_grayscale_job_keeps_transparent_color() -> None:
    # 透過色を 32768 に指定した 16ビットのグレースケール PNG を、適用量1で送る
    ## 8ビットへ丸めてから透過色と照合すると、透過色 32768 と隣の不透明な 32769 がどちらも 128 になり区別できない
    gray = np.full((96, 128), 32769, dtype=np.uint16)
    gray[:, :40] = 32768
    source = io.BytesIO()
    Image.fromarray(gray).save(source, format='PNG', transparency=32768)

    with TestClient(app) as client:
        created = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': json.dumps({'tool': 'image-color-deburn', 'strength': 1})},
        )
        assert created.status_code == 202
        job = created.json()
        deadline = time.monotonic() + 60
        while job['status'] in ('queued', 'running') and time.monotonic() < deadline:
            time.sleep(0.1)
            job = client.get(f'/api/jobs/{job["id"]}').json()
        assert job['status'] == 'succeeded', job
        response = client.get(job['files'][0]['url'])

    # 透過色の画素だけが透明になり、隣の階調の画素は不透明のまま残る
    result = np.array(Image.open(io.BytesIO(response.content)).convert('RGBA'))
    assert np.all(result[:, :40, 3] == 0)
    assert np.all(result[:, 40:, 3] == 255)


def test_color_deburn_job_returns_corrected_png_through_http() -> None:
    # HTTP の入口から待ち行列・処理・結果の取得までを通し、アルファが入力のまま保たれた PNG を受け取る
    rgb = MakeStripedFill(200, 240, (150, 160, 200))
    alpha = np.full((200, 240), 255, dtype=np.uint8)
    alpha[:, :20] = 0
    rgba = ToRGBA(rgb, alpha)
    source = io.BytesIO()
    Image.fromarray(rgba).save(source, format='PNG')

    with TestClient(app) as client:
        # 範囲外の適用量は、重い処理を始める前に入力の誤りとして返す
        rejected = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': json.dumps({'tool': 'image-color-deburn', 'strength': 1.5})},
        )
        assert rejected.status_code == 422

        created = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': json.dumps({'tool': 'image-color-deburn', 'preset': 'gentle'})},
        )
        assert created.status_code == 202
        job_id = created.json()['id']
        deadline = time.monotonic() + 60
        job = created.json()
        while job['status'] in ('queued', 'running') and time.monotonic() < deadline:
            time.sleep(0.1)
            job = client.get(f'/api/jobs/{job_id}').json()
        assert job['status'] == 'succeeded', job
        assert [file['name'] for file in job['files']] == ['result.png']
        response = client.get(job['files'][0]['url'])

    result = np.array(Image.open(io.BytesIO(response.content)))
    assert result.shape == rgba.shape
    assert np.array_equal(result[:, :, 3], alpha)
    assert np.array_equal(result[:, :20], rgba[:, :20])
    assert StripeAmplitude(result, slice(20, 180), slice(40, 220)) < StripeAmplitude(
        rgba, slice(20, 180), slice(40, 220)
    )
