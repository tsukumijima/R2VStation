"""素材ファイルのアップロードと一時ジョブの API。"""

from typing import Annotated, cast

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import TypeAdapter, ValidationError

from app.schemas import (
    AnimeDehaloMaskMode,
    AnimeDehaloOptions,
    AnimeDehaloPreset,
    DehaloGamma,
    DehaloSaturation,
    DehaloStrength,
    EdgeSoftness,
    ImageAnimeDehaloOptions,
    JobResponse,
    LineWarmth,
    ToolOptions,
    VideoAnimeDehaloOptions,
)
from app.services.jobs import JobManager


router = APIRouter(prefix='/api', tags=['Materials'])
options_adapter: TypeAdapter[ToolOptions] = TypeAdapter(ToolOptions)


def ReadAnimeDehaloForm(
    preset: Annotated[AnimeDehaloPreset, Form(description='補正値のプリセット')] = 'day',
    mask_mode: Annotated[AnimeDehaloMaskMode, Form(description='補正する範囲')] = 'foreground',
    dehalo_strength: Annotated[DehaloStrength | None, Form(description='白ハローを弱める強さ')] = None,
    edge_softness: Annotated[EdgeSoftness | None, Form(description='主線外側の遷移帯を軟化する強さ')] = None,
    gamma: Annotated[DehaloGamma | None, Form(description='RGB に掛ける逆ガンマの指数')] = None,
    saturation: Annotated[DehaloSaturation | None, Form(description='彩度の倍率')] = None,
    line_warmth: Annotated[LineWarmth | None, Form(description='主線を温かい茶灰色へ寄せる強さ')] = None,
) -> AnimeDehaloOptions:
    """
    画像・動画で共通の補正指定をフォームから取得する。

    Args:
        preset (AnimeDehaloPreset): 補正値のプリセット
        mask_mode (AnimeDehaloMaskMode): 補正する範囲
        dehalo_strength (float | None): 白ハローを弱める強さ
        edge_softness (float | None): 主線外側の遷移帯を軟化する強さ
        gamma (float | None): RGB に掛ける逆ガンマの指数
        saturation (float | None): 彩度の倍率
        line_warmth (float | None): 主線を温かい茶灰色へ寄せる強さ

    Returns:
        AnimeDehaloOptions: 両ツールで共通する処理設定
    """

    return AnimeDehaloOptions(
        preset=preset,
        mask_mode=mask_mode,
        dehalo_strength=dehalo_strength,
        edge_softness=edge_softness,
        gamma=gamma,
        saturation=saturation,
        line_warmth=line_warmth,
    )


@router.post('/image/anime-dehalo', status_code=202, response_model=JobResponse, summary='画像の撮影馴染み補正')
def ImageAnimeDehaloAPI(
    request: Request,
    file: Annotated[UploadFile, File(description='処理する画像')],
    options: Annotated[AnimeDehaloOptions, Depends(ReadAnimeDehaloForm)],
) -> JobResponse:
    """
    白ハロー、ガンマ、彩度と主線の色を補正し、元の透明度を保持した PNG を作ります。
    """

    manager = cast(JobManager, request.app.state.jobs)
    settings = ImageAnimeDehaloOptions(tool='image-anime-dehalo', **options.model_dump())
    return manager.create_from_upload(file.file, file.filename or '', settings)


@router.post('/video/anime-dehalo', status_code=202, response_model=JobResponse, summary='動画の撮影馴染み補正')
def VideoAnimeDehaloAPI(
    request: Request,
    file: Annotated[UploadFile, File(description='処理する動画')],
    options: Annotated[AnimeDehaloOptions, Depends(ReadAnimeDehaloForm)],
    should_keep_audio: Annotated[bool, Form(description='元動画の音声をコピーするか')] = True,
) -> JobResponse:
    """
    動画をフレームごとに補正し、H.264 MP4 を作ります。音声は既定で元のストリームをコピーします。
    """

    manager = cast(JobManager, request.app.state.jobs)
    settings = VideoAnimeDehaloOptions(
        tool='video-anime-dehalo',
        should_keep_audio=should_keep_audio,
        **options.model_dump(),
    )
    return manager.create_from_upload(file.file, file.filename or '', settings)


@router.post('/jobs', status_code=202, response_model=JobResponse, summary='素材ツールのジョブを作る')
def MaterialJobCreateAPI(
    request: Request,
    file: Annotated[UploadFile, File(description='処理する画像または動画')],
    options: Annotated[str, Form(description='tool を含む ToolOptions 形式の JSON 文字列')],
    initial_cutout: Annotated[UploadFile | None, File(description='MatAnyone2 用の初期マスク (省略可能)')] = None,
) -> JobResponse:
    """
    入力を一時領域へ受け取り、待ち行列に追加します。GPU を使う処理は1件ずつ実行します。<br>
    `options.tool` は `image-ben3` / `image-rmbg` / `image-anime-matte` / `image-color-deburn` / `image-anime-dehalo` / `video-anime-dehalo` / `video-ben3` / `video-rmbg` / `matanyone2` / `sam3` / `sam3-preview` です。<br>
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
    mask = initial_cutout.file if initial_cutout is not None else None
    return manager.create_from_upload(
        file.file,
        file.filename or '',
        settings,
        mask,
    )


@router.get('/jobs/{job_id}', response_model=JobResponse, summary='ジョブの進捗と取得先を取得する')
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


@router.delete('/jobs/{job_id}', response_model=JobResponse, summary='ジョブを取り消す')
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


@router.get('/jobs/{job_id}/files/{name}', summary='処理結果のファイルを取得する')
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
