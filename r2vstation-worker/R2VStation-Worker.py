#!/usr/bin/env python

from typing import Annotated

import typer
import uvicorn

from app.config import CONFIG
from app.constants import LOGGING_CONFIG


cli = typer.Typer()


@cli.command()
def Main(is_reload: Annotated[bool, typer.Option('--reload', help='Reload on source changes.')] = False) -> None:
    """
    ワーカーを起動する。

    Args:
        is_reload (bool): ソース変更時に自動で再読み込みするかどうか
    """
    # 自動再読み込みでも同じ起動口とログ設定を使う
    uvicorn.run(
        'app.app:app',
        host='0.0.0.0',
        port=CONFIG.SERVER_PORT,
        reload=is_reload,
        reload_dirs=['app'] if is_reload is True else None,
        log_config=LOGGING_CONFIG,
    )


if __name__ == '__main__':
    cli()
