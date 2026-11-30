import { createHash } from 'node:crypto';
import { copyFile, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import mime from 'mime-types';
import { z } from 'zod';

import { capabilities } from '~/.server/engines/capabilities';
import { SubmissionUnknownError } from '~/.server/engines/modelark';
import { estimateCost, imageDimensions } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { locateReference } from '~/.server/engines/references';
import { readJSON, replaceFile, writeJSON } from '~/.server/fs';

import type { Config } from '~/.server/config';
import type { EngineAdapter, GenerationProject, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { Take } from '~/.server/schema';

const resultSchema = z.object({
    imageUrls: z.array(z.string()), actualUsd: z.number().optional(), usage: z.record(z.string(), z.unknown()).optional(),
    providerCompletedAt: z.string().optional(), isChargeUncertain: z.boolean().optional(),
});
const openaiResponse = z.object({
    created: z.number().optional(),
    data: z.array(z.object({ b64_json: z.string().min(1) })),
    usage: z.object({
        input_tokens: z.number(), output_tokens: z.number(),
        input_tokens_details: z.object({ text_tokens: z.number(), image_tokens: z.number() }),
    }).passthrough().optional(),
});
const googleUsage = z.object({
    total_input_tokens: z.number(), total_output_tokens: z.number(), total_thought_tokens: z.number().default(0),
    output_tokens_by_modality: z.array(z.object({ modality: z.string(), tokens: z.number() })).optional(),
}).passthrough();
const googleResponse = z.object({
    id: z.string().min(1).optional(), status: z.string(), updated: z.iso.datetime({ offset: true }).optional(),
    steps: z.array(z.object({
        type: z.string(), content: z.array(z.object({ type: z.string(), data: z.string().optional(), mime_type: z.string().optional() })).optional(),
    })).default([]),
    usage: googleUsage.optional(), error: z.object({ message: z.string() }).optional(),
});
const googleRequestSchema = z.object({
    baseUrl: z.string().url(), apiKeyFingerprint: z.string(),
    interactionId: z.string().min(1).optional(), rejected: z.string().optional(),
});

/** 画像生成のレスポンスを画像ごとに保存し、通常の取得処理へ渡す。 */
export class ImageAPIAdapter implements EngineAdapter {
    readonly capabilities = capabilities;
    readonly formatReference = formatReference;
    readonly estimate = estimateCost;
    private readonly directory: string;

    /**
     * @param id 提供元
     * @param config 接続先と参照のルート
     * @param dataDirectory レスポンスと画像の保存先
     */
    constructor(readonly id: 'openai' | 'google', private readonly config: Config, dataDirectory: string) {
        this.directory = path.join(dataDirectory, 'image-api', id);
    }

    /** 固定入力を送信し、保存したレスポンスを指すジョブ ID を返す。
     * @param take 承認済みの組の先頭テイク
     * @param _references 共通アダプタの参照引数
     * @param _draftTaskID 動画の下書き引数
     * @param signal 終了通知
     * @param _project Runway 用の作品情報
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 保存したレスポンスを指すジョブ ID
     */
    async submit(take: Take, _references: PreparedReference[], _draftTaskID: string | undefined, signal: AbortSignal, _project?: GenerationProject, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        const engine = take.engine!;
        const directory = path.join(this.directory, take.id);
        const saved = await this.recoverSubmission(take.id, signal, take);
        if (saved) return saved;
        const references = await Promise.all((take.sentReferences ?? []).map(async (reference) => {
            const { filePath } = await locateReference(this.config.projectsRoot, reference);
            return { bytes: await readFile(filePath), mime: mime.lookup(filePath) || 'image/png', name: path.basename(filePath) };
        }));
        const count = engine.imageCount ?? 1;
        const connection = { ...this.config[this.id] };
        if (!connection.apiKey) throw new Error('画像生成の API キーを設定してください。');
        const baseUrl = connection.baseUrl.replace(/\/$/, '');
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
        if (this.id === 'openai') {
            const values = { model: engine.model, prompt: take.sentPrompt ?? '', n: count, size: imageDimensions(engine).join('x'), quality: engine.quality ?? 'medium', output_format: 'png' };
            let body: BodyInit = JSON.stringify(values);
            if (references.length) {
                const form = new FormData();
                for (const [key, value] of Object.entries(values)) form.set(key, String(value));
                for (const ref of references) form.append('image[]', new Blob([new Uint8Array(ref.bytes)], { type: ref.mime }), ref.name);
                body = form;
            }
            const attempted = path.join(directory, 'attempted');
            try {
                await stat(attempted);
                throw new SubmissionUnknownError('画像の投入は既に試行済みです。提供元の履歴を確認してください。');
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            // 参照と本文が揃ってから試行を記録する。POST 後は保存済みのレスポンスからだけ再開する
            await startSubmission?.();
            await writeJSON(attempted, z.boolean(), true);
            const response = await this.submitRequest(baseUrl + (references.length ? '/images/edits' : '/images/generations'), {
                body, signal: requestSignal,
                headers: { Authorization: `Bearer ${connection.apiKey}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
            });
            if (!response.ok) throw new Error(`OpenAI が画像生成を拒否しました (${response.status}): ${await response.text()}`);
            await this.saveResponse(path.join(directory, 'response.json'), response);
        } else {
            const body = JSON.stringify({
                model: engine.model, input: [{ type: 'text', text: take.sentPrompt ?? '' }, ...references.map((ref) => ({ type: 'image', data: ref.bytes.toString('base64'), mime_type: ref.mime }))],
                response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: engine.ratio, image_size: engine.resolution },
                background: true, store: true,
            });
            await startSubmission?.();
            // 最大4件のリクエストを並べ、他のリクエストの完了を待たず ID とレスポンスを保存する
            const results = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
                const number = index + 1;
                const journal = path.join(directory, `request-${number}.json`);
                const record = { baseUrl, apiKeyFingerprint: createHash('sha256').update(connection.apiKey).digest('hex') };
                await writeJSON(journal, googleRequestSchema, record);
                const response = await this.submitRequest(baseUrl + '/v1beta/interactions', {
                    body, signal: requestSignal, headers: { 'x-goog-api-key': connection.apiKey, 'Content-Type': 'application/json' },
                });
                if (!response.ok) {
                    await writeJSON(journal, googleRequestSchema, { ...record, rejected: `Google が画像生成を拒否しました (${response.status}): ${await response.text()}` });
                    return;
                }
                await this.saveResponse(path.join(directory, `response-${number}.json`), response, async (raw) => {
                    const interaction = z.object({ id: z.string().min(1) }).safeParse(raw);
                    if (interaction.success) await writeJSON(journal, googleRequestSchema, { ...record, interactionId: interaction.data.id });
                });
            }));
            const known = results.some((result) => result.status === 'fulfilled');
            if (!known) throw new SubmissionUnknownError('Google の受付結果が確認できません。提供元の履歴を確認してください。');
        }
        return { engineJobId: take.id };
    }

    /** 受付が不明な HTTP 障害を、提供元の明示的な拒否から区別する。
     * @param url 生成エンドポイント
     * @param init リクエストの本文とヘッダー
     * @returns HTTP レスポンス
     */
    private async submitRequest(url: string, init: RequestInit): Promise<Response> {
        try {
            const response = await fetch(url, { ...init, method: 'POST' });
            if (response.status < 500 && ![401, 403, 408].includes(response.status)) return response;
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
        } catch (error) {
            throw new SubmissionUnknownError('画像の受付を確認できません。提供元の履歴を確認してください。', { cause: error });
        }
    }

    /** レスポンスを変換前に保存する。ID を持つ場合はレスポンスより先に ID を確定する。
     * @param filePath 生レスポンスの保存先
     * @param response HTTP レスポンス
     * @param recordId ID を取り出して保存する処理
     */
    private async saveResponse(filePath: string, response: Response, recordId?: (raw: unknown) => Promise<void>): Promise<void> {
        try {
            const raw: unknown = await response.json();
            await recordId?.(raw);
            await writeJSON(filePath, z.unknown(), raw);
        } catch (error) {
            throw new SubmissionUnknownError('画像生成のレスポンスを保存できませんでした。提供元の履歴を確認してください。', { cause: error });
        }
    }

    /** 保存済みのレスポンスと Interactions の GET から、各画像と使用量を復元する。
     * @param engineJobId 組の先頭テイク ID
     * @param signal 終了通知
     * @param _connection 共通アダプタの接続情報
     * @param take 組の枚数とモデルを記録したテイク
     * @returns 完了画像と使用量
     */
    async poll(engineJobId: string, signal: AbortSignal, _connection?: unknown, take?: Take): Promise<PollResult> {
        signal.throwIfAborted();
        const directory = path.join(this.directory, engineJobId);
        const saved = await readOptional(path.join(directory, 'result.json'), resultSchema);
        if (saved) return { status: 'succeeded', ...saved };
        if (this.id === 'openai') {
            const response = await readJSON(path.join(directory, 'response.json'), openaiResponse);
            const imageUrls = await Promise.all(response.data.map(async (image, index) => {
                const destination = path.join(directory, `${index + 1}.png`);
                await replaceFile(destination, Buffer.from(image.b64_json, 'base64'));
                return destination;
            }));
            const usage = response.usage;
            const actualUsd = usage && (usage.input_tokens_details.text_tokens * 5 + usage.input_tokens_details.image_tokens * 8 + usage.output_tokens * 30) / 1_000_000;
            const providerCompletedAt = response.created ? new Date(response.created * 1000).toISOString() : undefined;
            const result = { imageUrls, actualUsd, usage, providerCompletedAt, isChargeUncertain: !imageUrls.length && usage === undefined };
            await writeJSON(path.join(directory, 'result.json'), resultSchema, result);
            return { status: 'succeeded', ...result };
        }
        const count = take?.engine?.imageCount ?? 1;
        const items = await Promise.all(Array.from({ length: count }, (_, index) => this.googleResult(directory, index + 1, take, signal)));
        const imageUrls = items.map((item) => item.url ?? null);
        const imageErrors = items.map((item) => item.error ?? null);
        const failedImageIndexes = items.flatMap((item, index) => item.error && !item.isPending && !item.isUnknown ? [index] : []);
        const usages = items.flatMap((item, index) => item.usage ? [{ index: index + 1, ...item.usage }] : []);
        const actualUsd = usages.length ? usages.reduce((sum, item) => {
            const isLite = take?.engine?.model === 'gemini-3.1-flash-lite-image';
            const imageTokens = item.output_tokens_by_modality?.filter((entry) => entry.modality === 'image').reduce((total, entry) => total + entry.tokens, 0) ?? item.total_output_tokens;
            return sum + (imageTokens * 30 + item.total_input_tokens * (isLite ? 0.25 : 1.5) + (Math.max(0, item.total_output_tokens - imageTokens) + item.total_thought_tokens) * (isLite ? 1.5 : 7.5)) / 1_000_000;
        }, 0) : undefined;
        const hasPendingImages = items.some((item) => item.isPending);
        const isChargeUncertain = items.some((item) => item.isPending || item.isUnknown || (item.url && !item.usage));
        const providerCompletedAt = items.flatMap((item) => item.completedAt ? [item.completedAt] : []).sort().at(-1);
        if (!isChargeUncertain && !imageUrls.some(Boolean) && usages.length === 0) return { status: 'failed', error: imageErrors.find(Boolean) ?? undefined };
        return { status: 'succeeded', imageUrls, imageErrors, failedImageIndexes, actualUsd, usage: usages.length ? { requests: usages } : undefined, providerCompletedAt, hasPendingImages, isChargeUncertain };
    }

    /** Google の1リクエストを、同じ ID への GET とローカルの結果だけで進める。
     * @param directory 組の保存先
     * @param number リクエストの順番
     * @param take 元のテイク
     * @param signal 終了通知
     * @returns 独立した画像・使用量・状態
     */
    private async googleResult(directory: string, number: number, take: Take | undefined, signal: AbortSignal): Promise<{
        url?: string; usage?: z.infer<typeof googleUsage>; completedAt?: string; error?: string; isPending?: boolean; isUnknown?: boolean;
    }> {
        const responsePath = path.join(directory, `response-${number}.json`);
        const record = await readOptional(path.join(directory, `request-${number}.json`), googleRequestSchema);
        if (record?.rejected) return { error: record.rejected };
        const saved = googleResponse.safeParse(await readOptional(responsePath, z.unknown()));
        let result = saved.success ? saved.data : undefined;
        const id = record?.interactionId ?? result?.id;
        if (id && (!result || ['in_progress', 'queued', 'pending'].includes(result.status))) {
            const config = { ...this.config.google };
            const baseUrl = config.baseUrl.replace(/\/$/, '');
            if (record && (record.baseUrl !== baseUrl || record.apiKeyFingerprint !== createHash('sha256').update(config.apiKey).digest('hex'))) {
                return { isUnknown: true, error: 'Google の送信時と接続先または API キーが一致しません。' };
            }
            try {
                const response = await fetch(baseUrl + '/v1beta/interactions/' + encodeURIComponent(id), {
                    headers: { 'x-goog-api-key': config.apiKey }, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
                });
                if (!response.ok) {
                    await response.body?.cancel();
                    if (response.status >= 500 || [408, 429].includes(response.status)) return { isPending: true };
                    return { isUnknown: true, error: `Google の結果を取得できませんでした (${response.status})。` };
                }
                const raw: unknown = await response.json();
                await writeJSON(responsePath, z.unknown(), raw);
                result = googleResponse.parse(raw);
            } catch (error) {
                signal.throwIfAborted();
                if (error instanceof z.ZodError) return { isUnknown: true, error: 'Google の結果を読み取れません。' };
                return { isPending: true };
            }
        }
        if (!result) return { isUnknown: true, error: 'Google の受付を確認できません。提供元の履歴を確認してください。' };
        if (['in_progress', 'queued', 'pending'].includes(result.status)) return { isPending: true };
        if (['failed', 'cancelled', 'canceled'].includes(result.status)) return { error: result.error?.message ?? 'Google で画像生成に失敗しました。', usage: result.usage };
        const image = result.steps.filter((step) => step.type === 'model_output').flatMap((step) => step.content ?? []).filter((item) => item.type === 'image' && item.data).at(-1);
        if (result.status !== 'completed' || !image?.data) return { isUnknown: true, usage: result.usage, error: 'Google のレスポンスに完成画像がありません。' };
        const destination = path.join(directory, `${number}.${image.mime_type === 'image/png' ? 'png' : 'jpg'}`);
        const alreadySaved = take?.file && (take.groupSize ?? 1) === 1;
        if (!alreadySaved) {
            try { await stat(destination); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                await replaceFile(destination, Buffer.from(image.data, 'base64'));
            }
        }
        return { url: destination, usage: result.usage, completedAt: result.updated };
    }

    /** 保存済みの画像を取り込み用の一時ファイルへコピーする。
     * @param url 保存した画像のパス
     * @param destination 取り込み用のパス
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        await copyFile(url, destination);
    }

    /** 保存済みのレスポンス、または取得できるリクエストの記録から再開する。
     * @param takeID 組の先頭テイク ID
     * @param signal 終了通知
     * @param take 組の枚数を記録したテイク
     * @returns ローカルのジョブ ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal, take?: Take): Promise<{ engineJobId: string } | undefined> {
        signal.throwIfAborted();
        const directory = path.join(this.directory, takeID);
        if (await readOptional(path.join(directory, 'result.json'), resultSchema)) return { engineJobId: takeID };
        if (this.id === 'openai') {
            if (await readOptional(path.join(directory, 'response.json'), openaiResponse)) return { engineJobId: takeID };
        } else {
            for (let number = 1; number <= (take?.engine?.imageCount ?? 4); number++) {
                const record = await readOptional(path.join(directory, `request-${number}.json`), googleRequestSchema);
                if (record?.interactionId || record?.rejected || await readOptional(path.join(directory, `response-${number}.json`), z.unknown())) return { engineJobId: takeID };
            }
        }
    }
}

/** 作成済みの JSON だけを読み出す。
 * @param filePath 保存先
 * @param schema 保存データのスキーマ
 * @returns 記録がなければ undefined
 */
async function readOptional<T>(filePath: string, schema: z.ZodType<T>): Promise<T | undefined> {
    try { return await readJSON(filePath, schema); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
