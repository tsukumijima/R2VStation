import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { googleModels } from '~/.server/engines/providers/google/models';
import { ImageAPIAdapter, imageResultSchema, readOptionalJson } from '~/.server/engines/providers/image-api';
import { replaceFile, writeJSON } from '~/.server/fs';

import type { PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Take } from '~/.server/schema';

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
// ファイルを直接渡す Interactions API のリクエスト全体の上限 (Base64 化後)
const maxInlineRequestBytes = 100_000_000;

/** Google の Interactions API。枚数指定がないため、1枚ずつの要求を並列に送り個別に ID と応答を確定する。 */
export class GoogleImageAdapter extends ImageAPIAdapter {
    readonly id = 'google';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(context: ProviderContext) { super(context, 'google'); }

    /** 固定入力を枚数ぶん並列に送り、各リクエストの Interaction ID と生レスポンスを個別に保存する。
     * @param take 承認済みの組の先頭テイク
     * @param _references 共通アダプタの参照引数
     * @param _draftTaskID 動画の下書き引数
     * @param signal 終了通知
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 保存した応答群を指すジョブ ID
     */
    async submit(take: Take, _references: PreparedReference[], _draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        const engine = take.engine!;
        const model = googleModels.find((item) => item.id === engine.model);
        if (!model) throw new Error('Google ではこのモデルを使えません。');
        const directory = path.join(this.directory, take.id);
        const saved = await this.recoverSubmission(take.id, signal, take);
        if (saved) return saved;
        const references = await this.loadImageReferences(take, { cacheTag: 'google', maxEdge: Infinity, maxBytes: maxInlineRequestBytes * 3 / 4 - 3, supportsWebP: true }, signal);
        const count = engine.imageCount ?? 1;
        const connection = { ...this.context.config.google };
        if (!connection.apiKey) throw new Error('画像生成の API キーを設定してください。');
        const baseUrl = connection.baseUrl.replace(/\/$/, '');
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
        const body = JSON.stringify({
            model: engine.model, input: [{ type: 'text', text: take.sentPrompt ?? '' }, ...references.map((ref) => ({ type: 'image', data: ref.bytes.toString('base64'), mime_type: ref.mime }))],
            // Nano Banana 3 は背景に合わせて透過 PNG と JPEG を自動選択する
            response_format: {
                type: 'image', aspect_ratio: engine.ratio, image_size: engine.resolution,
                ...(engine.model === 'gemini-nano-banana-3' ? {} : { mime_type: 'image/jpeg' }),
            },
            background: true, store: true,
        });
        // 参照の合計が上限を超える場合は、生成リクエストを送る前に素材の変更を案内する
        if (Buffer.byteLength(body) > maxInlineRequestBytes) throw new Error('参照を含む送信データが100MBを超えています。参照を減らすか圧縮してください。');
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
        return { engineJobId: take.id };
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
        const saved = await readOptionalJson(path.join(directory, 'result.json'), imageResultSchema);
        if (saved) return { status: 'succeeded', ...saved };
        const count = take?.engine?.imageCount ?? 1;
        const items = await Promise.all(Array.from({ length: count }, (_, index) => this.googleResult(directory, index + 1, take, signal)));
        const imageUrls = items.map((item) => item.url ?? null);
        const imageErrors = items.map((item) => item.error ?? null);
        const failedImageIndexes = items.flatMap((item, index) => item.error && !item.isPending && !item.isUnknown ? [index] : []);
        const usages = items.flatMap((item, index) => item.usage ? [{ index: index + 1, ...item.usage }] : []);
        const model = googleModels.find((item) => item.id === take?.engine?.model);
        const rates = model?.rates ?? { input: 1.5, thinking: 7.5, imageOutput: 30 };
        const actualUsd = usages.length ? usages.reduce((sum, item) => {
            const imageTokens = item.output_tokens_by_modality?.filter((entry) => entry.modality === 'image').reduce((total, entry) => total + entry.tokens, 0) ?? item.total_output_tokens;
            return sum + (imageTokens * rates.imageOutput + item.total_input_tokens * rates.input + (Math.max(0, item.total_output_tokens - imageTokens) + item.total_thought_tokens) * rates.thinking) / 1_000_000;
        }, 0) : undefined;
        const hasPendingImages = items.some((item) => item.isPending);
        const isChargeUncertain = items.some((item) => item.isPending || item.isUnknown || (item.url && !item.usage));
        const providerCompletedAt = items.flatMap((item) => item.completedAt ? [item.completedAt] : []).sort().at(-1);
        if (!isChargeUncertain && !imageUrls.some(Boolean) && usages.length === 0) return { status: 'failed', error: imageErrors.find(Boolean) ?? undefined };
        return { status: 'succeeded', imageUrls, imageErrors, failedImageIndexes, actualUsd, usage: usages.length ? { requests: usages } : undefined, providerCompletedAt, hasPendingImages, isChargeUncertain };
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
        if (await readOptionalJson(path.join(directory, 'result.json'), imageResultSchema)) return { engineJobId: takeID };
        for (let number = 1; number <= (take?.engine?.imageCount ?? 4); number++) {
            const record = await readOptionalJson(path.join(directory, `request-${number}.json`), googleRequestSchema);
            if (record?.interactionId || record?.rejected || await readOptionalJson(path.join(directory, `response-${number}.json`), z.unknown())) return { engineJobId: takeID };
        }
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
        const record = await readOptionalJson(path.join(directory, `request-${number}.json`), googleRequestSchema);
        if (record?.rejected) return { error: record.rejected };
        const saved = googleResponse.safeParse(await readOptionalJson(responsePath, z.unknown()));
        let result = saved.success ? saved.data : undefined;
        const id = record?.interactionId ?? result?.id;
        if (id && (!result || ['in_progress', 'queued', 'pending'].includes(result.status))) {
            const config = { ...this.context.config.google };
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
}
