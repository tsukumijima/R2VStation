import { z } from 'zod';

import { ImageAPIAdapter } from '~/.server/engines/providers/image-api';
import { imageDimensions } from '~/.server/engines/providers/openai/models';

import type { ImageReference, ImageRequest, ImageResult } from '~/.server/engines/providers/image-api';
import type { EngineSettings, ProviderContext } from '~/.server/engines/providers/types';

const openaiUsage = z.object({
    input_tokens: z.number(), output_tokens: z.number(),
    input_tokens_details: z.object({ text_tokens: z.number(), image_tokens: z.number() }),
}).passthrough();
const responseSchema = z.object({ data: z.array(z.object({ b64_json: z.string() })), usage: openaiUsage.optional() });

/** OpenAI の Images API。n で枚数を指定し、参照がある場合だけ編集の multipart で元の順に渡す。 */
export class OpenAIImageAdapter extends ImageAPIAdapter {
    readonly id = 'openai';

    /**
     * @param context 設定とデータの保存先
     */
    constructor(context: ProviderContext) { super(context, 'openai'); }

    /** 接続先と API キー */
    protected get connection() { return this.context.config.openai; }

    /**
     * Bearer 認証のヘッダーを返す
     * @param body 送信内容
     * @returns ヘッダー
     */
    protected headers(body: BodyInit): Record<string, string> {
        return { Authorization: `Bearer ${this.connection.apiKey}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) };
    }

    /**
     * 画像を要求し、使用量から実績額を求める
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 参照画像
     * @param count 要求する枚数
     * @param request 要求を送る関数
     * @param saveResponse 受信した応答をディスクに残す関数
     * @returns 画像と使用量
     */
    protected async generate(engine: EngineSettings, prompt: string, references: ImageReference[], count: number, request: ImageRequest, saveResponse: (name: string, raw: unknown) => Promise<void>): Promise<ImageResult> {
        const values = { model: engine.model, prompt, n: count, size: imageDimensions(engine).join('x'), quality: engine.quality ?? 'medium', output_format: 'png' };
        let body: BodyInit = JSON.stringify(values);
        // 参照がある場合は編集の API に multipart で送る
        if (references.length) {
            const form = new FormData();
            for (const [key, value] of Object.entries(values)) form.set(key, String(value));
            for (const ref of references) form.append('image[]', new Blob([new Uint8Array(ref.bytes)], { type: ref.mime }), ref.name);
            body = form;
        }
        const raw = await request(references.length ? '/images/edits' : '/images/generations', body);
        await saveResponse('response.json', raw);
        const response = responseSchema.parse(raw);
        const images = response.data.map((item) => ({ data: item.b64_json, mime: 'image/png' }));
        if (!response.usage) return { images };
        const usage = response.usage;
        return { images, usage, actualUsd: (usage.input_tokens_details.text_tokens * 5 + usage.input_tokens_details.image_tokens * 8 + usage.output_tokens * 30) / 1_000_000 };
    }
}
