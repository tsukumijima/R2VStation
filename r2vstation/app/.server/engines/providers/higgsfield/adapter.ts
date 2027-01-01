import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import dayjs from 'dayjs';
import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { prepareKlingSheet } from '~/.server/engines/providers/higgsfield/kling';
import { higgsfieldModels } from '~/.server/engines/providers/higgsfield/models';
import { downloadVideo } from '~/.server/engines/providers/modelark/adapter';
import { mapReferences, mp4TranscodeArgs, prepareReferenceImage, referenceCacheDirectory, transcodeReference, wavTranscodeArgs } from '~/.server/engines/references';
import { readJSON, serialize, writeJSON } from '~/.server/fs';

import type { Config } from '~/.server/config';
import type { EngineAdapter, GenerationConnection, PollResult, PreparedReference, ReferencePreparation, StartSubmission, SubmissionReceipt } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Composition, Take } from '~/.server/schema';

const uploadUrlSchema = z.object({
    public_url: z.string().url(),
    upload_url: z.string().url(),
    upload_headers: z.record(z.string(), z.string()).default({}),
});
const submissionSchema = z.object({
    request_id: z.string().min(1),
});
const statusSchema = z.object({
    status: z.enum(['queued', 'in_progress', 'completed', 'failed', 'nsfw', 'canceled']),
    expires_at: z.string().datetime({ offset: true }).nullish(),
    error: z.string().nullish(),
    video: z.object({ url: z.string().url() }).nullish(),
});
const errorDetailSchema = z.object({
    detail: z.string().min(1),
});
const pendingSubmissionSchema = z.object({
    endpoint: z.string().min(1),
    idempotencyKey: z.string().min(1),
    body: z.record(z.string(), z.unknown()),
    baseUrl: z.string().url().optional(),
    apiKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    request_id: z.string().min(1).optional(),
});
class RejectedSubmissionError extends Error {}

/** Higgsfield API を呼ぶ。接続先は設定の baseUrl で決まる。 */
export class HiggsfieldAdapter implements EngineAdapter {
    readonly id = 'higgsfield';
    private readonly jobsDirectory: string;

    /**
     * @param context 設定 (設定画面からの変更がインプレースで反映される) と、受付不明時の再照合用ジョブファイルを置く保存先
     */
    constructor(private readonly context: ProviderContext) {
        this.jobsDirectory = path.join(context.dataDirectory, 'higgsfield', 'jobs');
    }

    /** 設定画面からの変更を反映した接続設定 */
    private get config() { return this.context.config.higgsfield; }

    /** 参照を公式の presigned URL 対応形式 (画像・video/mp4・audio/wav) へ整えて一時アップロードする。
     * https://docs.higgsfield.ai/docs/concepts/file-uploads
     * @param references 固定した参照の並び
     * @param context 終了通知 (Higgsfield は配信口を使わない)
     * @returns API に送る公開 HTTPS URL の参照
     */
    async prepareReferences(references: Composition['references'], { signal, engine }: ReferencePreparation): Promise<PreparedReference[]> {
        const directory = referenceCacheDirectory(this.context.dataDirectory);
        // Kling は先頭フレームしか受け取れないため、参照順に合成して1枚だけアップロードする
        if (engine?.model === 'kling-video/v4.5-preview/image-to-video') {
            const sheet = await prepareKlingSheet(this.context, references, engine, signal);
            return [{ kind: 'image', url: await this.uploadFile(sheet.filePath, sheet.contentType, signal), panels: sheet.panels }];
        }
        return mapReferences(this.context.config, this.context.dataDirectory, references, signal, async (reference, { filePath, identity }) => {
            // 画像は1枚30MB未満の公開 HTTPS URL を受け付ける
            if (reference.kind === 'image') {
                const image = await prepareReferenceImage(filePath, identity, this.context.dataDirectory, {
                    cacheTag: 'higgsfield', maxEdge: Infinity, maxBytes: 30 * 1000 * 1000 - 1,
                    shouldTrimReferenceMargins: engine?.shouldTrimReferenceMargins,
                }, signal);
                return { kind: 'image', url: await this.uploadFile(image.filePath, image.contentType, signal) };
            }
            const extension = path.extname(filePath).toLowerCase();
            if (reference.kind === 'video') {
                const sendPath = extension === '.mp4' ? filePath : await transcodeReference(filePath, path.join(directory, `${identity.fingerprint}-higgsfield.mp4`), mp4TranscodeArgs, signal);
                if ((await stat(sendPath)).size > 200 * 1024 * 1024) throw new Error('参照動画は200MB以下にしてください。');
                return { kind: 'video', url: await this.uploadFile(sendPath, 'video/mp4', signal) };
            }
            const sendPath = extension === '.wav' ? filePath : await transcodeReference(filePath, path.join(directory, `${identity.fingerprint}-higgsfield.wav`), wavTranscodeArgs, signal);
            if ((await stat(sendPath)).size > 15 * 1024 * 1024) throw new Error('参照音声は15MB以下にしてください。');
            return { kind: 'audio', url: await this.uploadFile(sendPath, 'audio/wav', signal) };
        });
    }

    /** ローカルの参照ファイルを presigned URL 経由でストリームアップロードし、公開 HTTPS URL を返す。
     * @param filePath アップロードするローカルファイルのパス
     * @param contentType ファイルの MIME タイプ
     * @param signal 終了通知
     * @returns モデル入力に渡せる public_url
     */
    async uploadFile(filePath: string, contentType: string, signal: AbortSignal): Promise<string> {
        this.assertApiKey();
        const issued = await this.request('/files/generate-upload-url', {
            method: 'POST',
            body: JSON.stringify({ content_type: contentType }),
            signal,
        }, uploadUrlSchema, 30000, 'other');
        const info = await stat(filePath);
        signal.throwIfAborted();
        // 毎秒128KiBのアップロード時間に応答待ち30秒を加え、最大200MBの動画でも途中で切れない待ち時間を確保する
        const timeoutMs = 30000 + Math.ceil(info.size / (128 * 1024)) * 1000;
        const stream = createReadStream(filePath);
        let response: Response;
        try {
            // presigned URL には Higgsfield の認証ヘッダーを送らず、応答の upload_headers だけを送る
            response = await fetch(issued.upload_url, {
                method: 'PUT',
                headers: {
                    'Content-Type': contentType,
                    'Content-Length': String(info.size),
                    ...issued.upload_headers,
                },
                body: Readable.toWeb(stream) as unknown as BodyInit,
                duplex: 'half',
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            } as RequestInit);
        } catch (error) {
            stream.destroy();
            throw new Error('Higgsfield への参照ファイルのアップロードに失敗しました。通信環境を確認して再試行してください。', { cause: error });
        }
        if (!response.ok) throw new Error(`Higgsfield への参照ファイルのアップロードが拒否されました (${response.status}): ${await response.text()}`);
        return issued.public_url;
    }

    /** 承認済みの入力を Higgsfield へ投入する。
     * 送信前に Idempotency-Key と本文を保存し、受付応答を失った場合も二重課金せず request_id を回収できるようにする。
     * @param take 固定した入力
     * @param references 一時アップロード済みの公開 HTTPS URL の参照
     * @param draftTaskID 下書きのタスク ID (MAGI は未対応)
     * @param signal 終了通知
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 再起動後も状態確認に使える request_id
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission): Promise<SubmissionReceipt> {
        this.assertApiKey();
        const config = { ...this.config };
        const connection = this.connection(config);
        const engine = take.engine;
        if (!engine || engine.engineId !== this.id) throw new Error('Higgsfield のエンジン設定がありません。');
        const model = higgsfieldModels.find((item) => item.id === engine.model);
        if (!model) throw new Error('Higgsfield ではこのモデルを使えません。');
        if ((engine.draft || draftTaskID) && !model.draftEndpoint) throw new Error(`Higgsfield (${model.label}) は下書きの生成に対応していません。`);
        const limits = model.capabilities.referenceLimits;
        const counts = { image: 0, video: 0, audio: 0 };
        for (const reference of references) counts[reference.kind]++;
        if (references.length > limits.total || counts.image > limits.image || counts.video > limits.video || counts.audio > limits.audio) {
            throw new Error('このモデルの参照の上限を超えています。参照を減らしてください。');
        }
        if (!draftTaskID && model.capabilities.requiresReference && references.length === 0) throw new Error(`${model.label} は参照を1件以上選んでください。`);
        // 本生成も同じ送信記録を残し、応答を失ったときは draft_id だけを再送する
        const body = draftTaskID ? { draft_id: draftTaskID } : model.buildRequest(engine, take.sentPrompt ?? '', references);
        const endpoint = '/' + (draftTaskID ? model.draftEndpoint : engine.model);
        const jobPath = this.jobFilePath(take.id);
        const saved = { endpoint, idempotencyKey: take.id, body, ...connection };
        await serialize(jobPath, () => writeJSON(jobPath, pendingSubmissionSchema, saved));
        await startSubmission?.();
        try {
            const result = await this.request(endpoint, {
                method: 'POST',
                headers: { 'Idempotency-Key': take.id },
                body: JSON.stringify(body),
                signal,
            }, submissionSchema, 30000, 'submit', config);
            await serialize(jobPath, () => writeJSON(jobPath, pendingSubmissionSchema, { ...saved, request_id: result.request_id }));
            return { engineJobId: result.request_id, connection };
        } catch (error) {
            // 初回の確定拒否は残高補充や認証設定の変更後も再送しない
            if (error instanceof RejectedSubmissionError) { await this.confirmSubmission(take.id); throw error; }
            if (signal.aborted || error instanceof SubmissionUnknownError) throw error;
            throw new SubmissionUnknownError(error instanceof Error ? error.message : String(error), { cause: error });
        }
    }

    /** 受付応答を失ったテイクについて、保存済みの同じ Idempotency-Key と本文で再送し元の request_id を回収する。
     * @param takeID テイク ID
     * @param signal 終了通知
     * @returns 回収できた request_id。一時障害でまだ確認できないときは undefined
     */
    async recoverSubmission(takeID: string, signal: AbortSignal): Promise<SubmissionReceipt | undefined> {
        this.assertApiKey();
        const config = { ...this.config };
        const connection = this.connection(config);
        const jobPath = this.jobFilePath(takeID);
        let saved: z.infer<typeof pendingSubmissionSchema>;
        try {
            saved = await readJSON(jobPath, pendingSubmissionSchema);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                throw new Error('受付結果の再照合に必要な送信記録がありません。Higgsfield コンソールの履歴を確認してください。');
            }
            throw error;
        }
        this.assertConnection(saved, connection);
        if (saved.request_id) return { engineJobId: saved.request_id, connection };
        try {
            const result = await this.request(saved.endpoint, {
                method: 'POST',
                headers: { 'Idempotency-Key': saved.idempotencyKey },
                body: JSON.stringify(saved.body),
                signal,
            }, submissionSchema, 30000, 'submit', config);
            await serialize(jobPath, () => writeJSON(jobPath, pendingSubmissionSchema, { ...saved, request_id: result.request_id }));
            return { engineJobId: result.request_id, connection };
        } catch (error) {
            // 通信切断・5xx・429 の間は記録を残して次回間隔で再照合する
            if (error instanceof SubmissionUnknownError || error instanceof TransientPollError) return undefined;
            // 再照合の拒否は以前のリクエストの未受付を証明しないため、記録は保持する
            throw error;
        }
    }

    /** 生成リクエストの状態を確認し、完了したら動画 URL を返す。
     * @param engineJobId 保存した request_id
     * @param signal 終了通知
     * @param recorded 受付時の接続先と API キーの指紋
     * @param take 下書きの期限を記録するテイク
     * @returns 正規化した状態と結果
     */
    async poll(engineJobId: string, signal: AbortSignal, recorded?: GenerationConnection, take?: Take): Promise<PollResult> {
        const config = { ...this.config };
        if (recorded) this.assertConnection(recorded, this.connection(config));
        const task = await this.request(`/requests/${encodeURIComponent(engineJobId)}/status`, { signal }, statusSchema, 30000, 'poll', config);
        if (task.status === 'queued') return { status: 'queued' };
        if (task.status === 'in_progress') return { status: 'running' };
        if (task.status === 'failed') return { status: 'failed', error: task.error ?? 'Higgsfield で生成に失敗しました。' };
        if (task.status === 'nsfw') return { status: 'failed', error: 'Higgsfield のコンテンツ審査により生成が拒否されました (NSFW)。課金は返金されます。' };
        if (task.status === 'canceled') return { status: 'failed', error: 'Higgsfield 側で生成がキャンセルされました。' };
        // アカウントごとに保持期間が異なるため、完了レスポンスの期限を優先する
        let draftExpiresAt: number | undefined;
        if (take?.engine?.draft) {
            const model = higgsfieldModels.find(item => item.id === take.engine?.model);
            const completedAt = take.job?.providerCompletedAt ?? take.job?.resultAvailableAt;
            draftExpiresAt = task.expires_at ? dayjs(task.expires_at).valueOf()
                : take.job?.draftExpiresAt ?? model?.draftExpiresAt?.(dayjs(completedAt).valueOf());
        }
        return { status: 'succeeded', videoUrl: task.video?.url, draftExpiresAt };
    }

    /** 結果の動画を未作成の一時ファイルへストリーム保存する。一時的な通信障害は再試行対象として送出する。
     * @param url 結果の URL
     * @param destination 未作成の保存先
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        await downloadVideo(url, destination, signal);
    }

    /** API キーが設定されているか確認し、未設定なら設定画面へ案内する。 */
    private assertApiKey(): void {
        if (this.config.apiKey.trim() === '') {
            throw new Error('Higgsfield の API キーが設定されていません。設定画面から API キー (KEY_ID:KEY_SECRET) を入力してください。');
        }
    }

    /** テイクごとの送信記録ファイルのパスを返す。
     * @param takeID テイク ID
     * @returns ジョブファイルの絶対パス
     */
    private jobFilePath(takeID: string): string {
        return path.join(this.jobsDirectory, `${takeID}.json`);
    }

    /** 不要になった送信記録ファイルを削除する。
     * @param takeID テイク ID
     * @param engineJobId 正本へ保存した受付 ID。明示的な入力拒否を処理するときは省略する
     */
    async confirmSubmission(takeID: string, engineJobId?: string): Promise<void> {
        const jobPath = this.jobFilePath(takeID);
        try {
            const saved = await readJSON(jobPath, pendingSubmissionSchema);
            if (engineJobId && saved.request_id !== engineJobId) return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw error;
        }
        await serialize(jobPath, async () => {
            await rm(jobPath, { force: true });
        });
    }

    /** 接続先と API キーの指紋を生成する。
     * @param config リクエストで使用する接続設定
     * @returns 保存する接続先と指紋
     */
    private connection(config: Config['higgsfield']): GenerationConnection {
        return { baseUrl: config.baseUrl.replace(/\/$/, ''), apiKeyFingerprint: createHash('sha256').update(config.apiKey.trim()).digest('hex') };
    }

    /** 受付の照合を同じ接続先に限定する。
     * @param saved 送信済みの接続情報
     * @param current 今回使用する接続情報
     */
    private assertConnection(saved: Partial<GenerationConnection>, current: GenerationConnection): void {
        if (saved.baseUrl !== current.baseUrl || saved.apiKeyFingerprint !== current.apiKeyFingerprint) {
            throw new Error('Higgsfield の送信時と接続先または API キーが一致しません。送信時の設定に戻すと取得を再開できます。');
        }
    }

    /** Higgsfield API の応答を検証し、受付不明と再試行できる通信障害を区別する。
     * @param suffix API のパス
     * @param init リクエストの設定
     * @param schema 応答の Zod スキーマ
     * @param timeoutMs 応答を待つ時間
     * @param kind リクエスト種別 (生成投入 / 状態確認 / その他)
     * @param config このリクエストで使用する接続設定
     * @returns 検証済みの応答
     */
    private async request<T>(suffix: string, init: RequestInit, schema: z.ZodType<T>, timeoutMs: number, kind: 'submit' | 'poll' | 'other', config = this.config): Promise<T> {
        const callerSignal = init.signal ?? undefined;
        let response: Response;
        try {
            response = await fetch(config.baseUrl.replace(/\/$/, '') + suffix, {
                ...init,
                headers: {
                    Authorization: `Key ${config.apiKey.trim()}`,
                    'Content-Type': 'application/json',
                    ...(init.headers as Record<string, string> | undefined),
                },
                signal: AbortSignal.any([callerSignal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)]),
            });
        } catch (error) {
            if (callerSignal?.aborted) throw error;
            if (kind === 'submit') throw new SubmissionUnknownError('Higgsfield に投入できたか確認できません。自動で再照合します。', { cause: error });
            throw new TransientPollError('Higgsfield との通信が途切れました。通信の回復を待って再試行します。', { cause: error });
        }
        // 429 はキュー満杯・レート制限による一時拒否のため、Retry-After に従って再試行する
        if (response.status === 429) {
            const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
            await response.body?.cancel();
            throw new TransientPollError('Higgsfield の混雑制限 (429) のため、しばらく待って再試行します。', { retryAfterMs });
        }
        // 生成投入後の 5xx は受付済みの可能性があるため再照合へ回し、状態確認の 5xx は再試行する
        if (response.status >= 500) {
            await response.body?.cancel();
            if (kind === 'submit') throw new SubmissionUnknownError(`Higgsfield に投入できたか確認できません (${response.status})。自動で再照合します。`);
            throw new TransientPollError(`Higgsfield の状態を取得できませんでした (${response.status})。しばらく待って再試行します。`);
        }
        if (!response.ok) {
            const detail = await readErrorDetail(response);
            let message = `Higgsfield がリクエストを拒否しました (${response.status}): ${detail}`;
            if (response.status === 401) {
                message = `Higgsfield の認証エラーです (401): ${detail}。設定画面の API キー (KEY_ID:KEY_SECRET) を確認してください。`;
            } else if (response.status === 403) {
                message = `Higgsfield のクレジット残高不足または利用権限エラーです (403): ${detail}。Higgsfield コンソールで残高とモデルの利用権限を確認してください。`;
            }
            // 429 は処理済み。タイムアウトと冪等キーの競合は受付済みの可能性がある
            if (kind === 'submit' && response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 409) throw new RejectedSubmissionError(message);
            throw new Error(message);
        }
        try { return schema.parse(await response.json()); }
        catch (error) {
            if (callerSignal?.aborted) throw error;
            if (kind === 'submit') throw new SubmissionUnknownError('Higgsfield の受付応答を読み取れませんでした。自動で再照合します。', { cause: error });
            if (error instanceof TypeError || isTimeoutOrAbortError(error)) {
                throw new TransientPollError('Higgsfield の応答を受信できませんでした。通信の回復を待って再試行します。', { cause: error });
            }
            throw error;
        }
    }
}

/** AbortSignal.timeout 等による応答読取の中断かを判定する。
 * @param error 捕捉した例外
 * @returns タイムアウトまたは読取中断であれば true
 */
function isTimeoutOrAbortError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    return error.name === 'AbortError' || error.name === 'TimeoutError';
}

/** HTTP の Retry-After ヘッダーから待機ミリ秒を解釈する。
 * @param header Retry-After ヘッダー値
 * @returns 待機ミリ秒 (範囲外・未指定なら undefined)
 */
function parseRetryAfterMs(header: string | null): number | undefined {
    if (!header) return undefined;
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Math.min(Math.max(Number(trimmed) * 1000, 1000), 300000);
    const timestamp = Date.parse(trimmed);
    if (Number.isNaN(timestamp)) return undefined;
    return Math.min(Math.max(timestamp - Date.now(), 1000), 300000);
}

/** エラー応答から detail 文字列または生本文を取り出す。
 * @param response 失敗した HTTP 応答
 * @returns 表示用の理由文字列
 */
async function readErrorDetail(response: Response): Promise<string> {
    const text = await response.text();
    try {
        const parsed = errorDetailSchema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data.detail;
    } catch { /* JSON 以外はそのまま返す */ }
    return text || response.statusText;
}
