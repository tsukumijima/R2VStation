from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Config(BaseSettings):
    """
    環境変数と .env ファイルから読み込むワーカーの設定。
    """

    model_config = SettingsConfigDict(
        env_file=Path(__file__).resolve().parent.parent / '.env',
        env_file_encoding='utf-8',
        env_ignore_empty=True,
        extra='ignore',
    )

    ENVIRONMENT: Literal['Develop', 'Production', 'Test'] = 'Production'
    SERVER_PORT: Annotated[int, Field(ge=1, le=65535)] = 10602
    MODEL_IDLE_SECONDS: Annotated[float, Field(gt=0)] = 300


CONFIG = Config()
