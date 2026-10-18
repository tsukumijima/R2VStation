import asyncio
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from time import monotonic

from fastapi import FastAPI

from app import logging
from app.config import CONFIG
from app.constants import VERSION
from app.routers import health, jobs
from app.services.jobs import JobManager


@asynccontextmanager
async def Lifespan(app: FastAPI) -> AsyncGenerator[None]:
    """
    ワーカーの起動から終了まで、ジョブとモデルの寿命を管理する。

    Args:
        app (FastAPI): 起動するアプリケーション

    Yields:
        None: リクエストを受け付ける期間
    """

    app.state.started_at = monotonic()
    manager = JobManager(CONFIG.MODEL_IDLE_SECONDS)
    app.state.jobs = manager

    async def ReleaseIdleModels() -> None:
        """
        起動中だけモデルの未使用時間を確認する。
        """

        # ジョブの実行中は解放を保留し、待ち行列の合間に未使用時間を確認する
        while True:
            await asyncio.sleep(min(5, CONFIG.MODEL_IDLE_SECONDS))
            await asyncio.to_thread(manager.unload_idle)

    idle_task = asyncio.create_task(ReleaseIdleModels())
    logging.info(f'R2VStation Worker version: {VERSION}')
    try:
        yield
    finally:
        idle_task.cancel()
        await asyncio.gather(idle_task, return_exceptions=True)
        await asyncio.to_thread(manager.close)
        logging.info('R2VStation Worker stopped.')


app = FastAPI(title='R2VStation Worker', version=VERSION, lifespan=Lifespan)
app.include_router(health.router)
app.include_router(jobs.router)
