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
import { chromium } from 'patchright';
import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';

// エラーのクラスも同じモジュールの実体を使い、instanceof の判定を本番の読み込み方に揃える
const loader = register({ namespace: 'fal-verification' });
const tsImport = loader.import;

const execute = promisify(execFile);
const appRoot = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.PORT ?? 10600);
const base = `http://127.0.0.1:${port}`;
const mockPort = Number(process.env.FAL_MOCK_PORT ?? 10604);
const mockBase = `http://127.0.0.1:${mockPort}`;
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-fal-verify-'));
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const mockDirectory = path.join(directory, 'mock');
const shutdownPath = path.join(directory, 'shutdown.mjs');
const children = new Set();
const logs = new Map();
const results = [];
let server;
let browser;

/** 別セッションのプロセスを保全し、検証用のポートが空いていることを確認する。
 * @param port 使用するポート
 */
async function requireFreePort(port) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen({ port, host: '0.0.0.0', exclusive: true }, resolve); });
    await new Promise((resolve) => probe.close(resolve));
}

/** 自分のプロセスを非表示で起動する。
 * @param name ログの名前
 * @param script 起動するスクリプト
 * @param env 検証の環境変数
 * @returns 起動した子プロセス
 */
function launch(name, script, env) {
    const child = fork(script, [], { cwd: appRoot, execArgv: ['--conditions', 'development', '--import', pathToFileURL(shutdownPath).href], env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.add(child); logs.set(child, '');
    const output = createWriteStream(path.join(directory, name + '.log'));
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { logs.set(child, logs.get(child) + chunk.toString()); output.write(chunk); });
    child.once('exit', () => { children.delete(child); output.end(); });
    return child;
}

/** 自分の子プロセスへ終了を通知し、終了まで待つ。
 * @param child 起動した子プロセス
 */
async function stop(child) {
    if (!child || child.exitCode !== null) return;
    const finished = new Promise((resolve) => child.once('exit', resolve));
    child.send('stop');
    const timeout = setTimeout(() => child.kill(), 20000);
    await finished; clearTimeout(timeout);
}

/** 実際の開発サーバーの loader/action を呼ぶ。
 * @param route 画面のパス
 * @param body action の入力
 * @param expectedStatus 期待する HTTP ステータス
 * @returns 展開した応答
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

/** 実物の状態が変わるまで待つ。
 * @param label 確認対象
 * @param predicate 観測する処理
 * @param timeout 制限時間
 */
async function waitFor(label, predicate, timeout = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        if (await predicate()) return;
        await delay(200);
    }
    throw new Error(`Timed out: ${label}; server log: ${logs.get(server)?.slice(-4000)}`);
}

/** 正本と出力を読み、失敗を検出する。
 * @param sessionPath セッションのパス
 * @param takeID 対象のテイク
 * @param status 待つ状態
 * @returns 正本のテイク
 */
async function waitTake(sessionPath, takeID, status = 'completed') {
    let take;
    await waitFor(`take ${status}`, async () => {
        take = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item) => item.id === takeID);
        if (take?.status === 'failed' && status !== 'failed') throw new Error(JSON.stringify(take.job));
        return take?.status === status && (status !== 'completed' || take.tile !== undefined);
    });
    return take;
}

/** 設定を選び、自動保存が終わってから次の操作へ進む。
 * @param page 操作する画面
 * @param label 設定の種類
 * @param value 選ぶ表示名
 */
async function chooseSetting(page, label, value) {
    const button = page.getByRole('button', { name: new RegExp(`^${label}:`) });
    const isSelected = await button.getAttribute('aria-label') === `${label}: ${value}`;
    await button.click();
    if (isSelected) {
        assert.equal(await page.getByRole('menuitemradio', { name: value, exact: true }).count(), 1);
        await page.keyboard.press('Escape');
    } else {
        // 保存の要求を観測し、前の保存と重ねて次の設定を変えない
        const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.request().postData()?.includes('"intent":"saveDraft"'));
        await page.getByRole('menuitemradio', { name: value, exact: true }).click();
        await (await saved).finished();
        await page.waitForLoadState('networkidle');
    }
    await page.getByRole('menu').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: `${label}: ${value}`, exact: true }).waitFor({ state: 'visible' });
}

try {
    await requireFreePort(port); await requireFreePort(mockPort);
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true }); await mkdir(projectsRoot); await mkdir(mockDirectory);
    // 検証の子プロセスはループバック以外へ送れない。実キーと実作品の設定も読み込まない
    await writeFile(shutdownPath, `import { Server } from 'node:net';
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) { if (args[0] === 24678) args[0] = 0; return listen.apply(this, args); };
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.protocol !== 'data:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('External network blocked during fal verification: ' + url.origin);
    return originalFetch(input, init);
};
process.on('message', (message) => { if (message === 'stop') process.emit('SIGTERM'); });
`);
    const config = { projectsRoot, modelark: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:10607/api/v3' }, fal: { apiKey: 'mock-only', baseUrl: mockBase }, budget: { monthlyLimitJpy: 1000, defaultUsdJpy: 150 } };
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify(config));
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: dayjs().format('YYYY-MM-DD'), checkedOn: dayjs().format('YYYY-MM-DD') }));
    const mock = launch('mock', path.join(appRoot, 'scripts/fal-mock.mjs'), { FAL_MOCK_DIR: mockDirectory, FAL_MOCK_PORT: String(mockPort) });
    await waitFor('mock ready', async () => { if (mock.exitCode !== null) throw new Error(logs.get(mock)); return logs.get(mock).includes('Fal mock listening'); });
    server = launch('server', path.join(appRoot, 'server.js'), { NODE_ENV: 'development', R2VSTATION_DATA_DIR: dataDirectory });
    await waitFor('server ready', async () => {
        if (server.exitCode !== null) throw new Error(logs.get(server));
        if (!logs.get(server).includes('Server is running')) return false;
        try { await requestData('/'); return true; } catch { return false; }
    });
    const project = await requestData('/', { intent: 'createProject', name: 'Sample Project' });
    const session = await requestData(`/projects/${project.id}`, { intent: 'createSession', name: 'Fal Generation' });
    const sessionPath = path.join(projectsRoot, session.path);
    const route = `/projects/${project.id}/sessions/${session.id}`;
    const referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
    const imagePath = path.join(referenceDirectory, 'reference.png');
    const videoPath = path.join(referenceDirectory, 'reference.mp4');
    const audioPath = path.join(referenceDirectory, 'reference.wav');
    await sharp({ create: { width: 960, height: 540, channels: 3, background: '#356ca1' } }).png().toFile(imagePath);
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', videoPath], { windowsHide: true });
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-threads', '1', audioPath], { windowsHide: true });
    const { identify } = await tsImport('../app/.server/fs.ts', import.meta.url);
    const references = [];
    for (const [kind, file] of [['image', imagePath], ['video', videoPath], ['audio', audioPath]]) references.push({ kind, refId: randomUUID(), path: path.relative(projectsRoot, file).split(path.sep).join('/'), identity: await identify(file) });
    const models = ['minimax/h3/reference-to-video', 'minimax/h3-max/reference-to-video', 'minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video'];
    const abilities = (await requestData(route)).generation.capabilities.filter((entry) => entry.engineId === 'fal');
    assert.deepEqual(abilities.map((entry) => entry.model), models);
    for (const ability of abilities) {
        assert.equal(ability.engineLabel, 'fal.ai'); assert.ok(ability.modelLabel.startsWith('H3'));
        assert.equal(ability.isAudioAlwaysOn, true); assert.equal(ability.isBillable, true);
    }
    let firstComposition;
    let lastComposition;
    const compositions = [];
    for (const model of models) {
        const inputReferences = model.endsWith('/reference-to-video') ? references : model.endsWith('/image-to-video') ? references.slice(0, 1) : [];
        const composition = {
            engine: { engineId: 'fal', model, resolution: '768p', ratio: model.endsWith('/image-to-video') ? 'Auto' : '16:9', duration: 5, generateAudio: true, draft: false },
            references: inputReferences,
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A quiet landscape. ' }, ...inputReferences.flatMap((reference) => [{ type: 'ref', refId: reference.refId }, { type: 'text', text: ' ' }])]] }] },
        };
        firstComposition ??= composition; lastComposition = composition;
        compositions.push(composition);
        const quote = await requestData(route, { intent: 'estimateGeneration', composition });
        assert.ok(quote.cost.estimatedJpy > 0); assert.equal(quote.cost.fxRate, 150);
        await requestData(route, { intent: 'generate', composition }, 400);
        const generated = await requestData(route, { intent: 'generate', composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        const completed = await waitTake(sessionPath, generated.id);
        assert.ok(completed.approval); assert.ok(completed.job.engineJobId.startsWith(model.split('/').slice(0, 2).join('/') + '/requests/'));
        const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', path.join(sessionPath, completed.file.name)], { windowsHide: true });
        const tile = await sharp(path.join(sessionPath, completed.tile.name)).metadata();
        assert.ok(Number(JSON.parse(stdout).format.duration) > 0); assert.ok(tile.width > 0 && tile.height > 0);
        const events = (await readFile(path.join(mockDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        const accepted = events.filter((event) => event.type === 'created' && event.model === model);
        assert.equal(accepted.length, 1);
        const fetched = events.filter((event) => event.type === 'reference-fetched' && event.taskID === accepted[0].taskID);
        assert.deepEqual(fetched.map((event) => event.kind), inputReferences.map((reference) => reference.kind));
        assert.ok(fetched.every((event) => event.delivery === 'data-uri' && event.bytes > 0));
        assert.equal(accepted[0].request.resolution, '768P');
        if (model.endsWith('/image-to-video')) assert.equal(accepted[0].request.aspect_ratio, undefined);
        results.push({ model, estimateJpy: quote.cost.estimatedJpy, usd: quote.cost.usd, references: fetched.map((event) => event.kind), mp4: completed.file.name, tile: completed.tile.name, tileBytes: (await stat(path.join(sessionPath, completed.tile.name))).size });
        console.log(JSON.stringify(results.at(-1)));
    }
    // 予約は承認されるまで投入せず、完了分の見積もりも月の予算へ残す
    const reserved = await requestData(route, { intent: 'reserveGeneration', composition: lastComposition });
    assert.equal(reserved.status, 'reserved'); assert.equal(reserved.approval, undefined);
    await delay(1500);
    assert.equal((await fetch(mockBase + '/health').then((response) => response.json())).tasks, 5);
    const usage = (await requestData('/approvals')).monthlyUsage;
    assert.equal(usage.committedJpy, results.reduce((sum, result) => sum + result.estimateJpy, 0));
    assert.equal(usage.actualJpy, 0);
    await requestData(route, { intent: 'approveReservation', takeID: reserved.id, approvedEstimateJpy: reserved.cost.estimatedJpy });
    await waitTake(sessionPath, reserved.id);
    // 入力の種類・件数・合計数・尺を、画面と同じ action の経路で拒否する
    const duplicateReferences = (kinds) => kinds.flatMap(([kind, count]) => Array.from({ length: count }, () => ({ ...references.find((reference) => reference.kind === kind), refId: randomUUID() })));
    const invalid = [
        { ...lastComposition, references: [] },
        { ...lastComposition, references: [references[1]] },
        { ...lastComposition, references: duplicateReferences([['image', 2]]) },
        { ...lastComposition, engine: { ...lastComposition.engine, model: models[2], ratio: '16:9' }, references: [references[0]] },
        { ...firstComposition, references: duplicateReferences([['image', 10]]) },
        { ...firstComposition, references: duplicateReferences([['image', 9], ['video', 2], ['audio', 2]]) },
        { ...firstComposition, engine: { ...firstComposition.engine, duration: 16 } },
        { ...lastComposition, engine: { ...lastComposition.engine, ratio: '16:9' } },
        { ...lastComposition, engine: { ...lastComposition.engine, generateAudio: false } },
        { ...firstComposition, engine: { ...firstComposition.engine, duration: 4 } },
        { ...firstComposition, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A'.repeat(50001) }]] }] } },
    ];
    for (const composition of invalid) await requestData(route, { intent: 'estimateGeneration', composition }, 400);
    results.push({ check: 'approval-and-limits', invalidInputs: invalid.length, reservationSubmittedOnlyAfterApproval: true, completedEstimateRetained: usage.committedJpy });
    console.log(JSON.stringify(results.at(-1)));

    // 受付不明は再投入せず、状態確認の429/5xxは同じタスクで再試行できる
    const { FalAdapter } = await tsImport('../app/.server/engines/fal.ts', import.meta.url);
    const { TransientPollError } = await tsImport('../app/.server/engines/adapter.ts', import.meta.url);
    const { SubmissionUnknownError } = await tsImport('../app/.server/engines/modelark.ts', import.meta.url);
    const { selectNextTakes } = await tsImport('../app/.server/engines/capabilities.ts', import.meta.url);
    const adapter = new FalAdapter(config.fal);
    const signal = new AbortController().signal;
    const transportTake = { engine: compositions[2].engine, sentPrompt: '[mock-poll-retry]' };
    const submitted = await adapter.submit(transportTake, [], undefined, signal);
    for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(() => adapter.poll(submitted.engineJobId, signal), TransientPollError);
    await waitFor('transport result', async () => (await adapter.poll(submitted.engineJobId, signal)).status === 'succeeded');
    await assert.rejects(() => adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-drop]' }, [], undefined, signal), SubmissionUnknownError);
    const failed = await adapter.submit({ ...transportTake, sentPrompt: '[mock-fail]' }, [], undefined, signal);
    await waitFor('failed result', async () => {
        const result = await adapter.poll(failed.engineJobId, signal);
        if (result.status !== 'failed') return false;
        assert.match(result.error, /Revise the prompt/); return true;
    });
    const queued = compositions.map((composition) => ({ engine: composition.engine }));
    assert.deepEqual(selectNextTakes(queued, queued), queued);
    results.push({ check: 'transport-and-scheduling', transientFailures: 2, sameJobResumed: true, submissionUnknownPreserved: true, failureReasonRetained: true, noConcurrencyLimit: true });

    // 既存の画面をそのまま開き、fal が選択肢に現れるかと見た目を記録する
    await requestData(route, { intent: 'saveDraft', draft: firstComposition });
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1680, height: 750 } });
    await page.goto(base + route, { waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(directory, 'generation-desktop.png'), fullPage: true });
    await writeFile(path.join(directory, 'generation-desktop.txt'), await page.locator('body').ariaSnapshot());
    const engineButton = page.getByRole('button', { name: /^エンジン:/ });
    await engineButton.click();
    await page.screenshot({ path: path.join(directory, 'engine-options.png'), fullPage: true });
    const snapshot = await page.locator('body').ariaSnapshot();
    await writeFile(path.join(directory, 'engine-options.txt'), snapshot);
    assert.equal(await page.getByRole('menu').getByText('fal.ai', { exact: true }).count(), 1);
    results.push({ check: 'ui', falSelectable: true, screenshot: path.join(directory, 'engine-options.png') });
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'hidden' });
    // 5モデルの選択を実際のドロップダウンで行い、能力の選択肢と見積もりを確認する
    for (const [index, composition] of compositions.entries()) {
        await requestData(route, { intent: 'saveDraft', draft: { ...composition, engine: firstComposition.engine } });
        await page.goto(base + route, { waitUntil: 'networkidle' });
        const family = index === 0 ? 'H3' : index < 3 ? 'H3 Max' : 'H3 Max Turbo';
        const mode = index < 2 ? 'R2V' : index < 4 ? 'T2V' : 'I2V';
        await chooseSetting(page, 'モデル', family);
        await chooseSetting(page, '作り方', mode);
        await waitFor('UI model saved', async () => JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).draft.engine.model === models[index]);
        await page.getByRole('button', { name: /^解像度:/ }).click();
        await page.getByRole('menu').waitFor({ state: 'visible' });
        for (const resolution of abilities[index].resolutions) assert.equal(await page.getByRole('menu').getByText(resolution, { exact: true }).count(), 1);
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: /^縦横比:/ }).click();
        await page.getByRole('menu').waitFor({ state: 'visible' });
        for (const ratio of abilities[index].ratios) assert.equal(await page.getByRole('menu').getByText(ratio, { exact: true }).count(), 1);
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: /^尺:/ }).click();
        await page.getByRole('menu').waitFor({ state: 'visible' });
        assert.equal(await page.getByRole('menu').getByText(`${abilities[index].durations.min} 秒`, { exact: true }).count(), 1);
        assert.equal(await page.getByRole('menu').getByText('15 秒', { exact: true }).count(), 1);
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        await page.getByText(`約 ¥${results[index].estimateJpy}`, { exact: true }).waitFor({ state: 'visible' });
        const ui = await page.locator('body').ariaSnapshot();
        assert.match(ui, /約 ¥\d+/);
        assert.doesNotMatch(ui, /編集内容を保存できませんでした/);
        await page.screenshot({ path: path.join(directory, `model-${index + 1}.png`), fullPage: true });
        results.push({ check: 'model-ui', model: models[index], family, mode, estimateVisible: true, optionsMatchCapabilities: true });
        console.log(JSON.stringify(results.at(-1)));
    }
    // 予約時の料金が古い場合でも、承認画面で更新後の金額を確認して再承認できる
    const requoted = await requestData(route, { intent: 'reserveGeneration', composition: lastComposition });
    const sessionFile = path.join(sessionPath, 'Session.json');
    const staleSession = JSON.parse(await readFile(sessionFile, 'utf8'));
    const oldEstimateJpy = requoted.cost.estimatedJpy - 1;
    staleSession.takes.find((take) => take.id === requoted.id).cost.estimatedJpy = oldEstimateJpy;
    await writeFile(sessionFile, JSON.stringify(staleSession));
    await page.goto(base + '/approvals', { waitUntil: 'networkidle' });
    const rejectedApproval = page.waitForResponse((response) => response.request().postData()?.includes(requoted.id) && response.request().postData()?.includes('approveReservation'));
    await page.getByRole('button', { name: `約 ¥${oldEstimateJpy} で投入`, exact: true }).click();
    await page.getByRole('button', { name: `もう一度押して ¥${oldEstimateJpy} で投入`, exact: true }).click();
    assert.equal((await rejectedApproval).status(), 400);
    await page.getByText(`見積もりが約${requoted.cost.estimatedJpy}円に変わりました。更新した金額を確認して、もう一度承認してください。`, { exact: true }).waitFor();
    const newApproval = page.getByRole('button', { name: `約 ¥${requoted.cost.estimatedJpy} で投入`, exact: true });
    await newApproval.waitFor();
    await page.screenshot({ path: path.join(directory, 'approval-requote.png'), fullPage: true });
    await newApproval.click();
    await page.getByRole('button', { name: `もう一度押して ¥${requoted.cost.estimatedJpy} で投入`, exact: true }).click();
    const approved = await waitTake(sessionPath, requoted.id);
    assert.equal(approved.approval.estimateJpy, requoted.cost.estimatedJpy);
    results.push({ check: 'reservation-requote-ui', oldEstimateJpy, updatedEstimateJpy: requoted.cost.estimatedJpy, staleApprovalRejected: true, updatedButtonVisible: true, reapprovedAndCompleted: true });
    console.log(JSON.stringify(results.at(-1)));
    await page.goto(base + route, { waitUntil: 'networkidle' });
    for (const [width, height] of [[1200, 750], [390, 844], [360, 844]]) {
        await page.setViewportSize({ width, height });
        await page.screenshot({ path: path.join(directory, `generation-${width}.png`), fullPage: true });
    }
    await browser.close(); browser = undefined;
    console.log(JSON.stringify(results.at(-1)));
    await stop(server);
    config.budget.monthlyLimitJpy = 1;
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify(config));
    server = launch('server-budget', path.join(appRoot, 'server.js'), { NODE_ENV: 'development', R2VSTATION_DATA_DIR: dataDirectory });
    await waitFor('budget server ready', async () => logs.get(server).includes('Server is running'));
    const quote = await requestData(route, { intent: 'estimateGeneration', composition: lastComposition });
    const refused = await requestData(route, { intent: 'generate', composition: lastComposition, approvedEstimateJpy: quote.cost.estimatedJpy }, 400);
    assert.match(JSON.stringify(refused), /上限/);
    results.push({ check: 'monthly-budget', limitJpy: 1, refused: true });
    await writeFile(path.join(directory, 'results.json'), JSON.stringify({ directory, projectsRoot, results }, null, 2));
    console.log(`Evidence: ${path.join(directory, 'results.json')}`);
} catch (error) {
    const page = browser?.contexts()[0]?.pages()[0];
    if (page) {
        await page.screenshot({ path: path.join(directory, 'failure.png'), fullPage: true });
        await writeFile(path.join(directory, 'failure.txt'), await page.locator('body').ariaSnapshot());
    }
    console.error(`Failure evidence: ${directory}`);
    throw error;
} finally {
    await browser?.close();
    for (const child of [...children]) await stop(child);
}
