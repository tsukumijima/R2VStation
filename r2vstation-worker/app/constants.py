from pathlib import Path
from typing import Any


BASE_DIR = Path(__file__).resolve().parent.parent
VERSION = '0.1.0'

# Uvicorn とアプリケーションで同じ書式を使い、ログは標準出力・標準エラー出力へ送る
LOGGING_CONFIG: dict[str, Any] = {
    'version': 1,
    'disable_existing_loggers': False,
    'formatters': {
        'default': {
            '()': 'uvicorn.logging.DefaultFormatter',
            'datefmt': '%Y/%m/%d %H:%M:%S',
            'format': '[%(asctime)s.%(msecs)03d] %(levelprefix)s %(message)s',
        },
        'access': {
            '()': 'uvicorn.logging.AccessFormatter',
            'datefmt': '%Y/%m/%d %H:%M:%S',
            'format': '[%(asctime)s.%(msecs)03d] %(levelprefix)s %(client_addr)s - "%(request_line)s" %(status_code)s',
        },
    },
    'handlers': {
        'default': {
            'formatter': 'default',
            'class': 'logging.StreamHandler',
            'stream': 'ext://sys.stderr',
        },
        'access': {
            'formatter': 'access',
            'class': 'logging.StreamHandler',
            'stream': 'ext://sys.stdout',
        },
    },
    'loggers': {
        'uvicorn': {'level': 'INFO', 'handlers': ['default'], 'propagate': False},
        'uvicorn.access': {'level': 'INFO', 'handlers': ['access'], 'propagate': False},
        'uvicorn.error': {'level': 'INFO'},
    },
}
