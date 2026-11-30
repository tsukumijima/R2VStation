import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'review2-server' });
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { ModelArkAdapter } = await loader.import('../app/.server/engines/providers/modelark/adapter.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { identify } = await loader.import('../app/.server/fs.ts', import.meta.url);
const { TileGenerator } = await loader.import('../app/.server/tiles/index.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-review2-'));
const results = [];
const runners = [];
const originalFetch = global.fetch;
const originalTile = TileGenerator.generate;
const originalNow = Date.now;
const engine = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Original directions' }]] }] } };

/** 一時作品に操作層と常駐処理を組み立てる。
 * @param label ケース名
 * @returns 検証対象
 */
async function fixture(label) {
    const root = path.join(directory, label, 'projects');
    const data = path.join(directory, label, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, modelark: { apiKey: 'mock', baseUrl: 'http://mock.invalid/api/v3' }, budget: { monthlyLimitJpy: 200 } });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    const runner = new GenerationRunner(operations, data); runners.push(runner);
    return { root, data, project, session, sessionPath: path.join(root, session.path), operations, sync, runner };
}

/** セッションの正本を読む。
 * @param target セッションのフォルダ
 * @returns 記録
 */
async function sessionJSON(target) { return JSON.parse(await readFile(path.join(target, 'Session.json'), 'utf8')); }

/** 受付済みの生成テイクを作る。
 * @param f 一時作品
 * @param status 状態
 * @returns 処理対象
 */
async function takeEntry(f, status = 'generating') {
    const id = randomUUID();
    await f.operations.changeSession(f.project.id, f.session.id, session => {
        session.versions.push({ version: 1, createdAt: new Date().toISOString(), composition });
        session.takes.push({ id, number: 1, version: 1, origin: 'generated', status, engine, sentPrompt: 'Original directions', sentReferences: [],
            job: { engineJobId: 'mock-task', submittedAt: new Date().toISOString() },
            cost: { estimatedJpy: 175, fxRate: 150, fxDate: '2026-01-01' },
            ratings: { video: 3, audio: 2 }, memo: 'Keep this take', createdAt: new Date().toISOString() });
    });
    return (await f.operations.listGenerationTakes()).find(entry => entry.take.id === id);
}

/** 各ケースの結果を最後まで収集する。
 * @param name ケース名
 * @param operation 再現と確認
 */
async function check(name, operation) {
    try { await operation(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, error: String(error) }); }
    finally { global.fetch = originalFetch; TileGenerator.generate = originalTile; Date.now = originalNow; }
    console.log(JSON.stringify(results.at(-1)));
}

/** 検証用の一時ファイルを削除して、一時ディレクトリを片付ける。
 * @param target 一時ディレクトリ
 */
async function cleanup(target) {
    for (const entry of await readdir(target, { withFileTypes: true })) {
        const child = path.join(target, entry.name);
        if (entry.isDirectory()) await cleanup(child);
        else await unlink(child);
    }
    await rmdir(target);
}

try {
    for (const order of ['json-first', 'video-first']) await check(`copy: ${order}, scan between files and restart`, async () => {
        const f = await fixture(order); await takeEntry(f, 'completed');
        const video = path.join(f.sessionPath, 'source.mp4'); await writeFile(video, 'sample video');
        const tile = path.join(f.sessionPath, 'source_tile.jpg'); await writeFile(tile, 'sample tile');
        const record = await sessionJSON(f.sessionPath);
        record.takes[0].file = { name: 'source.mp4', identity: await identify(video) };
        record.takes[0].tile = { name: 'source_tile.jpg', identity: await identify(tile) };
        await writeFile(path.join(f.sessionPath, 'Session.json'), JSON.stringify(record));
        await f.sync.scanProject(f.project.path);
        const original = await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8');
        const target = path.join(path.dirname(f.sessionPath), '000Copy'); await mkdir(target);
        const first = order === 'json-first' ? 'Session.json' : 'source.mp4';
        const second = order === 'json-first' ? 'source.mp4' : 'Session.json';
        await copyFile(path.join(f.sessionPath, first), path.join(target, first));
        await f.sync.scanProject(f.project.path);
        assert.equal(await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8'), original, 'source record changed during copy');
        await copyFile(path.join(f.sessionPath, second), path.join(target, second));
        const restarted = new FileSync(f.root); await restarted.scanProject(f.project.path);
        await copyFile(tile, path.join(target, 'source_tile.jpg')); await restarted.scanProject(f.project.path);
        const copy = await sessionJSON(target);
        assert.notEqual(copy.id, record.id); assert.equal(copy.takes.length, 1);
        assert.equal(copy.takes[0].status, 'completed'); assert.equal(copy.takes[0].origin, 'generated');
        assert.equal(copy.takes[0].sentPrompt, record.takes[0].sentPrompt); assert.deepEqual(copy.takes[0].ratings, record.takes[0].ratings);
        assert.equal(copy.takes[0].memo, record.takes[0].memo); assert.deepEqual(copy.versions, record.versions);
        assert.deepEqual(copy.takes[0].file.identity, await identify(path.join(target, 'source.mp4')));
        assert.deepEqual(copy.takes[0].tile.identity, await identify(path.join(target, 'source_tile.jpg')));
        assert.equal(await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8'), original, 'source record changed after copy');
        assert.equal(await readFile(tile, 'utf8'), 'sample tile');
    });
    for (const mode of ['404', '401', 'unknown', 'schema']) await check(`poll permanent: ${mode} stops and retains budget`, async () => {
        const f = await fixture(`poll-${mode}`); const entry = await takeEntry(f);
        let calls = 0;
        global.fetch = async () => { calls++; return mode === 'unknown' ? Response.json({ id: 'mock-task', status: 'new-state' }) : mode === 'schema' ? Response.json({ status: 'running' }) : new Response('mock rejection', { status: Number(mode) }); };
        await f.runner.run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        assert.equal(take.status, 'failed'); assert.equal(take.job.error.step, 'poll'); assert.ok(take.job.error.message);
        assert.equal((await f.operations.monthlyUsage()).committedJpy, 175);
        await assert.rejects(() => f.operations.checkGenerationBudget(30, 30, true), /上限/);
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]); assert.equal(calls, 1);
    });
    for (const mode of ['network', '503', '429']) await check(`poll transient: ${mode} waits before retry`, async () => {
        const f = await fixture(`poll-${mode}`); const entry = await takeEntry(f);
        let now = originalNow(); Date.now = () => now;
        let calls = 0;
        global.fetch = async () => { calls++; if (mode === 'network') throw new TypeError('mock network failure'); return new Response('mock transient', { status: Number(mode) }); };
        await f.runner.run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        assert.equal((await sessionJSON(f.sessionPath)).takes[0].status, 'generating');
        assert.equal((await f.operations.monthlyUsage()).committedJpy, 175);
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]); assert.equal(calls, 1);
        now += 30000; await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]); assert.equal(calls, 2);
    });
    await check('tiles: spaced attempts stop at three, restart retries', async () => {
        const f = await fixture('tiles'); await writeFile(path.join(f.sessionPath, 'source.mp4'), 'unsupported video'); await f.sync.scanProject(f.project.path);
        let now = originalNow(); Date.now = () => now;
        let calls = 0; TileGenerator.generate = async () => { calls++; throw new Error('unsupported codec'); };
        const tick = async () => { await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]); };
        await tick(); assert.equal(calls, 1); await tick(); assert.equal(calls, 1);
        now += 30000; await tick(); assert.equal(calls, 2);
        now += 120000; await tick(); assert.equal(calls, 3);
        now += 3600000; await tick(); assert.equal(calls, 3);
        const take = (await sessionJSON(f.sessionPath)).takes[0]; assert.equal(take.status, 'completed'); assert.match(take.job.error.message, /unsupported codec/);
        await f.runner.close(); const restarted = new GenerationRunner(f.operations, f.data); runners.push(restarted);
        TileGenerator.generate = async (_source, destination) => { calls++; await writeFile(destination, 'tile'); };
        await restarted.dispatch(); await Promise.all([...restarted.running.values()]); assert.equal(calls, 4);
        const retried = (await sessionJSON(f.sessionPath)).takes[0]; assert.ok(retried.tile); assert.equal(retried.job.error, undefined);
    });
    await check('tiles: occupied destination stops without overwriting', async () => {
        const f = await fixture('tile-collision'); await writeFile(path.join(f.sessionPath, 'source.mp4'), 'video'); await writeFile(path.join(f.sessionPath, 'source_tile.jpg'), 'handmade'); await f.sync.scanProject(f.project.path);
        let now = originalNow(); Date.now = () => now;
        let calls = 0; TileGenerator.generate = async (_source, destination) => { calls++; await writeFile(destination, 'tile'); };
        for (const advance of [0, 1000, 30000, 120000, 3600000]) { now += advance; await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]); }
        assert.equal(calls, 3); assert.equal(await readFile(path.join(f.sessionPath, 'source_tile.jpg'), 'utf8'), 'handmade');
        assert.match((await sessionJSON(f.sessionPath)).takes[0].job.error.message, /同名のタイル画像/);
    });
    await check('tiles: changed video retries immediately with its current identity', async () => {
        const f = await fixture('tile-changed'); const source = path.join(f.sessionPath, 'source.mp4');
        await writeFile(source, 'video'); await f.sync.scanProject(f.project.path);
        let calls = 0;
        TileGenerator.generate = async (_source, destination) => { calls++; await writeFile(destination, 'tile'); if (calls === 1) await writeFile(source, 'changed video'); };
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
        assert.equal(calls, 1); assert.equal((await sessionJSON(f.sessionPath)).takes[0].tile, undefined);
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
        assert.equal(calls, 2); assert.ok((await sessionJSON(f.sessionPath)).takes[0].tile);
    });
    await check('queue: ModelArk order and cancellation without dispatch', async () => {
        const f = await fixture('queue'); const first = await takeEntry(f, 'queued'); const second = await takeEntry(f, 'queued');
        await f.operations.reorderQueue([second.take.id, first.take.id]);
        const entries = await f.operations.listGenerationTakes();
        assert.deepEqual(entries.sort((left, right) => left.take.queueKey.localeCompare(right.take.queueKey)).map(entry => entry.take.id), [second.take.id, first.take.id]);
        for (const entry of entries) await f.operations.cancelGeneration(f.project.id, f.session.id, entry.take.id);
        assert.ok((await f.operations.listGenerationTakes()).every(entry => entry.take.status === 'deleted'));
    });
    await check('Runway: unavailable capability and generate/reserve/approve rejection', async () => {
        const f = await fixture('runway');
        global.fetch = async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } });
        const failures = [];
        for (const engineId of ['runway-unlimited', 'runway-credits']) {
            const input = { ...composition, engine: { ...engine, engineId } };
            for (const method of ['generate', 'reserveGeneration']) {
                try { await assert.rejects(() => f.operations[method](f.project.id, f.session.id, { composition: input, approvedEstimateJpy: engineId === 'runway-credits' ? 180 : 0 }), /Runway の自動操作はまだつながっていない/); }
                catch (error) { failures.push(`${method}/${engineId}: ${error}`); }
            }
        }
        const entry = await takeEntry(f, 'reserved');
        await f.operations.changeSession(f.project.id, f.session.id, session => { session.takes.find(take => take.id === entry.take.id).engine.engineId = 'runway-credits'; });
        try { await assert.rejects(() => f.operations.approveReservation(f.project.id, f.session.id, entry.take.id, 175), /Runway の自動操作はまだつながっていない/); }
        catch (error) { failures.push(`approve: ${error}`); }
        for (const ability of f.operations.generationCapabilities()) {
            if (!ability.engineId.startsWith('runway-')) assert.equal(ability.isConnected, true);
            else { if (ability.isConnected !== false) failures.push(`${ability.engineId} still connected`); assert.match(ability.unavailableReason ?? '', /Runway/); }
        }
        assert.deepEqual(failures, []);
    });
    await check('Runway: registering an adapter enables capabilities, acceptance and dispatch', async () => {
        const f = await fixture('runway-connected');
        global.fetch = async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } });
        const adapter = new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory });
        let submissions = 0;
        adapter.id = 'runway-unlimited';
        adapter.submit = async (_take, _references, _draft, _signal, _project, startSubmission) => {
            await startSubmission();
            submissions++;
            return { engineJobId: 'mock-runway-task' };
        };
        adapter.poll = async () => ({ status: 'failed', error: 'Mock engine failure' });
        f.operations.adapters.push(adapter);
        assert.equal(f.operations.generationCapabilities().find(item => item.engineId === adapter.id).isConnected, true);
        const input = { ...composition, engine: { ...engine, engineId: adapter.id } };
        const reserved = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        await f.operations.approveReservation(f.project.id, f.session.id, reserved.id, 0);
        await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
        assert.equal(submissions, 1);
        assert.equal((await sessionJSON(f.sessionPath)).takes.find(take => take.id === reserved.id).job.engineJobId, 'mock-runway-task');
    });
} finally {
    global.fetch = originalFetch; TileGenerator.generate = originalTile; Date.now = originalNow;
    for (const runner of runners) await runner.close();
    loader.unregister();
    await cleanup(directory);
}
if (results.some(result => !result.passed) && !process.argv.includes('--baseline')) process.exitCode = 1;
