from time import monotonic
from typing import cast

from fastapi import APIRouter, Request

from app.constants import VERSION
from app.schemas import HealthResponse
from app.services.jobs import JobManager


router = APIRouter(prefix='/api', tags=['Health'])


@router.get('/health', summary='ワーカーの稼働状態を取得する', response_model=HealthResponse)
def HealthAPI(request: Request) -> HealthResponse:
    """
    ワーカーの稼働時間、GPU の有無、ロード済みのモデルを返す。
    """

    manager = cast(JobManager, request.app.state.jobs)
    return HealthResponse(
        status='ok',
        version=VERSION,
        uptime_seconds=monotonic() - request.app.state.started_at,
        has_gpu=manager.models.has_gpu(),
        loaded_models=manager.loaded_models(),
    )
