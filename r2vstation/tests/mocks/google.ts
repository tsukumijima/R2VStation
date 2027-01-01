import { randomUUID } from 'node:crypto';

import sharp from 'sharp';

import { readBody, sendJson, startMockServer, type MockServer } from './http';


type InteractionInput = { type: string; text?: string; mime_type?: string; data?: string };
type InteractionsRequest = {
    model: string;
    input: InteractionInput[];
    response_format?: { type?: string; mime_type?: string; aspect_ratio: string; image_size: '1K' | '2K' | '4K' | '8K' };
};

export type GoogleMock = MockServer & {
    /** 受け付けた要求の本文 (API キーは記録しない) */
    requests: InteractionsRequest[];
};

const ratios = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'];
const sizes: Record<string, [number, number]> = {
    '1:1': [1024, 1024], '2:3': [848, 1264], '3:2': [1264, 848], '3:4': [896, 1200], '4:3': [1200, 896], '4:5': [928, 1152], '5:4': [1152, 928],
    '9:16': [768, 1376], '16:9': [1376, 768], '21:9': [1584, 672], '1:4': [512, 2048], '4:1': [2048, 512], '1:8': [384, 3072], '8:1': [3072, 384],
};

/** Gemini の Interactions API (画像生成) を再現するモックを起動する。
 * 公式の入力の制約を確認し、透過 PNG または JPEG と使用量を返す。プロンプトに [mock-reject] を含めると 400 を返す。
 * @returns 起動したモック
 */
export async function startGoogleMock(): Promise<GoogleMock> {
    const requests: InteractionsRequest[] = [];
    const server = await startMockServer(async (request, response) => {
        try {
            if (request.url === '/health') return sendJson(response, 200, { ok: true });
            if (request.url !== '/v1beta/interactions' || request.method !== 'POST') return sendJson(response, 404, {});
            if (!request.headers['x-goog-api-key']) return sendJson(response, 401, {});
            const body = JSON.parse((await readBody(request)).toString()) as InteractionsRequest;
            const format = body.response_format;
            const isLite = body.model === 'gemini-3.1-flash-lite-image';
            const isNanoBanana3 = body.model === 'gemini-nano-banana-3';
            if ((!isNanoBanana3 && !isLite && body.model !== 'gemini-nano-banana-2.1') || format?.type !== 'image' || format.mime_type !== (isNanoBanana3 ? undefined : 'image/jpeg') ||
                !ratios.includes(format.aspect_ratio) || !(isLite ? ['1K'] : isNanoBanana3 ? ['1K', '2K', '4K', '8K'] : ['1K', '2K', '4K']).includes(format.image_size) ||
                !Array.isArray(body.input) || body.input[0]?.type !== 'text' || Object.keys(body).some((key) => !['model', 'input', 'response_format', 'background', 'store'].includes(key))) {
                throw new Error('Invalid Interactions request');
            }
            const references = body.input.filter((item) => item.type === 'image');
            for (const reference of references) {
                if (!reference.mime_type?.startsWith('image/') || !reference.data) throw new Error('Invalid image input');
                await sharp(Buffer.from(reference.data, 'base64')).metadata();
            }
            requests.push(body);
            if (body.input[0].text?.includes('[mock-reject]')) return sendJson(response, 400, { error: 'Mock request rejected' });
            const scale = { '1K': 1, '2K': 2, '4K': 4, '8K': 8 }[format.image_size];
            const [width, height] = sizes[format.aspect_ratio].map((value) => value * scale);
            const isTransparent = isNanoBanana3 && body.input[0].text?.includes('transparent');
            const image = isTransparent
                ? await sharp({ create: { width, height, channels: 4, background: '#35708780' } }).png().toBuffer()
                : await sharp({ create: { width, height, channels: 3, background: '#357087' } }).jpeg().toBuffer();
            const outputTokens = { '1K': 1120, '2K': 1680, '4K': 3780, '8K': 11340 }[format.image_size];
            sendJson(response, 200, {
                id: randomUUID(), status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: isTransparent ? 'image/png' : 'image/jpeg', data: image.toString('base64') }] }],
                usage: { total_input_tokens: 100 + references.length * 200, total_output_tokens: outputTokens, total_thought_tokens: 20, output_tokens_by_modality: [{ modality: 'image', tokens: outputTokens }] },
            });
        } catch (error) {
            sendJson(response, 422, { error: String(error) });
        }
    });
    return { ...server, requests };
}
