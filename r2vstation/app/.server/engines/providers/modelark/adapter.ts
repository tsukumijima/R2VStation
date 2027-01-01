import { createWriteStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { modelArkModels, seedanceDraftExpiresAt } from '~/.server/engines/providers/modelark/models';
import { mapReferences, prepareReferenceImage, probeVideoStreams, readDataUri, referenceCacheDirectory, transcodeReference } from '~/.server/engines/references';
import { transfer } from '~/.server/transfer';

import type { EngineAdapter, GenerationConnection, PollResult, PreparedReference, ReferencePreparation, StartSubmission } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Composition, Take } from '~/.server/schema';

const taskSchema = z.object({
    id: z.string(), status: z.string().optional(),
    content: z.object({ video_url: z.string().url().optional() }).optional(),
    usage: z.object({ completion_tokens: z.number().nonnegative().optional() }).optional(),
    error: z.object({ message: z.string() }).optional(),
    created_at: z.number().optional(), updated_at: z.number().optional(),
});

/** ModelArk のタスク API を呼ぶ。実行先は設定の baseUrl だけで決まる。 */
export class ModelArkAdapter implements EngineAdapter {
    readonly id = 'modelark';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(private readonly context: ProviderContext) {}

    /** 画像と音声は data URI にし、参照動画は投入の間だけ開く配信口から公開する。
     * @param references 固定した参照の並び
     * @param context この投入が所有する動画の配信口と終了通知
     * @returns API に送る参照
     */
    async prepareReferences(references: Composition['references'], { delivery, signal, engine }: ReferencePreparation): Promise<PreparedReference[]> {
        const videos: string[] = [];
        const prepared = await mapReferences(this.context.config, this.context.dataDirectory, references, signal, async (reference, { filePath, identity }) => {
            if (reference.kind === 'image') {
                // ModelArk の公式仕様に従い、短辺300ピクセル以上・縦横比 0.4〜2.5・各辺6000px以下・画像1枚30MB未満に収める
                // https://docs.byteplus.com/en/docs/modelark/create-video-generation-task-api?redirect=1
                const image = await prepareReferenceImage(filePath, identity, this.context.dataDirectory, {
                    cacheTag: 'modelark', maxEdge: 6000, maxBytes: 30 * 1000 * 1000 - 1, minShortEdge: 300, aspectRange: [0.4, 2.5],
                    shouldTrimReferenceMargins: engine?.shouldTrimReferenceMargins,
                    sizeError: '参照画像は短辺300ピクセル以上、縦横比 0.4〜2.5 の画像を選んでください。',
                }, signal);
                return { kind: 'image', url: await readDataUri(image.filePath, image.contentType) };
            }
            if (reference.kind === 'video') {
                const streams = await probeVideoStreams(filePath, signal);
                const video = streams.find((stream) => stream.codec_type === 'video');
                const audio = streams.find((stream) => stream.codec_type === 'audio');
                const [frames, seconds] = (video?.avg_frame_rate ?? '0/1').split('/').map(Number);
                const fps = frames / seconds;
                const width = video?.width ?? 0;
                const height = video?.height ?? 0;
                // ModelArk の公開仕様で受理される動画だけを、一時公開の対象にする
                if (!['.mp4', '.mov'].includes(path.extname(filePath).toLowerCase()) || (await stat(filePath)).size > 200 * 1024 * 1024 ||
                    !['h264', 'hevc'].includes(video?.codec_name ?? '') || (audio && !['aac', 'mp3'].includes(audio.codec_name ?? '')) ||
                    !Number.isFinite(fps) || fps < 24 || fps > 60 || Math.min(width, height) < 300 || Math.max(width, height) > 6000 ||
                    width / height < 0.4 || width / height > 2.5 || width * height < 407696 || width * height > 8295044) {
                    throw new Error('参照動画を ModelArk 対応の MP4 / MOV にしてください。映像は H.264 / H.265、24〜60fps、短辺300ピクセル以上、200MB以下が必要です。');
                }
                videos.push(filePath);
                return { kind: 'video', url: '' };
            }
            // API が対応する音声形式は再エンコードせず、そのまま data URI へ変換する
            const extension = path.extname(filePath).toLowerCase();
            if (['.wav', '.mp3'].includes(extension)) {
                const bytes = await readFile(filePath);
                if (bytes.length > 15 * 1024 * 1024) throw new Error('参照音声は15MB以下にしてください。');
                return { kind: 'audio', url: `data:audio/${extension.slice(1)};base64,${bytes.toString('base64')}` };
            }
            const destination = path.join(referenceCacheDirectory(this.context.dataDirectory), identity.fingerprint + '-mp3-192k.mp3');
            await transcodeReference(filePath, destination, ['-vn', '-codec:a', 'libmp3lame', '-b:a', '192k'], signal);
            return { kind: 'audio', url: await readDataUri(destination, 'audio/mp3') };
        });
        if (videos.length > 0) {
            const urls = await delivery.start(videos, signal);
            let index = 0;
            for (const reference of prepared) if (reference.kind === 'video') reference.url = urls[index++];
        }
        return prepared;
    }

    /** 入力を API の content 配列へ変えて投入する。
     * @param take 承認済みの固定入力
     * @param references 送信可能な参照
     * @param draftTaskID 本生成の元になる下書きのタスク ID
     * @param signal 終了通知
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 作成したタスクの ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        if (!take.engine) throw new Error('生成テイクのエンジン設定がありません。');
        const model = modelArkModels.find((item) => item.id === take.engine!.model);
        if (!model) throw new Error('ModelArk ではこのモデルを使えません。');
        const modelId = model.apiModel;
        const content: Record<string, unknown>[] = [{ type: 'text', text: take.sentPrompt ?? '' }];
        for (const reference of references) content.push({ type: `${reference.kind}_url`, [`${reference.kind}_url`]: { url: reference.url }, role: `reference_${reference.kind}` });
        // 本生成では下書きのタスクだけを指定し、変更できない入力項目を再送しない
        const body = draftTaskID ? { model: modelId, content: [{ type: 'draft_task', draft_task: { id: draftTaskID } }], resolution: take.engine.resolution.toLowerCase() } : {
            model: modelId, content, resolution: take.engine.draft ? '480p' : take.engine.resolution.toLowerCase(),
            ratio: take.engine.ratio, duration: take.engine.duration, generate_audio: take.engine.generateAudio, draft: take.engine.draft || undefined,
        };
        const serialized = JSON.stringify(body);
        if (Buffer.byteLength(serialized) > 64 * 1024 * 1024) throw new Error('参照を含む送信データが64MBを超えています。参照を減らしてください。');
        await startSubmission?.();
        const result = await this.request('', { method: 'POST', body: serialized, signal });
        return { engineJobId: result.id };
    }

    /** タスクの現在の状態と結果 URL を取得する。
     * @param engineJobId タスク ID
     * @param signal 終了通知
     * @param _connection 接続情報 (ModelArk では未使用)
     * @param take 下書きかどうかを判定するテイク
     * @returns 正規化した状態と実績トークン数
     */
    async poll(engineJobId: string, signal: AbortSignal, _connection?: GenerationConnection, take?: Take): Promise<PollResult> {
        const task = await this.request('/' + encodeURIComponent(engineJobId), { signal });
        const status = task.status === 'queued' || task.status === 'running' || task.status === 'succeeded' ? task.status :
            ['failed', 'cancelled'].includes(task.status ?? '') ? 'failed' : 'unknown';
        const providerCompletedAt = status === 'succeeded' && task.updated_at ? new Date(task.updated_at * 1000).toISOString() : undefined;
        // ローカルの投入時刻とタスク作成時刻が期限延長の境界をまたぐ場合も、提供元の作成時刻を優先する
        const draftExpiresAt = take?.engine?.draft && task.created_at !== undefined ? seedanceDraftExpiresAt(task.created_at * 1000) : undefined;
        return { status, providerCompletedAt, draftExpiresAt, videoUrl: task.content?.video_url, tokens: task.usage?.completion_tokens, error: task.error?.message ?? (status === 'failed' ? `タスクの状態: ${task.status}` : undefined) };
    }

    /** 結果をメモリへ全量保持せず、一時ファイルへ保存する。
     * @param url 結果の URL
     * @param destination 保存先の一時ファイルのパス (未作成)
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        await downloadVideo(url, destination, signal);
    }

    /** API の応答を検証し、失敗理由を呼び出し元へ返す。
     * @param suffix タスク ID 部分
     * @param init リクエストの設定
     * @returns 検証済みのタスク
     */
    private async request(suffix: string, init: RequestInit) {
        const timeout = init.method === 'POST' && typeof init.body === 'string'
            ? 30000 + Math.ceil(Buffer.byteLength(init.body) / (128 * 1024)) * 1000
            : 30000;
        let response: Response;
        // 受付前の拒否と、受付後に応答だけを失った可能性のある失敗を区別する
        try {
            response = await fetch(this.context.config.modelark.baseUrl.replace(/\/$/, '') + '/contents/generations/tasks' + suffix, {
                ...init, headers: { Authorization: `Bearer ${this.context.config.modelark.apiKey}`, 'Content-Type': 'application/json' },
                signal: AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(timeout)]),
            });
        } catch (error) {
            if (init.method === 'POST') throw new SubmissionUnknownError('投入できたか確認できません。エンジン側の履歴を確認してください。自動で再投入は行いません。', { cause: error });
            throw new TransientPollError('タスクの状態を取得できませんでした。通信の回復を待って再試行します。', { cause: error });
        }
        if (init.method === 'POST' && response.status >= 500) {
            await response.body?.cancel();
            throw new SubmissionUnknownError(`投入できたか確認できません (${response.status})。エンジン側の履歴を確認してください。`);
        }
        // 状態確認の混雑とサーバー障害は、受付済みのタスクを保持したまま再試行する
        if (init.method !== 'POST' && (response.status >= 500 || response.status === 429)) {
            await response.body?.cancel();
            throw new TransientPollError(`タスクの状態を取得できませんでした (${response.status})。しばらく待って再試行します。`);
        }
        if (!response.ok) throw new Error(`ModelArk がリクエストを拒否しました (${response.status}): ${await response.text()}`);
        try { return taskSchema.parse(await response.json()); }
        catch (error) {
            if (init.method === 'POST') throw new SubmissionUnknownError('受付の応答を読み取れませんでした。エンジン側の履歴を確認してください。', { cause: error });
            // 応答の受信中に切れた通信は再試行し、JSON やスキーマの不整合は停止理由として返す
            if (error instanceof TypeError) throw new TransientPollError('タスクの状態を受信できませんでした。通信の回復を待って再試行します。', { cause: error });
            throw error;
        }
    }
}

/** 期限付きの URL から動画を取得し、一時障害は URL を取り直すために伝える。
 * @param url 結果の URL
 * @param destination 未作成の保存先
 * @param signal 終了通知
 */
export async function downloadVideo(url: string, destination: string, signal: AbortSignal): Promise<void> {
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
    let response: Response;
    try { response = await transfer(url, { signal: downloadSignal }); }
    catch (error) { throw new TransientPollError('動画の取得中に通信が途切れました。', { cause: error }); }
    if (!response.ok || !response.body) {
        // レスポンスの破棄で AbortError が発生しても、取得の再試行は HTTP ステータスで判定する
        await response.body?.cancel().catch(() => undefined);
        const message = `動画の取得に失敗しました (${response.status})。`;
        if ([403, 404, 429].includes(response.status) || response.status >= 500) {
            const seconds = Number(response.headers.get('retry-after'));
            const retryAfterMs = seconds > 0 ? Math.min(seconds * 1000, 300000) : undefined;
            throw new TransientPollError(message, { retryAfterMs });
        }
        throw new Error(message);
    }
    try {
        await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(destination, { flags: 'wx' }), { signal: downloadSignal });
    } catch (error) {
        if (['EACCES', 'ENOSPC', 'EPERM', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        throw new TransientPollError('動画のダウンロードが途中で中断されました。', { cause: error });
    }
}
