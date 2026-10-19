import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import mime from 'mime-types';
import { z } from 'zod';

import { capabilities } from '~/.server/engines/capabilities';
import { SubmissionUnknownError } from '~/.server/engines/modelark';
import { estimateCost, imageDimensions } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { locateReference } from '~/.server/engines/references';
import { readJSON, writeJSON } from '~/.server/fs';

import type { Config } from '~/.server/config';
import type { EngineAdapter, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { Take } from '~/.server/schema';

const resultSchema = z.object({
    imageUrls: z.array(z.string()), actualUsd: z.number().optional(), usage: z.record(z.string(), z.unknown()).optional(),
});
const openaiUsage = z.object({
    input_tokens: z.number(), output_tokens: z.number(),
    input_tokens_details: z.object({ text_tokens: z.number(), image_tokens: z.number() }),
}).passthrough();
const googleUsage = z.object({
    total_input_tokens: z.number(), total_output_tokens: z.number(), total_thought_tokens: z.number().default(0),
    output_tokens_by_modality: z.array(z.object({ modality: z.string(), tokens: z.number() })).optional(),
}).passthrough();
const googleResponse = z.object({ status: z.literal('completed'), steps: z.array(z.object({ type: z.string(), content: z.array(z.object({ type: z.string(), data: z.string().optional(), mime_type: z.string().optional() })).optional() })), usage: googleUsage.optional() });

/** 同期型の画像 API の応答を保存し、既存の完了待ちと取り込みへ渡す。 */
export class ImageAPIAdapter implements EngineAdapter {
    readonly capabilities = capabilities;
    readonly formatReference = formatReference;
    readonly estimate = estimateCost;
    private readonly directory: string;

    /**
     * @param id 提供元
     * @param config 接続先と参照のルート
     * @param dataDirectory 応答と画像の保存先
     */
    constructor(readonly id: 'openai' | 'google', private readonly config: Config, dataDirectory: string) {
        this.directory = path.join(dataDirectory, 'image-api', id);
    }

    /** 固定入力を送り、応答をディスクに残してから受付を確定する。
     * @param take 承認済みの組の先頭テイク
     * @param _references 共通アダプタの参照引数
     * @param _draftTaskID 動画の下書き引数
     * @param signal 終了通知
     * @returns 保存した応答を指すジョブ ID
     */
    async submit(take: Take, _references: PreparedReference[], _draftTaskID: string | undefined, signal: AbortSignal): Promise<{ engineJobId: string }> {
        const engine = take.engine!;
        const directory = path.join(this.directory, take.id);
        const saved = await this.recoverSubmission(take.id, signal);
        if (saved) return saved;
        await mkdir(directory, { recursive: true });
        // 要求の送信前に試行を記録し、通信断の後は保存した応答との照合に進む
        try { await writeFile(path.join(directory, 'attempted'), '', { flag: 'wx' }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SubmissionUnknownError('画像の投入を既に試みています。提供元の履歴を確認してください。');
            throw error;
        }
        const references = await Promise.all((take.sentReferences ?? []).map(async (reference) => {
            const { filePath } = await locateReference(this.config.projectsRoot, reference);
            return { bytes: await readFile(filePath), mime: mime.lookup(filePath) || 'image/png', name: path.basename(filePath) };
        }));
        const count = engine.imageCount ?? 1;
        const connection = this.config[this.id];
        if (!connection.apiKey) throw new Error('画像生成の API キーを設定してください。');
        let hasAcceptedResponse = false;
        /** 要求を送り、受付結果が不明な通信断は履歴の確認を求める。
         * @param suffix API のパス
         * @param body 送信内容
         * @returns 応答の JSON
         */
        const request = async (suffix: string, body: BodyInit) => {
            let response;
            try {
                response = await fetch(connection.baseUrl.replace(/\/$/, '') + suffix, {
                    method: 'POST', body, signal,
                    headers: this.id === 'openai' ? { Authorization: `Bearer ${connection.apiKey}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) } :
                        { 'x-goog-api-key': connection.apiKey, 'Content-Type': 'application/json' },
                });
            } catch (error) { throw new SubmissionUnknownError('画像の受付を確認できません。提供元の履歴を確認してください。', { cause: error }); }
            if (response.status >= 500) throw new SubmissionUnknownError(`画像の受付を確認できません (${response.status})。提供元の履歴を確認してください。`);
            if (!response.ok) throw new Error(`Image API rejected request (${response.status}): ${await response.text()}`);
            hasAcceptedResponse = true;
            try { return await response.json() as unknown; }
            catch (error) { throw new SubmissionUnknownError('画像の応答を受信できません。提供元の履歴を確認してください。', { cause: error }); }
        };
        try {
            let actualUsd: number | undefined;
            let usage: Record<string, unknown> | undefined;
            let images: { data: string; mime: string }[];
            // OpenAI は n を使い、編集だけ multipart で参照を元の順に渡す
            if (this.id === 'openai') {
                const values = { model: engine.model, prompt: take.sentPrompt ?? '', n: count, size: imageDimensions(engine).join('x'), quality: engine.quality ?? 'medium', output_format: 'png' };
                let body: BodyInit = JSON.stringify(values);
                if (references.length) {
                    const form = new FormData();
                    for (const [key, value] of Object.entries(values)) form.set(key, String(value));
                    for (const ref of references) form.append('image[]', new Blob([new Uint8Array(ref.bytes)], { type: ref.mime }), ref.name);
                    body = form;
                }
                const raw = await request(references.length ? '/images/edits' : '/images/generations', body);
                await writeJSON(path.join(directory, 'response.json'), z.unknown(), raw);
                const response = z.object({ data: z.array(z.object({ b64_json: z.string() })), usage: openaiUsage.optional() }).parse(raw);
                images = response.data.map((item) => ({ data: item.b64_json, mime: 'image/png' }));
                if (response.usage) {
                    usage = response.usage;
                    actualUsd = (response.usage.input_tokens_details.text_tokens * 5 + response.usage.input_tokens_details.image_tokens * 8 + response.usage.output_tokens * 30) / 1_000_000;
                }
            } else {
                // Interactions の画像形式には枚数指定がないため、1枚ずつの要求を同時に送る
                // https://ai.google.dev/api/interactions-api#responseformat
                const responses = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
                    const raw = await request('/v1beta/interactions', JSON.stringify({
                        model: engine.model, input: [{ type: 'text', text: take.sentPrompt ?? '' }, ...references.map((ref) => ({ type: 'image', data: ref.bytes.toString('base64'), mime_type: ref.mime }))],
                        response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: engine.ratio, image_size: engine.resolution },
                    }));
                    // 同じ組の他の要求が失敗した場合も、受信した応答と使用量を保持する
                    await writeJSON(path.join(directory, `response-${index + 1}.json`), z.unknown(), raw);
                    return googleResponse.parse(raw);
                }));
                const failed = responses.find((response) => response.status === 'rejected');
                if (failed?.status === 'rejected') {
                    // 全要求が明示的に拒否された場合は、その理由を表示して予算の計上を解放する
                    if (!hasAcceptedResponse && responses.every((response) => response.status === 'rejected' && !(response.reason instanceof SubmissionUnknownError))) throw failed.reason;
                    throw new SubmissionUnknownError('同じ組の画像を生成する要求の一部が失敗しました。保存した応答と提供元の履歴を確認してください。自動で再投入は行いません。', { cause: failed.reason });
                }
                const results = responses.flatMap((response) => response.status === 'fulfilled' ? [response.value] : []);
                // 思考過程の画像を除き、最後の model_output から完成画像を選ぶ
                images = results.map((response) => {
                    const image = response.steps.filter((step) => step.type === 'model_output').flatMap((step) => step.content ?? []).filter((item) => item.type === 'image' && item.data).at(-1);
                    if (!image?.data) throw new SubmissionUnknownError('Google の応答に完成画像がありません。保存した応答を確認してください。');
                    return { data: image.data, mime: image.mime_type ?? 'image/jpeg' };
                });
                const usages = results.map((response) => googleUsage.safeParse(response.usage));
                if (usages.every((item) => item.success)) {
                    usage = { requests: usages.map((item) => item.data) };
                    const isLite = engine.model === 'gemini-3.1-flash-lite-image';
                    actualUsd = usages.reduce((sum, item) => {
                        const value = item.data!;
                        // 画像だけを要求しているため、内訳の省略時も出力トークンは画像として計上する
                        const imageTokens = value.output_tokens_by_modality?.filter((entry) => entry.modality === 'image').reduce((total, entry) => total + entry.tokens, 0) ?? value.total_output_tokens;
                        return sum + (imageTokens * 30 + value.total_input_tokens * (isLite ? 0.25 : 1.5) + (Math.max(0, value.total_output_tokens - imageTokens) + value.total_thought_tokens) * (isLite ? 1.5 : 7.5)) / 1_000_000;
                    }, 0);
                }
            }
            if (images.length !== count) throw new SubmissionUnknownError('返された画像の枚数が要求と一致しません。保存した応答と提供元の履歴を確認してください。');
            const imageUrls: string[] = [];
            for (const [index, image] of images.entries()) {
                const destination = path.join(directory, `${index + 1}.${image.mime === 'image/jpeg' ? 'jpg' : 'png'}`);
                await writeFile(destination, Buffer.from(image.data, 'base64'));
                imageUrls.push(destination);
            }
            await writeJSON(path.join(directory, 'result.json'), resultSchema, { imageUrls, actualUsd, usage });
            return { engineJobId: take.id };
        } catch (error) {
            // 受付後に解析や保存が失敗した場合も、課金の可能性がある組として予算と履歴を保持する
            if (hasAcceptedResponse && !(error instanceof SubmissionUnknownError)) throw new SubmissionUnknownError('画像の応答を保存できませんでした。保存した応答と提供元の履歴を確認してください。', { cause: error });
            throw error;
        }
    }

    /** 保存済みの応答から、完成画像と使用量を読み出す。
     * @param engineJobId 組の先頭テイク ID
     * @param signal 終了通知
     * @returns 完了画像と使用量
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        signal.throwIfAborted();
        return { status: 'succeeded', ...await readJSON(path.join(this.directory, engineJobId, 'result.json'), resultSchema) };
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

    /** 保存済みの応答があれば、要求を再送せず既存のジョブ ID を返す。
     * @param takeID 組の先頭テイク ID
     * @param signal 終了通知
     * @returns 保存済みのジョブ ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal): Promise<{ engineJobId: string } | undefined> {
        signal.throwIfAborted();
        try { await readJSON(path.join(this.directory, takeID, 'result.json'), resultSchema); return { engineJobId: takeID }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
}
