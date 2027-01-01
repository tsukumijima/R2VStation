import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createTestVideo } from '../helpers/media';

import { readBody, sendJson, startMockServer, type MockServer } from './http';


type ContentItem = {
    type: string; text?: string;
    image_url?: { url: string }; audio_url?: { url: string }; video_url?: { url: string };
    draft_task?: { id: string };
};

/** ModelArk のモックが受け付けた生成の要求 */
export type ModelArkRequest = { model?: string; content: ContentItem[]; resolution?: string; draft?: boolean; [key: string]: unknown };

/** ModelArk のモックが受け付けた要求と処理の記録 */
export type ModelArkMockEvent =
    | { type: 'created'; taskID: string; request: ModelArkRequest }
    | { type: 'reference-fetched'; taskID: string; url: string; bytes: number }
    | { type: 'completed'; taskID: string; status: string }
    | { type: 'failed'; taskID: string; error: string };

type ModelArkTask = { id: string; status: 'running' | 'succeeded' | 'failed'; request: ModelArkRequest; error?: { message: string }; didFailPoll?: boolean };

export type ModelArkMock = MockServer & {
    events: ModelArkMockEvent[];
    /** モックが結果として返す動画のパス */
    sampleVideoPath: string;
};

/** ModelArk の生成タスク API (作成と取得) を再現するモックを起動する。
 * 参照動画の URL を実際に取得してから完了し、ffmpeg で作った短い動画を返す。
 * プロンプトに [mock-fail]・[mock-submit-drop]・[mock-poll-503]・[mock-download-stall] を含めると、失敗・受付後の切断・一時的な 503・結果の受信の停止を再現する。
 * @param directory 結果の動画を置く一時フォルダ
 * @param options 受付から完了までのミリ秒と、参照の URL を取得先へ読み替える処理 (quick tunnel のホスト名をループバックへ向けるため)
 * @returns 起動したモック
 */
export async function startModelArkMock(directory: string, options: { taskDelay?: number; resolveReferenceUrl?: (url: string) => Promise<string> } = {}): Promise<ModelArkMock> {
    const { taskDelay = 4000, resolveReferenceUrl = async (url: string) => url } = options;
    const tasks = new Map<string, ModelArkTask>();
    const events: ModelArkMockEvent[] = [];
    const pending = new Set<Promise<void>>();
    const abort = new AbortController();
    const videoPath = path.join(directory, 'modelark-sample.mp4');
    await createTestVideo(videoPath);
    let base = '';
    const hasMarker = (task: ModelArkTask, marker: string) => task.request.content.some((item) => item.text?.includes(marker));

    /** 公開 URL を実際に取得してから、短い生成の完了を返す。
     * @param task 作成したタスク
     */
    async function complete(task: ModelArkTask): Promise<void> {
        try {
            for (const item of task.request.content) {
                if (item.type !== 'video_url' || !item.video_url) continue;
                let failure: unknown;
                // quick tunnel の DNS と接続が行き渡る時間を待つ
                for (let attempt = 0; attempt < 20; attempt++) {
                    try {
                        const response = await fetch(await resolveReferenceUrl(item.video_url.url), { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
                        if (!response.ok) throw new Error(`Reference HTTP ${response.status}`);
                        const bytes = (await response.arrayBuffer()).byteLength;
                        if (bytes === 0) throw new Error('Empty reference');
                        events.push({ type: 'reference-fetched', taskID: task.id, url: item.video_url.url, bytes });
                        failure = undefined;
                        break;
                    } catch (error) {
                        failure = error;
                        await delay(1000, undefined, { signal: abort.signal });
                    }
                }
                if (failure) throw failure;
            }
            await delay(taskDelay, undefined, { signal: abort.signal });
            task.status = hasMarker(task, '[mock-fail]') ? 'failed' : 'succeeded';
            events.push({ type: 'completed', taskID: task.id, status: task.status });
        } catch (error) {
            task.status = 'failed';
            task.error = { message: String(error) };
            events.push({ type: 'failed', taskID: task.id, error: String(error) });
        }
    }

    const prefix = '/api/v3/contents/generations/tasks';
    const server = await startMockServer(async (request, response) => {
        const url = new URL(request.url ?? '/', base);
        if (url.pathname === '/sample.mp4') {
            response.writeHead(200, { 'Content-Type': 'video/mp4' });
            createReadStream(videoPath).pipe(response);
            return;
        }
        // 結果の受信が途中で止まった状態を作るため、一部だけ送って応答を終えない
        if (url.pathname === '/stalled.mp4') {
            response.writeHead(200);
            response.write('partial');
            return;
        }
        if (url.pathname === '/health') return sendJson(response, 200, { ok: true, tasks: tasks.size });
        if (request.method === 'POST' && url.pathname === prefix) {
            const body = JSON.parse((await readBody(request)).toString()) as ModelArkRequest;
            const draft = body.content?.find((item) => item.type === 'draft_task');
            if (draft) {
                const source = tasks.get(draft.draft_task?.id ?? '');
                if (source?.status !== 'succeeded' || source.request.draft !== true || Object.keys(body).some((key) => !['model', 'content', 'resolution'].includes(key)) || !['1080p', '4k'].includes(body.resolution ?? '')) {
                    return sendJson(response, 400, { error: 'Invalid draft task' });
                }
            }
            const task: ModelArkTask = { id: randomUUID(), status: 'running', request: body };
            tasks.set(task.id, task);
            events.push({ type: 'created', taskID: task.id, request: body });
            const job = complete(task);
            pending.add(job);
            void job.finally(() => pending.delete(job));
            // 受付後に応答を失ったケースでも、サービス側では処理を継続する
            if (hasMarker(task, '[mock-submit-drop]')) {
                response.destroy();
                return;
            }
            return sendJson(response, 200, { id: task.id });
        }
        if (request.method === 'GET' && url.pathname.startsWith(prefix + '/')) {
            const task = tasks.get(url.pathname.slice(prefix.length + 1));
            if (!task) {
                response.writeHead(404);
                response.end();
                return;
            }
            if (!task.didFailPoll && hasMarker(task, '[mock-poll-503]')) {
                task.didFailPoll = true;
                response.writeHead(503);
                response.end('Temporary outage');
                return;
            }
            const resultName = hasMarker(task, '[mock-download-stall]') ? 'stalled.mp4' : 'sample.mp4';
            const isSucceeded = task.status === 'succeeded';
            return sendJson(response, 200, {
                id: task.id, status: task.status,
                content: isSucceeded ? { video_url: `${base}/${resultName}` } : undefined,
                usage: isSucceeded ? { completion_tokens: 12000 } : undefined,
                error: task.error ?? (task.status === 'failed' ? { message: 'Mock generation failure' } : undefined),
            });
        }
        response.writeHead(404);
        response.end();
    }, async () => {
        abort.abort();
        await Promise.allSettled(pending);
    });
    base = server.url;
    return { ...server, events, sampleVideoPath: videoPath };
}
