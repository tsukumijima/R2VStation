import { appendFile, mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

const port = Number(process.env.OPENAI_MOCK_PORT ?? 10605);
const directory = process.env.OPENAI_MOCK_DIR ?? await mkdtemp(path.join(tmpdir(), 'r2vstation-openai-'));
await mkdir(directory, { recursive: true });
const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    try {
        if (request.url === '/health') { response.end(JSON.stringify({ ok: true, directory, pid: process.pid })); return; }
        if (!request.headers.authorization?.startsWith('Bearer ')) { response.writeHead(401); response.end('{}'); return; }
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const bytes = Buffer.concat(chunks);
        const refs = [];
        let body;
        if (request.url === '/v1/images/edits') {
            const form = await new Response(bytes, { headers: { 'Content-Type': request.headers['content-type'] } }).formData();
            body = {};
            for (const [key, value] of form) {
                if (typeof value === 'string') body[key] = value;
                else {
                    if (key !== 'image[]') throw new Error('Expected image[] multipart field');
                    const buffer = Buffer.from(await value.arrayBuffer());
                    await sharp(buffer).metadata();
                    refs.push({ name: value.name, bytes: buffer.length, type: value.type });
                }
            }
            body.n = Number(body.n);
            if (!refs.length) throw new Error('Expected reference images');
        } else if (request.url === '/v1/images/generations') body = JSON.parse(bytes.toString());
        else { response.writeHead(404); response.end('{}'); return; }
        const [width, height] = String(body.size).split('x').map(Number);
        if (!['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'].includes(body.model) || ![1, 2, 4].includes(body.n) ||
            !['low', 'medium', 'high', 'xhigh', 'max'].includes(body.quality) || body.output_format !== 'png' || typeof body.prompt !== 'string' ||
            width % 16 || height % 16 || Math.max(width, height) > 3840 || width * height < 655360 || width * height > 8294400 || width / height < 1 / 3 || width / height > 3) throw new Error('Invalid Images API request');
        await appendFile(path.join(directory, 'requests.jsonl'), JSON.stringify({ path: request.url, body, references: refs }) + '\n');
        const data = [];
        for (let index = 0; index < body.n; index++) {
            const image = await sharp({ create: { width, height, channels: 3, background: { r: 40 + index * 30, g: 90, b: 130 } } }).png().toBuffer();
            data.push({ b64_json: image.toString('base64') });
        }
        response.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data: body.prompt.includes('[mock-missing-output]') ? [] : data, usage: {
            input_tokens: 100 + refs.length * 200, input_tokens_details: { text_tokens: 100, image_tokens: refs.length * 200 }, output_tokens: body.n * 1120,
        } }));
    } catch (error) { response.writeHead(422); response.end(JSON.stringify({ error: String(error) })); }
});
server.listen(port, '127.0.0.1', () => console.log(`OpenAI mock listening: ${port}`));
process.on('message', (message) => { if (message === 'stop') server.close(() => process.exit(0)); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));
