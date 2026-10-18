from time import monotonic

from fastapi import APIRouter, Request

from app.constants import VERSION
from app.schemas import HealthResponse


router = APIRouter(prefix='/api', tags=['Health'])


@router.get('/health', summary='ワーカーの稼働状態を取得する', response_model=HealthResponse)
async def HealthAPI(request: Request) -> HealthResponse:
    """
    ワーカーのバージョンと、起動からの経過秒数を返す。
    """
    return HealthResponse(
        status='ok',
        version=VERSION,
        uptime_seconds=monotonic() - request.app.state.started_at,
    )
