import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';

const port = Number(process.env.WORKER_MOCK_PORT ?? 10603);
const jobDelay = Number(process.env.WORKER_MOCK_DELAY_MS ?? 2500);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-worker-mock-'));
const jobs = new Map();
const image = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#40808080' } }).png().toBuffer();
const webp = await sharp(image).webp().toBuffer();
const videoPath = path.join(directory, 'result.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', videoPath], { windowsHide: true });
const video = await readFile(videoPath);

/** Worker と同じ状態・進捗・結果の一覧を返す。
 * @param job モックのジョブ
 * @returns HTTP で返す状態
 */
function responseJob(job) {
    const elapsed = Date.now() - job.startedAt;
    const status = job.isCancelled ? 'cancelled' : elapsed < jobDelay / 2 ? 'queued' : elapsed < jobDelay ? 'running' : job.options.prompt === 'mock-fail' ? 'failed' : 'succeeded';
    return {
        id: job.id, status, progress: status === 'succeeded' ? 1 : Math.min(0.95, elapsed / jobDelay),
        message: status, error: status === 'failed' ? 'Mock processing failure' : null,
        files: status === 'succeeded' ? [...job.files.keys()].map((name) => ({ name, url: `/api/jobs/${job.id}/files/${name}` })) : [],
    };
}

/** multipart の入力を検査し、実物の小さな画像・動画を返すジョブ API。 */
const server = createServer(async (request, response) => {
    try {
        const route = new URL(request.url, `http://127.0.0.1:${port}`).pathname;
        let result;
        if (route === '/api/health') result = { status: 'ok', version: 'mock', uptime_seconds: 1, has_gpu: false, loaded_models: [] };
        else if (route === '/api/jobs' && request.method === 'POST') {
            const incoming = new Request(`http://127.0.0.1:${port}/api/jobs`, { method: 'POST', headers: request.headers, body: Readable.toWeb(request), duplex: 'half' });
            const form = await incoming.formData();
            const input = form.get('file');
            if (!(input instanceof File) || input.size === 0) throw new Error('Input file is required');
            const options = JSON.parse(form.get('options'));
            const initialCutout = form.get('initial_cutout');
            const id = randomUUID();
            const files = new Map();
            if (options.tool === 'sam3-preview') { files.set('mask.png', image); files.set('preview.png', image); }
            else {
                const extension = options.tool === 'image-rmbg' ? 'png' : options.output_format === 'H.264 MP4' ? 'mp4' : options.output_format === 'Transparent APNG' ? 'apng' : 'webp';
                files.set(`result.${extension}`, extension === 'mp4' ? video : extension === 'webp' ? webp : image);
                if (options.tool === 'matanyone2') files.set('initial_mask.png', image);
                if (options.tool === 'sam3') files.set('processing.json', Buffer.from(JSON.stringify({ frames: 25 })));
            }
            const job = { id, options, files, startedAt: Date.now(), isCancelled: false };
            jobs.set(id, job);
            console.log(JSON.stringify({ event: 'created', id, options, inputBytes: input.size, initialCutoutBytes: initialCutout?.size ?? 0 }));
            result = responseJob(job); response.statusCode = 202;
        } else {
            const match = route.match(/^\/api\/jobs\/([^/]+)(?:\/files\/([^/]+))?$/);
            const job = match ? jobs.get(match[1]) : undefined;
            if (!job) { response.writeHead(404).end('Job not found'); return; }
            if (match[2]) {
                const bytes = job.files.get(decodeURIComponent(match[2]));
                if (responseJob(job).status !== 'succeeded' || !bytes) { response.writeHead(404).end('Result not found'); return; }
                response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
                const interval = Number(process.env.WORKER_MOCK_FILE_CHUNK_MS ?? 0);
                // 転送が続く場合と途中で停止した場合を、小さな実ファイルで検証する
                if (process.env.WORKER_MOCK_FILE_STALL === '1' || job.options.prompt === 'mock-stall') { response.write(bytes.subarray(0, 1)); return; }
                for (let part = 0; part < 32; part++) {
                    if (interval) await delay(interval);
                    if (response.destroyed) return;
                    response.write(bytes.subarray(Math.floor(bytes.length * part / 32), Math.floor(bytes.length * (part + 1) / 32)));
                }
                response.end(); return;
            }
            if (request.method === 'DELETE' && !['succeeded', 'failed'].includes(responseJob(job).status)) job.isCancelled = true;
            result = responseJob(job);
        }
        response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(400).end(String(error)); }
});
server.listen(port, '127.0.0.1', () => console.log(`Worker mock listening: ${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    server.closeAllConnections();
    server.close(async () => { await unlink(videoPath); await rmdir(directory); process.exit(0); });
});
