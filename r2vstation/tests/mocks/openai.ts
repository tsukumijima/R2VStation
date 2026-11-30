import sharp from 'sharp';

import { readBody, sendJson, startMockServer, type MockServer } from './http';


type ImagesRequest = { model: string; n: number; quality: string; output_format: string; prompt: string; size: string; [key: string]: unknown };

/** OpenAI のモックが受け付けた要求 */
export type OpenAIMockRequest = { path: string; body: ImagesRequest; references: { name: string; bytes: number; type: string }[] };

export type OpenAIMock = MockServer & { requests: OpenAIMockRequest[] };

/** OpenAI の Images API (生成と参照画像付きの編集) を再現するモックを起動する。
 * 公式の寸法と品質の制約を確認し、指定枚数の PNG と使用量を返す。プロンプトに [mock-missing-output] を含めると画像を返さない。
 * @returns 起動したモック
 */
export async function startOpenAIMock(): Promise<OpenAIMock> {
    const requests: OpenAIMockRequest[] = [];
    const server = await startMockServer(async (request, response) => {
        try {
            if (request.url === '/health') return sendJson(response, 200, { ok: true });
            if (!request.headers.authorization?.startsWith('Bearer ')) return sendJson(response, 401, {});
            const bytes = await readBody(request);
            const references: OpenAIMockRequest['references'] = [];
            let body: ImagesRequest;
            if (request.url === '/v1/images/edits') {
                const form = await new Response(bytes, { headers: { 'Content-Type': request.headers['content-type'] ?? '' } }).formData();
                const fields: Record<string, string> = {};
                for (const [key, value] of form) {
                    if (typeof value === 'string') {
                        fields[key] = value;
                        continue;
                    }
                    if (key !== 'image[]') throw new Error('Expected image[] multipart field');
                    const buffer = Buffer.from(await value.arrayBuffer());
                    await sharp(buffer).metadata();
                    references.push({ name: value.name, bytes: buffer.length, type: value.type });
                }
                body = { ...fields, n: Number(fields.n) } as unknown as ImagesRequest;
                if (!references.length) throw new Error('Expected reference images');
            } else if (request.url === '/v1/images/generations') {
                body = JSON.parse(bytes.toString()) as ImagesRequest;
            } else {
                return sendJson(response, 404, {});
            }
            const [width, height] = String(body.size).split('x').map(Number);
            if (!['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'].includes(body.model) || ![1, 2, 4].includes(body.n) ||
                !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.quality) || body.output_format !== 'png' || typeof body.prompt !== 'string' ||
                width % 16 || height % 16 || Math.max(width, height) > 3840 || width * height < 655360 || width * height > 8294400 || width / height < 1 / 3 || width / height > 3) {
                throw new Error('Invalid Images API request');
            }
            requests.push({ path: request.url, body, references });
            const data = [];
            for (let index = 0; index < body.n; index++) {
                const image = await sharp({ create: { width, height, channels: 3, background: { r: 40 + index * 30, g: 90, b: 130 } } }).png().toBuffer();
                data.push({ b64_json: image.toString('base64') });
            }
            sendJson(response, 200, {
                created: Math.floor(Date.now() / 1000), data: body.prompt.includes('[mock-missing-output]') ? [] : data,
                usage: { input_tokens: 100 + references.length * 200, input_tokens_details: { text_tokens: 100, image_tokens: references.length * 200 }, output_tokens: body.n * 1120 },
            });
        } catch (error) {
            sendJson(response, 422, { error: String(error) });
        }
    });
    return { ...server, requests };
}
