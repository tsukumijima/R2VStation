import { z } from 'zod';

import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { googleModels } from '~/.server/engines/providers/google/models';
import { ImageAPIAdapter } from '~/.server/engines/providers/image-api';

import type { ImageReference, ImageRequest, ImageResult } from '~/.server/engines/providers/image-api';
import type { EngineSettings, ProviderContext } from '~/.server/engines/providers/types';

const googleUsage = z.object({
    total_input_tokens: z.number(), total_output_tokens: z.number(), total_thought_tokens: z.number().default(0),
    output_tokens_by_modality: z.array(z.object({ modality: z.string(), tokens: z.number() })).optional(),
}).passthrough();
const googleResponse = z.object({ status: z.literal('completed'), steps: z.array(z.object({ type: z.string(), content: z.array(z.object({ type: z.string(), data: z.string().optional(), mime_type: z.string().optional() })).optional() })), usage: googleUsage.optional() });

/** Google の Interactions API。枚数指定がないため、1枚ずつの要求を同時に送る。 */
export class GoogleImageAdapter extends ImageAPIAdapter {
    readonly id = 'google';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(context: ProviderContext) { super(context, 'google'); }

    /** 接続先と API キー */
    protected get connection() { return this.context.config.google; }

    /**
     * API キーのヘッダーを返す
     * @returns ヘッダー
     */
    protected headers(): Record<string, string> {
        return { 'x-goog-api-key': this.connection.apiKey, 'Content-Type': 'application/json' };
    }

    /**
     * 画像を1枚ずつ要求し、使用量とモデルの単価から実績額を求める
     * https://ai.google.dev/api/interactions-api#responseformat
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 参照画像
     * @param count 要求する枚数
     * @param request 要求を送る関数
     * @param saveResponse 受信した応答をディスクに残す関数
     * @returns 画像と使用量
     */
    protected async generate(engine: EngineSettings, prompt: string, references: ImageReference[], count: number, request: ImageRequest, saveResponse: (name: string, raw: unknown) => Promise<void>): Promise<ImageResult> {
        const model = googleModels.find((item) => item.id === engine.model);
        if (!model) throw new Error('Google ではこのモデルを使えません。');
        let hasAcceptedResponse = false;
        const responses = await Promise.allSettled(Array.from({ length: count }, async (_, index) => {
            const raw = await request('/v1beta/interactions', JSON.stringify({
                model: engine.model, input: [{ type: 'text', text: prompt }, ...references.map((ref) => ({ type: 'image', data: ref.bytes.toString('base64'), mime_type: ref.mime }))],
                response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: engine.ratio, image_size: engine.resolution },
            }));
            hasAcceptedResponse = true;
            // 同じ組の他の要求が失敗した場合も、受信した応答と使用量を保持する
            await saveResponse(`response-${index + 1}.json`, raw);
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
        const images = results.map((response) => {
            const image = response.steps.filter((step) => step.type === 'model_output').flatMap((step) => step.content ?? []).filter((item) => item.type === 'image' && item.data).at(-1);
            if (!image?.data) throw new SubmissionUnknownError('Google の応答に完成画像がありません。保存した応答を確認してください。');
            return { data: image.data, mime: image.mime_type ?? 'image/jpeg' };
        });
        const usages = results.map((response) => googleUsage.safeParse(response.usage));
        if (!usages.every((item) => item.success)) return { images };
        const actualUsd = usages.reduce((sum, item) => {
            const value = item.data!;
            // 画像だけを要求しているため、内訳の省略時も出力トークンは画像として計上する
            const imageTokens = value.output_tokens_by_modality?.filter((entry) => entry.modality === 'image').reduce((total, entry) => total + entry.tokens, 0) ?? value.total_output_tokens;
            return sum + (imageTokens * model.rates.imageOutput + value.total_input_tokens * model.rates.input + (Math.max(0, value.total_output_tokens - imageTokens) + value.total_thought_tokens) * model.rates.thinking) / 1_000_000;
        }, 0);
        return { images, actualUsd, usage: { requests: usages.map((item) => item.data) } };
    }
}
