# R2VStation

動画生成 AI で映像作品を作るための、個人用の制作ツールです。  
名称の R2V は Reference to Video の略で、参照画像・参照動画からの動画生成を中心に、プロンプトと参照の編集、生成ジョブの投入、テイクの選別、素材の下処理を、作品フォルダの中で一貫して行えます。

生成の入力画面であるだけでなく、制作の判断を残す記録の場でもあります。  
なぜそのプロンプト・参照・レイアウトを選んだのかという設計意図と、人間がテイクに付けた評価を同じ作品フォルダに積み重ねられます。  
人間と AI エージェントが作業を引き継ぎながら、AI の判断を人間の価値観と審美眼に合わせていけます。

## 特徴

- 作品フォルダ内のファイルと、その横に配置される JSON が正本です。  
  エクスプローラーでファイルをリネーム・移動・削除しても、画面と記録が追従します。
- プロンプト内の参照は、各参照に結び付いたチップとして扱われます。  
  参照の並び順を変更すると、本文中の番号がすべて振り直されます。
- 同じ画面から複数の生成エンジンへジョブを投入できます。  
  課金が発生するエンジンでは、生成ボタンの隣に日本円換算の見積もりが表示されます。
- プロンプトには書かない設計意図 (感情の背景、所作や参照を選んだ理由、あえて省いた要素) を、セッションごとにバージョンを付けて記録できます。  
  各テイクは生成した時点のバージョンに結び付いているため、後から意図を書き直しても、当時の意図と人間の評価を並べて比較できます。
- 生成した動画ごとに、カットの変化と動きの量から代表フレームを選んだタイル画像が自動で作成されます。  
  動画を再生しなくても、構成を一目で比較できます。
- PC とスマートフォンの両方から利用できます。  
  MCP サーバーを内蔵しており、AI エージェントからも同じ操作ができます。

## 対応プロバイダ・モデル

動画生成と画像生成の両方に対応しています。  
プロバイダごとに公式 API を直接利用する構成を基本としており、各プロバイダの API キーを設定画面に登録するだけで切り替えて利用できます。

### 動画生成

| プロバイダ | 対応モデル | 主な参照入力 |
|---|---|---|
| ModelArk (BytePlus) | Seedance 2.6 / Seedance 2.6 Flash / Seedance 2.5 / Seedance 2.5 Flash / Seedance 2.0 | 画像・動画・音声 |
| Alibaba Cloud (Model Studio) | HappyWan / HappyWan Prime | 画像・動画・音声 |
| fal.ai | H3 / H3 Max / H3 Max Turbo (MiniMax) / Kling 4.5 Preview / HappyWan / HappyWan Prime | 画像・動画・音声 (Kling は画像最大9枚) |
| WaveSpeedAI | MAGI-2.5 / MAGI-2 (Sand AI) / Kling 4.5 Preview / HappyWan / HappyWan Prime | 画像・動画・音声 (Kling は画像最大9枚) |
| Higgsfield | MAGI-2.5 / MAGI-2 (Sand AI) / Kling 4.5 Preview / HappyWan / HappyWan Prime | 画像・動画・音声 (Kling は画像最大9枚) |

fal.ai と Higgsfield の Kling 4.5 Preview では、480p の下書きを確認してから、気に入ったテイクだけを別料金で 1080p に本生成できます。  
Higgsfield では参照画像を指定の縦横比で1枚にまとめて先頭フレームに使うため、動画の冒頭に参照画像が映る場合があります。

### 画像生成

| プロバイダ | 対応モデル | 主な参照入力 |
|---|---|---|
| OpenAI | GPT Image 2.6 Flare / GPT Image 2.6 Sunburst | 画像 (最大16枚) |
| Google (Gemini API) | Nano Banana 3 / Nano Banana 2.1 / Nano Banana 2 Lite | 画像 (モデルにより最大14〜18枚) |

## 構成

| ディレクトリ | 内容 |
|---|---|
| `r2vstation/` | 画面・サーバー・MCP サーバー (React Router v7) |
| `r2vstation-worker/` | NVIDIA GPU を搭載したマシンで動作し、背景除去や動画の切り抜きを行う Worker (FastAPI) |
| `docs/` | 仕様書 |

## 起動

アプリには Node.js 22 以降と yarn 1 が必要です。

```bash
cd r2vstation
yarn install
yarn dev
```

ブラウザで `http://localhost:10600/` を開きます。

本番環境では `yarn build` に続けて `yarn start` を実行し、ブラウザで `http://localhost:10601/` を開きます。

Worker には Python 3.13 と uv が必要です。  
利用時のみ手動で起動します。  
既定のポートは 10602 です。

```bash
cd r2vstation-worker
uv sync
uv run task serve
```
