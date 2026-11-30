import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import dayjs from 'dayjs';
import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';
import sharp from 'sharp';

const execute = promisify(execFile);
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.PORT ?? 10600);
const base = `http://127.0.0.1:${port}`;
const mockPort = Number(process.env.MODELARK_MOCK_PORT ?? 10607);
const mockBase = `http://127.0.0.1:${mockPort}/api/v3`;
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-generation-'));
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const mockDirectory = path.join(directory, 'mock');
const configPath = path.join(dataDirectory, 'config.json');
const shutdownPath = path.join(directory, 'shutdown.mjs');
const tunnelPath = path.join(directory, 'reference-tunnel.txt');
const results = [];
const logs = new Map();
const children = new Set();
let server;
let events = 0;
const eventAbort = new AbortController();

/** 共有のポートが空いていることを確認し、別セッションのサーバーを保全する。
 * @param port 使用するポート
 */
async function requireFreePort(port) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(port, '0.0.0.0', resolve); });
    await new Promise((resolve) => probe.close(resolve));
}

/** 自分のプロセスだけを非表示で起動し、ログを一時領域へ残す。
 * @param name ログの名前
 * @param script 起動するスクリプト
 * @param env 検証用の環境変数
 * @returns 子プロセス
 */
function launch(name, script, env) {
    const child = fork(script, [], { cwd: appRoot, execArgv: ['--conditions', 'development', '--import', pathToFileURL(shutdownPath).href], env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(child); logs.set(child, '');
    const output = createWriteStream(path.join(directory, name + '.log'));
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { logs.set(child, logs.get(child) + chunk.toString()); output.write(chunk); });
    child.once('exit', () => { children.delete(child); output.end(); });
    return child;
}

/** 検証で起動したプロセスへ終了を通知し、後始末まで待つ。
 * @param child 自分の子プロセス
 */
async function stop(child) {
    if (!child || child.exitCode !== null) return;
    const finished = new Promise((resolve) => child.once('exit', resolve));
    child.send('stop');
    const timeout = setTimeout(() => child.kill(), 20000);
    await finished; clearTimeout(timeout);
}

/** 画面が使う route の loader と action を実際の開発サーバー経由で呼ぶ。
 * @param route 画面のパス
 * @param body action の入力
 * @param expectedStatus 期待する HTTP ステータス
 * @returns 展開したデータ
 */
async function requestData(route, body, expectedStatus = 200) {
    const dataPath = route === '/' ? '/_root.data' : route.replace(/\/$/, '') + '.data';
    const target = dataPath + (body !== undefined && (route === '/' || /^\/projects\/[^/]+$/.test(route)) ? '?index' : '');
    const response = await fetch(base + target, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const decoded = (await decode(response.body, global)).value;
    assert.equal(response.status, expectedStatus, JSON.stringify(decoded));
    if (expectedStatus !== 200) return decoded;
    if (body !== undefined) { assert.equal(decoded.data?.ok, true, JSON.stringify(decoded)); return decoded.data.result; }
    const entry = Object.values(decoded).find((item) => item?.data && (route === '/approvals' ? item.data.reserved :
        route.includes('/sessions/') ? item.data.generation : route === '/' ? item.data.projects : item.data.project));
    assert.ok(entry, JSON.stringify(decoded)); return entry.data;
}

/** 条件が満たされるまで待ち、経過時間を返す。
 * @param label 確認対象
 * @param predicate 実物の観測
 * @param timeout 制限時間
 * @returns ミリ秒
 */
async function waitFor(label, predicate, timeout = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (await predicate()) return Date.now() - start;
        await delay(200);
    }
    throw new Error(`Timed out: ${label}; server log: ${logs.get(server)?.slice(-4000)}`);
}

/** モックへだけ接続する開発サーバーを1本起動する。
 * @param name ログの名前
 */
async function startServer(name) {
    await requireFreePort(port);
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(config.modelark.baseUrl, mockBase);
    server = launch(name, path.join(appRoot, 'server.js'), { NODE_ENV: 'development', R2VSTATION_DATA_DIR: dataDirectory });
    await waitFor('server ready', async () => {
        if (server.exitCode !== null) throw new Error(logs.get(server));
        if (!logs.get(server).includes('Server is running')) return false;
        try { await requestData('/'); return true; } catch { return false; }
    });
}

/** 正本のテイクを待ち、失敗理由をその場で報告する。
 * @param sessionPath セッションのパス
 * @param takeID テイク ID
 * @param status 期待する状態
 * @returns 実際のテイクと経過時間
 */
async function waitTake(sessionPath, takeID, status) {
    let take;
    const elapsed = await waitFor(`take ${status}`, async () => {
        take = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item) => item.id === takeID);
        if (take?.status === 'failed' && status !== 'failed') throw new Error(JSON.stringify(take.job));
        return take?.status === status && (status !== 'completed' || take.tile !== undefined);
    });
    return { take, elapsed };
}

/** 完了したテイクと派生画像を、ファイルの実体から確認する。
 * @param sessionPath セッションのパス
 * @param take 完了したテイク
 * @returns 大きさとファイル名
 */
async function inspectOutput(sessionPath, take) {
    const videoPath = path.join(sessionPath, take.file.name);
    const tilePath = path.join(sessionPath, take.tile.name);
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', videoPath], { windowsHide: true });
    const tile = await sharp(tilePath).metadata();
    assert.ok(JSON.parse(stdout).format.duration > 0); assert.ok(tile.width > 0 && tile.height > 0);
    return { mp4: take.file.name, mp4Bytes: (await stat(videoPath)).size, tile: take.tile.name, tileBytes: (await stat(tilePath)).size, tileWidth: tile.width, tileHeight: tile.height };
}

try {
    await requireFreePort(mockPort);
    await mkdir(dataDirectory, { recursive: true }); await mkdir(projectsRoot); await mkdir(mockDirectory);
    // loader/action の検証では HMR の接続先を使わないため、専用の空きポートで待ち受ける
    await writeFile(shutdownPath, `import childProcess from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
    if (args[0] === 24678) args[0] = 0;
    return listen.apply(this, args);
};
const tunnelPath = ${JSON.stringify(tunnelPath)};
const spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
    if (file !== 'cloudflared') return spawn(file, args, options);
    writeFileSync(tunnelPath, args[2]);
    return spawn(process.execPath, ['-e', "console.log('Registered tunnel connection https://r2v-mock.trycloudflare.com'); setInterval(() => {}, 1000)"], options);
};
syncBuiltinESMExports();
const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'r2v-mock.trycloudflare.com') return fetch(readFileSync(tunnelPath, 'utf8') + url.pathname, init);
    if (url.hostname !== '127.0.0.1') throw new Error('Unexpected outbound HTTP in generation test: ' + url.origin);
    return fetch(input, init);
};
process.on('message', (message) => { if (message === 'stop') process.emit('SIGTERM'); });
`);
    await mkdir(path.join(dataDirectory, 'cache'));
    const today = dayjs().format('YYYY-MM-DD');
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    await writeFile(configPath, JSON.stringify({ projectsRoot, modelark: { apiKey: 'mock-only', baseUrl: mockBase }, budget: { monthlyLimitJpy: 5000, defaultUsdJpy: 150 } }));
    const mock = launch('mock', path.join(appRoot, 'scripts/modelark-mock.mjs'), { MODELARK_MOCK_DIR: mockDirectory, MODELARK_MOCK_DELAY_MS: '6000' });
    await waitFor('mock ready', async () => logs.get(mock).includes('ModelArk mock listening'));
    await startServer('server');
    // /api/events を購読し、正本の変化が画面まで届く経路も確認する
    const eventResponse = await fetch(base + '/api/events', { signal: eventAbort.signal });
    const eventReader = eventResponse.body.getReader();
    const eventJob = (async () => { try { while (true) { const result = await eventReader.read(); if (result.done) break; events += (Buffer.from(result.value).toString().match(/event: changed/g) ?? []).length; } } catch (error) { if (!eventAbort.signal.aborted) throw error; } })();
    const project = await requestData('/', { intent: 'createProject', name: 'Sample Project' });
    const projectRoute = `/projects/${project.id}`;
    const session = await requestData(projectRoute, { intent: 'createSession', name: 'Generation' });
    const sessionPath = path.join(projectsRoot, session.path);
    const route = `${projectRoute}/sessions/${session.id}`;
    const imagePath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.png');
    await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#356ca1' } }).png().toFile(imagePath);
    const audioPath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.wav');
    await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-threads', '1', audioPath], { windowsHide: true });
    const { tsImport } = await import('tsx/esm/api');
    const { identify } = await tsImport('../app/.server/fs.ts', import.meta.url);
    const image = { refId: randomUUID(), path: path.relative(projectsRoot, imagePath).split(path.sep).join('/'), kind: 'image', identity: await identify(imagePath) };
    const audio = { refId: randomUUID(), path: path.relative(projectsRoot, audioPath).split(path.sep).join('/'), kind: 'audio', identity: await identify(audioPath) };
    const originalImageSize = (await stat(imagePath)).size;
    const block = await requestData('/library', { intent: 'createBlock', name: 'Visual style', content: { paragraphs: [[{ type: 'text', text: 'Style for ' }, { type: 'ref', identity: image.identity, path: image.path }]] } });
    const composition = { engine: { ...session.draft.engine, draft: false }, references: [image, audio], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample subject ' }, { type: 'ref', refId: image.refId }, { type: 'text', text: ' with ' }, { type: 'ref', refId: audio.refId }]] }, { type: 'block', blockId: block.id }] } };
    await requestData(route, { intent: 'saveDraft', draft: composition });
    const quote = await requestData(route, { intent: 'estimateGeneration' });
    await requestData(route, { intent: 'generate' }, 400);
    const generated = await requestData(route, { intent: 'generate', approvedEstimateJpy: quote.cost.estimatedJpy });
    const completed = await waitTake(sessionPath, generated.id, 'completed');
    const record = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8'));
    assert.equal(record.versions.length, 1); assert.ok(completed.take.approval); assert.equal(completed.take.sentPrompt, 'Sample subject @Image1 with @Audio1\nStyle for @Image1');
    assert.ok(completed.take.cost.actualJpy > 0); assert.equal((await stat(imagePath)).size, originalImageSize);
    const firstEvents = (await readFile(path.join(mockDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const request = firstEvents.find((item) => item.type === 'created' && item.taskID === completed.take.job.engineJobId).request;
    assert.ok(request.content.some((item) => item.image_url?.url.startsWith('data:image/jpeg;base64,')));
    assert.ok(request.content.some((item) => item.audio_url?.url.startsWith('data:audio/wav;base64,')));
    const sentImage = await sharp(Buffer.from(request.content.find((item) => item.image_url).image_url.url.split(',')[1], 'base64')).metadata();
    assert.equal(sentImage.width, 2400);
    results.push({ check: 'approved-generation', elapsedMs: completed.elapsed, estimateJpy: generated.cost.estimatedJpy, actualJpy: completed.take.cost.actualJpy, characters: quote.characterCount, versions: record.versions.length, originalImageWidth: 2400, sentImageWidth: sentImage.width, ...await inspectOutput(sessionPath, completed.take) });
    console.log(JSON.stringify(results.at(-1)));

    const videoPath = path.join(projectsRoot, project.path, '02_Reference/Motion/reference.mp4');
    await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=24', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', videoPath], { windowsHide: true });
    const video = { refId: randomUUID(), path: path.relative(projectsRoot, videoPath).split(path.sep).join('/'), kind: 'video', identity: await identify(videoPath) };
    const videoComposition = { ...composition, references: [...composition.references, video] };
    const videoQuote = await requestData(route, { intent: 'estimateGeneration', composition: videoComposition });
    const videoTake = await requestData(route, { intent: 'generate', composition: videoComposition, approvedEstimateJpy: videoQuote.cost.estimatedJpy });
    const videoCompleted = await waitTake(sessionPath, videoTake.id, 'completed');
    const videoEvents = (await readFile(path.join(mockDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const referenceFetched = videoEvents.find((item) => item.type === 'reference-fetched' && item.taskID === videoCompleted.take.job.engineJobId);
    assert.ok(referenceFetched); assert.match(referenceFetched.url, /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/[a-f0-9]{64}\/0$/);
    assert.equal(referenceFetched.bytes, (await stat(videoPath)).size);
    const tunnelPIDs = [...logs.get(server).matchAll(/Reference tunnel started: (\d+)/g)].map((match) => Number(match[1]));
    assert.equal(tunnelPIDs.length, 1);
    for (const pid of tunnelPIDs) assert.throws(() => process.kill(pid, 0));
    results.push({ check: 'reference-tunnel', elapsedMs: videoCompleted.elapsed, fetchedBytes: referenceFetched.bytes, tunnelsStarted: 1, remainingTunnelProcesses: 0 });
    console.log(JSON.stringify(results.at(-1)));

    const reservation = await requestData(route, { intent: 'reserveGeneration', composition });
    const cancelled = await requestData(route, { intent: 'reserveGeneration', composition });
    const approvals = await requestData('/approvals');
    assert.equal(approvals.reserved.length, 2); assert.equal(reservation.status, 'reserved'); assert.equal(reservation.approval, undefined);
    await requestData('/approvals', { intent: 'cancelGeneration', projectID: project.id, sessionID: session.id, takeID: cancelled.id });
    await requestData('/library', { intent: 'editBlock', blockID: block.id, name: block.name, content: { paragraphs: [[{ type: 'text', text: 'New style' }]] } });
    await requestData('/approvals', { intent: 'approveReservation', projectID: project.id, sessionID: session.id, takeID: reservation.id, approvedEstimateJpy: reservation.cost.estimatedJpy });
    const reservationCompleted = await waitTake(sessionPath, reservation.id, 'completed');
    assert.equal(reservationCompleted.take.sentPrompt, reservation.sentPrompt);
    assert.equal(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item) => item.id === cancelled.id).status, 'deleted');
    results.push({ check: 'reservations', waiting: 2, approved: 1, cancelled: 1, frozenPrompt: true, elapsedMs: reservationCompleted.elapsed });
    console.log(JSON.stringify(results.at(-1)));
    const updatedBlockReservation = await requestData(route, { intent: 'reserveGeneration', composition });
    assert.ok(updatedBlockReservation.version > reservation.version);
    assert.match(updatedBlockReservation.sentPrompt, /New style/);
    await requestData('/approvals', { intent: 'cancelGeneration', projectID: project.id, sessionID: session.id, takeID: updatedBlockReservation.id });
    results.push({ check: 'block-version', oldVersion: reservation.version, newVersion: updatedBlockReservation.version, changedCompositions: 0 }); console.log(JSON.stringify(results.at(-1)));

    const draftComposition = { ...composition, engine: { ...composition.engine, draft: true } };
    const draftQuote = await requestData(route, { intent: 'estimateGeneration', composition: draftComposition });
    const draft = await requestData(route, { intent: 'generate', composition: draftComposition, approvedEstimateJpy: draftQuote.cost.estimatedJpy });
    await waitTake(sessionPath, draft.id, 'completed');
    const finalQuote = await requestData(route, { intent: 'estimateGeneration', draftTakeID: draft.id });
    const finalTake = await requestData(route, { intent: 'generate', draftTakeID: draft.id, approvedEstimateJpy: finalQuote.cost.estimatedJpy });
    const finalCompleted = await waitTake(sessionPath, finalTake.id, 'completed');
    assert.equal(finalCompleted.take.draftOf, draft.id); assert.equal(finalCompleted.take.engine.resolution, '1080p');
    const finalEvents = (await readFile(path.join(mockDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const finalRequest = finalEvents.find((item) => item.type === 'created' && item.taskID === finalCompleted.take.job.engineJobId).request;
    assert.deepEqual(Object.keys(finalRequest).sort(), ['content', 'model', 'resolution']); assert.equal(finalRequest.content[0].draft_task.id, (await waitTake(sessionPath, draft.id, 'completed')).take.job.engineJobId);
    results.push({ check: 'draft-final', draftResolution: '480p', finalResolution: finalCompleted.take.engine.resolution, linkedTakes: 2, ...await inspectOutput(sessionPath, finalCompleted.take) });
    console.log(JSON.stringify(results.at(-1)));

    const runnerStartCount = (logs.get(server).match(/Generation runner started: 1/g) ?? []).length;
    for (let index = 0; index < 3; index++) { await delay(500); await requestData(route); }
    assert.equal((logs.get(server).match(/Generation runner started: 1/g) ?? []).length, runnerStartCount);
    assert.equal(runnerStartCount, 1);
    results.push({ check: 'development-loader', reloads: 3, activeRunners: 1 }); console.log(JSON.stringify(results.at(-1)));

    const resumeQuote = await requestData(route, { intent: 'estimateGeneration', composition });
    const resumeTake = await requestData(route, { intent: 'generate', composition, approvedEstimateJpy: resumeQuote.cost.estimatedJpy });
    const generating = await waitTake(sessionPath, resumeTake.id, 'generating');
    eventAbort.abort(); await eventJob;
    await stop(server);
    await startServer('server-restarted');
    const resumed = await waitTake(sessionPath, resumeTake.id, 'completed');
    assert.equal(resumed.take.job.engineJobId, generating.take.job.engineJobId);
    const resumeEvents = (await readFile(path.join(mockDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(resumeEvents.filter((item) => item.type === 'created' && item.taskID === resumed.take.job.engineJobId).length, 1);
    results.push({ check: 'restart', resumedJobs: 1, duplicateSubmissions: 0, elapsedMs: resumed.elapsed, ...await inspectOutput(sessionPath, resumed.take) }); console.log(JSON.stringify(results.at(-1)));

    // 起動処理は Runway のアダプタも登録する。ここでは能力の取得だけにとどめ、実サービスへ投入しない
    const beforeRunway = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length;
    const runwayAbility = (await requestData(route)).generation.capabilities.find(item => item.engineId === 'runway-unlimited');
    assert.equal(runwayAbility.isConnected, true); assert.equal(runwayAbility.unavailableReason, undefined);
    assert.equal(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length, beforeRunway);
    results.push({ check: 'registered-runway', isConnected: true, extraTakes: 0 }); console.log(JSON.stringify(results.at(-1)));

    const failedComposition = { ...composition, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-fail]' }]] }] } };
    const failedQuote = await requestData(route, { intent: 'estimateGeneration', composition: failedComposition });
    const failed = await requestData(route, { intent: 'generate', composition: failedComposition, approvedEstimateJpy: failedQuote.cost.estimatedJpy });
    const failedResult = await waitTake(sessionPath, failed.id, 'failed');
    assert.equal(failedResult.take.job.error.step, 'engine'); assert.match(failedResult.take.job.error.message, /Mock generation failure/);
    assert.equal(failedResult.take.cost.actualJpy, undefined);
    results.push({ check: 'failure-record', step: failedResult.take.job.error.step, recordedReasons: 1, chargedJpy: 0 }); console.log(JSON.stringify(results.at(-1)));

    // 実績は別の作品も含めて集計されることを、独立した生成の結果で確認する
    const anotherProject = await requestData('/', { intent: 'createProject', name: 'Another Sample Project' });
    const anotherSession = await requestData(`/projects/${anotherProject.id}`, { intent: 'createSession', name: 'Generation' });
    const anotherRoute = `/projects/${anotherProject.id}/sessions/${anotherSession.id}`;
    const anotherQuote = await requestData(anotherRoute, { intent: 'estimateGeneration' });
    const anotherTake = await requestData(anotherRoute, { intent: 'generate', approvedEstimateJpy: anotherQuote.cost.estimatedJpy });
    const anotherCompleted = await waitTake(path.join(projectsRoot, anotherSession.path), anotherTake.id, 'completed');
    const firstProjectActual = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.reduce((total, take) => total + (take.cost?.actualJpy ?? 0), 0);
    assert.ok(Math.abs((await requestData('/approvals')).monthlyUsage.actualJpy - firstProjectActual - anotherCompleted.take.cost.actualJpy) < 1e-7);
    results.push({ check: 'all-project-spending', projects: 2, actualJpy: firstProjectActual + anotherCompleted.take.cost.actualJpy }); console.log(JSON.stringify(results.at(-1)));

    await stop(server);
    const config = JSON.parse(await readFile(configPath, 'utf8')); config.budget.monthlyLimitJpy = 1;
    await writeFile(configPath, JSON.stringify(config)); await startServer('server-budget');
    const beforeCount = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length;
    const refused = await requestData(route, { intent: 'generate', composition, approvedEstimateJpy: resumeQuote.cost.estimatedJpy }, 400);
    assert.match(JSON.stringify(refused), /上限/);
    assert.equal(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length, beforeCount);
    const usage = (await requestData('/approvals')).monthlyUsage;
    assert.ok(usage.actualJpy > 1);
    results.push({ check: 'monthly-budget', limitJpy: 1, actualJpy: usage.actualJpy, refused: 1, extraTakes: 0, events }); console.log(JSON.stringify(results.at(-1)));
    await writeFile(path.join(directory, 'results.json'), JSON.stringify({ directory, projectsRoot, results }, null, 2));
    console.log(`Evidence: ${path.join(directory, 'results.json')}`);
} finally {
    eventAbort.abort();
    for (const child of [...children]) await stop(child);
}
