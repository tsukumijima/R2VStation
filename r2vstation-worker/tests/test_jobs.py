"""
ジョブ API が不正な処理設定を重い処理の前に 422 で返すことと、アイドル時間を超えたモデルだけを解放することを検証する。
"""

import io
from time import monotonic
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.app import app
from app.services.jobs import JobManager


@pytest.mark.parametrize(
    'options',
    [
        # JSON で表せない非有限の数値は、レスポンスにそのまま載せると JSON を作れない
        '{"tool": "image-color-deburn", "strength": NaN}',
        '{"tool": "image-color-deburn", "strength": Infinity}',
        # 上限のない数値の設定でも、無限大は処理の時刻や間隔として使えない
        '{"tool": "sam3-preview", "preview_seconds": Infinity}',
        '{"tool": "sam3", "reset_seconds": Infinity}',
        # 輪郭の色の補正と白背景モードは主線を保持する背景除去だけの設定で、ほかのツールでは使えない
        '{"tool": "image-rmbg", "should_decontaminate": false}',
        '{"tool": "image-ben3", "should_decontaminate": true}',
        '{"tool": "image-rmbg", "is_white_background": true}',
        '{"tool": "image-ben3", "is_white_background": false}',
    ],
)
def test_rejects_invalid_options_with_json_error(options: str) -> None:
    source = io.BytesIO()
    Image.new('RGB', (8, 8)).save(source, format='PNG')
    with TestClient(app) as client:
        response = client.post(
            '/api/jobs',
            files={'file': ('input.png', source.getvalue(), 'image/png')},
            data={'options': options},
        )
    assert response.status_code == 422
    # 不正な項目の位置を JSON で受け取れる
    assert isinstance(response.json()['detail'], list)


def test_unload_idle_releases_only_models_past_idle_time() -> None:
    # 読み込み済みのモデルの代わりに参照だけを置き、最後に使った時刻を RMBG 2.0 は保持時間より前、BEN3 は直前にする
    manager = JobManager(idle_seconds=300)
    try:
        manager.rmbg.model = object()
        manager.ben3.model = cast(Any, object())
        manager.rmbg.last_used = monotonic() - 301
        manager.ben3.last_used = monotonic()

        # ジョブの実行中は GPU のロックを持っているため、保持時間を超えたモデルも解放しない
        with manager.gpu_lock:
            manager.unload_idle()
        assert manager.loaded_models() == ['RMBG-2.0', 'BEN3']

        # ジョブが終われば、保持時間を超えた RMBG 2.0 だけを解放する
        manager.unload_idle()
        assert manager.loaded_models() == ['BEN3']
    finally:
        manager.close()
