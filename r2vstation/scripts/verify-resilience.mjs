import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import dayjs from 'dayjs';
import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';
import sharp from 'sharp';
import { tsImport } from 'tsx/esm/api';

const { identify } = await tsImport('../app/.server/fs.ts', import.meta.url);
// Chrome は Windows の失敗ログオンを記録させないテスト共通の起動口から起動する
const { launchBrowser } = await tsImport('../tests/helpers/browser.ts', import.meta.url);
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-resilience-'));
const preload = path.join(directory, 'preload.mjs');
const mediaPath = path.join(directory, 'mock.mp4');
const children = new Set();
const results = [];
const selectedCases = new Set(process.argv.slice(2));
const requests = [];
const jobs = new Map();
const higgsRequests = new Map();
const googleInteractions = new Map();
const sockets = new Set();
const engine = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const higgs = { ...engine, engineId: 'higgsfield', model: 'sand/magi-2/reference-to-video', resolution: '1080p' };
const openai = { ...engine, engineId: 'openai', model: 'gpt-image-2.6-flare', resolution: '1K', duration: 0, generateAudio: false, imageCount: 1 };
const google = { ...openai, engineId: 'google', model: 'gemini-nano-banana-2.1', imageCount: 4 };
const now = new Date().toISOString();
const jpeg = (await sharp({ create: { width: 32, height: 32, channels: 3, background: '#487797' } }).jpeg().toBuffer()).toString('base64');
const png = (await sharp({ create: { width: 32, height: 32, channels: 3, background: '#22486A' } }).png().toBuffer()).toString('base64');

await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=256x144:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mediaPath], { windowsHide: true });
const video = await readFile(mediaPath);
let mockBase;
let mode = '';
let googleIndex = 0;
let heldGoogleId;

/** 各提供元の課金 POST と結果取得 GET をループバックで再現する。
 * @param request HTTP リクエスト
 * @param response モックのレスポンス
 */
async function mockRequest(request, response) {
    const url = new URL(request.url, mockBase);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method === 'PUT' && url.pathname.startsWith('/upload/')) {
        response.writeHead(200);
        response.end();
        return;
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const send = (status, value) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
    };
    const segments = url.pathname.split('/').filter(Boolean);
    const id = segments.at(-1);
    const job = jobs.get(id);
    const token = request.headers.authorization;
    if (request.method === 'POST') {
        assert.ok(token?.includes('mock') || request.headers['x-goog-api-key'] === 'mock-google');
        if (url.pathname === '/files/generate-upload-url') {
            const uploadId = randomUUID();
            return send(200, { public_url: `${mockBase}/files/${uploadId}`, upload_url: `${mockBase}/upload/${uploadId}`, upload_headers: {} });
        }
        requests.push({ pathname: url.pathname, token, body });
    }
    if (request.method === 'POST' && url.pathname === '/api/v3/contents/generations/tasks') {
        const prompt = body.content[0].text;
        const entry = { id: `modelark-${jobs.size + 1}`, prompt, polls: 0, downloads: 0 };
        jobs.set(entry.id, entry);
        if (prompt === 'Lost receipt') { response.destroy(); return; }
        return send(200, { id: entry.id });
    }
    if (request.method === 'POST' && url.pathname.startsWith('/sand/magi-2/')) {
        const key = request.headers['idempotency-key'];
        assert.ok(key);
        const previous = higgsRequests.get(key);
        const entry = previous ?? { id: `higgs-${higgsRequests.size + 1}`, prompt: body.prompt, polls: 0, downloads: 0, token };
        if (previous) assert.equal(token, previous.token);
        higgsRequests.set(key, entry);
        jobs.set(entry.id, entry);
        if (!previous && mode === 'hold-higgs-receipt') return;
        return send(200, { request_id: entry.id });
    }
    if (request.method === 'POST' && url.pathname === '/v1/images/generations') {
        return send(200, {
            created: Math.floor(Date.now() / 1000), data: [{ b64_json: png }],
            usage: { input_tokens: 11, output_tokens: 30, input_tokens_details: { text_tokens: 7, image_tokens: 4 } },
        });
    }
    if (request.method === 'POST' && url.pathname === '/v1beta/interactions') {
        assert.equal(body.background, true);
        assert.equal(body.store, true);
        const index = ++googleIndex;
        if (index === 4) return send(422, { error: 'Mock validation failure' });
        const interaction = {
            id: `google-${index}`, status: 'completed', updated: now,
            steps: [{ type: 'model_output', content: [{ type: 'image', data: jpeg, mime_type: 'image/jpeg' }] }],
            usage: { total_input_tokens: index * 100, total_output_tokens: 1000, total_thought_tokens: 10 },
        };
        googleInteractions.set(interaction.id, { interaction, gets: 0 });
        return send(200, index === 1 ? interaction : { id: interaction.id, status: 'in_progress' });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1beta/interactions/')) {
        const entry = googleInteractions.get(id);
        entry.gets++;
        if (mode === 'hold-google' || (mode === 'partial-google' && id === heldGoogleId)) return send(200, { id, status: 'in_progress' });
        return send(200, entry.interaction);
    }
    if (request.method === 'GET' && url.pathname.endsWith('/status') && segments[0] === 'requests') {
        const entry = jobs.get(segments[1]);
        assert.equal(token, entry.token);
        entry.polls++;
        return send(200, { status: 'completed', video: { url: `${mockBase}/download/${entry.id}` } });
    }
    if (request.method === 'GET' && job && url.pathname.includes('/tasks/')) {
        job.polls++;
        if (mode === 'hold-modelark') return send(200, { id, status: 'running' });
        return send(200, { id, status: 'succeeded', updated_at: Math.floor(Date.parse(now) / 1000), usage: { completion_tokens: 1000000 },
            content: { video_url: `${mockBase}/download/${id}?poll=${job.polls}` } });
    }
    if (request.method === 'GET' && job && url.pathname.startsWith('/download/')) {
        job.downloads++;
        if (job.prompt === 'Rotating URL' && job.downloads < 3) {
            assert.equal(Number(url.searchParams.get('poll')), job.downloads);
            return send(job.downloads === 1 ? 403 : 404, {});
        }
        if (job.prompt === 'Unavailable download' && mode !== 'repair-download') return send(410, {});
        response.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': video.length });
        response.end(video);
        return;
    }
    return send(404, { error: 'Unexpected mock endpoint' });
}

const mock = createServer((request, response) => {
    void mockRequest(request, response).catch(error => {
        console.error(error);
        response.destroy(error);
    });
});
mock.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
mockBase = `http://127.0.0.1:${mock.address().port}`;

// 本番コードに検証用の分岐を入れず、OS がファイル操作を返した地点で子プロセスを終了する
await writeFile(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
    if (args[0] === 24678) args[0] = 0;
    return listen.apply(this, args);
};
const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== '127.0.0.1') throw new Error('Unexpected outbound HTTP in resilience test: ' + url.origin);
    return fetch(input, init);
};
const boundary = process.env.R2V_TEST_BOUNDARY;
const link = fs.promises.link;
fs.promises.link = async (source, destination) => {
    await link(source, destination);
    if (boundary === 'installed' && /[/\\\\]Take\\d+_Seedance2\\.5\\.mp4$/.test(destination)) process.kill(process.pid, 'SIGKILL');
};
const rename = fs.rename;
fs.rename = (source, destination, callback) => rename(source, destination, (error) => {
    if (!error) {
        if (boundary === 'openai-raw' && /[/\\\\]response\\.json$/.test(destination)) process.kill(process.pid, 'SIGKILL');
        if (boundary === 'higgs-id' && destination.includes('higgsfield') && destination.endsWith('.json') &&
            JSON.parse(fs.readFileSync(destination, 'utf8')).request_id) process.kill(process.pid, 'SIGKILL');
        if ((boundary === 'preparing' || boundary === 'budget') && destination.endsWith('Session.json')) {
            const takes = JSON.parse(fs.readFileSync(destination, 'utf8')).takes;
            if (takes.some(take => boundary === 'preparing' ? take.status === 'preparing' : take.cost?.actualJpy !== undefined)) {
                process.kill(process.pid, 'SIGKILL');
            }
        }
    }
    callback(error);
});
syncBuiltinESMExports();
process.on('message', message => { if (message === 'stop') process.emit('SIGTERM'); });
`);

/** 条件を繰り返し確認し、満たされたときに値を返す。
 * @param label 待機する条件
 * @param predicate 条件を評価する処理
 * @returns 条件を満たした値
 */
async function waitFor(label, predicate) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await delay(100);
    }
    throw new Error(`Timed out: ${label}`);
}

/** 一時領域にだけ設定と空の作品を作る。
 * @param name 検証ケース名
 * @returns 作品パスと設定
 */
async function fixture(name) {
    const root = path.join(directory, name, 'projects');
    const data = path.join(directory, name, 'data');
    const projectPath = path.join(root, 'Sample Project');
    const projectID = randomUUID();
    const config = {
        projectsRoot: root,
        modelark: { baseUrl: mockBase + '/api/v3', apiKey: 'mock-modelark' },
        higgsfield: { baseUrl: mockBase, apiKey: 'mock-higgs:original' },
        openai: { baseUrl: mockBase + '/v1', apiKey: 'mock-openai' },
        google: { baseUrl: mockBase, apiKey: 'mock-google' }, budget: { monthlyLimitJpy: 30000, defaultUsdJpy: 150 },
    };
    await mkdir(projectPath, { recursive: true });
    await mkdir(path.join(data, 'cache'), { recursive: true });
    await writeFile(path.join(data, 'config.json'), JSON.stringify(config));
    const today = dayjs().format('YYYY-MM-DD');
    await writeFile(path.join(data, 'cache', 'usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    await writeFile(path.join(projectPath, 'R2VStation.json'), JSON.stringify({ schemaVersion: 1, id: projectID, name: 'Sample Project', createdAt: now }));
    return { data, projectID, projectPath, config };
}

/** 作品の正本に、指定したエンジンを使うセッションを作る。
 * @param f 作品の検証データ
 * @param name プロンプトとセッション名
 * @param settings 生成設定
 * @returns セッションの場所
 */
async function createSession(f, name, settings = engine) {
    const kind = settings.imageCount ? 'image' : 'video';
    const folder = path.join(f.projectPath, '04_Media', 'Generated', kind === 'image' ? 'Images' : 'Videos', name);
    const id = randomUUID();
    const file = path.join(folder, 'Session.json');
    const references = [];
    if (settings.engineId === 'higgsfield') {
        const refDir = path.join(f.projectPath, '02_Reference', 'Other');
        const refPath = path.join(refDir, 'ref.png');
        await mkdir(refDir, { recursive: true });
        await writeFile(refPath, Buffer.from(png, 'base64'));
        references.push({ refId: randomUUID(), kind: 'image', path: 'Sample Project/02_Reference/Other/ref.png', identity: await identify(refPath) });
    }
    const draft = { engine: settings, references, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: name }]] }] } };
    await mkdir(folder, { recursive: true });
    await writeFile(file, JSON.stringify({ schemaVersion: 1, id, name, kind, createdAt: now, draft, versions: [], takes: [] }));
    return { id, folder, file, route: `/projects/${f.projectID}/sessions/${id}`, projectID: f.projectID };
}

/** 指定の環境で一時サーバーを起動する。
 * @param f 作品の検証データ
 * @param name ログの名前
 * @param options 開発モードと強制終了地点
 * @returns サーバーと子プロセス
 */
async function start(f, name, { development = false, boundary = '' } = {}) {
    const child = fork(path.join(appRoot, 'server.js'), [], {
        cwd: appRoot, execArgv: [...(development ? ['--conditions', 'development'] : []), '--import', pathToFileURL(preload).href],
        env: { ...process.env, NODE_ENV: development ? 'development' : 'production', R2VSTATION_DATA_DIR: f.data, PORT: '0', R2V_TEST_BOUNDARY: boundary },
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const log = createWriteStream(path.join(directory, name + '.log'));
    const server = { child, output: '', base: '', exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) };
    children.add(server);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { server.output += chunk; log.write(chunk); });
    child.once('exit', () => { children.delete(server); log.end(); });
    server.base = await waitFor(name + ' ready', () => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(server.output);
        const address = server.output.match(/Server is running on http:\/\/0\.0\.0\.0:(\d+)/);
        return address && 'http://127.0.0.1:' + address[1];
    });
    return server;
}

/** 自分が起動したサーバーを終了し、シグナル処理の結果を返す。
 * @param server 対象の子プロセス
 * @param force 強制終了するか
 * @returns 終了コードとシグナル
 */
async function stop(server, force = false) {
    if (server.child.exitCode === null && server.child.signalCode === null) {
        if (force) server.child.kill('SIGKILL');
        else if (server.child.connected) server.child.send('stop');
    }
    const timeout = setTimeout(() => server.child.kill('SIGKILL'), 15000);
    try { return await server.exited; }
    finally { clearTimeout(timeout); }
}

/** 画面と同じ action を実行する。
 * @param server 接続先
 * @param session 対象セッション
 * @param body 操作の入力
 * @returns アクションの結果
 */
async function action(server, session, body) {
    const response = await fetch(server.base + session.route + '.data', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const decoded = (await decode(response.body, global)).value;
    assert.equal(response.status, 200, JSON.stringify(decoded));
    assert.equal(decoded.data?.ok, true, JSON.stringify(decoded));
    return decoded.data.result;
}

/** 画面の承認 API に同じ ID を再送できる形で投入する。
 * @param server 接続先
 * @param session 対象セッション
 * @param clientRequestId 同じ操作の識別子
 * @param estimatedJpy 確認済みの見積もり
 * @returns 元のテイク
 */
async function approve(server, session, clientRequestId = randomUUID(), estimatedJpy) {
    const approvedEstimateJpy = estimatedJpy ?? (await action(server, session, { intent: 'estimateGeneration' })).cost.estimatedJpy;
    const response = await fetch(server.base + '/api/generation-approval', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'generate', projectID: session.projectID, sessionID: session.id, clientRequestId, approvedEstimateJpy }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.result;
}

/** 正本を読み、条件を満たすまで待つ。
 * @param session 対象セッション
 * @param predicate テイクの条件
 * @returns 正本の全テイク
 */
async function waitTakes(session, predicate) {
    return waitFor(path.basename(session.folder), async () => {
        const takes = JSON.parse(await readFile(session.file, 'utf8')).takes;
        return predicate(takes) && takes;
    });
}

/** 指定したテイクの配置と、同じ生成の台帳行を確認する。
 * @param f 作品の検証データ
 * @param session 対象セッション
 * @param takeID 期待する生成テイク
 * @returns 更新されたテイク
 */
async function completed(f, session, takeID) {
    const [take] = await waitTakes(session, takes => takes.length === 1 && takes[0].status === 'completed');
    assert.equal(take.id, takeID);
    assert.equal(take.origin, 'generated');
    assert.equal(take.pendingImport, undefined);
    assert.ok((await stat(path.join(session.folder, take.file.name))).size > 0);
    const ledgerFile = path.join(f.data, 'budget', 'ledger.json');
    await waitFor('budget completion', async () => {
        const entries = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.filter(entry => entry.submissionID === takeID);
        assert.equal(entries.length, 1);
        return entries[0].phase === 'completed' && entries[0].completedAt;
    });
    return take;
}

/** ケースを実行し、失敗してもログを保全して残りを検証する。
 * @param name ケース名
 * @param run テスト本体
 */
async function check(name, run) {
    if (selectedCases.size && !selectedCases.has(name)) return;
    const began = Date.now();
    const startRequests = requests.length;
    try {
        await run(await fixture(name));
        results.push({ name, passed: true, elapsedMs: Date.now() - began, providerPosts: requests.length - startRequests });
    } catch (error) {
        results.push({ name, passed: false, error: error.stack });
    } finally {
        for (const server of children) await stop(server);
        mode = '';
        console.log(JSON.stringify(results.at(-1)));
    }
}

try {
    await check('01-repeat-approval', async f => {
        const session = await createSession(f, 'Repeat approval');
        const server = await start(f, 'repeat');
        const id = randomUUID();
        const estimate = (await action(server, session, { intent: 'estimateGeneration' })).cost.estimatedJpy;
        const [first, second] = await Promise.all([approve(server, session, id, estimate), approve(server, session, id, estimate)]);
        assert.equal(first.id, second.id);
        await completed(f, session, first.id);
        assert.equal([...jobs.values()].filter(job => job.prompt === 'Repeat approval').length, 1);
    });

    await check('02-preparing-crash', async f => {
        const session = await createSession(f, 'Preparation crash');
        const server = await start(f, 'preparing', { boundary: 'preparing' });
        const take = await approve(server, session);
        await server.exited;
        const [persisted] = JSON.parse(await readFile(session.file, 'utf8')).takes;
        assert.equal(persisted.status, 'preparing');
        assert.ok(![...jobs.values()].some(job => job.prompt === 'Preparation crash'));
        await start(f, 'preparing-restarted');
        await completed(f, session, take.id);
        assert.equal([...jobs.values()].filter(job => job.prompt === 'Preparation crash').length, 1);
    });

    for (const kind of ['graceful', 'forced', 'receipt-id', 'account-change']) {
        await check('03-higgs-' + kind, async f => {
            const name = 'Higgs ' + kind;
            const session = await createSession(f, name, higgs);
            mode = kind === 'receipt-id' ? '' : 'hold-higgs-receipt';
            const server = await start(f, 'higgs-' + kind, { boundary: kind === 'receipt-id' ? 'higgs-id' : '' });
            const take = await approve(server, session);
            const job = await waitFor('Higgsfield accepted', () => higgsRequests.get(take.id));
            if (kind === 'receipt-id') await server.exited;
            else {
                const exit = await stop(server, kind !== 'graceful');
                if (kind === 'graceful') assert.equal(exit.code, 0);
            }
            const journal = path.join(f.data, 'higgsfield', 'jobs', take.id + '.json');
            const saved = JSON.parse(await readFile(journal, 'utf8'));
            assert.equal(saved.baseUrl, mockBase);
            assert.match(saved.apiKeyFingerprint, /^[a-f0-9]{64}$/);
            if (kind === 'receipt-id') assert.equal(saved.request_id, job.id);
            const countPosts = () => requests.filter(request => request.body?.prompt === name).length;
            assert.equal(countPosts(), 1);
            if (kind === 'account-change') {
                const configFile = path.join(f.data, 'config.json');
                await writeFile(configFile, JSON.stringify({ ...f.config, higgsfield: { ...f.config.higgsfield, apiKey: 'mock-higgs:changed' } }));
                const changed = await start(f, 'higgs-account-changed');
                const [unresolved] = await waitTakes(session, takes => takes[0]?.job?.error?.message.includes('一致しません'));
                assert.equal(unresolved.job.error.step, 'submit-unknown');
                assert.equal(countPosts(), 1);
                assert.equal(job.polls, 0);
                await stop(changed);
                await writeFile(configFile, JSON.stringify(f.config));
            }
            await start(f, 'higgs-recovered-' + kind);
            const recovered = await completed(f, session, take.id);
            assert.equal(recovered.job.engineJobId, job.id);
            assert.equal(countPosts(), kind === 'receipt-id' ? 1 : 2);
            assert.equal(job.downloads, 1);
            await assert.rejects(stat(journal), { code: 'ENOENT' });
        });
    }

    await check('04-openai-raw-response', async f => {
        const session = await createSession(f, 'OpenAI raw recovery', openai);
        const server = await start(f, 'openai', { boundary: 'openai-raw' });
        const take = await approve(server, session);
        await server.exited;
        const jobFolder = path.join(f.data, 'image-api', 'openai', take.id);
        await stat(path.join(jobFolder, 'response.json'));
        await assert.rejects(stat(path.join(jobFolder, 'result.json')), { code: 'ENOENT' });
        await start(f, 'openai-recovered');
        const recovered = await completed(f, session, take.id);
        assert.ok(recovered.cost.actualJpy > 0);
        assert.equal(requests.filter(request => request.body?.prompt === 'OpenAI raw recovery').length, 1);
    });

    await check('04-google-partial-interactions', async f => {
        const session = await createSession(f, 'Google partial recovery', google);
        mode = 'hold-google';
        const server = await start(f, 'google-partial');
        const take = await approve(server, session);
        const jobFolder = path.join(f.data, 'image-api', 'google', take.id);
        const records = await waitFor('Google responses', async () => {
            const entries = await readdir(jobFolder).catch(() => []);
            if (entries.filter(name => /^request-\d\.json$/.test(name)).length !== 4) return undefined;
            const records = await Promise.all(Array.from({ length: 4 }, async (_, index) =>
                JSON.parse(await readFile(path.join(jobFolder, `request-${index + 1}.json`), 'utf8'))));
            return records.every(item => item.interactionId || item.rejected) && records;
        });
        const heldSlot = records.findIndex((record, index) => index > 0 && record.interactionId && record.interactionId !== 'google-1');
        assert.ok(heldSlot > 0);
        const recorded = records[heldSlot].interactionId;
        heldGoogleId = recorded;
        mode = 'partial-google';
        const partial = await waitTakes(session, takes => takes.filter(item => item.file).length === 2 && takes.some(item => item.status === 'generating'));
        const found = new Map(partial.filter(item => item.file).map(item => [item.id, item.file.identity]));
        if (!records[0].rejected) assert.ok(partial[0].file, 'The first output may be complete while others are pending');
        await stop(server, true);
        const reads = new Map([...googleInteractions].map(([id, value]) => [id, value.gets]));
        const responsePath = path.join(jobFolder, `response-${heldSlot + 1}.json`);
        // 結果のレスポンスを受信する前に切れた段階を作り、記録済みの ID だけで取得できるか確認する
        await writeFile(responsePath, JSON.stringify({ status: 'in_progress' }));
        mode = '';
        await start(f, 'google-partial-recovered');
        const takes = await waitTakes(session, items => items.filter(item => item.file).length === 3 && items.filter(item => item.status === 'failed').length === 1);
        for (const [id, identity] of found) assert.deepEqual(takes.find(item => item.id === id).file.identity, identity);
        assert.equal(takes.filter(item => item.origin === 'generated').length, 4);
        assert.equal(takes[0].cost.usage.requests.length, 3);
        assert.ok(takes[0].cost.actualJpy > 0);
        assert.equal(takes.find(item => item.status === 'failed').job.error.step, 'engine');
        assert.equal(googleIndex, 4);
        assert.equal(googleInteractions.get(recorded).gets, reads.get(recorded) + 1);
        for (const [id, readCount] of reads) if (id !== recorded) assert.equal(googleInteractions.get(id).gets, readCount);
    });

    await check('05-import-publication-crash', async f => {
        const session = await createSession(f, 'Import publication crash');
        const server = await start(f, 'import', { boundary: 'installed' });
        const take = await approve(server, session);
        await server.exited;
        const [persisted] = JSON.parse(await readFile(session.file, 'utf8')).takes;
        assert.ok(persisted.pendingImport);
        await stat(path.join(session.folder, persisted.pendingImport.name));
        await start(f, 'import-recovered');
        const recovered = await completed(f, session, take.id);
        assert.equal(jobs.get(recovered.job.engineJobId).downloads, 1);
    });

    await check('06-expiring-url-and-manual-retry', async f => {
        const rotating = await createSession(f, 'Rotating URL');
        const blocked = await createSession(f, 'Unavailable download');
        const server = await start(f, 'download');
        const first = await approve(server, rotating);
        const result = await completed(f, rotating, first.id);
        assert.equal(jobs.get(result.job.engineJobId).downloads, 3);
        const second = await approve(server, blocked);
        const [failed] = await waitTakes(blocked, takes => takes[0]?.status === 'failed');
        assert.equal(failed.job.error.step, 'download');
        const entry = JSON.parse(await readFile(path.join(f.data, 'budget', 'ledger.json'), 'utf8')).entries.find(item => item.submissionID === second.id);
        assert.ok(entry.actualJpy > 0);
        mode = 'repair-download';
        await action(server, blocked, { intent: 'resumeGeneration', takeID: failed.id });
        const recovered = await completed(f, blocked, second.id);
        assert.equal(recovered.job.engineJobId, failed.job.engineJobId);
        assert.equal(jobs.get(recovered.job.engineJobId).downloads, 2);
    });

    await check('07-attach-existing-job', async f => {
        const session = await createSession(f, 'Lost receipt');
        const server = await start(f, 'attach');
        const take = await approve(server, session);
        await waitTakes(session, takes => takes[0]?.job?.error?.step === 'submit-unknown');
        const job = [...jobs.values()].find(item => item.prompt === 'Lost receipt');
        const browser = await launchBrowser();
        try {
            const page = await browser.newPage({ viewport: { width: 1680, height: 750 } });
            const require = createRequire(import.meta.url);
            const iconSets = new Map(['solar', 'material-symbols', 'svg-spinners'].map(prefix => [`/${prefix}.json`, require(`@iconify-json/${prefix}/icons.json`)]));
            await page.route('**/*', route => {
                const url = new URL(route.request().url());
                if (url.hostname === '127.0.0.1') return route.continue();
                const icons = iconSets.get(url.pathname);
                if (icons) return route.fulfill({ json: icons, headers: { 'Access-Control-Allow-Origin': '*' } });
                return route.abort();
            });
            await page.goto(server.base + session.route);
            const openMenu = page.getByRole('button', { name: 'Take01 の操作' });
            await openMenu.waitFor({ timeout: 15000 });
            await page.screenshot({ path: path.join(directory, 'session-before-recovery.png'), animations: 'disabled' });
            for (const [width, height] of [[1680, 750], [1200, 750], [390, 844], [360, 844]]) {
                await page.setViewportSize({ width, height });
                await openMenu.click();
                await page.getByRole('menuitem', { name: '提供元のジョブ ID を紐付ける' }).click();
                const dialog = page.getByRole('dialog', { name: 'Take01 の取得を再開' });
                await dialog.waitFor();
                await waitFor(`dialog within ${width}×${height}`, async () => {
                    const bounds = await dialog.boundingBox();
                    return bounds && bounds.x >= -1 && bounds.y >= -1 && bounds.x + bounds.width <= width + 1 && bounds.y + bounds.height <= height + 1;
                });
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
        } finally { await browser.close(); }
        await completed(f, session, take.id);
        assert.equal([...jobs.values()].filter(item => item.prompt === 'Lost receipt').length, 1);
        assert.equal(job.downloads, 1);
    });

    await check('08-budget-and-corrupt-session', async f => {
        const session = await createSession(f, 'Budget crash');
        const corrupt = await createSession(f, 'Corrupt');
        const server = await start(f, 'budget', { boundary: 'budget' });
        const take = await approve(server, session);
        await server.exited;
        const ledgerFile = path.join(f.data, 'budget', 'ledger.json');
        const pending = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.find(entry => entry.submissionID === take.id);
        assert.equal(pending.actualJpy, undefined);
        await writeFile(corrupt.file, '{ damaged JSON');
        const restarted = await start(f, 'budget-recovered');
        const recovered = await completed(f, session, take.id);
        const actual = JSON.parse(await readFile(ledgerFile, 'utf8')).entries.find(entry => entry.submissionID === take.id);
        assert.equal(actual.actualJpy, recovered.cost.actualJpy);
        assert.equal(actual.providerCompletedAt, recovered.job.providerCompletedAt);
        assert.notEqual(actual.providerCompletedAt, actual.completedAt);
        assert.equal(await readFile(corrupt.file, 'utf8'), '{ damaged JSON');
        assert.match(restarted.output, /Cannot read session/);
    });

    await check('09-leadership-and-cross-process-writes', async f => {
        const busy = await createSession(f, 'Development active job');
        const session = await createSession(f, 'Follower queue');
        const dev = await start(f, 'development', { development: true });
        assert.match(dev.output, /Generation role: leader/);
        mode = 'hold-modelark';
        const busyTake = await approve(dev, busy);
        await waitTakes(busy, takes => takes[0]?.status === 'generating');
        const prod = await start(f, 'production');
        assert.match(prod.output, /Generation role: follower/);
        mode = '';
        await completed(f, busy, busyTake.id);
        await waitFor('production leader', () => prod.output.includes('Generation role: leader') && dev.output.includes('Generation role: follower'));
        const notification = await fetch(dev.base + '/api/events');
        const reader = notification.body.getReader();
        await reader.read();
        const take = await approve(dev, session);
        await completed(f, session, take.id);
        assert.match(new TextDecoder().decode((await reader.read()).value), /event: changed/);
        await reader.cancel();
        // 別のプロセスから同じ正本の異なるフィールドを同時更新する
        for (let index = 0; index < 6; index++) {
            await Promise.all([
                action(dev, session, { intent: 'saveTakeMemo', takeID: take.id, memo: 'Memo ' + index }),
                action(prod, session, { intent: 'rateTakes', takeIDs: [take.id], ratings: { video: index % 3 + 1 } }),
            ]);
            const [updated] = JSON.parse(await readFile(session.file, 'utf8')).takes;
            assert.equal(updated.memo, 'Memo ' + index);
            assert.equal(updated.ratings.video, index % 3 + 1);
        }
        const settings = { route: '/settings' };
        await Promise.all([
            action(dev, settings, { intent: 'updateSettings', patch: { budget: { monthlyLimitJpy: 25000 } } }),
            action(prod, settings, { intent: 'updateSettings', patch: { budget: { defaultUsdJpy: 160 } } }),
        ]);
        const config = JSON.parse(await readFile(path.join(f.data, 'config.json'), 'utf8'));
        assert.deepEqual(config.budget, { monthlyLimitJpy: 25000, defaultUsdJpy: 160 });
        // 本番停止時に処理中のジョブを開発が引き継ぎ、同じ受付 ID を使う
        const next = await createSession(f, 'Leader takeover');
        mode = 'hold-modelark';
        const nextTake = await approve(dev, next);
        const [active] = await waitTakes(next, takes => takes[0]?.status === 'generating');
        await stop(prod, true);
        mode = '';
        const recovered = await completed(f, next, nextTake.id);
        assert.equal(recovered.job.engineJobId, active.job.engineJobId);
        assert.equal([...jobs.values()].filter(job => job.prompt === 'Leader takeover').length, 1);
        assert.equal([...jobs.values()].filter(job => job.prompt === 'Follower queue').length, 1);
        assert.equal([...jobs.values()].filter(job => job.prompt === 'Development active job').length, 1);
        assert.equal(dev.output.match(/Generation role: leader/g).length, 2);
        // 本番が先に起動している場合も開発はフォロワーになる
        await stop(dev);
        const prodFirst = await start(f, 'production-first');
        const devSecond = await start(f, 'development-second', { development: true });
        assert.match(prodFirst.output, /Generation role: leader/);
        assert.match(devSecond.output, /Generation role: follower/);
    });
} finally {
    for (const child of children) await stop(child, true);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => mock.close(resolve));
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`Evidence: ${directory}`);
}
assert.ok(results.length && results.every(result => result.passed), JSON.stringify(results.filter(result => !result.passed), null, 2));
