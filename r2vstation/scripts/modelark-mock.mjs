import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, unlink, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const directory = process.env.MODELARK_MOCK_DIR ?? await mkdtemp(path.join(tmpdir(), 'r2vstation-modelark-'));
const port = Number(process.env.MODELARK_MOCK_PORT ?? 10607);
const taskDelay = Number(process.env.MODELARK_MOCK_DELAY_MS ?? 4000);
const tasks = new Map();
const pending = new Set();
const abort = new AbortController();
await mkdir(directory, { recursive: true });
const videoPath = path.join(directory, 'sample.mp4');
await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-y', videoPath], { windowsHide: true });

/** テストから確認できるよう、受付内容と参照の取得結果を記録する。
 * @param event 記録するイベント
 */
async function record(event) { await appendFile(path.join(directory, 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n'); }

/** 公開 URL を実際に取得してから、短い生成の完了を返す。
 * @param task 作成したタスク
 */
async function complete(task) {
    try {
        for (const item of task.request.content) {
            if (item.type !== 'video_url') continue;
            let failure;
            // quick tunnel の DNS と接続が行き渡る時間を待つ
            for (let attempt = 0; attempt < 20; attempt++) {
                try {
                    const response = await fetch(item.video_url.url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
                    if (!response.ok) throw new Error(`Reference HTTP ${response.status}`);
                    const bytes = (await response.arrayBuffer()).byteLength;
                    if (bytes === 0) throw new Error('Empty reference');
                    await record({ type: 'reference-fetched', taskID: task.id, url: item.video_url.url, bytes });
                    failure = undefined; break;
                } catch (error) { failure = error; await delay(1000, undefined, { signal: abort.signal }); }
            }
            if (failure) throw failure;
        }
        await delay(taskDelay, undefined, { signal: abort.signal });
        task.status = task.request.content.some((item) => item.type === 'text' && item.text.includes('[mock-fail]')) ? 'failed' : 'succeeded';
        await record({ type: 'completed', taskID: task.id, status: task.status });
    } catch (error) {
        task.status = 'failed'; task.error = { message: String(error) };
        await record({ type: 'failed', taskID: task.id, error: String(error) });
    }
}

const server = createServer(async (request, response) => {
    try {
        const url = new URL(request.url, `http://127.0.0.1:${port}`);
        if (url.pathname === '/sample.mp4') { response.setHeader('Content-Type', 'video/mp4'); createReadStream(videoPath).pipe(response); return; }
        if (url.pathname === '/stalled.mp4') { response.writeHead(200); response.write('partial'); return; }
        if (url.pathname === '/health') { response.end(JSON.stringify({ ok: true, pid: process.pid, directory, tasks: tasks.size })); return; }
        const prefix = '/api/v3/contents/generations/tasks';
        if (request.method === 'POST' && url.pathname === prefix) {
            const chunks = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString());
            const draft = body.content?.find((item) => item.type === 'draft_task');
            if (draft && (tasks.get(draft.draft_task?.id)?.status !== 'succeeded' || tasks.get(draft.draft_task.id)?.request.draft !== true || Object.keys(body).some((key) => !['model', 'content', 'resolution'].includes(key)) || body.resolution !== '1080p')) {
                response.writeHead(400); response.end(JSON.stringify({ error: 'Invalid draft task' })); return;
            }
            const task = { id: randomUUID(), status: 'running', request: body };
            tasks.set(task.id, task);
            await record({ type: 'created', taskID: task.id, request: body });
            const job = complete(task);
            pending.add(job); void job.finally(() => pending.delete(job));
            // 受付後に応答を失ったケースでも、サービス側では処理を継続する
            if (body.content.some((item) => item.text?.includes('[mock-submit-drop]'))) { response.destroy(); return; }
            response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ id: task.id })); return;
        }
        if (request.method === 'GET' && url.pathname.startsWith(prefix + '/')) {
            const task = tasks.get(url.pathname.slice(prefix.length + 1));
            if (!task) { response.writeHead(404); response.end(); return; }
            if (!task.didFailPoll && task.request.content.some((item) => item.text?.includes('[mock-poll-503]'))) {
                task.didFailPoll = true; response.writeHead(503).end('Temporary outage'); return;
            }
            response.setHeader('Content-Type', 'application/json');
            const resultName = task.request.content.some((item) => item.text?.includes('[mock-download-stall]')) ? 'stalled.mp4' : 'sample.mp4';
            response.end(JSON.stringify({ id: task.id, status: task.status, content: task.status === 'succeeded' ? { video_url: `http://127.0.0.1:${port}/${resultName}` } : undefined, usage: task.status === 'succeeded' ? { completion_tokens: 12000 } : undefined, error: task.error ?? (task.status === 'failed' ? { message: 'Mock generation failure' } : undefined) })); return;
        }
        response.writeHead(404); response.end();
    } catch (error) { response.writeHead(400); response.end(JSON.stringify({ error: String(error) })); }
});
server.listen(port, '127.0.0.1', () => console.log(`ModelArk mock listening: ${port}; data: ${directory}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
        abort.abort(); server.closeAllConnections(); server.close(); await Promise.allSettled(pending);
        // 呼び出し元が指定した記録は残し、自動作成した一時領域だけを消す
        if (!process.env.MODELARK_MOCK_DIR) { for (const name of await readdir(directory)) await unlink(path.join(directory, name)); await rmdir(directory); }
        process.exit(0);
    });
}
