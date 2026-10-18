from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from time import monotonic

from fastapi import FastAPI

from app import logging
from app.constants import VERSION
from app.routers import health


@asynccontextmanager
async def Lifespan(app: FastAPI) -> AsyncGenerator[None]:
    """
    ワーカーの起動時刻を記録し、起動と終了をログに残す。

    Args:
        app (FastAPI): 起動するアプリケーション

    Yields:
        None: リクエストを受け付ける期間
    """
    app.state.started_at = monotonic()
    logging.info(f'R2VStation Worker version: {VERSION}')
    yield
    logging.info('R2VStation Worker stopped.')


app = FastAPI(title='R2VStation Worker', version=VERSION, lifespan=Lifespan)
app.include_router(health.router)
