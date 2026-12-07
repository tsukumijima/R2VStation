# R2VStation Worker

CUDA 対応 GPU で画像の背景除去と動画の切り抜きを実行する HTTP サーバーです。  
作品フォルダへの保存はアプリが担当し、Worker は入力と結果を一時領域で扱います。

## 起動

NVIDIA GPU を持つ Linux マシンで動かします。  
Python 3.13、NVIDIA ドライバー、`ffmpeg` と `ffprobe` が必要です。  
常駐させず、使うときだけこのディレクトリで次のコマンドを実行してください。

```bash
uv sync
uv run task serve
```

既定のポートは 10602 です。API の詳細は `/docs` で確認できます。

モデルは最初の処理時に取得します。  
BEN3 は公開版の [FP16 safetensors (約 221MB)](https://huggingface.co/StudioYebisu-ship-it/BEN3-safetensors-ComfyUI) を自動で取得します。  
RMBG 2.0 と SAM 3.1 は Hugging Face の利用申請とログインが必要です。

モデルの取得には Hugging Face の標準キャッシュを使います。  
MatAnyone2 は公式の GitHub Releases から取得し、同じキャッシュ配下の `matanyone2/pretrained_models/` に保存します。

BEN3 と RMBG 2.0 はそれぞれ処理後5分間保持し、未使用時間を超えたモデルから解放します。  
`.env` または環境変数の `MODEL_IDLE_SECONDS` で保持時間を秒単位で変更できます。  
続けて何度も処理する場合は長くすると、モデルを読み込み直す待ち時間を減らせます。

SAM 3.1 と MatAnyone2 は処理ごとの子プロセスで実行し、終了時にモデルも解放します。  
これらの処理を始める前には、GPU メモリを空けるために BEN3 と RMBG 2.0 も解放します。  
Linux では、モデルの解放後と各ジョブの終了後に使わなくなったメモリを OS へ返し、待機中の Worker の RAM の使用量を抑えます。  
GPU を使うジョブは1件ずつ実行し、後続のジョブとプレビューは待ち行列に入ります。

## ジョブ API

すべての処理は同じジョブ API を使います。`options` は JSON 文字列で送ります。

| メソッド・パス | 入力 | 出力 |
| --- | --- | --- |
| `POST /api/jobs` | multipart の `file`、`options`、任意の `initial_cutout` | 202、ジョブの状態 |
| `GET /api/jobs/{id}` | ジョブの識別子 | 状態・進捗・エラー・結果の取得先 |
| `GET /api/jobs/{id}/files/{name}` | 成功したジョブの `files` にあるファイル名 | ファイル本体 |
| `DELETE /api/jobs/{id}` | ジョブの識別子 | 取消要求後の状態 |
| `GET /api/health` | なし | バージョン・稼働時間・`has_gpu`・`loaded_models` |

BEN3 による画像の背景除去は、次のリクエストで開始します。

```bash
curl http://localhost:10602/api/jobs \
  -F 'file=@sample.jpg' \
  -F 'options={"tool":"image-ben3"}'
```

レスポンスの `id` で進捗を取得してください。  
`status` は `queued`、`running`、`cancelling`、`cancelled`、`succeeded`、`failed` のいずれかで、`progress` は 0〜1 です。  
成功すると `files` に `name` と Worker を基準とした相対 URL が入ります。失敗の理由は `error` に入ります。

BEN3 と RMBG 2.0 の取り消しは、実行中のモデルのロードやフレームの推論が終わった時点で反映されます。  
FFmpeg、SAM、MatAnyone2 は子プロセスとその子孫プロセスを終了させます。  
完了済みのジョブに取り消しを送った場合は結果を保持し、同じ状態を返します。  
入力・中間ファイル・結果とジョブの識別子は Worker の終了まで有効で、終了時に破棄します。

## 処理設定

`tool` は必須です。出力形式と背景色の値は表の下に記載しています。  
画像は `result.png`、動画は選択した形式に応じて `result.webp`、`result.apng`、`result.mp4` のいずれかを返します。

| `tool` | 設定と既定値 | 補助ファイル |
| --- | --- | --- |
| `image-ben3` / `image-rmbg` | 追加設定なし | なし |
| `image-anime-matte` | `should_decontaminate=true` | なし |
| `image-color-deburn` | `preset="standard"`、`strength=1` | なし |
| `video-ben3` / `video-rmbg` | `temporal_stability=0.32`、`edge_stability=0.42`、`small_object_stability=0.55`、`small_object_max_area=1800` | なし |
| `matanyone2` | `initial_mask_mode="Auto"`、`warmup_frames=10`、`erode_kernel=8`、`dilate_kernel=8`、`max_size=720`、`use_anime_line_refinement=false` | `initial_mask.png` |
| `sam3` | `method="matting"`、`prompt="person"`、`should_keep_audio=true`、`scene_threshold=0.3`、`reset_seconds=0`、`max_size=720` | `processing.json` |
| `sam3-preview` | `prompt="person"`、`preview_seconds=0`、背景色は青 | `mask.png` と `preview.png` |

動画の共通設定は次のとおりです。

- `output_format`: `"Transparent WebP"` / `"Transparent APNG"` / `"H.264 MP4"`。既定は WebP、SAM は MP4
- `mp4_background`: `"BB (Blue Background)"` / `"GB (Green Background)"` / `"RB (Red Background)"`。既定は緑、SAM とプレビューは青

SAM の出力が MP4 の場合は、`should_keep_audio` で元の音声を保持するか指定します。  
BEN3、RMBG 2.0、MatAnyone2 の動画と、透過形式は無音です。  
`sam3-preview` も通常のジョブとして送信し、指定時刻のマスクと背景合成画像を取得します。

`method` は `"video"` (追跡)、`"frame"` (各フレーム独立)、`"matting"` (SAM の追跡と MatAnyone2) の3方式です。  
`scene_threshold` は 0〜1 で、0 はカット検出を無効にします。`reset_seconds` は再指定の間隔で、0 はカット時だけ再指定します。  
`max_size` は -1〜2160 の短辺上限です。-1 と 0 はリサイズを無効にし、入力の短辺が上限以下の場合もリサイズを省きます。

BEN3 と RMBG 2.0 の3つの安定化設定は 0〜0.9、`small_object_max_area` は 0〜20000 です。  
MatAnyone2 の `warmup_frames` は1〜30、収縮と膨張のカーネルサイズは0〜30です。  
`initial_cutout` を添付すると、自動の RMBG マスクより優先します。`initial_mask_mode` は `"Auto"` / `"Alpha channel"` / `"White foreground"` / `"Black foreground"` です。

`image-anime-matte` はアニメ調の画像向けで、RMBG 2.0 と BEN3 の両方で推論し、細い主線や毛先を残しながら髪の輪の内側のような背景も透明にします。  
`should_decontaminate` を `false` にすると、輪郭の半透明画素の色を補正せず元の色のまま返します。  
背景を除去済みの透過画像を入力した場合、元から透明な部分は透明のまま、半透明の部分は元の透明度を引き継ぎ、元より不透明にはなりません。  
縦横どちらかが 32766px を超える画像は処理できません。

`image-color-deburn` は、GPT-Image などで生成したアニメ調の画像の塗りに出る細かな色ムラと横縞を均します。  
主線・色の境目 (明るさがほぼ同じで色味だけが違う塗りの境目を含む)・瞳のような細かい描き込み・頬の赤みは元の色のまま残し、アルファも変えません。

補正するのはアルファが 240 を超えるほぼ不透明な画素だけで、半透明と透明の画素は色も入力のまま返します。  
そのため、背景を除去した画像に使うと、輪郭の半透明画素に触れずにキャラクターの塗りだけが整います。  
背景付きの画像では、空のような背景の階調も均されます。

`preset` は `"standard"` (GPT-Image 向けの強さ) か `"gentle"` (陰影や環境光の色を残し、色の揺れを主に均す弱めの強さ) です。  
`strength` は 0〜1 の適用量です。0 では補正せず、PNG の入力はそのままのファイルを返します。  
結果は8ビットの RGBA PNG で、16ビットの PNG (グレースケールを含む) や PNG 以外の形式の入力も、明るさの範囲を保ったまま8ビットの RGBA に変換してから補正します。

MatAnyone2 の `use_anime_line_refinement` を `true` にすると、先頭フレームを `image-anime-matte` と同じ処理で切り抜いて初期マスクにし、各フレームの主線と輪郭の色も補正します。  
細い主線と髪の隙間を保つため、収縮・膨張の設定と `max_size` を使わず原寸で処理します。  
1080p の動画では GPU メモリの使用量が 720p で処理する既定の設定の約4倍 (48フレームで約 14GB) になり、処理時間も長くなります。  
動画のフレームは1枚ずつ読み込んで推論するため、RAM の使用量は動画の長さによらずほぼ一定です。  
`initial_cutout` を添付した場合は、添付した初期マスクを使い、各フレームの補正だけを適用します。

## 依存と品質チェック

`uv sync` はビルド済み wheel だけを使います。`pyproject.toml` の `no-build = true` でソースビルドを禁止しています。  
配布元に wheel がない SAM と一部の依存パッケージは `tools/wheels/` に同梱しています。  
取得元とバージョンは同ディレクトリの README を参照してください。  
MatAnyone2 の推論ソースとライセンスは `tools/MatAnyone2/` にあります。Gradio は Worker の依存に含みません。

```bash
uv run task lint
uv run task format
uv run task test
```

## ライセンス

BEN3 のモデル定義と公開チェックポイントに関するライセンスは [tools/BEN3/](tools/BEN3/) にあります。
