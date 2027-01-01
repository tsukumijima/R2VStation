import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { downloadVideo } from '~/.server/engines/providers/modelark/adapter';
import { mapReferences, prepareReferenceImage } from '~/.server/engines/references';

import type { EngineAdapter, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { EngineSettings, ProviderContext } from '~/.server/engines/providers/types';
import type { Composition, Take } from '~/.server/schema';

const responseSchema = z.object({ code: z.number(), message: z.string().optional(), data: z.unknown().optional() });
const taskSchema = z.object({
    id: z.string().min(1), status: z.string(), message: z.string().nullish(), update_time: z.number().optional(),
    outputs: z.array(z.object({ type: z.string(), id: z.string().min(1), url: z.string().url() })).nullish(),
    usage: z.object({ output_duration: z.coerce.number().nonnegative().nullish() }).passthrough().nullish(),
    billing: z.array(z.object({ charge_type: z.string(), currency: z.string().nullish(), amount: z.coerce.number().nonnegative() })).nullish(),
});

/**
 * @param engine 出力設定
 * @returns 出力1秒あたりの定価 (USD)
 */
export function pricePerSecond(engine: EngineSettings): number {
    return engine.draft || engine.resolution === '480p' ? 0.066 : 0.246;
}

/** マルチ画像生成と下書きからの本生成を Kling のタスク API で扱う。 */
export class KlingAdapter implements EngineAdapter {
    readonly id = 'kling';
    readonly download = downloadVideo;

    /** @param context 接続設定と参照キャッシュの保存先 */
    constructor(private readonly context: ProviderContext) {}

    /**
     * @param references 承認した順の参照
     * @param context 終了通知
     * @returns data URI の接頭辞を含まない Base64 画像
     */
    async prepareReferences(references: Composition['references'], { signal }: { signal: AbortSignal }): Promise<PreparedReference[]> {
        return mapReferences(this.context.config, this.context.dataDirectory, references, signal, async (reference, { filePath, identity }) => {
            if (reference.kind !== 'image') throw new Error('Kling の参照には画像を指定してください。');
            const image = await prepareReferenceImage(filePath, identity, this.context.dataDirectory, {
                cacheTag: 'kling', maxEdge: Infinity, maxBytes: 30_000_000 - 1, minShortEdge: 300, aspectRange: [0.4, 2.5],
                sizeError: '参照画像は短辺300ピクセル以上、縦横比 0.4〜2.5 の画像を選んでください。',
            }, signal);
            return { kind: 'image', url: await readFile(image.filePath, { encoding: 'base64', signal }) };
        });
    }

    /**
     * @param take 承認済みのテイク
     * @param references 送信する画像
     * @param draftVideoID 本生成の元になる出力動画 ID
     * @param signal 終了通知
     * @param startSubmission 課金リクエストの直前に投入状態を記録する処理
     * @returns 状態確認用のタスク ID
     */
    async submit(take: Take, references: PreparedReference[], draftVideoID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission) {
        if (!this.context.config.kling.apiKey.trim()) throw new Error('Kling の API キーが設定されていません。');
        const engine = take.engine;
        if (!engine || engine.model !== 'kling-4.5-preview') throw new Error('Kling のモデルを選んでください。');
        // 画像が欠落したままテキスト生成へ切り替わるのを防ぐ
        if (!draftVideoID && (!take.sentPrompt?.trim() || references.length < 1 || references.length > 9 || references.some((item) => item.kind !== 'image'))) {
            throw new Error('Kling にはプロンプトと1〜9枚の参照画像が必要です。');
        }
        const options = { external_task_id: take.id };
        const body = JSON.stringify(draftVideoID ? { draft_id: draftVideoID, settings: { resolution: '1080p' }, options } : {
            contents: [
                { type: 'prompt', text: take.sentPrompt },
                ...references.map(({ url }, index) => ({ type: 'refer_image', url, id: `image_${index + 1}` })),
            ],
            settings: { resolution: engine.draft ? '480p' : engine.resolution, aspect_ratio: engine.ratio, duration: engine.duration },
            options,
        });
        await startSubmission?.();
        const data = await this.request(`/${draftVideoID ? 'draft' : 'image'}-to-video/${engine.model}`, signal, body);
        const receipt = z.object({ id: z.string().min(1) }).safeParse(data);
        if (!receipt.success) throw new SubmissionUnknownError('Kling のタスク ID を取得できませんでした。履歴を確認してください。');
        return { engineJobId: receipt.data.id };
    }

    /**
     * @param engineJobId タスク ID
     * @param signal 終了通知
     * @param _connection 接続情報 (未使用)
     * @param take 料金換算に使うテイク
     * @returns タスクの状態、出力動画と請求額
     */
    async poll(engineJobId: string, signal: AbortSignal, _connection?: unknown, take?: Take): Promise<PollResult> {
        const data = await this.request('/tasks?task_ids=' + encodeURIComponent(engineJobId), signal);
        const task = z.array(taskSchema).parse(data).find((item) => item.id === engineJobId);
        if (!task) throw new TransientPollError('Kling のタスクがまだ見つかりません。');
        if (task.status === 'submitted') return { status: 'queued' };
        if (task.status === 'processing') return { status: 'running' };
        if (task.status === 'failed') return { status: 'failed', error: task.message ?? 'Kling で生成に失敗しました。' };
        if (task.status !== 'succeeded') return { status: 'unknown' };
        const video = task.outputs?.find((item) => item.type === 'video');
        if (!video) throw new TransientPollError('Kling の出力動画を取得できませんでした。');
        const cash = task.billing?.filter((item) => item.charge_type === 'cash' && item.currency === 'USD');
        const engine = take?.engine;
        // API の請求額には割引を重ねない
        let actualUsd = cash?.length ? cash.reduce((sum, item) => sum + item.amount, 0) : undefined;
        // パッケージ決済や請求情報の省略時は、出力秒数からドル相当額を計上する
        if (actualUsd === undefined && engine) {
            // 料金計算が提供元一覧を読み込むため、アダプターの初期化後に参照する
            const { applyPromotion } = await import('~/.server/engines/pricing');
            const duration = task.usage?.output_duration || engine.duration;
            const submittedAt = take?.job?.submittedAt;
            actualUsd = applyPromotion({ ...engine, duration }, duration * pricePerSecond(engine), submittedAt ? new Date(submittedAt) : new Date()).usd;
        }
        return {
            status: 'succeeded', videoUrl: video.url, draftVideoID: engine?.draft ? video.id : undefined, actualUsd, usage: task.usage ?? undefined,
            providerCompletedAt: task.update_time ? new Date(task.update_time).toISOString() : undefined,
        };
    }

    /**
     * @param endpoint API のパス
     * @param signal 終了通知
     * @param body 投入時のみ送る JSON
     * @returns 成功応答の data
     */
    private async request(endpoint: string, signal: AbortSignal, body?: string): Promise<unknown> {
        const { baseUrl, apiKey } = this.context.config.kling;
        let response: Response;
        try {
            response = await fetch(baseUrl.replace(/\/$/, '') + endpoint, {
                method: body ? 'POST' : 'GET', body, signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            });
        } catch (error) {
            if (body) throw new SubmissionUnknownError('Kling の受付結果が不明です。履歴を確認してください。', { cause: error });
            throw new TransientPollError('Kling の状態を取得できませんでした。', { cause: error });
        }
        // 投入時のサーバー障害は、課金済みの可能性があるため自動再送しない
        if (response.status >= 500 || response.status === 408 || (!body && response.status === 429)) {
            await response.body?.cancel().catch(() => undefined);
            if (body) throw new SubmissionUnknownError(`Kling の受付結果が不明です (${response.status})。履歴を確認してください。`);
            throw new TransientPollError(`Kling の状態を取得できませんでした (${response.status})。`);
        }
        if (!response.ok) throw new Error(`Kling がリクエストを拒否しました (${response.status}): ${await response.text()}`);
        let payload: z.infer<typeof responseSchema>;
        try { payload = responseSchema.parse(await response.json()); }
        catch (error) {
            if (body) throw new SubmissionUnknownError('Kling の受付応答を読み取れませんでした。履歴を確認してください。', { cause: error });
            throw new TransientPollError('Kling の状態を読み取れませんでした。', { cause: error });
        }
        if (payload.code !== 0) throw new Error(`Kling (${payload.code}): ${payload.message ?? 'リクエストが拒否されました。'}`);
        return payload.data;
    }
}
