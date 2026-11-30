import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createTestVideo } from '../helpers/media';

import { readBody, sendJson, startMockServer, type MockServer } from './http';


/** fal のモックが受け付けた要求と処理の記録 */
export type FalMockEvent =
    | { type: 'created'; taskID: string; model: string; request: FalRequest }
    | { type: 'reference-fetched'; taskID: string; kind: string; delivery: 'data-uri' | 'url'; url?: string; contentType: string | null; bytes: number }
    | { type: 'polled'; taskID: string; status: string }
    | { type: 'result'; taskID: string }
    | { type: 'completed'; taskID: string; error?: string }
    | { type: 'failed'; taskID: string; error: string };

type FalRequest = {
    prompt: string; duration: number; resolution: string; prompt_expansion_mode: string; aspect_ratio: string;
    reference_image_urls?: string[]; reference_video_urls?: string[]; reference_audio_urls?: string[];
};

type FalTask = { id: string; model: string; status: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED'; request: FalRequest; polls: number; error?: string };

export type FalMock = MockServer & {
    events: FalMockEvent[];
    /** 受け付けたタスクの件数 */
    readonly taskCount: number;
};

const models = new Set(['minimax/h3/reference-to-video', 'minimax/h3-max/reference-to-video', 'minimax/h3-max-turbo/reference-to-video']);
const validKeys = ['prompt', 'duration', 'resolution', 'prompt_expansion_mode', 'aspect_ratio', 'reference_image_urls', 'reference_video_urls', 'reference_audio_urls'];

/** fal の H3 R2V のキュー API を再現するモックを起動する。
 * 受け付けた参照を実際に取得し、キュー待ち・処理中・完了の順に進めて、ffmpeg で作った短い動画を返す。
 * プロンプトに [mock-fail]・[mock-submit-drop]・[mock-poll-retry] を含めると、失敗・受付後の切断・状態確認の 429/503 を再現する。
 * @param directory 結果の動画を置く一時フォルダ
 * @param taskDelay 受付から完了までのミリ秒
 * @returns 起動したモック
 */
export async function startFalMock(directory: string, taskDelay = 3000): Promise<FalMock> {
    const tasks = new Map<string, FalTask>();
    const events: FalMockEvent[] = [];
    const pending = new Set<Promise<void>>();
    const abort = new AbortController();
    const videoPath = path.join(directory, 'fal-sample.mp4');
    await createTestVideo(videoPath, { hasAudio: true });
    let base = '';

    /** 参照を読み取り、キュー待ちから完了まで進める。
     * @param task 作成したタスク
     */
    async function complete(task: FalTask): Promise<void> {
        try {
            await delay(taskDelay / 2, undefined, { signal: abort.signal });
            task.status = 'IN_PROGRESS';
            const references = (['image', 'video', 'audio'] as const).flatMap((kind) => (task.request[`reference_${kind}_urls`] ?? []).map((url) => ({ kind, url })));
            for (const reference of references) {
                const response = await fetch(reference.url, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]) });
                if (!response.ok) throw new Error(`Reference HTTP ${response.status}`);
                const bytes = (await response.arrayBuffer()).byteLength;
                if (bytes === 0) throw new Error('Empty reference');
                const isDataUri = reference.url.startsWith('data:');
                events.push({ type: 'reference-fetched', taskID: task.id, kind: reference.kind, delivery: isDataUri ? 'data-uri' : 'url', url: isDataUri ? undefined : reference.url, contentType: response.headers.get('content-type'), bytes });
            }
            await delay(taskDelay / 2, undefined, { signal: abort.signal });
            task.status = 'COMPLETED';
            if (task.request.prompt.includes('[mock-fail]')) task.error = 'Mock generation failed. Revise the prompt.';
            events.push({ type: 'completed', taskID: task.id, error: task.error });
        } catch (error) {
            task.status = 'COMPLETED';
            task.error = String(error);
            events.push({ type: 'failed', taskID: task.id, error: String(error) });
        }
    }

    const server = await startMockServer(async (request, response) => {
        const url = new URL(request.url ?? '/', base);
        if (url.pathname === '/health') return sendJson(response, 200, { ok: true, tasks: tasks.size });
        if (url.pathname === '/sample.mp4') {
            response.writeHead(200, { 'Content-Type': 'video/mp4' });
            createReadStream(videoPath).pipe(response);
            return;
        }
        if (!request.headers.authorization?.startsWith('Key ')) return sendJson(response, 401, { detail: 'API key required' });
        const model = url.pathname.slice(1);
        if (request.method === 'POST' && models.has(model)) {
            const body = JSON.parse((await readBody(request)).toString()) as FalRequest;
            const isBase = model === 'minimax/h3/reference-to-video';
            const counts = (['image', 'video', 'audio'] as const).map((kind) => body[`reference_${kind}_urls`]?.length ?? 0);
            // Turbo は公式の既定値 balanced、それ以外は書き換えなしの disabled で送られる
            const expansionMode = model === 'minimax/h3-max-turbo/reference-to-video' ? 'balanced' : 'disabled';
            // アダプタの出力をそのまま受理せず、公式スキーマと用途ごとの制約を確認する
            const isInvalid = Object.keys(body).some((key) => !validKeys.includes(key)) || typeof body.prompt !== 'string' || body.prompt.length < 1 || body.prompt.length > 50000 ||
                body.prompt_expansion_mode !== expansionMode || !Number.isInteger(body.duration) || body.duration < (isBase ? 5 : 1) || body.duration > 15 ||
                !(isBase ? ['480P', '768P', '2K', '4K'] : ['480P', '768P', '1080P']).includes(body.resolution) ||
                !['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(body.aspect_ratio) ||
                counts[0] > 9 || counts[1] > 3 || counts[2] > 3 || counts.reduce((sum, count) => sum + count, 0) > 12;
            if (isInvalid) return sendJson(response, 422, { detail: 'Invalid model input' });
            const task: FalTask = { id: randomUUID(), model, status: 'IN_QUEUE', request: body, polls: 0 };
            tasks.set(task.id, task);
            events.push({ type: 'created', taskID: task.id, model, request: body });
            const job = complete(task);
            pending.add(job);
            void job.finally(() => pending.delete(job));
            // 受付後に応答を失ったケースでも、サービス側では処理を継続する
            if (body.prompt.includes('[mock-submit-drop]')) {
                response.destroy();
                return;
            }
            const root = `${base}/${model.split('/').slice(0, 2).join('/')}/requests/${task.id}`;
            return sendJson(response, 200, { request_id: task.id, status: 'IN_QUEUE', status_url: root + '/status', response_url: root });
        }
        const match = url.pathname.match(/^\/(minimax\/h3(?:-max(?:-turbo)?)?)\/requests\/([^/]+)(\/status)?$/);
        const task = match ? tasks.get(match[2]) : undefined;
        if (match && task && request.method === 'GET' && task.model.startsWith(match[1] + '/')) {
            if (match[3]) {
                task.polls++;
                if (task.request.prompt.includes('[mock-poll-retry]') && task.polls <= 2) return sendJson(response, task.polls === 1 ? 429 : 503, {});
                events.push({ type: 'polled', taskID: task.id, status: task.status });
                return sendJson(response, 200, { status: task.status, request_id: task.id, error: task.error });
            }
            if (task.status !== 'COMPLETED') return sendJson(response, 400, { detail: 'Not completed' });
            if (task.error) return sendJson(response, 422, { detail: task.error });
            events.push({ type: 'result', taskID: task.id });
            return sendJson(response, 200, { video: { url: `${base}/sample.mp4`, content_type: 'video/mp4' } });
        }
        sendJson(response, 404, { detail: 'Not found' });
    }, async () => {
        abort.abort();
        await Promise.allSettled(pending);
    });
    base = server.url;
    return { ...server, events, get taskCount() { return tasks.size; } };
}
