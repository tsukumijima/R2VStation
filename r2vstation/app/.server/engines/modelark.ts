import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities } from '~/.server/engines/capabilities';
import { estimateCost } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { transfer } from '~/.server/transfer';

import type { Config } from '~/.server/config';
import type { EngineAdapter, GenerationProject, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { Take } from '~/.server/schema';

const taskSchema = z.object({
    id: z.string(), status: z.string().optional(),
    content: z.object({ video_url: z.string().url().optional() }).optional(),
    usage: z.object({ completion_tokens: z.number().nonnegative().optional() }).optional(),
    error: z.object({ message: z.string() }).optional(),
    updated_at: z.number().optional(),
});
const models = {
    'seedance-2.5': 'dreamina-seedance-2-5-260628',
    'seedance-2.5-flash': 'dreamina-seedance-2-5-flash-261115',
    'seedance-2.0': 'dreamina-seedance-2-0-260128',
};

/** 受付の有無を確定できず、自動再投入してはいけない通信の失敗。 */
export class SubmissionUnknownError extends Error {}

/** ModelArk のタスク API を呼ぶ。実行先は設定の baseUrl だけで決まる。 */
export class ModelArkAdapter implements EngineAdapter {
    readonly id = 'modelark';
    readonly capabilities = capabilities;
    /** ModelArk の番号表記は種類名と番号を続ける。
     * @param kind 参照の種類
     * @param number 種類ごとの番号
     * @returns API が使う参照表記
     */
    readonly formatReference = (kind: Parameters<typeof formatReference>[0], number: number): string => formatReference(kind, number).replace(' ', '');
    readonly estimate = estimateCost;

    /**
     * @param config ModelArk の接続設定
     */
    constructor(private readonly config: Config['modelark']) {}

    /** 入力を API の content 配列へ変えて投入する。
     * @param take 承認済みの固定入力
     * @param references 送信可能な参照
     * @param draftTaskID 本生成の元になる下書きのタスク ID
     * @param signal 終了通知
     * @param _project Runway 用の作品情報
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 作成したタスクの ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, _project?: GenerationProject, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        if (!take.engine) throw new Error('生成テイクのエンジン設定がありません。');
        if (!(take.engine.model in models)) throw new Error('ModelArk ではこのモデルを使えません。');
        const modelId = models[take.engine.model as keyof typeof models];
        const content: Record<string, unknown>[] = [{ type: 'text', text: take.sentPrompt ?? '' }];
        for (const reference of references) content.push({ type: `${reference.kind}_url`, [`${reference.kind}_url`]: { url: reference.url }, role: `reference_${reference.kind}` });
        // 本生成では下書きのタスクだけを指定し、変更できない入力項目を再送しない
        const body = draftTaskID ? { model: modelId, content: [{ type: 'draft_task', draft_task: { id: draftTaskID } }], resolution: '1080p' } : {
            model: modelId, content, resolution: take.engine.draft ? '480p' : take.engine.resolution,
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
     * @returns 正規化した状態と実績トークン数
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        const task = await this.request('/' + encodeURIComponent(engineJobId), { signal });
        const status = task.status === 'queued' || task.status === 'running' || task.status === 'succeeded' ? task.status :
            ['failed', 'cancelled'].includes(task.status ?? '') ? 'failed' : 'unknown';
        const providerCompletedAt = status === 'succeeded' && task.updated_at ? new Date(task.updated_at * 1000).toISOString() : undefined;
        return { status, providerCompletedAt, videoUrl: task.content?.video_url, tokens: task.usage?.completion_tokens, error: task.error?.message ?? (status === 'failed' ? `タスクの状態: ${task.status}` : undefined) };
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
        let response: Response;
        // 受付前の拒否と、受付後に応答だけを失った可能性のある失敗を区別する
        try {
            response = await fetch(this.config.baseUrl.replace(/\/$/, '') + '/contents/generations/tasks' + suffix, {
                ...init, headers: { Authorization: `Bearer ${this.config.apiKey}`, 'Content-Type': 'application/json' },
                signal: AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(30000)]),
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
