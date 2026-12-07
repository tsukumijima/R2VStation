"""
アニメの主線を保持する背景透過が、透過済みの入力の透明度を保ち、動画マットの主線の補正がアルファの小さな変化で急変しないことを検証する。
合成画像は、明るい背景の上に置いた塗りの円と、その外周を囲む暗い主線の輪で作る。
"""

import io
import json
import time
from typing import cast

import numpy as np
import pytest
from fastapi.testclient import TestClient
from numpy.typing import NDArray
from PIL import Image

from app.app import app
from app.services.anime_matte import RefineAnimeMatteFrame
from app.services.jobs import JobManager


def MakeOutlinedDisc(size: int, radius: int) -> tuple[NDArray[np.uint8], NDArray[np.bool_], NDArray[np.bool_]]:
    """
    明るい背景の中央に、塗りの円と、その外周を囲む幅 1.5px (画素の上では1〜2px) の暗い主線の輪を描いた画像を作る。

    Args:
        size (int): 正方形の画像の一辺
        radius (int): 塗りの円の半径

    Returns:
        tuple[NDArray[np.uint8], NDArray[np.bool_], NDArray[np.bool_]]: H×W×3 の RGB と、塗りの円と主線の輪のマスク
    """

    rows, columns = np.indices((size, size))
    distance = np.hypot(rows - size / 2, columns - size / 2)
    fill = distance <= radius
    outline = (distance > radius) & (distance <= radius + 1.5)
    rgb = np.empty((size, size, 3), dtype=np.uint8)
    rgb[:] = (236, 238, 242)
    rgb[fill] = (222, 170, 150)
    rgb[outline] = (42, 30, 46)
    return rgb, fill, outline


def RunJob(client: TestClient, image: Image.Image, options: dict[str, object]) -> dict[str, object]:
    """
    画像を素材ツールのジョブとして送り、完了または失敗するまで待つ。

    Args:
        client (TestClient): Worker のテストクライアント
        image (Image.Image): 送信する画像
        options (dict[str, object]): ジョブの処理設定

    Returns:
        dict[str, object]: 最後に取得したジョブの状態
    """

    source = io.BytesIO()
    image.save(source, format='PNG')
    created = client.post(
        '/api/jobs',
        files={'file': ('input.png', source.getvalue(), 'image/png')},
        data={'options': json.dumps(options)},
    )
    assert created.status_code == 202, created.text
    job = created.json()
    deadline = time.monotonic() + 60
    while job['status'] in ('queued', 'running') and time.monotonic() < deadline:
        time.sleep(0.1)
        job = client.get(f'/api/jobs/{job["id"]}').json()
    return job


def RunAnimeMatte(
    monkeypatch: pytest.MonkeyPatch,
    rgba: NDArray[np.uint8],
    subject: NDArray[np.bool_],
) -> NDArray[np.uint8]:
    """
    GPU のない環境向けに背景除去モデルを決まったマスクを返す代わりへ差し替え、主線を保持する背景透過のジョブを HTTP から実行する。
    代わりのモデルは、実際の RMBG 2.0 と BEN3 と同じく、透過情報を含む入力には入力のアルファを掛けたマスクを返す。

    Args:
        monkeypatch (pytest.MonkeyPatch): モデルの推論を差し替える pytest の機能
        rgba (NDArray[np.uint8]): H×W×4 の入力画像
        subject (NDArray[np.bool_]): 代わりのモデルが前景とする画素

    Returns:
        NDArray[np.uint8]: ジョブが返した H×W×4 の RGBA
    """

    def PredictSubject(image: Image.Image) -> Image.Image:
        """
        前景のマスクを返す背景除去モデルの代わり。

        Args:
            image (Image.Image): 入力画像

        Returns:
            Image.Image: 前景を不透明にした L モードのアルファ (透過情報を含む入力では入力のアルファを掛ける)
        """

        mask = np.where(subject, 255, 0).astype(np.uint16)
        # 実際のモデルと同じく、透過画像では元から透明な領域を透明のまま返す
        if image.has_transparency_data:
            mask = (mask * np.array(image.convert('RGBA').getchannel('A')) + 127) // 255
        return Image.fromarray(mask.astype(np.uint8))

    with TestClient(app) as client:
        manager = cast(JobManager, app.state.jobs)
        monkeypatch.setattr(manager.rmbg, 'predict_mask', PredictSubject)
        monkeypatch.setattr(manager.ben3, 'predict_mask', PredictSubject)
        job = RunJob(client, Image.fromarray(rgba), {'tool': 'image-anime-matte'})
        assert job['status'] == 'succeeded', job
        response = client.get(f'/api/jobs/{job["id"]}/files/result.png')
    return np.array(Image.open(io.BytesIO(response.content)))


def test_anime_matte_keeps_transparent_regions_of_cutout_input(monkeypatch: pytest.MonkeyPatch) -> None:
    # 背景除去済みの画像を再処理する場面を模し、左半分を透明、左上の帯を半透明にした RGBA を入力にする
    rgb, fill, outline = MakeOutlinedDisc(240, 60)
    alpha = np.full((240, 240), 255, dtype=np.uint8)
    alpha[:, :120] = 0
    alpha[60:80, 120:240] = 100
    result = RunAnimeMatte(monkeypatch, np.dstack([rgb, alpha]), fill | outline)

    # 元から透明な領域は透明のまま、半透明の帯は入力の透明度を超えない
    assert np.all(result[:, :120, 3] == 0)
    assert np.all(result[60:80, 120:, 3] <= 100)
    # 不透明な入力の塗りと主線は前景として残る
    opaque_subject = (fill | outline) & (alpha == 255)
    assert np.all(result[opaque_subject & fill, 3] == 255)


def test_anime_matte_keeps_translucent_foreground_of_cutout_input(monkeypatch: pytest.MonkeyPatch) -> None:
    # 前景全体をアルファ 100 の半透明にし、背景を透明にした透過済みの画像を入力にする
    ## 背景除去モデルの出力へ先に入力のアルファを掛けると、塗りの確信度が主線保持の判定のしきい値を下回って前景ごと消える
    rgb, fill, outline = MakeOutlinedDisc(240, 60)
    subject = fill | outline
    alpha = np.where(subject, 100, 0).astype(np.uint8)
    result = RunAnimeMatte(monkeypatch, np.dstack([rgb, alpha]), subject)

    # 塗りの内側は入力と同じアルファ 100 と、背景色を取り除く補正を受けない入力の RGB のまま残る
    rows, columns = np.indices(fill.shape)
    interior = np.hypot(rows - 120, columns - 120) <= 55
    assert np.all(result[interior, 3] == 100)
    assert np.array_equal(result[interior, :3], rgb[interior])
    # 背景は透明のまま
    assert np.all(result[~subject, 3] == 0)


def test_refined_outline_alpha_changes_gradually_with_matte_alpha() -> None:
    # MatAnyone2 が主線の輪を弱く支持したフレームを、輪のアルファだけを 1 ずつ変えて補正する
    rgb, fill, outline = MakeOutlinedDisc(240, 60)
    outline_alpha: list[float] = []
    for value in range(4, 100):
        alpha = np.zeros((240, 240), dtype=np.uint8)
        alpha[fill] = 255
        alpha[outline] = value
        refined = RefineAnimeMatteFrame(rgb, alpha)
        outline_alpha.append(float(refined[outline, 3].astype(np.float32).mean()))

    # 入力のアルファが 1 変わっても、主線の補正後のアルファは数階調しか変わらない
    steps = np.abs(np.diff(outline_alpha))
    assert steps.max() <= 8, steps.max()
    # 支持が十分な主線は前景の不透明度まで戻る
    assert outline_alpha[-1] >= 220


def test_refined_outline_alpha_changes_gradually_with_fill_alpha() -> None:
    # 主線の輪のアルファを 64 に固定し、内側の塗りのアルファだけを 1 ずつ変えて補正する
    ## 塗りを二値のしきい値で選ぶと、塗りが 241 から 242 へ変わっただけで主線と比べる塗りが現れ、主線のアルファが 64 から 218 へ跳ねる
    rgb, fill, outline = MakeOutlinedDisc(240, 60)
    outline_alpha: list[float] = []
    for value in range(220, 256):
        alpha = np.zeros((240, 240), dtype=np.uint8)
        alpha[fill] = value
        alpha[outline] = 64
        refined = RefineAnimeMatteFrame(rgb, alpha)
        outline_alpha.append(float(refined[outline, 3].astype(np.float32).mean()))

    # 塗りのアルファが 1 変わっても、主線の補正後のアルファは数階調しか変わらない
    steps = np.abs(np.diff(outline_alpha))
    assert steps.max() <= 8, steps.max()
    # 塗りが不透明なフレームでは、弱く支持された主線も前景の不透明度へ戻る
    assert outline_alpha[-1] >= 200


def test_refined_outline_color_changes_gradually_with_fill_alpha() -> None:
    # 主線の輪のアルファを 64 に固定し、内側の塗りのアルファだけを 1 ずつ変えて補正する
    ## 補正後の主線のアルファが 178 に達した時点で元の RGB へ切り替えると、塗りが 236 から 237 へ変わっただけで主線の RGB が黒から元の色へ跳ぶ
    rgb, fill, outline = MakeOutlinedDisc(240, 60)
    outline_rgb: list[NDArray[np.float32]] = []
    composited: list[NDArray[np.float32]] = []
    for value in range(220, 256):
        alpha = np.zeros((240, 240), dtype=np.uint8)
        alpha[fill] = value
        alpha[outline] = 64
        refined = RefineAnimeMatteFrame(rgb, alpha)[outline].astype(np.float32)
        outline_rgb.append(refined[:, :3].mean(axis=0))
        # 書き出した動画を白い背景へ重ねたときの主線の色
        amount = refined[:, 3:] / 255
        composited.append((refined[:, :3] * amount + 255 * (1 - amount)).mean(axis=0))

    # 塗りのアルファが 1 変わっても、主線の RGB と白い背景へ重ねた色は数階調しか変わらない
    assert np.abs(np.diff(outline_rgb, axis=0)).max() <= 8
    assert np.abs(np.diff(composited, axis=0)).max() <= 8
    # 塗りが不透明なフレームでは、主線は元の RGB のまま残る
    assert np.allclose(outline_rgb[-1], rgb[outline].astype(np.float32).mean(axis=0), atol=1)
