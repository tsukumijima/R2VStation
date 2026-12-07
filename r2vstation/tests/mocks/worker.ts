import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';

import { ffmpeg } from '../helpers/media';

import { sendJson, startMockServer, type MockServer } from './http';


type WorkerOptions = { tool: string; output_format?: string; prompt?: string };
type WorkerJob = { id: string; options: WorkerOptions; files: Map<string, Buffer>; startedAt: number; isCancelled: boolean };

/** Worker のモックが受け付けたジョブ */
export type WorkerMockJob = { id: string; options: WorkerOptions; inputBytes: number; initialCutoutBytes: number };

export type WorkerMock = MockServer & { jobs: WorkerMockJob[] };

/** GPU Worker のジョブ API を再現するモックを起動する。
 * multipart の入力を検査し、ツールごとの結果ファイル (小さな実物の画像・動画) を返す。
 * prompt に mock-fail を指定すると失敗、mock-stall を指定すると結果の受信が途中で止まる。
 * @param directory 結果の動画を置く一時フォルダ
 * @param options 受付から完了までのミリ秒と、結果ファイルを32分割して送る間隔
 * @returns 起動したモック
 */
export async function startWorkerMock(directory: string, options: { jobDelay?: number; fileChunkInterval?: number } = {}): Promise<WorkerMock> {
    const { jobDelay = 2500, fileChunkInterval = 0 } = options;
    const jobs = new Map<string, WorkerJob>();
    const created: WorkerMockJob[] = [];
    const image = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#40808080' } }).png().toBuffer();
    const webp = await sharp(image).webp().toBuffer();
    const videoPath = path.join(directory, 'worker-result.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', videoPath);
    const video = await readFile(videoPath);
    let base = '';

    /** Worker と同じ状態・進捗・結果の一覧を返す。
     * @param job モックのジョブ
     * @returns HTTP で返す状態
     */
    function describe(job: WorkerJob) {
        const elapsed = Date.now() - job.startedAt;
        const status = job.isCancelled ? 'cancelled' : elapsed < jobDelay / 2 ? 'queued' : elapsed < jobDelay ? 'running' : job.options.prompt === 'mock-fail' ? 'failed' : 'succeeded';
        return {
            id: job.id, status, progress: status === 'succeeded' ? 1 : Math.min(0.95, elapsed / jobDelay),
            message: status, error: status === 'failed' ? 'Mock processing failure' : null,
            files: status === 'succeeded' ? [...job.files.keys()].map((name) => ({ name, url: `/api/jobs/${job.id}/files/${name}` })) : [],
        };
    }

    const server = await startMockServer(async (request, response) => {
        const route = new URL(request.url ?? '/', base).pathname;
        try {
            if (route === '/api/health') return sendJson(response, 200, { status: 'ok', version: 'mock', uptime_seconds: 1, has_gpu: false, loaded_models: [] });
            if (route === '/api/jobs' && request.method === 'POST') {
                const headers = new Headers();
                for (const [key, value] of Object.entries(request.headers)) if (typeof value === 'string') headers.set(key, value);
                const incoming = new Request(`${base}/api/jobs`, { method: 'POST', headers, body: Readable.toWeb(request) as ReadableStream, duplex: 'half' } as RequestInit);
                const form = await incoming.formData();
                const input = form.get('file');
                if (!(input instanceof File) || input.size === 0) throw new Error('Input file is required');
                const jobOptions = JSON.parse(String(form.get('options'))) as WorkerOptions;
                const initialCutout = form.get('initial_cutout');
                const files = new Map<string, Buffer>();
                if (jobOptions.tool === 'sam3-preview') {
                    files.set('mask.png', image);
                    files.set('preview.png', image);
                } else {
                    const isImageTool = jobOptions.tool === 'image-rmbg' || jobOptions.tool === 'image-ben3' || jobOptions.tool === 'image-anime-matte' || jobOptions.tool === 'image-color-deburn' || jobOptions.tool === 'image-anime-dehalo';
                    const extension = isImageTool ? 'png' : jobOptions.tool === 'video-anime-dehalo' || jobOptions.output_format === 'H.264 MP4' ? 'mp4' : jobOptions.output_format === 'Transparent APNG' ? 'apng' : 'webp';
                    files.set(`result.${extension}`, extension === 'mp4' ? video : extension === 'webp' ? webp : image);
                    if (jobOptions.tool === 'matanyone2') files.set('initial_mask.png', image);
                    if (jobOptions.tool === 'sam3') files.set('processing.json', Buffer.from(JSON.stringify({ frames: 25 })));
                }
                const job: WorkerJob = { id: randomUUID(), options: jobOptions, files, startedAt: Date.now(), isCancelled: false };
                jobs.set(job.id, job);
                created.push({ id: job.id, options: jobOptions, inputBytes: input.size, initialCutoutBytes: initialCutout instanceof File ? initialCutout.size : 0 });
                return sendJson(response, 202, describe(job));
            }
            const match = route.match(/^\/api\/jobs\/([^/]+)(?:\/files\/([^/]+))?$/);
            const job = match ? jobs.get(match[1]) : undefined;
            if (!match || !job) {
                response.writeHead(404);
                response.end('Job not found');
                return;
            }
            if (match[2]) {
                const bytes = job.files.get(decodeURIComponent(match[2]));
                if (describe(job).status !== 'succeeded' || !bytes) {
                    response.writeHead(404);
                    response.end('Result not found');
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
                // 転送が続く場合と途中で停止した場合を、小さな実ファイルで検証する
                if (job.options.prompt === 'mock-stall') {
                    response.write(bytes.subarray(0, 1));
                    return;
                }
                for (let part = 0; part < 32; part++) {
                    if (fileChunkInterval) await delay(fileChunkInterval);
                    if (response.destroyed) return;
                    response.write(bytes.subarray(Math.floor(bytes.length * part / 32), Math.floor(bytes.length * (part + 1) / 32)));
                }
                response.end();
                return;
            }
            if (request.method === 'DELETE' && !['succeeded', 'failed'].includes(describe(job).status)) job.isCancelled = true;
            sendJson(response, 200, describe(job));
        } catch (error) {
            response.writeHead(400);
            response.end(String(error));
        }
    });
    base = server.url;
    return { ...server, jobs: created };
}
