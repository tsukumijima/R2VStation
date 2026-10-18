from typing import Annotated, Literal

from pydantic import BaseModel, Field


class HealthResponse(BaseModel):
    """
    ワーカーの稼働状態。
    """

    status: Literal['ok']
    version: Annotated[str, Field(description='ワーカーのバージョン')]
    uptime_seconds: Annotated[float, Field(ge=0, description='起動からの経過秒数')]
