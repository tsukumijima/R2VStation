import { createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { falModels } from '~/.server/engines/providers/fal/models';
import { mapReferences, prepareReferenceImage, readDataUri, referenceContentType } from '~/.server/engines/references';
import { transfer } from '~/.server/transfer';

import type { EngineAdapter, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { ReferenceDelivery } from '~/.server/engines/references';
import type { Composition, Take } from '~/.server/schema';

const submissionSchema = z.object({ request_id: z.string().min(1) });
const statusSchema = z.object({ status: z.enum(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED']), queue_position: z.number().int().nonnegative().nullish(), error: z.string().nullish() });
const resultSchema = z.object({ video: z.object({ url: z.string().url() }) });
// data URI を含む JSON のメモリ使用量を抑えるため、ModelArk と同じ64MBの送信上限を使う
// https://fal.ai/docs/documentation/model-apis/fal-cdn#data-uris
export const falRequestMaxBytes = 64 * 1024 * 1024;

/** fal のキュー API を呼ぶ。接続先は設定の baseUrl だけで決まる。 */
export class FalAdapter implements EngineAdapter {
    readonly id = 'fal';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(private readonly context: ProviderContext) {}

    /** 変換済みの画像と、元の動画・音声を data URI にする。
     * https://fal.ai/models/minimax/h3-max/reference-to-video/api#files
     * @param references 固定した参照の並び
     * @param context 終了通知 (fal は配信口を使わない)
     * @returns API に送る参照
     */
    async prepareReferences(references: Composition['references'], { signal }: { delivery: ReferenceDelivery; signal: AbortSignal }): Promise<PreparedReference[]> {
        let dataUriBytes = 0;
        return mapReferences(this.context.config, this.context.dataDirectory, references, signal, async (reference, file) => {
            // fal の OpenAPI に画像の辺・画素数・単体容量の上限がないため、アプリの送信上限64MBに収まる大きさにする
            // https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=minimax/h3-max/reference-to-video
            const filePath = reference.kind === 'image' ?
                (await prepareReferenceImage(file.filePath, file.identity, this.context.dataDirectory, { cacheTag: 'fal', maxEdge: Infinity, maxBytes: Math.floor((falRequestMaxBytes - 1024) * 3 / 4) }, signal)).filePath :
                file.filePath;
            const contentType = referenceContentType(filePath);
            // 音声は ModelArk と同じ15MBを上限とし、画像と動画は下の送信全体の上限で抑える
            const size = (await stat(filePath)).size;
            if (reference.kind === 'audio' && size > 15 * 1024 * 1024) throw new Error(`参照のファイルが大きすぎます。「${path.basename(filePath)}」を15MB以下に圧縮してください。`);
            // Base64 化後の合計を読み込み前に確認し、送信上限内の参照だけをメモリに載せる
            dataUriBytes += Math.ceil(size / 3) * 4 + `data:${contentType};base64,`.length;
            if (dataUriBytes > falRequestMaxBytes) throw new Error('参照のファイルが大きすぎます。参照を減らすか圧縮して、送信データを64MB以下にしてください。');
            return { kind: reference.kind, url: await readDataUri(filePath, contentType) };
        });
    }

    /** 承認済みの入力をモデルのキューへ投入する。
     * @param take 固定した入力
     * @param references data URI にした参照
     * @param draftTaskID 下書きのタスク ID (fal は未対応)
     * @param signal 終了通知
     * @returns 再起動後も状態確認に使えるタスクのパス
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal): Promise<{ engineJobId: string }> {
        const engine = take.engine;
        if (!engine || engine.engineId !== this.id) throw new Error('fal のエンジン設定がありません。');
        const model = falModels.find((item) => item.id === engine.model);
        if (!model) throw new Error('fal ではこのモデルを使えません。');
        if (engine.draft || draftTaskID) throw new Error('fal は下書きの生成に対応していません。');
        const limits = model.capabilities.referenceLimits;
        const counts = { image: 0, video: 0, audio: 0 };
        for (const reference of references) counts[reference.kind]++;
        if (references.length > limits.total || Object.entries(counts).some(([kind, count]) => count > limits[kind as PreparedReference['kind']])) throw new Error('このモデルの参照の上限を超えています。参照を減らしてください。');
        const serialized = JSON.stringify(model.buildRequest(engine, take.sentPrompt ?? '', references));
        const bytes = Buffer.byteLength(serialized);
        if (bytes > falRequestMaxBytes) throw new Error('参照のファイルが大きすぎます。参照を減らすか圧縮して、送信データを64MB以下にしてください。');
        // 毎秒128KiBのアップロード時間に応答待ち30秒を加え、送信量に応じた待ち時間を確保する
        const timeoutMs = 30000 + Math.ceil(bytes / (128 * 1024)) * 1000;
        const result = await this.request('/' + engine.model, { method: 'POST', body: serialized, signal }, submissionSchema, timeoutMs);
        // 公式 JS クライアントと同じく、状態と結果はサブパスを外したモデルのルートで取得する
        // https://github.com/fal-ai/fal-js/blob/main/libs/client/src/queue.ts
        return { engineJobId: engine.model.split('/').slice(0, 2).join('/') + '/requests/' + encodeURIComponent(result.request_id) };
    }

    /** キューの状態を確認し、完了したら結果の動画 URL を取得する。
     * @param engineJobId 保存したタスクのパス
     * @param signal 終了通知
     * @returns 正規化した状態と結果
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        const task = await this.request('/' + engineJobId + '/status', { signal }, statusSchema);
        if (task.status === 'IN_QUEUE') return { status: 'queued', queuePosition: task.queue_position ?? undefined };
        if (task.status === 'IN_PROGRESS') return { status: 'running' };
        if (task.error) return { status: 'failed', error: task.error };
        const result = await this.request('/' + engineJobId, { signal }, resultSchema);
        return { status: 'succeeded', videoUrl: result.video.url };
    }

    /** 結果を一時ファイルへストリームで保存する。
     * @param url 結果の URL
     * @param destination 未作成の保存先
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        const response = await transfer(url, { signal });
        if (!response.ok || !response.body) throw new Error(`動画の取得に失敗しました (${response.status})。`);
        await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(destination, { flags: 'wx' }), { signal });
    }

    /** キュー API の応答を検証し、受付不明と再試行できる通信の失敗を区別する。
     * @param suffix キューのパス
     * @param init リクエストの設定
     * @param schema 応答のスキーマ
     * @param timeoutMs 送信と応答を待つ時間
     * @returns 検証した応答
     */
    private async request<T>(suffix: string, init: RequestInit, schema: z.ZodType<T>, timeoutMs = 30000): Promise<T> {
        const isSubmission = init.method === 'POST';
        let response: Response;
        try {
            response = await fetch(this.context.config.fal.baseUrl.replace(/\/$/, '') + suffix, {
                ...init, headers: { Authorization: `Key ${this.context.config.fal.apiKey}`, 'Content-Type': 'application/json' },
                signal: AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)]),
            });
        } catch (error) {
            if (isSubmission) throw new SubmissionUnknownError('fal に投入できたか確認できません。fal の履歴を確認してください。', { cause: error });
            throw new TransientPollError('fal の状態を取得できませんでした。通信の回復を待って再試行します。', { cause: error });
        }
        // 受付後の障害では再投入せず、状態確認の一時的な失敗だけを既存の処理で再試行する
        if (response.status >= 500 || (!isSubmission && response.status === 429)) {
            await response.body?.cancel();
            if (isSubmission) throw new SubmissionUnknownError(`fal に投入できたか確認できません (${response.status})。fal の履歴を確認してください。`);
            throw new TransientPollError(`fal の状態を取得できませんでした (${response.status})。しばらく待って再試行します。`);
        }
        if (!response.ok) throw new Error(`fal がリクエストを拒否しました (${response.status}): ${await response.text()}`);
        try { return schema.parse(await response.json()); }
        catch (error) {
            if (isSubmission) throw new SubmissionUnknownError('fal の受付応答を読み取れませんでした。fal の履歴を確認してください。', { cause: error });
            if (error instanceof TypeError) throw new TransientPollError('fal の応答を受信できませんでした。通信の回復を待って再試行します。', { cause: error });
            throw error;
        }
    }
}
