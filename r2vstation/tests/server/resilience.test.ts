import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { identify } from '~/.server/fs';

import { launchBrowser, openIsolatedPage } from '../helpers/browser';
import { ffmpeg } from '../helpers/media';
import { ensureProductionBuild } from '../helpers/production-build';
import { RouteClient } from '../helpers/route-client';
import { preloads, TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';
import { waitFor } from '../helpers/wait';
import { readBody, sendJson, startMockServer, type MockServer } from '../mocks/http';

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Reference, Take } from '~/.server/schema';


const directory = await createTempDirectory('resilience');
const engine: EngineSettings = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const higgs: EngineSettings = { ...engine, engineId: 'higgsfield', model: 'sand/magi-2/reference-to-video', resolution: '1080p' };
const openai: EngineSettings = { ...engine, engineId: 'openai', model: 'gpt-image-2.6-flare', resolution: '1K', duration: 0, generateAudio: false, imageCount: 1 };
const google: EngineSettings = { ...openai, engineId: 'google', model: 'gemini-nano-banana-2.1', imageCount: 4 };
const now = new Date().toISOString();

/** 各提供元のモックが受け付けた投入と、結果の取得の回数 */
type ProviderJob = { id: string; prompt: string; polls: number; downloads: number; token?: string };
type GoogleInteraction = { interaction: Record<string, unknown>; gets: number };
type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Session = Awaited<ReturnType<typeof createSession>>;

const requests: { pathname: string; token?: string; body: any }[] = [];
const jobs = new Map<string, ProviderJob>();
const higgsRequests = new Map<string, ProviderJob>();
const googleInteractions = new Map<string, GoogleInteraction>();
/** モックの振る舞いを切り替える。テストごとに空へ戻す */
let mode = '';
let googleIndex = 0;
let heldGoogleId: string | undefined;
let mock: MockServer;
let buildDirectory: string;
let jpeg: string;
let png: string;
let video: Buffer;

/** 各提供元の課金 POST と結果取得 GET をループバックで再現する。
 * @param request HTTP リクエスト
 * @param response モックのレスポンス
 */
async function mockRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', mock.url);
    const raw = await readBody(request);
    if (request.method === 'PUT' && url.pathname.startsWith('/upload/')) {
        response.writeHead(200);
        response.end();
        return;
    }
    const body = raw.length ? JSON.parse(raw.toString()) : undefined;
    const segments = url.pathname.split('/').filter(Boolean);
    const id = segments.at(-1) ?? '';
    const job = jobs.get(id);
    const token = request.headers.authorization;
    if (request.method === 'POST') {
        if (!token?.includes('mock') && request.headers['x-goog-api-key'] !== 'mock-google') throw new Error('Missing mock API key');
        if (url.pathname === '/files/generate-upload-url') {
            const uploadId = randomUUID();
            return sendJson(response, 200, { public_url: `${mock.url}/files/${uploadId}`, upload_url: `${mock.url}/upload/${uploadId}`, upload_headers: {} });
        }
        requests.push({ pathname: url.pathname, token, body });
    }
    if (request.method === 'POST' && url.pathname === '/api/v3/contents/generations/tasks') {
        const prompt = body.content[0].text;
        const entry: ProviderJob = { id: `modelark-${jobs.size + 1}`, prompt, polls: 0, downloads: 0 };
        jobs.set(entry.id, entry);
        // 受付後に応答を失った状態を作る
        if (prompt === 'Lost receipt') {
            response.destroy();
            return;
        }
        return sendJson(response, 200, { id: entry.id });
    }
    if (request.method === 'POST' && url.pathname.startsWith('/sand/magi-2/')) {
        const key = request.headers['idempotency-key'] as string | undefined;
        if (!key) throw new Error('Missing idempotency key');
        const previous = higgsRequests.get(key);
        const entry = previous ?? { id: `higgs-${higgsRequests.size + 1}`, prompt: body.prompt, polls: 0, downloads: 0, token };
        // 同じ冪等キーの再送は、最初と同じアカウントから届く
        if (previous && token !== previous.token) throw new Error('Idempotent retry used a different account');
        higgsRequests.set(key, entry);
        jobs.set(entry.id, entry);
        // 最初の受付の応答を返さず、受付 ID を受け取る前に止まった状態を作る
        if (!previous && mode === 'hold-higgs-receipt') return;
        return sendJson(response, 200, { request_id: entry.id });
    }
    if (request.method === 'POST' && url.pathname === '/v1/images/generations') {
        return sendJson(response, 200, {
            created: Math.floor(Date.now() / 1000), data: [{ b64_json: png }],
            usage: { input_tokens: 11, output_tokens: 30, input_tokens_details: { text_tokens: 7, image_tokens: 4 } },
        });
    }
    if (request.method === 'POST' && url.pathname === '/v1beta/interactions') {
        if (body.background !== true || body.store !== true) throw new Error('Interactions must run in the background and be stored');
        const index = ++googleIndex;
        // 4件目だけ入力の検証で拒否する
        if (index === 4) return sendJson(response, 422, { error: 'Mock validation failure' });
        const interaction = {
            id: `google-${index}`, status: 'completed', updated: now,
            steps: [{ type: 'model_output', content: [{ type: 'image', data: jpeg, mime_type: 'image/jpeg' }] }],
            usage: { total_input_tokens: index * 100, total_output_tokens: 1000, total_thought_tokens: 10 },
        };
        googleInteractions.set(interaction.id, { interaction, gets: 0 });
        return sendJson(response, 200, index === 1 ? interaction : { id: interaction.id, status: 'in_progress' });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1beta/interactions/')) {
        const entry = googleInteractions.get(id)!;
        entry.gets++;
        if (mode === 'hold-google' || (mode === 'partial-google' && id === heldGoogleId)) return sendJson(response, 200, { id, status: 'in_progress' });
        return sendJson(response, 200, entry.interaction);
    }
    if (request.method === 'GET' && url.pathname.endsWith('/status') && segments[0] === 'requests') {
        const entry = jobs.get(segments[1])!;
        if (token !== entry.token) throw new Error('Status was polled with a different account');
        entry.polls++;
        return sendJson(response, 200, { status: 'completed', video: { url: `${mock.url}/download/${entry.id}` } });
    }
    if (request.method === 'GET' && job && url.pathname.includes('/tasks/')) {
        job.polls++;
        if (mode === 'hold-modelark') return sendJson(response, 200, { id, status: 'running' });
        return sendJson(response, 200, {
            id, status: 'succeeded', updated_at: Math.floor(Date.parse(now) / 1000), usage: { completion_tokens: 1000000 },
            content: { video_url: `${mock.url}/download/${id}?poll=${job.polls}` },
        });
    }
    if (request.method === 'GET' && job && url.pathname.startsWith('/download/')) {
        job.downloads++;
        // 結果の URL は完了確認のたびに変わり、古い URL は 403・404 になる
        if (job.prompt === 'Rotating URL' && job.downloads < 3) {
            if (Number(url.searchParams.get('poll')) !== job.downloads) throw new Error('Download used a stale result URL');
            return sendJson(response, job.downloads === 1 ? 403 : 404, {});
        }
        if (job.prompt === 'Unavailable download' && mode !== 'repair-download') return sendJson(response, 410, {});
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
        response.end(video);
        return;
    }
    sendJson(response, 404, { error: 'Unexpected mock endpoint' });
}

/** 一時領域にだけ設定と空の作品を作る。
 * @param name 検証ケース名
 * @returns 作品パスと設定
 */
async function createFixture(name: string) {
    const root = path.join(directory, name, 'projects');
    const data = path.join(directory, name, 'data');
    const projectPath = path.join(root, 'Sample Project');
    const projectID = randomUUID();
    const config = {
        projectsRoot: root, runway: { userDataDir: path.join(data, 'runway-profile') }, worker: { url: 'http://127.0.0.1:9' },
        modelark: { baseUrl: mock.url + '/api/v3', apiKey: 'mock-modelark' },
        higgsfield: { baseUrl: mock.url, apiKey: 'mock-higgs:original' },
        openai: { baseUrl: mock.url + '/v1', apiKey: 'mock-openai' },
        google: { baseUrl: mock.url, apiKey: 'mock-google' }, budget: { monthlyLimitJpy: 30000, defaultUsdJpy: 150 },
    };
    await mkdir(projectPath, { recursive: true });
    await mkdir(path.join(data, 'cache'), { recursive: true });
    await writeFile(path.join(data, 'config.json'), JSON.stringify(config));
    const today = dayjs().format('YYYY-MM-DD');
    await writeFile(path.join(data, 'cache', 'usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    await writeFile(path.join(projectPath, 'R2VStation.json'), JSON.stringify({ schemaVersion: 1, id: projectID, name: 'Sample Project', createdAt: now }));
    return { name, data, projectID, projectPath, config };
}

/** 作品の正本に、指定したエンジンを使うセッションを作る。
 * @param f 作品の検証データ
 * @param name プロンプトとセッション名
 * @param settings 生成設定
 * @returns セッションの場所
 */
async function createSession(f: Fixture, name: string, settings = engine) {
    const kind = settings.imageCount ? 'image' : 'video';
    const folder = path.join(f.projectPath, '04_Media', 'Generated', kind === 'image' ? 'Images' : 'Videos', name);
    const id = randomUUID();
    const references: Reference[] = [];
    // Higgsfield は参照画像が必須なので1枚添える
    if (settings.engineId === 'higgsfield') {
        const refDir = path.join(f.projectPath, '02_Reference', 'Other');
        const refPath = path.join(refDir, 'ref.png');
        await mkdir(refDir, { recursive: true });
        await writeFile(refPath, Buffer.from(png, 'base64'));
        references.push({ refId: randomUUID(), kind: 'image', path: 'Sample Project/02_Reference/Other/ref.png', identity: await identify(refPath) });
    }
    const draft = { engine: settings, references, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: name }]] }] } };
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'Session.json');
    await writeFile(file, JSON.stringify({ schemaVersion: 1, id, name, kind, createdAt: now, draft, versions: [], takes: [] }));
    return { id, folder, file, route: `/projects/${f.projectID}/sessions/${id}`, projectID: f.projectID };
}

/** 指定の環境で一時サーバーを起動する。
 * @param f 作品の検証データ
 * @param name ログの名前
 * @param options 開発モードと強制終了地点
 * @returns 起動したサーバー
 */
async function start(f: Fixture, name: string, options: { isDevelopment?: boolean; boundary?: string } = {}): Promise<TestServer> {
    const { isDevelopment = false, boundary = '' } = options;
    return TestServer.start({
        name: `${f.name}-${name}`, dataDirectory: f.data, logDirectory: directory, isDevelopment, buildDirectory,
        extraPreloads: [preloads.crash], env: { R2V_TEST_BOUNDARY: boundary },
    });
}

/** 画面と同じ action を実行する。
 * @param server 接続先
 * @param session 対象セッション
 * @param body 操作の入力
 * @returns アクションの結果
 */
function action(server: TestServer, session: { route: string }, body: unknown): Promise<any> {
    return new RouteClient(server.base).action(session.route, body);
}

/** 画面の承認 API に、同じ ID で再送できる形で投入する。
 * @param server 接続先
 * @param session 対象セッション
 * @param clientRequestId 同じ操作の識別子
 * @param estimatedJpy 確認済みの見積もり
 * @returns 元のテイク
 */
async function approve(server: TestServer, session: Session, clientRequestId = randomUUID(), estimatedJpy?: number): Promise<Take> {
    const approvedEstimateJpy = estimatedJpy ?? (await action(server, session, { intent: 'estimateGeneration' })).cost.estimatedJpy;
    const response = await fetch(server.base + '/api/generation-approval', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'generate', projectID: session.projectID, sessionID: session.id, clientRequestId, approvedEstimateJpy }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.result;
}

/** 正本を読み、条件を満たすまで待つ。
 * @param session 対象セッション
 * @param predicate テイクの条件
 * @returns 正本の全テイク
 */
async function waitTakes(session: Session, predicate: (takes: Take[]) => unknown): Promise<Take[]> {
    return waitFor(path.basename(session.folder), async () => {
        const takes: Take[] = JSON.parse(await readFile(session.file, 'utf8')).takes;
        return predicate(takes) ? takes : undefined;
    }, { timeout: 45000, interval: 100 });
}

/** 指定したテイクの配置と、同じ生成の台帳行を確認する。
 * @param f 作品の検証データ
 * @param session 対象セッション
 * @param takeID 期待する生成テイク
 * @returns 更新されたテイク
 */
async function completed(f: Fixture, session: Session, takeID: string): Promise<Take> {
    const [take] = await waitTakes(session, (takes) => takes.length === 1 && takes[0].status === 'completed');
    expect(take.id).toBe(takeID);
    expect(take.origin).toBe('generated');
    expect(take.pendingImport).toBeUndefined();
    expect((await stat(path.join(session.folder, take.file!.name))).size).toBeGreaterThan(0);
    const ledgerFile = path.join(f.data, 'budget', 'ledger.json');
    await waitFor('budget completion', async () => {
        const entries = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.filter((entry: { submissionID: string }) => entry.submissionID === takeID);
        expect(entries).toHaveLength(1);
        return entries[0].phase === 'completed' && entries[0].completedAt;
    }, { timeout: 45000, interval: 100 });
    return take;
}

/** 指定のプロンプトで受け付けたジョブを数える。
 * @param prompt プロンプト
 * @returns 件数
 */
function countJobs(prompt: string): number {
    return [...jobs.values()].filter((job) => job.prompt === prompt).length;
}

beforeAll(async () => {
    jpeg = (await sharp({ create: { width: 32, height: 32, channels: 3, background: '#487797' } }).jpeg().toBuffer()).toString('base64');
    png = (await sharp({ create: { width: 32, height: 32, channels: 3, background: '#22486A' } }).png().toBuffer()).toString('base64');
    const mediaPath = path.join(directory, 'mock.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=gray:s=256x144:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mediaPath);
    video = await readFile(mediaPath);
    mock = await startMockServer(mockRequest);
    buildDirectory = await ensureProductionBuild();
}, 600000);

afterEach(async () => {
    await TestServer.stopAll();
    mode = '';
});

afterAll(async () => {
    await TestServer.stopAll(true);
    await mock?.close();
});

describe('課金のある生成の再起動と通信断への耐性', { timeout: 300000 }, () => {
    it('同じ承認を同時に2回送っても、1回だけ投入する', async () => {
        const f = await createFixture('01-repeat-approval');
        const session = await createSession(f, 'Repeat approval');
        const server = await start(f, 'repeat');
        const id = randomUUID();
        const estimate = (await action(server, session, { intent: 'estimateGeneration' })).cost.estimatedJpy;
        const [first, second] = await Promise.all([approve(server, session, id, estimate), approve(server, session, id, estimate)]);
        expect(first.id).toBe(second.id);
        await completed(f, session, first.id);
        expect(countJobs('Repeat approval')).toBe(1);
    });

    it('投入の準備中に強制終了しても、再起動後に1回だけ投入する', async () => {
        const f = await createFixture('02-preparing-crash');
        const session = await createSession(f, 'Preparation crash');
        const server = await start(f, 'preparing', { boundary: 'preparing' });
        const take = await approve(server, session);
        await server.exited;
        const [persisted] = JSON.parse(await readFile(session.file, 'utf8')).takes;
        expect(persisted.status).toBe('preparing');
        expect(countJobs('Preparation crash')).toBe(0);
        await start(f, 'restarted');
        await completed(f, session, take.id);
        expect(countJobs('Preparation crash')).toBe(1);
    });

    it.each(['graceful', 'forced', 'receipt-id', 'account-change'])('Higgsfield の受付の途中で止まっても (%s)、同じ冪等キーで再開する', async (kind) => {
        const f = await createFixture('03-higgs-' + kind);
        const name = 'Higgs ' + kind;
        const session = await createSession(f, name, higgs);
        mode = kind === 'receipt-id' ? '' : 'hold-higgs-receipt';
        const server = await start(f, 'first', { boundary: kind === 'receipt-id' ? 'higgs-id' : '' });
        const take = await approve(server, session);
        const job = await waitFor('Higgsfield accepted', () => higgsRequests.get(take.id), { timeout: 45000, interval: 100 });
        if (kind === 'receipt-id') await server.exited;
        else {
            const exit = await server.stop(kind !== 'graceful');
            if (kind === 'graceful') expect(exit.code).toBe(0);
        }
        const journal = path.join(f.data, 'higgsfield', 'jobs', take.id + '.json');
        const saved = JSON.parse(await readFile(journal, 'utf8'));
        expect(saved.baseUrl).toBe(mock.url);
        expect(saved.apiKeyFingerprint).toMatch(/^[a-f0-9]{64}$/);
        if (kind === 'receipt-id') expect(saved.request_id).toBe(job.id);
        const countPosts = () => requests.filter((request) => request.body?.prompt === name).length;
        expect(countPosts()).toBe(1);
        // API キーが変わっていたら、別のアカウントへ再送せずに受付不明として止める
        if (kind === 'account-change') {
            const configFile = path.join(f.data, 'config.json');
            await writeFile(configFile, JSON.stringify({ ...f.config, higgsfield: { ...f.config.higgsfield, apiKey: 'mock-higgs:changed' } }));
            const changed = await start(f, 'account-changed');
            const [unresolved] = await waitTakes(session, (takes) => takes[0]?.job?.error?.message.includes('一致しません'));
            expect(unresolved.job?.error?.step).toBe('submit-unknown');
            expect(countPosts()).toBe(1);
            expect(job.polls).toBe(0);
            await changed.stop();
            await writeFile(configFile, JSON.stringify(f.config));
        }
        await start(f, 'recovered');
        const recovered = await completed(f, session, take.id);
        expect(recovered.job?.engineJobId).toBe(job.id);
        expect(countPosts()).toBe(kind === 'receipt-id' ? 1 : 2);
        expect(job.downloads).toBe(1);
        await expect(stat(journal)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('OpenAI の応答を保存した直後に強制終了しても、保存した応答から取り込み、再送しない', async () => {
        const f = await createFixture('04-openai-raw-response');
        const session = await createSession(f, 'OpenAI raw recovery', openai);
        const server = await start(f, 'first', { boundary: 'openai-raw' });
        const take = await approve(server, session);
        await server.exited;
        const jobFolder = path.join(f.data, 'image-api', 'openai', take.id);
        await stat(path.join(jobFolder, 'response.json'));
        await expect(stat(path.join(jobFolder, 'result.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        await start(f, 'recovered');
        const recovered = await completed(f, session, take.id);
        expect(recovered.cost?.actualJpy).toBeGreaterThan(0);
        expect(requests.filter((request) => request.body?.prompt === 'OpenAI raw recovery')).toHaveLength(1);
    });

    it('Gemini の一部の生成だけが終わった状態で止まっても、記録した ID だけを取得し直す', async () => {
        const f = await createFixture('04-google-partial-interactions');
        const session = await createSession(f, 'Google partial recovery', google);
        mode = 'hold-google';
        const server = await start(f, 'first');
        const take = await approve(server, session);
        const jobFolder = path.join(f.data, 'image-api', 'google', take.id);
        const records = await waitFor('Google responses', async () => {
            const entries = await readdir(jobFolder).catch((error: NodeJS.ErrnoException) => {
                // 記録のフォルダは最初の要求を送るときに作られる
                if (error.code === 'ENOENT') return [];
                throw error;
            });
            if (entries.filter((name) => /^request-\d\.json$/.test(name)).length !== 4) return undefined;
            const values = await Promise.all(Array.from({ length: 4 }, async (_, index) => JSON.parse(await readFile(path.join(jobFolder, `request-${index + 1}.json`), 'utf8'))));
            return values.every((item) => item.interactionId || item.rejected) && values;
        }, { timeout: 45000, interval: 100 });
        const heldSlot = records.findIndex((record, index) => index > 0 && record.interactionId && record.interactionId !== 'google-1');
        expect(heldSlot).toBeGreaterThan(0);
        const recorded: string = records[heldSlot].interactionId;
        heldGoogleId = recorded;
        mode = 'partial-google';
        const partial = await waitTakes(session, (takes) => takes.filter((item) => item.file).length === 2 && takes.some((item) => item.status === 'generating'));
        const found = new Map(partial.filter((item) => item.file).map((item) => [item.id, item.file!.identity]));
        if (!records[0].rejected) expect(partial[0].file, 'The first output may be complete while others are pending').toBeTruthy();
        await server.stop(true);
        const reads = new Map([...googleInteractions].map(([key, value]) => [key, value.gets]));
        // 結果のレスポンスを受信する前に切れた段階を作り、記録済みの ID だけで取得できるか確認する
        await writeFile(path.join(jobFolder, `response-${heldSlot + 1}.json`), JSON.stringify({ status: 'in_progress' }));
        mode = '';
        await start(f, 'recovered');
        const takes = await waitTakes(session, (items) => items.filter((item) => item.file).length === 3 && items.filter((item) => item.status === 'failed').length === 1);
        for (const [takeID, identity] of found) expect(takes.find((item) => item.id === takeID)?.file?.identity).toEqual(identity);
        expect(takes.filter((item) => item.origin === 'generated')).toHaveLength(4);
        expect((takes[0].cost?.usage as { requests: unknown[] }).requests).toHaveLength(3);
        expect(takes[0].cost?.actualJpy).toBeGreaterThan(0);
        expect(takes.find((item) => item.status === 'failed')?.job?.error?.step).toBe('engine');
        expect(googleIndex).toBe(4);
        expect(googleInteractions.get(recorded)!.gets).toBe(reads.get(recorded)! + 1);
        for (const [key, readCount] of reads) if (key !== recorded) expect(googleInteractions.get(key)!.gets).toBe(readCount);
    });

    it('取り込みの公開の直後に強制終了しても、再起動後にダウンロードし直さずに取り込む', async () => {
        const f = await createFixture('05-import-publication-crash');
        const session = await createSession(f, 'Import publication crash');
        const server = await start(f, 'first', { boundary: 'installed' });
        const take = await approve(server, session);
        await server.exited;
        const [persisted] = JSON.parse(await readFile(session.file, 'utf8')).takes;
        expect(persisted.pendingImport).toBeTruthy();
        await stat(path.join(session.folder, persisted.pendingImport.name));
        await start(f, 'recovered');
        const recovered = await completed(f, session, take.id);
        expect(jobs.get(recovered.job!.engineJobId!)!.downloads).toBe(1);
    });

    it('期限の切れる結果の URL は取り直し、取得できない結果は人の操作で再開する', async () => {
        const f = await createFixture('06-expiring-url-and-manual-retry');
        const rotating = await createSession(f, 'Rotating URL');
        const blocked = await createSession(f, 'Unavailable download');
        const server = await start(f, 'download');
        const first = await approve(server, rotating);
        const result = await completed(f, rotating, first.id);
        expect(jobs.get(result.job!.engineJobId!)!.downloads).toBe(3);
        const second = await approve(server, blocked);
        const [failed] = await waitTakes(blocked, (takes) => takes[0]?.status === 'failed');
        expect(failed.job?.error?.step).toBe('download');
        const entry = JSON.parse(await readFile(path.join(f.data, 'budget', 'ledger.json'), 'utf8')).entries.find((item: { submissionID: string }) => item.submissionID === second.id);
        expect(entry.actualJpy).toBeGreaterThan(0);
        mode = 'repair-download';
        await action(server, blocked, { intent: 'resumeGeneration', takeID: failed.id });
        const recovered = await completed(f, blocked, second.id);
        expect(recovered.job?.engineJobId).toBe(failed.job?.engineJobId);
        expect(jobs.get(recovered.job!.engineJobId!)!.downloads).toBe(2);
    });

    it('受付不明のテイクは、画面で提供元のジョブ ID を紐付けて取得を再開する', async () => {
        const f = await createFixture('07-attach-existing-job');
        const session = await createSession(f, 'Lost receipt');
        const server = await start(f, 'attach');
        const take = await approve(server, session);
        await waitTakes(session, (takes) => takes[0]?.job?.error?.step === 'submit-unknown');
        const job = [...jobs.values()].find((item) => item.prompt === 'Lost receipt')!;
        const browser = await launchBrowser();
        try {
            const page = await openIsolatedPage(browser);
            await page.goto(server.base + session.route);
            const openMenu = page.getByRole('button', { name: 'Take01 の操作' });
            await openMenu.waitFor({ timeout: 15000 });
            await page.screenshot({ path: path.join(directory, 'session-before-recovery.png'), animations: 'disabled' });
            // PC とスマホの幅で、ダイアログが画面からはみ出さないことを確認する
            for (const [width, height] of [[1680, 750], [1200, 750], [390, 844], [360, 844]]) {
                await page.setViewportSize({ width, height });
                await openMenu.click();
                await page.getByRole('menuitem', { name: '提供元のジョブ ID を紐付ける' }).click();
                const dialog = page.getByRole('dialog', { name: 'Take01 の取得を再開' });
                await dialog.waitFor();
                await waitFor(`dialog within ${width}×${height}`, async () => {
                    const bounds = await dialog.boundingBox();
                    return bounds && bounds.x >= -1 && bounds.y >= -1 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1;
                }, { timeout: 45000, interval: 100 });
                await page.screenshot({ path: path.join(directory, `recovery-${width}.png`), animations: 'disabled' });
                if (width !== 360) {
                    await dialog.getByText('閉じる', { exact: true }).click();
                    await dialog.waitFor({ state: 'hidden' });
                    continue;
                }
                await dialog.getByRole('textbox', { name: '提供元のジョブ ID' }).fill(job.id);
                await dialog.getByRole('button', { name: '取得を再開する' }).click();
                await page.getByText('Take01 の取得を再開しました。結果が届くと一覧に表示します。').waitFor();
            }
            await page.close();
        } finally {
            await browser.close();
        }
        await completed(f, session, take.id);
        expect(countJobs('Lost receipt')).toBe(1);
        expect(job.downloads).toBe(1);
    });

    it('実績額を書いた直後に強制終了しても台帳に反映し、壊れたセッションは書き換えずに読み飛ばす', async () => {
        const f = await createFixture('08-budget-and-corrupt-session');
        const session = await createSession(f, 'Budget crash');
        const corrupt = await createSession(f, 'Corrupt');
        const server = await start(f, 'first', { boundary: 'budget' });
        const take = await approve(server, session);
        await server.exited;
        const ledgerFile = path.join(f.data, 'budget', 'ledger.json');
        const pending = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.find((entry: { submissionID: string }) => entry.submissionID === take.id);
        expect(pending.actualJpy).toBeUndefined();
        await writeFile(corrupt.file, '{ damaged JSON');
        const restarted = await start(f, 'recovered');
        const recovered = await completed(f, session, take.id);
        const actual = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.find((entry: { submissionID: string }) => entry.submissionID === take.id);
        expect(actual.actualJpy).toBe(recovered.cost?.actualJpy);
        expect(actual.providerCompletedAt).toBe(recovered.job?.providerCompletedAt);
        expect(actual.providerCompletedAt).not.toBe(actual.completedAt);
        expect(await readFile(corrupt.file, 'utf8')).toBe('{ damaged JSON');
        expect(restarted.output).toMatch(/Cannot read session/);
    });

    it('開発と本番のサーバーは本番を優先してリーダーを引き継ぎ、プロセスをまたぐ同時の書き込みも失わない', async () => {
        const f = await createFixture('09-leadership-and-cross-process-writes');
        const busy = await createSession(f, 'Development active job');
        const session = await createSession(f, 'Follower queue');
        const dev = await start(f, 'development', { isDevelopment: true });
        expect(dev.output).toMatch(/Generation role: leader/);
        mode = 'hold-modelark';
        const busyTake = await approve(dev, busy);
        await waitTakes(busy, (takes) => takes[0]?.status === 'generating');
        const prod = await start(f, 'production');
        expect(prod.output).toMatch(/Generation role: follower/);
        mode = '';
        // 開発が処理中のジョブを終えてから、本番がリーダーを引き継ぐ
        await completed(f, busy, busyTake.id);
        await waitFor('production leader', () => prod.output.includes('Generation role: leader') && dev.output.includes('Generation role: follower'), { timeout: 45000, interval: 100 });
        const notification = await fetch(dev.base + '/api/events');
        const reader = notification.body!.getReader();
        await reader.read();
        const take = await approve(dev, session);
        await completed(f, session, take.id);
        expect(new TextDecoder().decode((await reader.read()).value)).toMatch(/event: changed/);
        await reader.cancel();
        // 別のプロセスから同じ正本の異なるフィールドを同時更新する
        for (let index = 0; index < 6; index++) {
            await Promise.all([
                action(dev, session, { intent: 'saveTakeMemo', takeID: take.id, memo: 'Memo ' + index }),
                action(prod, session, { intent: 'rateTakes', takeIDs: [take.id], ratings: { video: index % 3 + 1 } }),
            ]);
            const [updated] = JSON.parse(await readFile(session.file, 'utf8')).takes;
            expect(updated.memo).toBe('Memo ' + index);
            expect(updated.ratings.video).toBe(index % 3 + 1);
        }
        const settings = { route: '/settings' };
        await Promise.all([
            action(dev, settings, { intent: 'updateSettings', patch: { budget: { monthlyLimitJpy: 25000 } } }),
            action(prod, settings, { intent: 'updateSettings', patch: { budget: { defaultUsdJpy: 160 } } }),
        ]);
        expect(JSON.parse(await readFile(path.join(f.data, 'config.json'), 'utf8')).budget).toEqual({ monthlyLimitJpy: 25000, defaultUsdJpy: 160 });
        // 本番停止時に処理中のジョブを開発が引き継ぎ、同じ受付 ID を使う
        const next = await createSession(f, 'Leader takeover');
        mode = 'hold-modelark';
        const nextTake = await approve(dev, next);
        const [active] = await waitTakes(next, (takes) => takes[0]?.status === 'generating');
        await prod.stop(true);
        mode = '';
        const recovered = await completed(f, next, nextTake.id);
        expect(recovered.job?.engineJobId).toBe(active.job?.engineJobId);
        expect(countJobs('Leader takeover')).toBe(1);
        expect(countJobs('Follower queue')).toBe(1);
        expect(countJobs('Development active job')).toBe(1);
        expect(dev.output.match(/Generation role: leader/g)).toHaveLength(2);
        // 本番が先に起動している場合も開発はフォロワーになる
        await dev.stop();
        const prodFirst = await start(f, 'production-first');
        const devSecond = await start(f, 'development-second', { isDevelopment: true });
        expect(prodFirst.output).toMatch(/Generation role: leader/);
        expect(devSecond.output).toMatch(/Generation role: follower/);
    });
});
