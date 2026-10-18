import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const directory = process.env.FAL_MOCK_DIR ?? await mkdtemp(path.join(tmpdir(), 'r2vstation-fal-'));
const port = Number(process.env.FAL_MOCK_PORT ?? 10604);
const taskDelay = Number(process.env.FAL_MOCK_DELAY_MS ?? 3000);
const models = new Set(['minimax/h3/reference-to-video', 'minimax/h3-max/reference-to-video', 'minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video']);
const tasks = new Map();
const pending = new Set();
const abort = new AbortController();
let isClosing = false;
const videoPath = path.join(directory, 'sample.mp4');
await mkdir(directory, { recursive: true });
await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', videoPath], { windowsHide: true });

/** 受付と参照の取得を検証用の記録に残す。
 * @param event 記録する内容
 */
async function record(event) { await appendFile(path.join(directory, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); }

/** 参照を読み取り、キュー待ちから完了まで進める。
 * @param task 作成したタスク
 */
async function complete(task) {
    try {
        await delay(taskDelay / 2, undefined, { signal: abort.signal });
        task.status = 'IN_PROGRESS';
        const references = ['image', 'video', 'audio'].flatMap((kind) => (task.request[`reference_${kind}_urls`] ?? []).map((url) => ({ kind, url })));
        if (task.request.image_url) references.push({ kind: 'image', url: task.request.image_url });
        for (const reference of references) {
            const response = await fetch(reference.url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
            if (!response.ok) throw new Error(`Reference HTTP ${response.status}`);
            const bytes = (await response.arrayBuffer()).byteLength;
            if (bytes === 0) throw new Error('Empty reference');
            await record({ type: 'reference-fetched', taskID: task.id, kind: reference.kind, delivery: reference.url.startsWith('data:') ? 'data-uri' : 'url', url: reference.url.startsWith('data:') ? undefined : reference.url, contentType: response.headers.get('content-type'), bytes });
        }
        await delay(taskDelay / 2, undefined, { signal: abort.signal });
        task.status = 'COMPLETED';
        if (task.request.prompt.includes('[mock-fail]')) task.error = 'Mock generation failed. Revise the prompt.';
        await record({ type: 'completed', taskID: task.id, error: task.error });
    } catch (error) {
        task.status = 'COMPLETED'; task.error = String(error);
        await record({ type: 'failed', taskID: task.id, error: String(error) });
    }
}

const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    try {
        const url = new URL(request.url, `http://127.0.0.1:${port}`);
        if (url.pathname === '/health') { response.end(JSON.stringify({ ok: true, pid: process.pid, directory, tasks: tasks.size })); return; }
        if (url.pathname === '/sample.mp4') { response.setHeader('Content-Type', 'video/mp4'); createReadStream(videoPath).pipe(response); return; }
        if (!request.headers.authorization?.startsWith('Key ')) { response.writeHead(401); response.end(JSON.stringify({ detail: 'API key required' })); return; }
        const model = url.pathname.slice(1);
        if (request.method === 'POST' && models.has(model)) {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString());
            const isBase = model === 'minimax/h3/reference-to-video';
            const isImage = model.endsWith('/image-to-video');
            const isReference = model.endsWith('/reference-to-video');
            const counts = ['image', 'video', 'audio'].map((kind) => body[`reference_${kind}_urls`]?.length ?? 0);
            // アダプタの出力をそのまま受理せず、公式スキーマと用途ごとの制約を確認する
            const validKeys = ['prompt', 'duration', 'resolution', 'prompt_expansion_mode', ...(isImage ? ['image_url'] : ['aspect_ratio']), ...(isReference ? ['reference_image_urls', 'reference_video_urls', 'reference_audio_urls'] : [])];
            if (Object.keys(body).some((key) => !validKeys.includes(key)) || typeof body.prompt !== 'string' || body.prompt.length < 1 || body.prompt.length > 50000 ||
                body.prompt_expansion_mode !== 'disabled' || !Number.isInteger(body.duration) || body.duration < (isBase ? 5 : 1) || body.duration > 15 ||
                !(isBase ? ['480P', '768P', '2K', '4K'] : ['480P', '768P', '1080P']).includes(body.resolution) ||
                (!isImage && ![...(isReference ? ['adaptive'] : []), '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(body.aspect_ratio)) ||
                (isImage && typeof body.image_url !== 'string') || counts[0] > 9 || counts[1] > 3 || counts[2] > 3 || counts.reduce((sum, count) => sum + count, 0) > 12) {
                response.writeHead(422); response.end(JSON.stringify({ detail: 'Invalid model input' })); return;
            }
            const task = { id: randomUUID(), model, status: 'IN_QUEUE', request: body, polls: 0 };
            tasks.set(task.id, task);
            await record({ type: 'created', taskID: task.id, model, request: body });
            const job = complete(task);
            pending.add(job); void job.finally(() => pending.delete(job));
            if (body.prompt.includes('[mock-submit-drop]')) { response.destroy(); return; }
            const root = `http://127.0.0.1:${port}/${model.split('/').slice(0, 2).join('/')}/requests/${task.id}`;
            response.writeHead(200); response.end(JSON.stringify({ request_id: task.id, status: 'IN_QUEUE', status_url: root + '/status', response_url: root })); return;
        }
        const match = url.pathname.match(/^\/(minimax\/h3(?:-max(?:-turbo)?)?)\/requests\/([^/]+)(\/status)?$/);
        const task = match && tasks.get(match[2]);
        if (task && request.method === 'GET' && task.model.startsWith(match[1] + '/')) {
            if (match[3]) {
                task.polls++;
                if (task.request.prompt.includes('[mock-poll-retry]') && task.polls <= 2) { response.writeHead(task.polls === 1 ? 429 : 503); response.end('{}'); return; }
                await record({ type: 'polled', taskID: task.id, status: task.status });
                response.end(JSON.stringify({ status: task.status, request_id: task.id, error: task.error })); return;
            }
            if (task.status !== 'COMPLETED') { response.writeHead(400); response.end(JSON.stringify({ detail: 'Not completed' })); return; }
            if (task.error) { response.writeHead(422); response.end(JSON.stringify({ detail: task.error })); return; }
            await record({ type: 'result', taskID: task.id });
            response.end(JSON.stringify({ video: { url: `http://127.0.0.1:${port}/sample.mp4`, content_type: 'video/mp4' } })); return;
        }
        response.writeHead(404); response.end(JSON.stringify({ detail: 'Not found' }));
    } catch (error) { response.writeHead(500); response.end(JSON.stringify({ detail: String(error) })); }
});
server.listen(port, '127.0.0.1', () => console.log(`Fal mock listening: ${port}; artifacts: ${directory}`));

/** 自分の処理と配信口を閉じる。 */
async function close() {
    if (isClosing) return;
    isClosing = true;
    abort.abort();
    await Promise.allSettled(pending);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (process.connected) process.disconnect();
}
process.once('SIGINT', () => { void close(); });
process.once('SIGTERM', () => { void close(); });
process.on('message', (message) => { if (message === 'stop') void close(); });
