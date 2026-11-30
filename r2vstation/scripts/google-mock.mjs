import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

const port = Number(process.env.GOOGLE_MOCK_PORT ?? 10606);
const directory = process.env.GOOGLE_MOCK_DIR ?? await mkdtemp(path.join(tmpdir(), 'r2vstation-google-'));
const ratios = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1'];
const sizes = { '1:1': [1024, 1024], '2:3': [848, 1264], '3:2': [1264, 848], '3:4': [896, 1200], '4:3': [1200, 896], '4:5': [928, 1152], '5:4': [1152, 928], '9:16': [768, 1376], '16:9': [1376, 768], '21:9': [1584, 672], '1:4': [512, 2048], '4:1': [2048, 512], '1:8': [384, 3072], '8:1': [3072, 384] };
await mkdir(directory, { recursive: true });
const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    try {
        if (request.url === '/health') { response.end(JSON.stringify({ ok: true, directory, pid: process.pid })); return; }
        if (request.url !== '/v1beta/interactions' || request.method !== 'POST') { response.writeHead(404); response.end('{}'); return; }
        if (!request.headers['x-goog-api-key']) { response.writeHead(401); response.end('{}'); return; }
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const format = body.response_format;
        const isLite = body.model === 'gemini-3.1-flash-lite-image';
        if (!['gemini-nano-banana-2.1', 'gemini-3.1-flash-lite-image'].includes(body.model) || format?.type !== 'image' || format.mime_type !== 'image/jpeg' ||
            !ratios.includes(format.aspect_ratio) || !(isLite ? ['1K'] : ['1K', '2K', '4K']).includes(format.image_size) ||
            !Array.isArray(body.input) || body.input[0]?.type !== 'text' || Object.keys(body).some((key) => !['model', 'input', 'response_format', 'background', 'store'].includes(key))) throw new Error('Invalid Interactions request');
        const refs = body.input.filter((item) => item.type === 'image');
        for (const ref of refs) { if (!ref.mime_type?.startsWith('image/') || !ref.data) throw new Error('Invalid image input'); await sharp(Buffer.from(ref.data, 'base64')).metadata(); }
        await appendFile(path.join(directory, 'requests.jsonl'), JSON.stringify({ headers: { 'x-goog-api-key': '[present]' }, body }) + '\n');
        if (body.input[0].text.includes('[mock-reject]')) { response.writeHead(400); response.end(JSON.stringify({ error: 'Mock request rejected' })); return; }
        const scale = { '1K': 1, '2K': 2, '4K': 4 }[format.image_size];
        const [width, height] = sizes[format.aspect_ratio].map((value) => value * scale);
        const image = await sharp({ create: { width, height, channels: 3, background: '#357087' } }).jpeg().toBuffer();
        const outputTokens = { '1K': 1120, '2K': 1680, '4K': 3780 }[format.image_size];
        response.end(JSON.stringify({ id: randomUUID(), status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/jpeg', data: image.toString('base64') }] }],
            usage: { total_input_tokens: 100 + refs.length * 200, total_output_tokens: outputTokens, total_thought_tokens: 20, output_tokens_by_modality: [{ modality: 'image', tokens: outputTokens }] } }));
    } catch (error) { response.writeHead(422); response.end(JSON.stringify({ error: String(error) })); }
});
server.listen(port, '127.0.0.1', () => console.log(`Google mock listening: ${port}`));
process.on('message', (message) => { if (message === 'stop') server.close(() => process.exit(0)); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));
