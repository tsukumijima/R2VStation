from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field


class HealthResponse(BaseModel):
    """
    ワーカーの稼働状態。
    """

    status: Annotated[Literal['ok'], Field(description='稼働状態')]
    version: Annotated[str, Field(description='ワーカーのバージョン')]
    uptime_seconds: Annotated[float, Field(ge=0, description='起動からの経過秒数')]
    has_gpu: Annotated[bool, Field(description='CUDA 対応 GPU の有無')]
    loaded_models: Annotated[list[str], Field(description='保持中または子プロセスで使用中のモデル')]


class VideoOptions(BaseModel):
    """
    透過動画と単色背景の動画の出力設定。
    """

    # 処理設定の数値は有限値だけを受け付け、NaN や Infinity は入力の誤りとして返す
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    output_format: Annotated[
        Literal['Transparent WebP', 'Transparent APNG', 'H.264 MP4'],
        Field(description='出力形式'),
    ] = 'Transparent WebP'
    mp4_background: Annotated[
        Literal['BB (Blue Background)', 'GB (Green Background)', 'RB (Red Background)'],
        Field(description='MP4 の背景色'),
    ] = 'GB (Green Background)'


class ImageOptions(BaseModel):
    """
    画像の背景除去の指定。出力は透過 PNG に固定する。
    """

    model_config = ConfigDict(extra='forbid')
    tool: Annotated[Literal['image-ben3', 'image-rmbg'], Field(description='画像の背景除去')]


class AnimeMatteOptions(BaseModel):
    """
    アニメの主線を保持する画像の背景除去の設定。出力は透過 PNG に固定する。
    """

    model_config = ConfigDict(extra='forbid')
    tool: Annotated[Literal['image-anime-matte'], Field(description='アニメの主線を保持する画像の背景除去')]
    should_decontaminate: Annotated[
        bool,
        Field(description='輪郭の半透明画素に混ざった背景色を取り除くか'),
    ] = True
    is_white_background: Annotated[
        bool,
        Field(description='白背景の素材として、前景コア内部を保護しつつ境界帯の白フチを輝度から透過するか'),
    ] = False


class ColorDeburnOptions(BaseModel):
    """
    生成画像の塗りに現れる色ムラと縞模様の除去の設定。出力はアルファを入力のまま保った PNG に固定する。
    """

    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    tool: Annotated[Literal['image-color-deburn'], Field(description='画像の色ムラ除去')]
    preset: Annotated[
        Literal['standard', 'gentle'],
        Field(description='standard は GPT-Image 向けの強さ、gentle は陰影や環境光の色を残して色の揺れを主に均す強さ'),
    ] = 'standard'
    strength: Annotated[float, Field(ge=0, le=1, description='補正の適用量 (0 で入力と同じ画像を返す)')] = 1.0


AnimeDehaloPreset = Literal['day', 'night', 'reference']
AnimeDehaloMaskMode = Literal['foreground', 'full']
DehaloStrength = Annotated[float, Field(ge=0, le=1)]
EdgeSoftness = Annotated[float, Field(ge=0, le=0.5)]
DehaloGamma = Annotated[float, Field(ge=0.70, le=1.20)]
DehaloSaturation = Annotated[float, Field(ge=0.80, le=1.40)]
LineWarmth = Annotated[float, Field(ge=0, le=0.5)]


class AnimeDehaloOptions(BaseModel):
    """
    アニメ調の素材に適用する撮影馴染み補正の共通設定。
    """

    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    preset: Annotated[AnimeDehaloPreset, Field(description='補正値のプリセット')] = 'day'
    mask_mode: Annotated[AnimeDehaloMaskMode, Field(description='前景だけ、または画面全体に適用')] = 'foreground'
    dehalo_strength: Annotated[DehaloStrength | None, Field(description='白ハローを弱める強さ')] = None
    edge_softness: Annotated[EdgeSoftness | None, Field(description='主線外側の遷移帯を軟化する強さ')] = None
    gamma: Annotated[DehaloGamma | None, Field(description='RGB に掛ける逆ガンマの指数')] = None
    saturation: Annotated[DehaloSaturation | None, Field(description='彩度の倍率')] = None
    line_warmth: Annotated[LineWarmth | None, Field(description='主線を温かい茶灰色へ寄せる強さ')] = None


class ImageAnimeDehaloOptions(AnimeDehaloOptions):
    """
    撮影馴染み補正を適用した画像を PNG で返す。
    """

    tool: Annotated[Literal['image-anime-dehalo'], Field(description='画像の撮影馴染み補正')]


class VideoAnimeDehaloOptions(AnimeDehaloOptions):
    """
    撮影馴染み補正を適用した動画を H.264 MP4 で返す。
    """

    tool: Annotated[Literal['video-anime-dehalo'], Field(description='動画の撮影馴染み補正')]
    should_keep_audio: Annotated[bool, Field(description='元動画の音声をコピーするか')] = True


class VideoRMBGOptions(VideoOptions):
    """
    フレームごとの背景除去と時間方向の安定化の設定。
    """

    tool: Annotated[Literal['video-ben3', 'video-rmbg'], Field(description='動画の背景除去')]
    temporal_stability: Annotated[float, Field(ge=0, le=0.9)] = 0.32
    edge_stability: Annotated[float, Field(ge=0, le=0.9)] = 0.42
    small_object_stability: Annotated[float, Field(ge=0, le=0.9)] = 0.55
    small_object_max_area: Annotated[int, Field(ge=0, le=20000)] = 1800


class MatAnyoneOptions(VideoOptions):
    """
    初期マスクから動画マットを作る設定。
    """

    tool: Annotated[Literal['matanyone2'], Field(description='MatAnyone2 の動画マット')]
    initial_mask_mode: Annotated[
        Literal['Auto', 'Alpha channel', 'White foreground', 'Black foreground'],
        Field(description='初期マスクの読み方'),
    ] = 'Auto'
    warmup_frames: Annotated[int, Field(ge=1, le=30)] = 10
    erode_kernel: Annotated[int, Field(ge=0, le=30)] = 8
    dilate_kernel: Annotated[int, Field(ge=0, le=30)] = 8
    max_size: Annotated[int, Field(ge=-1, le=2160)] = 720
    use_anime_line_refinement: Annotated[
        bool,
        Field(
            description='アニメの主線を保持した初期マスクと、フレームごとの主線と境界色の補正を使うか (有効時は収縮・膨張を使わず原寸で処理する)'
        ),
    ] = False


class SAMOptions(VideoOptions):
    """
    対象の説明による切り抜きとカットごとの追跡の設定。
    """

    tool: Annotated[Literal['sam3'], Field(description='SAM 3.1 の動画切り抜き')]
    method: Annotated[Literal['video', 'frame', 'matting'], Field(description='追跡・各フレーム・マットの方式')] = (
        'matting'
    )
    prompt: Annotated[str, Field(min_length=1, pattern=r'\S')] = 'person'
    output_format: Annotated[
        Literal['Transparent WebP', 'Transparent APNG', 'H.264 MP4'],
        Field(description='出力形式'),
    ] = 'H.264 MP4'
    mp4_background: Annotated[
        Literal['BB (Blue Background)', 'GB (Green Background)', 'RB (Red Background)'],
        Field(description='MP4 の背景色'),
    ] = 'BB (Blue Background)'
    should_keep_audio: Annotated[bool, Field(description='MP4 に元動画の音声を引き継ぐか')] = True
    scene_threshold: Annotated[float, Field(ge=0, le=1)] = 0.3
    reset_seconds: Annotated[float, Field(ge=0)] = 0
    max_size: Annotated[int, Field(ge=-1, le=2160)] = 720


class SAMPreviewOptions(BaseModel):
    """
    指定時刻の対象マスクと背景合成のプレビュー設定。
    """

    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    tool: Annotated[Literal['sam3-preview'], Field(description='1フレームのマスクのプレビュー')]
    prompt: Annotated[str, Field(min_length=1, pattern=r'\S')] = 'person'
    preview_seconds: Annotated[float, Field(ge=0)] = 0
    mp4_background: Annotated[
        Literal['BB (Blue Background)', 'GB (Green Background)', 'RB (Red Background)'],
        Field(description='プレビューの背景色'),
    ] = 'BB (Blue Background)'


ToolOptions = Annotated[
    ImageOptions
    | AnimeMatteOptions
    | ColorDeburnOptions
    | ImageAnimeDehaloOptions
    | VideoAnimeDehaloOptions
    | VideoRMBGOptions
    | MatAnyoneOptions
    | SAMOptions
    | SAMPreviewOptions,
    Field(discriminator='tool'),
]


class ResultFile(BaseModel):
    """
    ジョブが返す取得可能なファイル。
    """

    name: Annotated[str, Field(description='結果ファイルの名前')]
    url: Annotated[str, Field(description='Worker を基準とした取得先の相対 URL')]


class JobResponse(BaseModel):
    """
    一時処理の進捗と取得先。Worker の停止で破棄される。
    """

    id: Annotated[str, Field(description='この起動中だけ有効なジョブの識別子')]
    status: Annotated[
        Literal['queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed'],
        Field(description='実行状態'),
    ]
    progress: Annotated[float, Field(ge=0, le=1)] = 0
    message: Annotated[str, Field(description='現在の処理')] = ''
    error: Annotated[str | None, Field(description='失敗した理由')] = None
    files: list[ResultFile] = Field(default_factory=list)
