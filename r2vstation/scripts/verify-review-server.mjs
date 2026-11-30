import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fileSystem from 'node:fs/promises';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'review-server' });
const tsImport = loader.import;

const { Operations } = await tsImport('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await tsImport('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await tsImport('../app/.server/generation.ts', import.meta.url);
const { ModelArkAdapter } = await tsImport('../app/.server/engines/providers/modelark/adapter.ts', import.meta.url);
const { configSchema } = await tsImport('../app/.server/config.ts', import.meta.url);
const { identify, serialize } = await tsImport('../app/.server/fs.ts', import.meta.url);
const { TileGenerator } = await tsImport('../app/.server/tiles/index.ts', import.meta.url);
const { serveThumbnail } = await tsImport('../app/.server/media.ts', import.meta.url);
const { locateReference } = await tsImport('../app/.server/engines/references.ts', import.meta.url);
const { expandPrompt } = await tsImport('../app/.server/engines/prompt.ts', import.meta.url);
const { WorkerClient } = await tsImport('../app/.server/worker.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-review-'));
const results = [];
const children = [];
const runners = [];
const originalTile = TileGenerator.generate;
const originalTimeout = AbortSignal.timeout;
const originalSetTimeout = global.setTimeout;
const originalBuffer = sharp.prototype.toBuffer;
const originalFetch = global.fetch;
const ports = [];
// 他の検証で使っているモックを保全し、空いているポートを選ぶ
for (let index = 0; index < 2; index++) {
    const probe = net.createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    ports.push(probe.address().port); await new Promise(resolve => probe.close(resolve));
}
const modelarkURL = `http://127.0.0.1:${ports[0]}`;
const workerURL = `http://127.0.0.1:${ports[1]}`;
const engine = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Original directions' }]] }] } };

/** ケースごとに作品とアプリの一時領域を分離する。
 * @param label ケース名
 * @returns 操作層と一時作品
 */
async function fixture(label) {
    const root = path.join(directory, label, 'projects');
    const data = path.join(directory, label, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, modelark: { apiKey: 'mock', baseUrl: modelarkURL + '/api/v3' }, worker: { url: workerURL }, budget: { monthlyLimitJpy: 200 } });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    const runner = new GenerationRunner(operations, data); runners.push(runner);
    const sessionPath = path.join(root, session.path);
    return { root, data, project, session, sessionPath, operations, sync, runner };
}

/** エラーを含め、各項目の観測結果を最後まで収集する。
 * @param check 項目名
 * @param operation 再現操作と期待値の確認
 */
async function check(check, operation) {
    const selected = process.argv.find(argument => argument.startsWith('--check='))?.slice(8);
    if (selected && !check.includes(selected)) return;
    try { await operation(); results.push({ check, passed: true }); }
    catch (error) { results.push({ check, passed: false, error: String(error) }); }
    finally { TileGenerator.generate = originalTile; AbortSignal.timeout = originalTimeout; global.setTimeout = originalSetTimeout; sharp.prototype.toBuffer = originalBuffer; global.fetch = originalFetch; }
    console.log(JSON.stringify(results.at(-1)));
}

/** 正本を読み出す。
 * @param target セッションのフォルダ
 * @returns 正本の内容
 */
async function sessionJSON(target) { return JSON.parse(await readFile(path.join(target, 'Session.json'), 'utf8')); }

/** 生成済みテイクを再現に必要な状態で記録する。
 * @param f 一時作品
 * @param status 生成の状態
 * @param prompt モックの動作指定
 * @returns 作品・セッションの ID とテイクの記録
 */
async function takeEntry(f, status = 'queued', prompt = '') {
    const id = randomUUID();
    await f.operations.changeSession(f.project.id, f.session.id, (session) => {
        session.versions.push({ version: 1, createdAt: new Date().toISOString(), composition });
        session.takes.push({ id, number: 1, version: 1, origin: 'generated', status, engine, sentPrompt: prompt, sentReferences: [],
            approval: { approvedAt: new Date().toISOString(), estimateJpy: 175, via: 'ui' }, cost: { estimatedJpy: 175, fxRate: 150, fxDate: '2026-01-01' },
            ratings: { video: null, audio: null }, memo: '', createdAt: new Date().toISOString() });
    });
    return (await f.operations.listGenerationTakes()).find(entry => entry.take.id === id);
}

try {
    // モックを順に起動し、サーバーの操作層を直接呼んで検証する
    for (const [script, ready, env] of [
        ['modelark-mock.mjs', 'ModelArk mock listening', { MODELARK_MOCK_DIR: path.join(directory, 'mock'), MODELARK_MOCK_DELAY_MS: '30', MODELARK_MOCK_PORT: String(ports[0]) }],
        ['worker-mock.mjs', 'Worker mock listening', { WORKER_MOCK_DELAY_MS: '30', WORKER_MOCK_PORT: String(ports[1]), WORKER_MOCK_FILE_CHUNK_MS: process.argv.includes('--slow-transfer') ? '1000' : '0' }],
    ]) {
        const child = fork(new URL(script, import.meta.url), [], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, ...env } });
        children.push(child);
        let logs = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
        for (let i = 0; !logs.includes(ready); i++) { if (i > 100 || child.exitCode !== null) throw new Error(logs); await delay(100); }
    }
    await check('2: downloaded video survives tile failure and background retry', async () => {
        const f = await fixture('tile-failure');
        const entry = await takeEntry(f);
        TileGenerator.generate = async () => { throw new Error('ffprobe unavailable'); };
        await f.runner.run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        assert.equal(take.status, 'completed'); assert.ok((await stat(path.join(f.sessionPath, take.file.name))).size > 0); assert.equal(take.tile, undefined);
        TileGenerator.generate = async (_source, destination) => copyFile(path.join(directory, 'mock/sample.mp4'), destination);
        await f.runner.manualTile({ ...entry, take });
        assert.ok((await sessionJSON(f.sessionPath)).takes[0].tile);
    });
    await check('3: renamed tile and occupied old path', async () => {
        const f = await fixture('tile-identity');
        const source = path.join(f.sessionPath, 'source.mp4'); await copyFile(path.join(directory, 'mock/sample.mp4'), source);
        await f.sync.scanProject(f.project.path);
        const tile = path.join(f.sessionPath, 'source_tile.jpg'); await writeFile(tile, 'original tile');
        await f.operations.changeSession(f.project.id, f.session.id, async session => { session.takes[0].tile = { name: path.basename(tile), identity: await identify(tile) }; });
        await rename(source, path.join(f.sessionPath, 'renamed.mp4')); await rename(tile, path.join(f.sessionPath, 'custom.jpg')); await writeFile(tile, 'unrelated');
        await f.sync.scanProject(f.project.path);
        assert.equal(await readFile(path.join(f.sessionPath, 'renamed_tile.jpg'), 'utf8'), 'original tile');
        assert.equal(await readFile(tile, 'utf8'), 'unrelated');
        // 同じパスのままタイルだけが置き換わった場合も取り違えない
        await rename(path.join(f.sessionPath, 'renamed_tile.jpg'), path.join(f.sessionPath, 'another.jpg'));
        await writeFile(path.join(f.sessionPath, 'renamed_tile.jpg'), 'other image');
        await assert.rejects(() => f.sync.scanProject(f.project.path), /同じ名前/);
    });
    await check('4: duplicate session IDs block writes then copy gets new ID', async () => {
        const f = await fixture('duplicate'); await f.sync.scanProject(f.project.path);
        const originalEntry = await takeEntry(f, 'completed');
        const source = path.join(f.sessionPath, 'source.mp4'); await copyFile(path.join(directory, 'mock/sample.mp4'), source);
        const originalRecord = await sessionJSON(f.sessionPath); originalRecord.takes[0].file = { name: 'source.mp4', identity: await identify(source) };
        await writeFile(path.join(f.sessionPath, 'Session.json'), JSON.stringify(originalRecord));
        // ソート順でコピーが先に並ぶ名前でも、元のフォルダとテイクを保持する
        const destination = path.join(path.dirname(f.sessionPath), '000Copy'); await cp(f.sessionPath, destination, { recursive: true });
        await assert.rejects(() => f.operations.saveDraft(f.project.id, f.session.id, { ...composition, references: [] }), /重複/);
        await f.sync.scanProject(f.project.path);
        const original = await sessionJSON(f.sessionPath); const copy = await sessionJSON(destination);
        assert.equal(original.id, f.session.id); assert.notEqual(copy.id, original.id); assert.ok(copy.identityRepair);
        assert.equal(original.takes.length, 1); assert.equal(original.takes[0].id, originalEntry.take.id);
        assert.equal(copy.takes.length, 1); assert.notEqual(copy.takes[0].id, original.takes[0].id); assert.equal(copy.takes[0].status, 'completed');
        assert.notEqual(copy.takes[0].file.identity.ino, original.takes[0].file.identity.ino);
        await f.operations.saveDraft(f.project.id, copy.id, { ...composition, prompt: { segments: [] } });
        assert.deepEqual((await sessionJSON(f.sessionPath)).draft, composition);
        const pending = await f.operations.createSession(f.project.id, 'Pending', composition);
        const pendingPath = path.join(f.root, pending.path); const pendingJSON = await sessionJSON(pendingPath);
        pendingJSON.takes = [{ ...original.takes[0], id: randomUUID(), status: 'queued', file: undefined, tile: undefined }];
        await writeFile(path.join(pendingPath, 'Session.json'), JSON.stringify(pendingJSON));
        await delay(20); const pendingCopy = path.join(path.dirname(pendingPath), '000PendingCopy'); await cp(pendingPath, pendingCopy, { recursive: true });
        // 再起動後の初回走査では、フォルダの作成日時を比較してコピーを識別する
        await new FileSync(f.root).scanProject(f.project.path);
        assert.equal((await sessionJSON(pendingPath)).id, pending.id);
        assert.equal((await sessionJSON(pendingPath)).takes[0].status, 'queued');
        const repaired = await sessionJSON(pendingCopy); assert.notEqual(repaired.id, pending.id);
        assert.equal(repaired.takes[0].status, 'reserved'); assert.equal(repaired.takes[0].approval, undefined);
    });
    await check('5: moved take keeps source version with destination numbering', async () => {
        const f = await fixture('move'); const entry = await takeEntry(f, 'completed');
        const source = path.join(f.sessionPath, 'source.mp4'); await copyFile(path.join(directory, 'mock/sample.mp4'), source);
        const originalRecord = await sessionJSON(f.sessionPath); originalRecord.takes[0].file = { name: 'source.mp4', identity: await identify(source) };
        await writeFile(path.join(f.sessionPath, 'Session.json'), JSON.stringify(originalRecord));
        const other = await f.operations.createSession(f.project.id, 'Session B', composition);
        await f.operations.recordVersion(f.project.id, other.id, { ...composition, prompt: { segments: [] } });
        const target = path.join(f.root, other.path); await rename(source, path.join(target, 'source.mp4')); await f.sync.scanProject(f.project.path);
        const session = await sessionJSON(target); const take = session.takes.find(t => t.id === entry.take.id);
        assert.equal(take.version, 2); assert.deepEqual(session.versions.find(v => v.version === take.version).composition, composition);
    });
    await check('7: poll 503 keeps tracking/budget, restart resumes same task', async () => {
        const f = await fixture('poll'); const entry = await takeEntry(f, 'queued', '[mock-poll-503]');
        await f.runner.run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        const take = (await sessionJSON(f.sessionPath)).takes[0]; assert.equal(take.status, 'generating');
        assert.equal((await f.operations.monthlyUsage()).committedJpy, 175);
        await f.runner.close(); const resumed = new GenerationRunner(f.operations, f.data); runners.push(resumed);
        await resumed.start(); clearTimeout(resumed.timer);
        await resumed.run({ ...entry, take }, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        assert.equal((await sessionJSON(f.sessionPath)).takes[0].status, 'completed');
    });
    await check('10: version snapshots survive block edits and deletion', async () => {
        const f = await fixture('blocks'); const block = await f.operations.createBlock('Example block', { paragraphs: [[{ type: 'text', text: 'Original directions' }]] });
        const input = { ...composition, prompt: { segments: [{ type: 'block', blockId: block.id }] } };
        await f.operations.recordVersion(f.project.id, f.session.id, input);
        await f.operations.recordVersion(f.project.id, f.session.id, input);
        assert.equal((await sessionJSON(f.sessionPath)).versions.length, 1);
        global.fetch = async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } });
        const first = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        const second = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        assert.equal(first.version, second.version); assert.equal(first.sentPrompt, 'Original directions');
        await f.operations.editBlock(block.id, 'Example block', { paragraphs: [[{ type: 'text', text: 'Changed directions' }]] });
        const version = (await sessionJSON(f.sessionPath)).versions[0];
        assert.equal(expandPrompt(version.composition, version.blocks), 'Original directions');
        assert.equal(version.blocks[0].id, block.id);
        await rename(path.join(f.root, 'Library/PromptBlocks/Example block.json'), path.join(directory, 'removed-block.json'));
        assert.equal((await f.operations.listBlocks()).length, 0);
        assert.equal(expandPrompt(version.composition, version.blocks), 'Original directions');
    });
    await check('11: unsaved material result retained at 25 hours', async () => {
        const f = await fixture('retention'); const file = path.join(f.root, f.project.path, '02_Reference/Other/input.png');
        await writeFile(file, 'fixture image');
        const job = await f.operations.materials.execute(f.project.id, path.relative(f.root, file).split(path.sep).join('/'), { tool: 'image-rmbg' });
        await delay(60); await f.operations.materials.refresh();
        const record = path.join(f.data, 'cache/materials', job.id, 'job.json');
        const data = JSON.parse(await readFile(record, 'utf8')); data.updatedAt = new Date(Date.now() - 25 * 3600000).toISOString(); await writeFile(record, JSON.stringify(data));
        await f.operations.materials.refresh();
        assert.equal((await f.operations.materials.list(f.project.id)).length, 1);
    });
    await check('CR: tile generation releases project lock', async () => {
        const f = await fixture('tile-lock'); const source = path.join(f.sessionPath, 'source.mp4'); await copyFile(path.join(directory, 'mock/sample.mp4'), source); await f.sync.scanProject(f.project.path);
        let entered; let release; const started = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
        TileGenerator.generate = async (_source, destination) => { entered(); await gate; await writeFile(destination, 'tile'); };
        const job = f.runner.manualTile((await f.operations.listGenerationTakes())[0]); await started;
        let unlocked = false; const access = serialize(path.join(f.root, f.project.path), async () => { unlocked = true; }); await delay(100);
        const wasUnlocked = unlocked; release(); await job; await access; assert.equal(wasUnlocked, true);
    });
    await check('CR: thumbnail generation releases project lock', async () => {
        const f = await fixture('thumbnail-lock'); const file = path.join(f.sessionPath, 'source.mp4'); await copyFile(path.join(directory, 'mock/sample.mp4'), file);
        let entered; let release; const started = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
        sharp.prototype.toBuffer = async function (...args) { entered(); await gate; return originalBuffer.apply(this, args); };
        let unlocked = false;
        const job = serveThumbnail(f.root, path.join(f.data, 'thumbnails'), path.relative(f.root, file), f.operations.media);
        await started; const access = serialize(path.join(f.root, f.project.path), async () => { unlocked = true; });
        await delay(100); const wasUnlocked = unlocked; release(); await job; await access; assert.equal(wasUnlocked, true);
    });
    await check('CR: accepted submission with lost response stays uncertain and budgeted', async () => {
        const f = await fixture('submit-drop'); const entry = await takeEntry(f, 'queued', '[mock-submit-drop]');
        await f.runner.run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        const take = (await sessionJSON(f.sessionPath)).takes[0]; assert.equal(take.status, 'submitting'); assert.equal(take.job.error.step, 'submit-unknown');
        assert.equal((await f.operations.monthlyUsage()).committedJpy, 175);
        await f.runner.dispatch(); await delay(100); assert.equal(f.runner.running.size, 0);
        await f.runner.close(); const restarted = new GenerationRunner(f.operations, f.data); runners.push(restarted);
        await restarted.start(); clearTimeout(restarted.timer); await restarted.dispatch(); await delay(100);
        const events = (await readFile(path.join(directory, 'mock/events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        assert.equal(events.filter(event => event.type === 'created' && event.request.content.some(content => content.text?.includes('[mock-submit-drop]'))).length, 1);
        assert.equal((await f.operations.monthlyUsage()).committedJpy, 175);
    });
    await check('CR: stalled generation download times out', async () => {
        AbortSignal.timeout = milliseconds => originalTimeout(milliseconds === 30000 ? 100 : milliseconds);
        global.setTimeout = (callback, milliseconds, ...args) => originalSetTimeout(callback, milliseconds === 30000 ? 100 : milliseconds, ...args);
        const controller = new AbortController(); const watchdog = setTimeout(() => controller.abort(new Error('watchdog')), 500);
        const start = Date.now();
        try { await assert.rejects(() => new ModelArkAdapter({ config: {}, dataDirectory: directory }).download(modelarkURL + '/stalled.mp4', path.join(directory, 'stalled.mp4'), controller.signal)); assert.ok(Date.now() - start < 350); }
        finally { clearTimeout(watchdog); }
        const f = await fixture('download-stall'); const entry = await takeEntry(f, 'queued', '[mock-download-stall]');
        const adapter = new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory });
        // 生成完了後に結果の受信を停止させ、テイクにダウンロードの失敗が記録されることを確認する
        const submitted = await adapter.submit(entry.take, [], undefined, new AbortController().signal); await delay(60);
        await f.operations.changeSession(f.project.id, f.session.id, session => { session.takes[0].status = 'generating'; session.takes[0].job = submitted; });
        await f.runner.run((await f.operations.listGenerationTakes())[0], adapter);
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        assert.equal(take.status, 'generating'); assert.equal(take.job.error.step, 'download'); assert.ok(take.cost.actualJpy > 0);
        assert.equal(f.runner.downloadFailures.get(take.id), 1);
        f.runner.downloadFailures.set(take.id, 9);
        await f.runner.run((await f.operations.listGenerationTakes())[0], adapter);
        const exhausted = (await sessionJSON(f.sessionPath)).takes[0];
        assert.equal(exhausted.status, 'failed'); assert.equal(exhausted.job.error.step, 'download'); assert.equal(exhausted.cost.actualJpy, take.cost.actualJpy);
    });
    await check('CR: missing reference search excludes other projects and other sizes', async () => {
        const f = await fixture('reference-search'); const file = path.join(f.root, f.project.path, '02_Reference/Other/source.png'); await writeFile(file, 'reference');
        const reference = { refId: randomUUID(), kind: 'image', path: path.relative(f.root, file).split(path.sep).join('/'), identity: await identify(file) };
        await rename(file, file + '.moved');
        await mkdir(path.join(f.root, 'Unrelated')); await writeFile(path.join(f.root, 'Unrelated/noise.bin'), Buffer.alloc(1024));
        const located = await locateReference(f.root, reference); assert.ok(located.filePath.endsWith('.moved'));
        // 複数の参照検索で、候補の一覧と計算済みの身元を共有する
        const context = { paths: new Map() }; await locateReference(f.root, reference, context); assert.ok(context.paths.size > 0);
        const indexed = await context.paths.get(f.root);
        assert.equal(indexed.filter(candidate => candidate.identity).length, 1);
        assert.equal(indexed.find(candidate => candidate.filePath.endsWith('noise.bin')).identity, undefined);
        const promise = context.paths.get(f.root); await locateReference(f.root, reference, context); assert.equal(context.paths.get(f.root), promise);
    });
    await check('CR: missing reference fingerprints only plausible files', async () => {
        const f = await fixture('reference-missing'); const source = path.join(f.root, f.project.path, '02_Reference/Other/source.png');
        await writeFile(source, 'reference');
        const reference = { refId: randomUUID(), kind: 'image', path: path.relative(f.root, source).split(path.sep).join('/'), identity: await identify(source) };
        await rename(source, path.join(directory, 'missing-reference.png'));
        await mkdir(path.join(f.root, 'Unrelated')); await writeFile(path.join(f.root, 'Unrelated/noise.bin'), Buffer.alloc(1024));
        const opened = []; const originalOpen = fileSystem.open;
        fileSystem.open = (...args) => { opened.push(String(args[0])); return originalOpen(...args); }; syncBuiltinESMExports();
        try { await assert.rejects(() => locateReference(f.root, reference), /見つからない/); }
        finally { fileSystem.open = originalOpen; syncBuiltinESMExports(); }
        console.log(JSON.stringify({ referenceFingerprintReads: opened.length })); assert.equal(opened.length, 0);
    });
    await check('CR: two unnamed sessions within one minute', async () => {
        const f = await fixture('session-name'); const first = await f.operations.createSession(f.project.id); const second = await f.operations.createSession(f.project.id);
        assert.notEqual(first.path, second.path); assert.ok(second.path.endsWith('-02'));
    });
    await check('CR: corrupt material record does not stop dispatch', async () => {
        const f = await fixture('corrupt-job'); const entry = await takeEntry(f);
        const record = path.join(f.data, 'cache/materials', randomUUID(), 'job.json'); await mkdir(path.dirname(record), { recursive: true }); await writeFile(record, '{bad');
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
        assert.equal((await sessionJSON(f.sessionPath)).takes.find(t => t.id === entry.take.id).status, 'completed');
    });
    await check('CR: Worker upload/download allowed beyond total 30-second deadline', async () => {
        // 通常は短い期限で確認し、--slow-transfer では実時間で30秒を超える転送を確認する
        AbortSignal.timeout = milliseconds => originalTimeout(milliseconds === 30000 ? 20 : milliseconds);
        const client = new WorkerClient(workerURL);
        const input = path.join(directory, 'upload.bin'); await writeFile(input, Buffer.alloc(2 * 1024 * 1024));
        const isSlow = process.argv.includes('--slow-transfer');
        if (isSlow) {
            AbortSignal.timeout = originalTimeout;
            // 同じ Worker API へ、帯域の狭い経路と同じペースで multipart を送る
            global.fetch = (url, init) => {
                if (init?.method !== 'POST' && !(url instanceof Request && url.method === 'POST')) return originalFetch(url, init);
                const outgoing = new Request(url, init); const reader = outgoing.body.getReader();
                const body = new ReadableStream({ async pull(controller) { const part = await reader.read(); if (part.done) controller.close(); else { await delay(1000); controller.enqueue(part.value); } } });
                return originalFetch(outgoing, { ...init, body, duplex: 'half' });
            };
        }
        const started = Date.now();
        const job = await client.create(input, { tool: 'image-rmbg' }, new AbortController().signal);
        const uploaded = Date.now() - started; if (isSlow) { assert.ok(uploaded > 30000); console.log(JSON.stringify({ transfer: 'upload', elapsedMs: uploaded })); }
        await delay(60);
        const downloadStarted = Date.now();
        await client.download(job.id, 'result.png', path.join(directory, 'worker-result.png'), new AbortController().signal);
        if (isSlow) { const elapsedMs = Date.now() - downloadStarted; assert.ok(elapsedMs > 30000); console.log(JSON.stringify({ transfer: 'download', elapsedMs })); }
    });
    await check('CR: stalled Worker result times out separately from continuous transfer', async () => {
        const client = new WorkerClient(workerURL);
        const job = await client.create(path.join(directory, 'mock/sample.mp4'), { tool: 'sam3', prompt: 'mock-stall', output_format: 'H.264 MP4' }, new AbortController().signal); await delay(60);
        global.setTimeout = (callback, milliseconds, ...args) => originalSetTimeout(callback, milliseconds === 30000 ? 100 : milliseconds, ...args);
        await assert.rejects(() => client.download(job.id, 'result.mp4', path.join(directory, 'worker-stalled.mp4'), new AbortController().signal), /30秒/);
    });
} finally {
    TileGenerator.generate = originalTile; AbortSignal.timeout = originalTimeout; global.fetch = originalFetch;
    for (const runner of runners) await runner.close();
    for (const child of children) {
        if (child.exitCode !== null) continue;
        const closed = new Promise(resolve => child.once('exit', resolve)); child.kill(); await closed;
    }
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`Evidence: ${directory}`);
}
if (results.some(result => !result.passed) && !process.argv.includes('--baseline')) process.exitCode = 1;
