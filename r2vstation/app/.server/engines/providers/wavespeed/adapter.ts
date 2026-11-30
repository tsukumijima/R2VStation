import { createWriteStream, openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { waveSpeedModels } from '~/.server/engines/providers/wavespeed/models';
import { mapReferences, mp4TranscodeArgs, prepareReferenceImage, referenceCacheDirectory, referenceContentType, transcodeReference, wavTranscodeArgs } from '~/.server/engines/references';
import { transfer } from '~/.server/transfer';

import type { EngineAdapter, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { ReferenceDelivery } from '~/.server/engines/references';
import type { Composition, Take } from '~/.server/schema';

const predictionSchema = z.object({
    id: z.string().min(1),
    status: z.string().optional(),
    urls: z.object({ get: z.string().optional() }).nullish(),
    outputs: z.array(z.string()).nullish(),
    error: z.string().nullish(),
});
const uploadSchema = z.object({ download_url: z.string().url() });
const envelopeSchema = z.object({ code: z.number().optional(), message: z.string().optional(), data: z.unknown().optional() });

// メディアのアップロード API (multipart の 1 リクエスト版) が受け付ける1ファイルの上限
// https://wavespeed.ai/docs/upload-files-api
export const waveSpeedUploadMaxBytes = 100 * 1024 * 1024;
// アップロード API が受け付ける動画と音声の形式。それ以外は MP4 / WAV へ変換して送る
const videoExtensions = ['.mp4', '.mov', '.webm'];
const audioExtensions = ['.mp3', '.wav', '.aac', '.flac', '.m4a', '.opus'];

/** WaveSpeedAI の API を呼ぶ (MAGI-2 R2V)。接続先は設定の baseUrl で決まる。 */
export class WaveSpeedAdapter implements EngineAdapter {
    readonly id = 'wavespeed';

    /**
     * @param context 設定 (設定画面からの変更がインプレースで反映される) とデータの保存先
     */
    constructor(private readonly context: ProviderContext) {}

    /** 設定画面からの変更を反映した接続設定 */
    private get config() { return this.context.config.wavespeed; }

    /** 参照を WaveSpeedAI のメディアストレージへアップロードし、返された公開 URL を使う (トンネルは開かない)。
     * @param references 固定した参照の並び
     * @param context 終了通知 (WaveSpeedAI は配信口を使わない)
     * @returns API に送る公開 URL の参照
     */
    async prepareReferences(references: Composition['references'], { signal }: { delivery: ReferenceDelivery; signal: AbortSignal }): Promise<PreparedReference[]> {
        const directory = referenceCacheDirectory(this.context.dataDirectory);
        return mapReferences(this.context.config, this.context.dataDirectory, references, signal, async (reference, { filePath, identity }) => {
            // 画像は Higgsfield と同じ1枚30MB未満に収め、透過がある画像だけ PNG で送る
            if (reference.kind === 'image') {
                const image = await prepareReferenceImage(filePath, identity, this.context.dataDirectory, { cacheTag: 'wavespeed', maxEdge: Infinity, maxBytes: 30 * 1000 * 1000 - 1 }, signal);
                return { kind: 'image', url: await this.uploadFile(image.filePath, signal) };
            }
            const extension = path.extname(filePath).toLowerCase();
            const isSupported = (reference.kind === 'video' ? videoExtensions : audioExtensions).includes(extension);
            const sendPath = isSupported ? filePath : await transcodeReference(filePath, path.join(directory, `${identity.fingerprint}-wavespeed.${reference.kind === 'video' ? 'mp4' : 'wav'}`), reference.kind === 'video' ? mp4TranscodeArgs : wavTranscodeArgs, signal);
            return { kind: reference.kind, url: await this.uploadFile(sendPath, signal) };
        });
    }

    /** ローカルのファイルを multipart でアップロードし、モデルの入力に渡せる公開 URL を返す。
     * @param filePath アップロードするファイル
     * @param signal 終了通知
     * @returns 公開 URL (data.download_url)
     */
    async uploadFile(filePath: string, signal: AbortSignal): Promise<string> {
        this.assertApiKey();
        const info = await stat(filePath);
        if (info.size > waveSpeedUploadMaxBytes) throw new Error(`参照のファイルが大きすぎます。「${path.basename(filePath)}」を100MB以下に圧縮してください。`);
        const form = new FormData();
        form.append('file', await openAsBlob(filePath, { type: referenceContentType(filePath) }), path.basename(filePath));
        // 毎秒128KiBのアップロード時間に応答待ち30秒を加え、100MBのファイルでも途中で切れない待ち時間を確保する
        const timeoutMs = 30000 + Math.ceil(info.size / (128 * 1024)) * 1000;
        let response: Response;
        try {
            response = await fetch(this.url('/media/upload/binary'), {
                method: 'POST', headers: { Authorization: `Bearer ${this.config.apiKey.trim()}` }, body: form,
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            });
        } catch (error) {
            if (signal.aborted) throw error;
            throw new Error('WaveSpeedAI への参照ファイルのアップロードに失敗しました。通信環境を確認して再試行してください。', { cause: error });
        }
        if (!response.ok) throw new Error(`WaveSpeedAI への参照ファイルのアップロードが拒否されました (${response.status}): ${await response.text()}`);
        return parseEnvelope(await response.json(), uploadSchema, 'アップロード').download_url;
    }

    /** 承認済みの入力をモデルのエンドポイントへ投入する。
     * @param take 固定した入力
     * @param references アップロード済みの公開 URL の参照
     * @param draftTaskID 下書きのタスク ID (MAGI-2 は未対応)
     * @param signal 終了通知
     * @returns 再起動後も状態確認に使える予測 ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal): Promise<{ engineJobId: string }> {
        this.assertApiKey();
        const engine = take.engine;
        if (!engine || engine.engineId !== this.id) throw new Error('WaveSpeedAI のエンジン設定がありません。');
        const model = waveSpeedModels.find((item) => item.id === engine.model);
        if (!model) throw new Error('WaveSpeedAI ではこのモデルを使えません。');
        if (engine.draft || draftTaskID) throw new Error('WaveSpeedAI (MAGI-2) は下書きの生成に対応していません。');
        const limits = model.capabilities.referenceLimits;
        const counts = { image: 0, video: 0, audio: 0 };
        for (const reference of references) counts[reference.kind]++;
        if (references.length > limits.total || counts.image > limits.image || counts.video > limits.video || counts.audio > limits.audio) {
            throw new Error('このモデルの参照の上限を超えています。参照を減らしてください。');
        }
        let response: Response;
        // 受付後に応答だけを失った可能性のある失敗は、二重課金を避けるため自動で再投入しない
        try {
            response = await fetch(this.url('/' + model.id), {
                method: 'POST', headers: this.headers(), body: JSON.stringify(model.buildRequest(engine, take.sentPrompt ?? '', references)),
                signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
            });
        } catch (error) {
            if (signal.aborted) throw error;
            throw new SubmissionUnknownError('WaveSpeedAI に投入できたか確認できません。WaveSpeedAI の履歴を確認してください。', { cause: error });
        }
        if (response.status >= 500) {
            await response.body?.cancel();
            throw new SubmissionUnknownError(`WaveSpeedAI に投入できたか確認できません (${response.status})。WaveSpeedAI の履歴を確認してください。`);
        }
        if (!response.ok) throw new Error(`WaveSpeedAI がリクエストを拒否しました (${response.status}): ${await response.text()}`);
        try { return { engineJobId: parseEnvelope(await response.json(), predictionSchema, '受付').id }; }
        catch (error) {
            if (signal.aborted) throw error;
            throw new SubmissionUnknownError('WaveSpeedAI の受付応答を読み取れませんでした。WaveSpeedAI の履歴を確認してください。', { cause: error });
        }
    }

    /** 予測の状態を確認し、完了したら動画 URL を返す。
     * @param engineJobId 保存した予測 ID
     * @param signal 終了通知
     * @returns 正規化した状態と結果
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        let response: Response;
        try {
            response = await fetch(this.url(`/predictions/${encodeURIComponent(engineJobId)}/result`), { headers: this.headers(), signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
        } catch (error) {
            if (signal.aborted) throw error;
            throw new TransientPollError('WaveSpeedAI の状態を取得できませんでした。通信の回復を待って再試行します。', { cause: error });
        }
        // 混雑・障害と、受付直後に結果がまだ見えない一時的な 403 / 404 は、受付済みの予測を保持したまま再試行する
        if (isTransientStatus(response.status)) {
            await response.body?.cancel();
            throw new TransientPollError(`WaveSpeedAI の状態を取得できませんでした (${response.status})。しばらく待って再試行します。`);
        }
        if (!response.ok) throw new Error(`WaveSpeedAI が状態の確認を拒否しました (${response.status}): ${await response.text()}`);
        let prediction: z.infer<typeof predictionSchema>;
        try { prediction = parseEnvelope(await response.json(), predictionSchema, '状態'); }
        catch (error) {
            if (signal.aborted) throw error;
            // 応答の受信中に切れた通信は再試行し、スキーマの不整合は停止理由として返す
            if (error instanceof TypeError) throw new TransientPollError('WaveSpeedAI の応答を受信できませんでした。通信の回復を待って再試行します。', { cause: error });
            throw error;
        }
        const status = prediction.status ?? '';
        if (status === 'completed') {
            const videoUrl = prediction.outputs?.[0];
            if (!videoUrl) return { status: 'failed', error: '完了した予測に動画の URL が含まれていません。' };
            return { status: 'succeeded', videoUrl };
        }
        if (['failed', 'cancelled', 'timeout', 'deleted'].includes(status)) return { status: 'failed', error: prediction.error || `WaveSpeedAI で生成に失敗しました (状態: ${status})。` };
        // created は待ち行列、それ以外の途中の状態 (processing など) は生成中として扱う
        return { status: status === 'created' ? 'queued' : 'running' };
    }

    /** 結果の動画を未作成の一時ファイルへストリーム保存する。一時的な通信障害は再試行対象として送出する。
     * @param url 結果の URL
     * @param destination 未作成の保存先
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        let response: Response;
        try {
            response = await transfer(url, { signal });
        } catch (error) {
            if (signal.aborted) throw error;
            throw new TransientPollError('動画の取得中に通信が途切れました。しばらく待って再試行します。', { cause: error });
        }
        if (isTransientStatus(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            throw new TransientPollError(`動画の取得が一時的に失敗しました (${response.status})。しばらく待って再試行します。`);
        }
        if (!response.ok || !response.body) throw new Error(`動画の取得に失敗しました (${response.status})。`);
        try {
            await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(destination, { flags: 'wx' }), { signal });
        } catch (error) {
            if (signal.aborted) throw error;
            throw new TransientPollError('動画のダウンロードが途中で中断されました。しばらく待って再試行します。', { cause: error });
        }
    }

    /** API キーが設定されているか確認し、未設定なら設定画面へ案内する。 */
    private assertApiKey(): void {
        if (this.config.apiKey.trim() === '') throw new Error('WaveSpeedAI の API キーが設定されていません。設定画面から API キーを入力してください。');
    }

    /**
     * API の URL を組み立てる
     * @param suffix API のパス
     * @returns URL
     */
    private url(suffix: string): string { return this.config.baseUrl.replace(/\/$/, '') + suffix; }

    /**
     * JSON の API に送るヘッダーを返す
     * @returns 認証と本文の種類のヘッダー
     */
    private headers(): Record<string, string> { return { Authorization: `Bearer ${this.config.apiKey.trim()}`, 'Content-Type': 'application/json' }; }
}

/**
 * 状態確認とダウンロードで、時間をおけば回復しうる HTTP ステータスか判定する
 * @param status HTTP ステータス
 * @returns 再試行の対象なら true
 */
function isTransientStatus(status: number): boolean {
    return status >= 500 || status === 429 || status === 403 || status === 404;
}

/**
 * WaveSpeedAI の応答 ({ code, message, data }) から data を取り出して検証する。data で包まれていない応答もそのまま検証する
 * @param raw 応答の JSON
 * @param schema data のスキーマ
 * @param label エラーメッセージに入れる応答の種類
 * @returns 検証した data
 */
function parseEnvelope<T>(raw: unknown, schema: z.ZodType<T>, label: string): T {
    const envelope = envelopeSchema.parse(raw);
    // HTTP 200 でも本文の code で拒否を返すことがあるため、成功以外の code は理由を添えて止める
    if (envelope.code !== undefined && envelope.code !== 200) throw new Error(`WaveSpeedAI の${label}が失敗しました (${envelope.code}): ${envelope.message ?? ''}`);
    return schema.parse(envelope.data ?? raw);
}
