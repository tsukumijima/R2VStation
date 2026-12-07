"""素材ファイルのアップロードと一時ジョブの API。"""

import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, cast

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import TypeAdapter, ValidationError

from app.schemas import JobResponse, ToolOptions
from app.services.jobs import JobManager


router = APIRouter(prefix='/api/jobs', tags=['Materials'])
options_adapter: TypeAdapter[ToolOptions] = TypeAdapter(ToolOptions)


@router.post('', status_code=202, response_model=JobResponse, summary='素材ツールのジョブを作る')
def MaterialJobCreateAPI(
    request: Request,
    file: Annotated[UploadFile, File(description='処理する画像または動画')],
    options: Annotated[str, Form(description='tool を含む ToolOptions 形式の JSON 文字列')],
    initial_cutout: Annotated[UploadFile | None, File(description='MatAnyone2 用の初期マスク (省略可能)')] = None,
) -> JobResponse:
    """
    入力を一時領域へ受け取り、待ち行列に追加します。GPU を使う処理は1件ずつ実行します。<br>
    `options.tool` は `image-ben3` / `image-rmbg` / `image-anime-matte` / `image-color-deburn` / `video-ben3` / `video-rmbg` / `matanyone2` / `sam3` / `sam3-preview` です。<br>
    プレビューもジョブとして実行し、`files` からマスクと背景合成画像を取得できます。<br>
    入力・中間ファイル・結果は Worker の終了時に消えます。
    """

    # 不正な設定は重い処理を始める前に返す
    ## エラーの詳細に入力値を含めると、NaN や Infinity のように JSON で表せない値でレスポンスを作れなくなるため、項目の位置と理由だけを返す
    try:
        settings = options_adapter.validate_json(options)
    except ValidationError as ex:
        raise HTTPException(status_code=422, detail=ex.errors(include_context=False, include_input=False)) from ex
    if initial_cutout is not None and settings.tool != 'matanyone2':
        raise HTTPException(status_code=422, detail='初期マスクは MatAnyone2 で指定してください。')
    manager = cast(JobManager, request.app.state.jobs)
    # 入力名を内部のパスとして使わず、受信失敗時の半端なファイルも残さない
    with TemporaryDirectory(dir=manager.folder, prefix='upload-') as temporary:
        folder = Path(temporary)
        suffix = Path(file.filename or '').suffix
        source = folder / f'input{suffix}'
        with source.open('wb') as output:
            shutil.copyfileobj(file.file, output)
        mask: Path | None = None
        if initial_cutout is not None:
            mask = folder / 'initial_cutout.png'
            with mask.open('wb') as output:
                shutil.copyfileobj(initial_cutout.file, output)
        return manager.create(source, settings, mask)


@router.get('/{job_id}', response_model=JobResponse, summary='ジョブの進捗と取得先を取得する')
def MaterialJobGetAPI(request: Request, job_id: str) -> JobResponse:
    """
    進捗は `0..1` 、状態は `queued` / `running` / `cancelling` / `cancelled` / `succeeded` / `failed` です。<br>
    成功時は `files` に取得先、失敗時は `error` に処理が返した理由が入ります。
    """

    manager = cast(JobManager, request.app.state.jobs)
    # この起動中に受け付けたジョブだけを返す
    try:
        return manager.get(job_id)
    except KeyError as ex:
        raise HTTPException(status_code=404, detail='ジョブが見つかりません。') from ex


@router.delete('/{job_id}', response_model=JobResponse, summary='ジョブを取り消す')
def MaterialJobCancelAPI(request: Request, job_id: str) -> JobResponse:
    """
    待機中は即座に取り消し、実行中は推論の区切りで終了します。<br>
    FFmpeg・SAM・MatAnyone2 の子プロセスには終了を要求します。完了済みの結果は引き続き取得できます。
    """

    manager = cast(JobManager, request.app.state.jobs)
    # 存在しないジョブの取り消しは明示的に知らせる
    try:
        return manager.cancel(job_id)
    except KeyError as ex:
        raise HTTPException(status_code=404, detail='ジョブが見つかりません。') from ex


@router.get('/{job_id}/files/{name}', summary='処理結果のファイルを取得する')
def MaterialJobFileAPI(request: Request, job_id: str, name: str) -> FileResponse:
    """
    成功したジョブの `files` に載っているファイルだけを返します。<br>
    処理結果の画像と動画、MatAnyone2 の初期マスク、SAM の処理条件、プレビュー画像が対象です。
    """

    manager = cast(JobManager, request.app.state.jobs)
    # 内部ファイルを任意のパスで取り出せないよう、公開した結果名だけを解決する
    try:
        job = manager.jobs[job_id]
        path = job.files[name]
    except KeyError as ex:
        raise HTTPException(status_code=404, detail='結果ファイルが見つかりません。') from ex
    return FileResponse(path, filename=name)
