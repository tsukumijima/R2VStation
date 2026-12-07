import { stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { ImageAPIAdapter, imageResultSchema, readOptionalJson } from '~/.server/engines/providers/image-api';
import { imageDimensions } from '~/.server/engines/providers/openai/models';
import { readJSON, replaceFile, writeJSON } from '~/.server/fs';

import type { GenerationProject, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Take } from '~/.server/schema';

const openaiResponse = z.object({
    created: z.number().optional(),
    data: z.array(z.object({ b64_json: z.string().min(1) })),
    usage: z.object({
        input_tokens: z.number(), output_tokens: z.number(),
        input_tokens_details: z.object({ text_tokens: z.number(), image_tokens: z.number() }),
    }).passthrough().optional(),
});

/** OpenAI の Images API。n で枚数を指定し、参照がある場合だけ編集の multipart で元の順に渡す。 */
export class OpenAIImageAdapter extends ImageAPIAdapter {
    readonly id = 'openai';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(context: ProviderContext) { super(context, 'openai'); }

    /** 固定入力を送信し、生レスポンスをディスクに残してからジョブ ID を返す。
     * @param take 承認済みの組の先頭テイク
     * @param _references 共通アダプタの参照引数
     * @param _draftTaskID 動画の下書き引数
     * @param signal 終了通知
     * @param _project Runway 用の作品情報
     * @param startSubmission 課金リクエストの直前に正本へ記録する処理
     * @returns 保存した応答を指すジョブ ID
     */
    async submit(take: Take, _references: PreparedReference[], _draftTaskID: string | undefined, signal: AbortSignal, _project?: GenerationProject, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        const engine = take.engine!;
        const directory = path.join(this.directory, take.id);
        const saved = await this.recoverSubmission(take.id, signal);
        if (saved) return saved;
        // Images API は PNG・JPEG・WebP を1枚50MB未満で受け付ける
        const references = await this.loadImageReferences(take, { cacheTag: 'openai', maxEdge: Infinity, maxBytes: 50_000_000 - 1, supportsWebP: true }, signal);
        const count = engine.imageCount ?? 1;
        const connection = { ...this.context.config.openai };
        if (!connection.apiKey) throw new Error('画像生成の API キーを設定してください。');
        const baseUrl = connection.baseUrl.replace(/\/$/, '');
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
        const values = { model: engine.model, prompt: take.sentPrompt ?? '', n: count, size: imageDimensions(engine).join('x'), quality: engine.quality ?? 'medium', output_format: 'png' };
        let body: BodyInit = JSON.stringify(values);
        // 参照がある場合は編集の API に multipart で送る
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
        return { engineJobId: take.id };
    }

    /** 保存済みの結果または生レスポンスから、完成画像と使用量を復元する。
     * @param engineJobId 組の先頭テイク ID
     * @param signal 終了通知
     * @returns 完了画像と使用量
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        signal.throwIfAborted();
        const directory = path.join(this.directory, engineJobId);
        const saved = await readOptionalJson(path.join(directory, 'result.json'), imageResultSchema);
        if (saved) return { status: 'succeeded', ...saved };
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
        await writeJSON(path.join(directory, 'result.json'), imageResultSchema, result);
        return { status: 'succeeded', ...result };
    }

    /** 保存済みの結果または生レスポンスがあれば、要求を再送せず既存のジョブ ID を返す。
     * @param takeID 組の先頭テイク ID
     * @param signal 終了通知
     * @returns ローカルのジョブ ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal): Promise<{ engineJobId: string } | undefined> {
        signal.throwIfAborted();
        const directory = path.join(this.directory, takeID);
        if (await readOptionalJson(path.join(directory, 'result.json'), imageResultSchema)) return { engineJobId: takeID };
        if (await readOptionalJson(path.join(directory, 'response.json'), openaiResponse)) return { engineJobId: takeID };
    }
}
