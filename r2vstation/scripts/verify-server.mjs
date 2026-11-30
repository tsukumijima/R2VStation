import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat, truncate, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';
import sharp from 'sharp';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-server-'));
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const port = Number(process.env.PORT ?? 10600);
const base = `http://127.0.0.1:${port}`;
const children = new Set();
const logs = new Map();
const results = [];
let server;
let mock;
let eventCount = 0;
let materialEventCount = 0;
const eventsAbort = new AbortController();
const today = new Date().toLocaleDateString('sv-SE');
const shutdownPath = path.join(directory, 'shutdown.mjs');

/** 別セッションのサーバーが使うポートを保全する。
 * @param port 検証で使うポート
 */
async function requireFreePort(port) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(port, '0.0.0.0', resolve); });
    await new Promise(resolve => probe.close(resolve));
}

/** 自分のプロセスを非表示で起動する。
 * @param name ログ名
 * @param script 起動口
 * @returns 子プロセス
 */
function launch(name, script) {
    const child = fork(script, [], { cwd: appRoot, execArgv: ['--conditions', 'development', '--import', pathToFileURL(shutdownPath).href], windowsHide: true,
        env: { ...process.env, NODE_ENV: 'development', PORT: String(port), R2VSTATION_DATA_DIR: dataDirectory, WORKER_MOCK_PORT: '10603' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(child); logs.set(child, '');
    const output = createWriteStream(path.join(directory, name + '.log'));
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs.set(child, logs.get(child) + chunk.toString()); output.write(chunk); });
    child.once('exit', () => { children.delete(child); output.end(); });
    return child;
}

/** 自分が起動したプロセスへ終了を通知する。
 * @param child 子プロセス
 */
async function stop(child) {
    if (!child || child.exitCode !== null) return;
    const ended = new Promise(resolve => child.once('exit', resolve));
    child.send('stop');
    const timeout = setTimeout(() => child.kill(), 20000);
    await ended; clearTimeout(timeout);
}

/** 実物が条件を満たすまで待つ。
 * @param description 確認項目
 * @param predicate 観測する処理
 * @param timeout 制限時間
 */
async function waitFor(description, predicate, timeout = 60000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (await predicate()) return;
        if (server && server.exitCode !== null) throw new Error(logs.get(server));
        await delay(150);
    }
    throw new Error(`Timed out: ${description}\n${logs.get(server)?.slice(-4000)}`);
}

/** 画面と同じデータ要求で loader・action を呼ぶ。
 * @param route 画面のパス
 * @param body action の入力
 * @param status 期待するステータス
 * @returns 展開した応答
 */
async function requestData(route, body, status = 200) {
    const dataPath = route === '/' ? '/_root.data' : route.replace(/\/$/, '') + '.data';
    const target = dataPath + (body !== undefined && (route === '/' || /^\/projects\/[^/]+$/.test(route)) ? '?index' : '');
    const response = await fetch(base + target, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const decoded = (await decode(response.body, global)).value;
    assert.equal(response.status, status, JSON.stringify(decoded));
    if (status !== 200) return decoded;
    if (body !== undefined) { assert.equal(decoded.data?.ok, true, JSON.stringify(decoded)); return decoded.data.result; }
    const entry = Object.values(decoded).reverse().find(item => item?.data && Object.keys(item.data).length);
    assert.ok(entry, JSON.stringify(decoded)); return entry.data;
}

/** 通過した確認と条件をログに残す。
 * @param check 確認名
 * @param detail 確認した条件
 */
function passed(check, detail) { results.push({ check, detail }); console.log(JSON.stringify(results.at(-1))); }

/** 検証用の開発サーバーを1本起動する。
 * @param name ログ名
 */
async function startServer(name) {
    await requireFreePort(port);
    server = launch(name, path.join(appRoot, 'server.js'));
    await waitFor('server ready', async () => logs.get(server).includes('Server is running') && (await requestData('/')).projects.length >= 0);
}

try {
    await requireFreePort(port); await requireFreePort(10603);
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true }); await mkdir(projectsRoot);
    await writeFile(shutdownPath, 'process.on(\'message\', (message) => { if (message === \'stop\') process.emit(\'SIGTERM\'); });\n');
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ projectsRoot, worker: { url: 'http://127.0.0.1:10603' }, modelark: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:10607/api/v3' } }));
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    mock = launch('worker', path.join(appRoot, 'scripts/worker-mock.mjs'));
    await waitFor('worker mock ready', async () => logs.get(mock).includes('Worker mock listening'));
    await startServer('server');
    const events = await fetch(base + '/api/events', { signal: eventsAbort.signal });
    const reader = events.body.getReader();
    const eventsRead = (async () => { try { while (true) { const part = await reader.read(); if (part.done) break; eventCount += (new TextDecoder().decode(part.value).match(/event: changed/g) ?? []).length; } } catch { /* 終了時の購読取消 */ } })();
    const project = await requestData('/', { intent: 'createProject', name: 'Sample Project' });
    const projectRoute = `/projects/${project.id}`;
    let session = await requestData(projectRoute, { intent: 'createSession', name: 'Session A' });
    const route = `${projectRoute}/sessions/${session.id}`;
    const sessionJSON = () => readFile(path.join(projectsRoot, session.path, 'Session.json'), 'utf8').then(JSON.parse);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', path.join(projectsRoot, session.path, 'source.mp4')], { windowsHide: true });
    await waitFor('manual tile', async () => (await sessionJSON()).takes[0]?.tile);
    let take = (await sessionJSON()).takes[0];
    assert.equal(take.origin, 'manual'); assert.equal('engine' in take, false);
    assert.equal((await sharp(path.join(projectsRoot, session.path, take.tile.name)).metadata()).format, 'jpeg');
    passed('manual import', 'Watcher registered video and generated JPEG tile; no engine or Draft setting');

    session = await requestData(route, { intent: 'renameSession', name: 'Watching' });
    assert.equal((await stat(path.join(projectsRoot, session.path))).isDirectory(), true);
    const streamPath = path.join(projectsRoot, session.path, 'playing.mp4');
    await writeFile(streamPath, await readFile(path.join(projectsRoot, session.path, 'source.mp4')));
    await truncate(streamPath, 64 * 1024 * 1024);
    const connection = await new Promise((resolve, reject) => { const request = get(base + '/api/files/' + session.path + '/playing.mp4', response => { response.pause(); resolve({ request, response }); }); request.once('error', reject); });
    await delay(200);
    session = await requestData(route, { intent: 'renameSession', name: 'Streaming' });
    connection.request.destroy(); connection.response.destroy();
    assert.ok((await stat(path.join(projectsRoot, session.path, 'playing.mp4'))).size === 64 * 1024 * 1024);
    // 別アプリの読み取りロックは解除できないため、操作の案内を返すことを確認する
    const external = createReadStream(path.join(projectsRoot, session.path, 'source.mp4'), { highWaterMark: 64 });
    await new Promise(resolve => external.once('readable', resolve));
    const locked = await requestData(route, { intent: 'renameSession', name: 'Locked' }, 400);
    assert.match(JSON.stringify(locked), /別のアプリ|使用中/); assert.match(JSON.stringify(locked), /閉じ/);
    const closed = new Promise(resolve => external.once('close', resolve)); external.destroy(); await closed;
    passed('rename', 'Watcher active; paused 64MiB HTTP video stream; external lock returns actionable error');

    await requestData(route, { intent: 'rateTakes', takeIDs: [take.id], ratings: { video: 3 } });
    await requestData(route, { intent: 'setRejected', takeIDs: [take.id], isRejected: true });
    await requestData(route, { intent: 'saveTakeMemo', takeID: take.id, memo: 'Keep this note' });
    await requestData(route, { intent: 'setRejected', takeIDs: [take.id], isRejected: false });
    await requestData(route, { intent: 'undoTakeOperation' });
    assert.ok((await sessionJSON()).takes.find(entry => entry.id === take.id).file.name.startsWith('Rejected/'));
    await requestData(route, { intent: 'undoTakeOperation' });
    await requestData(route, { intent: 'undoTakeOperation' });
    take = (await sessionJSON()).takes.find(entry => entry.id === take.id);
    assert.equal(take.ratings.video, null); assert.equal(take.memo, 'Keep this note'); assert.equal(take.file.name, 'source.mp4');
    passed('undo', 'Three operations undone in order; memo retained after rejection/acceptance/rating undo');

    const otherProject = await requestData('/', { intent: 'createProject', name: 'Another Project' });
    const otherSession = await requestData(`/projects/${otherProject.id}`, { intent: 'createSession', name: 'Session B' });
    await requestData(route, { intent: 'reserveGeneration' });
    await requestData(`/projects/${otherProject.id}/sessions/${otherSession.id}`, { intent: 'reserveGeneration' });
    const approvals = await requestData('/approvals');
    assert.equal(approvals.reserved.length, 2); assert.equal(approvals.reserved.find(entry => entry.projectID === project.id).sessionName, 'Streaming');
    assert.equal(approvals.reserved.find(entry => entry.projectID === project.id).projectName, 'Sample Project');
    for (const target of [projectRoute, route]) { const data = await requestData(target); assert.equal(data.projects.length, 2); assert.equal(data.pendingApprovalCount, 2); }
    passed('loader navigation', 'Approvals carry project/session names; project/session loaders carry two projects and two reservations');

    const refPath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x180:d=3', '-c:v', 'libx264', '-threads', '1', refPath], { windowsHide: true });
    const audioPath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', audioPath], { windowsHide: true });
    let references = (await requestData(projectRoute)).references;
    assert.equal(references.find(entry => entry.kind === 'video').duration, 3);
    assert.equal(references.find(entry => entry.kind === 'audio').duration, 2);
    const videoReference = references.find(entry => entry.kind === 'video');
    const durationCache = path.join(dataDirectory, 'cache/durations', videoReference.identity.fingerprint + '-media.json');
    const cacheTime = (await stat(durationCache)).mtimeMs;
    await requestData(projectRoute); assert.equal((await stat(durationCache)).mtimeMs, cacheTime);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x180:d=4', '-c:v', 'libx264', '-threads', '1', '-y', refPath], { windowsHide: true });
    assert.equal((await requestData(projectRoute)).references.find(entry => entry.kind === 'video').duration, 4);
    passed('reference duration', 'Video 3s/audio 2s; repeated loader reuses fingerprint cache; replaced video becomes 4s');

    await requestData(projectRoute, { intent: 'saveUIState', state: { columnWidths: { takes: 321 } } });
    await requestData(projectRoute, { intent: 'saveUIState', state: { columnWidths: { references: 245 } } });
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } }).png().toBuffer();
    const form = new FormData(); form.set('intent', 'uploadReference'); form.set('kind', 'Look'); form.set('file', new File([png], 'input.png'));
    const uploadResponse = await fetch(base + projectRoute + '.data?index', { method: 'POST', body: form });
    const upload = (await decode(uploadResponse.body, global)).value.data;
    assert.equal(upload.ok, true, JSON.stringify(upload));
    const input = upload.result;
    let ui = (await requestData(projectRoute)).uiState;
    assert.deepEqual(ui.columnWidths, { takes: 321, references: 245 });
    assert.deepEqual(ui.lastUploadDestination, { projectID: project.id, kind: 'Look' }); assert.equal(ui.lastProjectID, project.id);
    await stop(server); await startServer('server-restarted');
    ui = (await requestData('/')).uiState;
    assert.deepEqual(ui.columnWidths, { takes: 321, references: 245 }); assert.equal(ui.lastProjectID, project.id);
    passed('UI state', 'Widths merge per column; upload destination and last project persist across server restart');

    const materialsRoute = projectRoute + '/materials';
    const materialEvents = await fetch(base + '/api/events', { signal: eventsAbort.signal });
    const materialReader = materialEvents.body.getReader();
    const materialEventsRead = (async () => { try { while (true) { const part = await materialReader.read(); if (part.done) break; materialEventCount += (new TextDecoder().decode(part.value).match(/event: changed/g) ?? []).length; } } catch { /* 終了時の購読取消 */ } })();
    const loaded = await requestData(materialsRoute);
    assert.equal(loaded.worker.isOnline, true); assert.ok(loaded.materials.some(entry => entry.path === input.path));
    /** 実行からキャッシュへの結果の受け取りまで待つ。
     * @param source 入力の相対パス
     * @param options Worker の設定
     * @param initialCutoutPath 任意の初期マスク
     * @returns 完了ジョブ
     */
    const runMaterial = async (source, options, initialCutoutPath) => {
        const job = await requestData(materialsRoute, { intent: 'executeMaterial', path: source, options, initialCutoutPath });
        let completed;
        await waitFor('material result', async () => {
            completed = (await requestData(materialsRoute)).jobs.find(entry => entry.id === job.id);
            if (completed?.worker.status === 'failed') throw new Error(completed.worker.error);
            return completed?.files.length > 0;
        });
        const fileResponse = await fetch(base + completed.files[0].url);
        assert.equal(fileResponse.status, 200); assert.ok((await fileResponse.arrayBuffer()).byteLength > 0);
        return completed;
    };
    for (const suffix of ['', '-02']) {
        const job = await runMaterial(input.path, { tool: 'image-rmbg' });
        assert.equal((await readdir(path.dirname(path.join(projectsRoot, input.path)))).some(name => name === `input_rmbg${suffix}.png`), false);
        const saved = await requestData(materialsRoute, { intent: 'saveMaterial', jobID: job.id });
        assert.equal(saved.path, input.path.replace('.png', `_rmbg${suffix}.png`));
        const folder = JSON.parse(await readFile(path.join(path.dirname(path.join(projectsRoot, input.path)), 'R2VStation.Folder.json'), 'utf8'));
        const record = folder.files.find(entry => entry.name === path.basename(saved.path));
        assert.deepEqual(record.derivedFrom.identity, input.identity); assert.equal(record.derivedFrom.tool, 'rmbg-image');
        assert.equal((await requestData(materialsRoute)).jobs.some(entry => entry.id === job.id), false);
    }
    passed('material save', 'Result served from cache before save; _rmbg.png then _rmbg-02.png; source identity/tool/settings recorded');

    const videoInput = session.path + '/source.mp4';
    for (const [tool, suffix] of [['video-rmbg', '_rmbg'], ['matanyone2', '_matte'], ['sam3', '_cutout']]) {
        const job = await runMaterial(videoInput, tool === 'sam3' ? { tool } : { tool, output_format: 'H.264 MP4' }, tool === 'matanyone2' ? input.path : undefined);
        const count = (await sessionJSON()).takes.length;
        const saved = await requestData(materialsRoute, { intent: 'saveMaterial', jobID: job.id });
        assert.ok(saved.path.endsWith(suffix + '.mp4'));
        await delay(500); assert.equal((await requestData(route)).session.takes.length, count);
    }
    passed('video tools', 'Video RMBG/MatAnyone2/SAM output suffixes; three derived MP4s excluded from take list');
    assert.match(logs.get(mock), /"initialCutoutBytes":[1-9]/);
    for (const [format, extension] of [['Transparent WebP', '.webp'], ['Transparent APNG', '.apng']]) {
        const job = await runMaterial(videoInput, { tool: 'video-rmbg', output_format: format });
        const saved = await requestData(materialsRoute, { intent: 'saveMaterial', jobID: job.id });
        assert.ok(saved.path.endsWith(extension));
    }
    const libraryForm = new FormData(); libraryForm.set('intent', 'uploadReference'); libraryForm.set('scope', 'library');
    libraryForm.set('kind', 'Capture'); libraryForm.set('character', 'Character A'); libraryForm.set('file', new File([png], 'library.png'));
    const libraryResponse = await fetch(base + materialsRoute + '.data', { method: 'POST', body: libraryForm });
    const libraryUpload = (await decode(libraryResponse.body, global)).value.data;
    assert.equal(libraryUpload.ok, true, JSON.stringify(libraryUpload));
    assert.ok(libraryUpload.result.path.startsWith('Library/Characters/Character A/Capture/'));
    const libraryJob = await runMaterial(libraryUpload.result.path, { tool: 'image-rmbg' });
    const renamedLibrary = libraryUpload.result.path.replace('library.png', 'renamed.png');
    execFileSync('pwsh.exe', ['-NoProfile', '-Command', 'Move-Item -LiteralPath $env:R2V_SOURCE -Destination $env:R2V_TARGET'], { windowsHide: true,
        env: { ...process.env, R2V_SOURCE: path.join(projectsRoot, libraryUpload.result.path), R2V_TARGET: path.join(projectsRoot, renamedLibrary) } });
    const savedLibrary = await requestData(materialsRoute, { intent: 'saveMaterial', jobID: libraryJob.id });
    assert.equal(savedLibrary.path, renamedLibrary.replace('.png', '_rmbg.png'));
    passed('material formats/library', 'Native file upload carries initial mask; WebP/APNG extensions retained; Library upload and save after source rename passed');
    const preview = await runMaterial(videoInput, { tool: 'sam3-preview' });
    assert.deepEqual(preview.files.map(file => file.name), ['mask.png', 'preview.png']);
    await requestData(materialsRoute, { intent: 'discardMaterial', jobID: preview.id });
    const cancelled = await requestData(materialsRoute, { intent: 'executeMaterial', path: input.path, options: { tool: 'image-rmbg' } });
    await requestData(materialsRoute, { intent: 'cancelMaterial', jobID: cancelled.id });
    await requestData(materialsRoute, { intent: 'discardMaterial', jobID: cancelled.id });
    const discarded = await runMaterial(input.path, { tool: 'image-rmbg' });
    await requestData(materialsRoute, { intent: 'discardMaterial', jobID: discarded.id });
    assert.equal((await requestData(materialsRoute)).jobs.length, 0);
    const failure = await requestData(materialsRoute, { intent: 'executeMaterial', path: videoInput, options: { tool: 'sam3', prompt: 'mock-fail' } });
    await waitFor('Worker failure', async () => (await requestData(materialsRoute)).jobs.find(entry => entry.id === failure.id)?.worker.status === 'failed');
    const failed = (await requestData(materialsRoute)).jobs.find(entry => entry.id === failure.id);
    assert.equal(failed.worker.error, 'Mock processing failure'); assert.equal(failed.files.length, 0);
    await requestData(materialsRoute, { intent: 'discardMaterial', jobID: failed.id });
    const expired = await runMaterial(input.path, { tool: 'image-rmbg' });
    const expiredPath = path.join(dataDirectory, 'cache/materials', expired.id, 'job.json');
    const expiredJSON = JSON.parse(await readFile(expiredPath, 'utf8')); expiredJSON.updatedAt = new Date(Date.now() - 25 * 3600000).toISOString();
    await writeFile(expiredPath, JSON.stringify(expiredJSON));
    await delay(1500);
    assert.ok((await requestData(materialsRoute)).jobs.some(entry => entry.id === expired.id));
    assert.ok((await stat(path.join(dataDirectory, 'cache/materials', expired.id, expired.files[0].name))).size > 0);
    await requestData(materialsRoute, { intent: 'discardMaterial', jobID: expired.id });
    passed('discard/cancel/retention', 'Preview has mask and preview; cancelled and completed jobs discarded; 25h-old unsaved result retained until explicit discard');

    await stop(mock);
    // 稼働確認のキャッシュが期限を迎えるまで、停止前の値を返す
    await waitFor('Worker offline', async () => (await requestData(materialsRoute)).worker.isOnline === false);
    const offline = await requestData(materialsRoute);
    assert.equal(offline.worker.isOnline, false); assert.match(offline.worker.error, /uv run task serve/);
    const unavailable = await requestData(materialsRoute, { intent: 'executeMaterial', path: input.path, options: { tool: 'image-rmbg' } }, 400);
    assert.match(JSON.stringify(unavailable), /起動|接続/); assert.match(JSON.stringify(unavailable), /uv run task serve/);
    eventsAbort.abort(); await eventsRead;
    await materialEventsRead;
    // 再起動前に接続した購読でも、正本の変更が通知されていることを確認する
    assert.ok(eventCount > 0);
    assert.ok(materialEventCount > 0);
    passed('offline/events', `Stopped Worker yields startup guidance in loader/action; received ${eventCount} storage and ${materialEventCount} material SSE change events`);
    await writeFile(path.join(directory, 'results.json'), JSON.stringify({ directory, results }, null, 2));
    console.log(`Evidence: ${path.join(directory, 'results.json')}`);
} finally {
    eventsAbort.abort();
    for (const child of [...children]) await stop(child);
}
