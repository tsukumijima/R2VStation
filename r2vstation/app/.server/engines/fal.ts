import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities } from '~/.server/engines/capabilities';
import { SubmissionUnknownError } from '~/.server/engines/modelark';
import { estimateCost } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { transfer } from '~/.server/transfer';

import type { Config } from '~/.server/config';
import type { EngineAdapter, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { Take } from '~/.server/schema';

const submissionSchema = z.object({ request_id: z.string().min(1) });
const statusSchema = z.object({ status: z.enum(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED']), queue_position: z.number().int().nonnegative().nullish(), error: z.string().nullish() });
const resultSchema = z.object({ video: z.object({ url: z.string().url() }) });
// data URI を含む JSON のメモリ使用量を抑えるため、ModelArk と同じ64MBの送信上限を使う
// https://fal.ai/docs/documentation/model-apis/fal-cdn#data-uris
export const falRequestMaxBytes = 64 * 1024 * 1024;

/** fal のキュー API を呼ぶ。接続先は設定の baseUrl だけで決まる。 */
export class FalAdapter implements EngineAdapter {
    readonly id = 'fal';
    readonly capabilities = capabilities;
    readonly estimate = estimateCost;
    /** fal の参照表記は Image 1 / Video 1 / Audio 1。
     * @param kind 参照の種類
     * @param number 種類ごとの番号
     * @returns API が使う参照表記
     */
    readonly formatReference = (kind: Parameters<typeof formatReference>[0], number: number): string => formatReference(kind, number).replace(/^@/, '');

    /**
     * @param config fal の接続設定
     */
    constructor(private readonly config: Config['fal']) {}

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
        const ability = capabilities(engine);
        if (engine.draft || draftTaskID) throw new Error('fal は下書きの生成に対応していません。');
        const isImage = engine.model.endsWith('/image-to-video');
        const isReference = engine.model.endsWith('/reference-to-video');
        const counts = { image: 0, video: 0, audio: 0 };
        for (const reference of references) counts[reference.kind]++;
        if (references.length > ability.referenceLimits.total || Object.entries(counts).some(([kind, count]) => count > ability.referenceLimits[kind as PreparedReference['kind']])) throw new Error('このモデルの参照の上限を超えています。参照を減らしてください。');
        if (isImage && (references.length !== 1 || counts.image !== 1)) throw new Error('I2V は参照画像を1枚選んでください。');
        const body: Record<string, unknown> = {
            prompt: take.sentPrompt ?? '', duration: engine.duration, resolution: engine.resolution.toUpperCase(),
            // 展開済みのプロンプトをそのまま送り、サービス側の書き換えを無効にする
            prompt_expansion_mode: 'disabled',
        };
        if (isImage) body.image_url = references[0].url;
        else body.aspect_ratio = engine.ratio === 'Auto' ? 'adaptive' : engine.ratio;
        if (isReference) {
            for (const kind of ['image', 'video', 'audio'] as const) body[`reference_${kind}_urls`] = references.filter((reference) => reference.kind === kind).map((reference) => reference.url);
        }
        const serialized = JSON.stringify(body);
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
            response = await fetch(this.config.baseUrl.replace(/\/$/, '') + suffix, {
                ...init, headers: { Authorization: `Key ${this.config.apiKey}`, 'Content-Type': 'application/json' },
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
