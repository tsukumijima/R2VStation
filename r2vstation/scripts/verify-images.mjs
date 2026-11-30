import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import dayjs from 'dayjs';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'image-verification' });
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { sessionSchema } = await loader.import('../app/.server/schema.ts', import.meta.url);
const { imageDimensions } = await loader.import('../app/.server/engines/providers/openai/models.ts', import.meta.url);
const { capabilities } = await loader.import('../app/.server/engines/capabilities.ts', import.meta.url);
const { selectNextTakes } = await loader.import('../app/.server/engines/providers/runway/queue.ts', import.meta.url);
const { imageModelSpecs } = await loader.import('../app/.server/engines/providers/shared.ts', import.meta.url);
const imageModels = Object.fromEntries(Object.entries(imageModelSpecs).map(([model, spec]) => [model, spec.label]));
const { formatReference } = await loader.import('../app/.server/engines/prompt.ts', import.meta.url);
const { estimateCost } = await loader.import('../app/.server/engines/pricing.ts', import.meta.url);
const { sessionLoader, operationsAction, approvalsLoader } = await loader.import('../app/.server/route-handlers.ts', import.meta.url);
const { createMcpServer } = await loader.import('../app/.server/mcp/server.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-images-'));
const dataDirectory = path.join(directory, 'data');
const openaiPort = Number(process.env.OPENAI_MOCK_PORT ?? 10605);
const googlePort = Number(process.env.GOOGLE_MOCK_PORT ?? 10606);
const config = configSchema.parse({ projectsRoot: path.join(directory, 'projects'), openai: { apiKey: 'mock', baseUrl: `http://127.0.0.1:${openaiPort}/v1` }, google: { apiKey: 'mock', baseUrl: `http://127.0.0.1:${googlePort}` } });
const children = [];
let runner;
let operations;
let sync;
const events = [];

/** 他の作業のポートを使わず、起動するモックの待ち受けを確認する。
 * @param port 確認するポート
 */
async function freePort(port) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(port, '127.0.0.1', resolve); });
    await new Promise((resolve) => probe.close(resolve));
}

try {
    await mkdir(config.projectsRoot, { recursive: true });
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: dayjs().format('YYYY-MM-DD'), checkedOn: dayjs().format('YYYY-MM-DD') }));
    for (const [provider, port] of [['openai', openaiPort], ['google', googlePort]]) {
        await freePort(port);
        const child = fork(new URL(`./${provider}-mock.mjs`, import.meta.url), [], { windowsHide: true, env: { ...process.env, [`${provider.toUpperCase()}_MOCK_DIR`]: path.join(directory, provider) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        children.push(child);
        child.stdout.on('data', (chunk) => process.stdout.write(chunk)); child.stderr.on('data', (chunk) => process.stderr.write(chunk));
        for (let attempt = 0; ; attempt++) {
            try { const response = await fetch(`http://127.0.0.1:${port}/health`); if (response.ok) break; } catch { /* 起動後に再確認する */ }
            if (attempt > 100) throw new Error('Mock did not start');
            await delay(100);
        }
    }
    sync = new FileSync(config.projectsRoot);
    operations = new Operations(config, sync, dataDirectory);
    runner = new GenerationRunner(operations, dataDirectory);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Image studies', undefined, 'image');
    assert.equal(session.kind, 'image'); assert.match(session.path, /Generated\/Images\//);
    assert.equal(session.draft.engine.model, 'gpt-image-2.6-flare');
    const args = { params: { projectId: project.id, sessionId: session.id }, context: { get: () => ({ operations }) }, request: new Request('http://localhost:10620/') };
    const loaded = await sessionLoader(args);
    assert.equal(loaded.session.kind, 'image'); assert.equal(loaded.generation.capabilities.length, 12);
    assert.ok(loaded.generation.capabilities.every((ability) => ability.kind === 'image' && ability.imageCounts.length));
    const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#357087' } }).png().toBuffer();
    const reference = await operations.uploadReference({ projectID: project.id, kind: 'Other' }, 'Reference.png', image);
    const ref = { ...reference, refId: randomUUID() };
    let index = 0;
    for (const model of Object.keys(imageModels)) {
        for (const imageCount of [1, 2, 4]) {
            const composition = { ...session.draft, engine: { ...session.draft.engine, model, engineId: model.startsWith('gpt-') ? 'openai' : 'google', resolution: model.endsWith('lite-image') ? '1K' : '2K', imageCount },
                references: index++ % 2 ? [ref] : [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A landscape study.' }]] }] } };
            const quote = await operations.estimateGeneration(project.id, session.id, composition);
            assert.ok(quote.cost.estimatedJpy > 0);
            await assert.rejects(operations.generate(project.id, session.id, { composition }), /もう一度生成/);
            const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
            await runner.dispatch(); await Promise.all([...runner.running.values()]);
            const current = (await operations.readSession(project.id, session.id)).session;
            const group = current.takes.filter((item) => item.groupID === take.groupID);
            assert.equal(group.length, imageCount);
            assert.deepEqual(group.map((item) => item.groupIndex), Array.from({ length: imageCount }, (_, n) => n + 1));
            assert.ok(group.every((item) => item.status === 'completed'), JSON.stringify(group));
            assert.ok(group.every((item) => !item.tile));
            assert.ok(group[0].cost.actualJpy > 0); assert.ok(group[0].cost.usage);
            const referenceCount = composition.references.length;
            const isOpenAI = composition.engine.engineId === 'openai';
            const isLite = model.endsWith('lite-image');
            const expectedActualUsd = isOpenAI ? (100 * 5 + referenceCount * 200 * 8 + imageCount * 1120 * 30) / 1_000_000 :
                imageCount * ((100 + referenceCount * 200) * (isLite ? 0.25 : 1.5) + (isLite ? 1120 : 1680) * 30 + 20 * (isLite ? 1.5 : 7.5)) / 1_000_000;
            assert.ok(Math.abs(group[0].cost.actualJpy - expectedActualUsd * 150) < 1e-8);
            const promptTokens = Math.ceil('A landscape study.'.length / 3);
            const expectedEstimateUsd = isOpenAI ? 0.041 * 3686400 / 1572864 * imageCount + (promptTokens * 5 + referenceCount * 1000 * 8) / 1_000_000 :
                imageCount * ((isLite ? 0.0336 : 0.0504) + (promptTokens + referenceCount * 1120) * (isLite ? 0.25 : 1.5) / 1_000_000 + (isLite ? 0 : 1000 * 7.5 / 1_000_000));
            assert.equal(take.cost.estimatedJpy, Math.ceil(expectedEstimateUsd * 150));
            assert.ok(group.slice(1).every((item) => !item.cost));
            for (const item of group) {
                const suffix = imageCount === 1 ? '' : String.fromCharCode(96 + item.groupIndex);
                assert.match(item.file.name, new RegExp(`^Take${String(item.number).padStart(2, '0')}${suffix}_`));
                const metadata = await sharp(path.join(config.projectsRoot, current.path, item.file.name)).metadata();
                if (composition.engine.engineId === 'openai') assert.deepEqual([metadata.width, metadata.height], imageDimensions(composition.engine));
                else assert.deepEqual([metadata.width, metadata.height], composition.engine.resolution === '2K' ? [2752, 1536] : [1376, 768]);
            }
            await operations.rateTakes(project.id, session.id, [group[0].id], { video: 3 });
            await operations.saveTakeMemo(project.id, session.id, group[0].id, 'Useful composition');
            await operations.setRejected(project.id, session.id, [group[0].id], true);
            await operations.setRejected(project.id, session.id, [group[0].id], false);
            events.push({ model, imageCount, number: take.number, files: group.map((item) => item.file.name), estimated: take.cost.estimatedJpy, actual: group[0].cost.actualJpy });
        }
    }
    for (const model of Object.keys(imageModels)) {
        for (const engineId of ['runway-unlimited', 'runway-credits']) {
            await assert.rejects(operations.estimateGeneration(project.id, session.id, { ...session.draft, engine: { ...session.draft.engine, model, engineId, imageCount: 2, resolution: '1K' } }), /枚数/);
        }
    }
    const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 } };
    const mcp = createMcpServer(operations);
    const client = new Client({ name: 'image-verification', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport); await client.connect(clientTransport);
    try {
        const result = await client.callTool({ name: 'reserve_generation', arguments: { projectID: project.id, sessionID: session.id, composition } });
        assert.ok(!result.isError, JSON.stringify(result));
        const reservation = JSON.parse(result.content[0].text);
        assert.equal(reservation.status, 'reserved'); assert.equal(reservation.groupSize, 4);
        assert.equal((await operations.readSession(project.id, session.id)).session.takes.filter((take) => take.groupID === reservation.groupID && take.status === 'reserved').length, 4);
        await operations.cancelGeneration(project.id, session.id, reservation.takeID);
    } finally { await client.close(); await mcp.close(); }
    const reserved = await operations.reserveGeneration(project.id, session.id, { composition });
    assert.equal(reserved.status, 'reserved');
    assert.equal((await approvalsLoader(args)).reserved.length, 1);
    const reservedMember = (await operations.readSession(project.id, session.id)).session.takes.find((take) => take.groupID === reserved.groupID && take.groupIndex === 3);
    await operations.approveReservation(project.id, session.id, reservedMember.id, reserved.cost.estimatedJpy);
    let current = (await operations.readSession(project.id, session.id)).session;
    assert.equal(current.takes.filter((take) => take.groupID === reserved.groupID && take.status === 'queued').length, 4);
    await operations.cancelGeneration(project.id, session.id, reserved.id);
    current = (await operations.readSession(project.id, session.id)).session;
    assert.equal(current.takes.filter((take) => take.groupID === reserved.groupID && take.status === 'deleted').length, 4);
    const usage = await operations.monthlyUsage(); assert.ok(usage.actualJpy > 0); assert.equal(usage.committedJpy, 0);
    config.budget.monthlyLimitJpy = 0;
    const quote = await operations.estimateGeneration(project.id, session.id, composition);
    await assert.rejects(operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy }), /上限/);
    config.budget.monthlyLimitJpy = null;
    const candidates = await operations.searchReferences('', project.id);
    assert.equal(candidates.filter((item) => item.path.includes('/Generated/Images/')).length, 28);
    const mockImage = path.join(directory, 'runway-output.png');
    await writeFile(mockImage, image);
    const runwayGroups = [];
    for (const engineId of ['runway-unlimited', 'runway-credits']) {
        const jobs = new Map();
        // 実画面の受付とダウンロードは専用検証で扱い、ここでは共通の取り込みと課金を通す
        operations.adapters.push({ id: engineId, capabilities, formatReference, estimate: estimateCost,
            submit: async (take, _references, _draft, _signal, _project, startSubmission) => {
                await startSubmission();
                jobs.set(take.id, take.engine.imageCount);
                return { engineJobId: take.id };
            },
            poll: async (id) => ({ status: 'succeeded', imageUrls: Array.from({ length: jobs.get(id) }, () => mockImage) }),
            download: async (url, destination) => copyFile(url, destination),
        });
        for (const model of Object.keys(imageModels)) {
            for (const imageCount of [1, 4]) {
                const input = { ...session.draft, engine: { ...session.draft.engine, engineId, model, imageCount, resolution: '1K' } };
                const quote = await operations.estimateGeneration(project.id, session.id, input);
                const take = await operations.generate(project.id, session.id, { composition: input, approvedEstimateJpy: quote.cost.estimatedJpy });
                await runner.dispatch(); await Promise.all([...runner.running.values()]);
                const group = (await operations.readSession(project.id, session.id)).session.takes.filter((item) => item.groupID === take.groupID);
                assert.equal(group.length, imageCount); assert.ok(group.every((item) => item.status === 'completed' && item.file.name.endsWith('.png') && !item.tile));
                assert.equal(group[0].cost.estimatedJpy === 0, engineId === 'runway-unlimited');
                if (engineId === 'runway-credits') assert.ok(group[0].cost.credits > 0);
                runwayGroups.push({ engineId, model, imageCount, files: group.map((item) => item.file.name) });
            }
        }
    }
    const completed = current.takes.find((take) => take.status === 'completed' && take.engine.engineId === 'openai');
    const savedAdapter = new Operations(config, sync, dataDirectory).adapters.find((adapter) => adapter.id === 'openai');
    const beforeRecovery = await readFile(path.join(directory, 'openai/requests.jsonl'), 'utf8');
    assert.equal((await savedAdapter.submit(completed, [], undefined, new AbortController().signal)).engineJobId, completed.id);
    assert.equal((await savedAdapter.poll(completed.id, new AbortController().signal)).status, 'succeeded');
    assert.equal(await readFile(path.join(directory, 'openai/requests.jsonl'), 'utf8'), beforeRecovery);
    for (const resolution of ['1K', '2K', '4K']) {
        for (const ratio of ['1:1', '16:9', '9:16', '21:9']) {
            const [width, height] = imageDimensions({ resolution, ratio });
            assert.equal(width % 16, 0); assert.equal(height % 16, 0);
            assert.ok(width * height >= 655360 && width * height <= 8294400 && Math.max(width, height) <= 3840);
        }
    }
    const video = await operations.createSession(project.id, 'Video');
    const videoJSON = JSON.parse(await readFile(path.join(config.projectsRoot, video.path, 'Session.json'), 'utf8'));
    delete videoJSON.kind;
    assert.equal(sessionSchema.parse(videoJSON).kind, 'video');
    await writeFile(path.join(config.projectsRoot, video.path, 'Session.json'), JSON.stringify(videoJSON));
    assert.equal((await operations.openProject(project.id)).sessions.find((item) => item.id === video.id).kind, 'video');
    assert.ok(!('kind' in JSON.parse(await readFile(path.join(config.projectsRoot, video.path, 'Session.json'), 'utf8'))));
    const original = current.takes.find((take) => take.file);
    const oldPath = path.join(config.projectsRoot, current.path, original.file.name);
    const newPath = path.join(path.dirname(oldPath), 'Renamed_tile.png');
    await rename(oldPath, newPath); await sync.scanProject(project.path);
    current = (await operations.readSession(project.id, session.id)).session;
    assert.equal(current.takes.find((take) => take.id === original.id).file.name, 'Renamed_tile.png');
    assert.equal(current.takes.find((take) => take.id === original.id).ratings.video, 3);
    await unlink(newPath); await sync.scanProject(project.path);
    assert.equal((await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === original.id).status, 'deleted');
    const source = path.join(config.projectsRoot, current.path);
    const copy = path.join(path.dirname(source), 'Copy');
    await delay(20); await cp(source, copy, { recursive: true }); await sync.scanProject(project.path);
    const copied = (await operations.openProject(project.id)).sessions.find((item) => item.path.endsWith('/Copy'));
    assert.equal(copied.kind, 'image'); assert.notEqual(copied.id, session.id); assert.notEqual(copied.takes[0].groupID, original.groupID);
    const created = await operationsAction({ ...args, request: new Request('http://localhost:10620/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: 'createSession', name: 'Image action', kind: 'image' }) }) });
    assert.equal(created.result.kind, 'image');
    const duplicated = await operations.duplicateSession(project.id, created.result.id, 'Image action copy');
    assert.equal(duplicated.kind, 'image');
    await operations.renameSession(project.id, duplicated.id, 'Renamed image action');
    await operations.deleteSession(project.id, duplicated.id);
    assert.ok(!(await operations.openProject(project.id)).sessions.some((item) => item.id === duplicated.id));
    const imageJob = { engine: { ...session.draft.engine, engineId: 'runway-unlimited' } };
    assert.equal(selectNextTakes([imageJob, structuredClone(imageJob)], []).length, 1);
    assert.equal(selectNextTakes([imageJob], [imageJob]).length, 0);
    // 画像と動画で同じ2枠を使い、動画2本の生成中は画像を待たせる
    const videoJob = { engine: { engineId: 'runway-unlimited', model: 'seedance-2.0' } };
    assert.equal(selectNextTakes([imageJob], [videoJob, structuredClone(videoJob)]).length, 0);
    assert.deepEqual(selectNextTakes([imageJob, videoJob, structuredClone(videoJob)], []), [imageJob, videoJob]);
    assert.equal(selectNextTakes([videoJob], [imageJob, videoJob]).length, 0);
    const rejected = { ...session.draft, engine: { ...session.draft.engine, engineId: 'google', model: 'gemini-nano-banana-2.1', imageCount: 2 }, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-reject]' }]] }] } };
    const rejectedQuote = await operations.estimateGeneration(project.id, session.id, rejected);
    const beforeRejection = await operations.monthlyUsage();
    const rejectedTake = await operations.generate(project.id, session.id, { composition: rejected, approvedEstimateJpy: rejectedQuote.cost.estimatedJpy });
    await runner.dispatch(); await Promise.all([...runner.running.values()]);
    const rejectedResult = (await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === rejectedTake.id);
    assert.equal(rejectedResult.status, 'failed'); assert.match(rejectedResult.job.error.message, /400.*Mock request rejected/);
    assert.equal((await operations.monthlyUsage()).committedJpy, beforeRejection.committedJpy);
    const uncertain = { ...session.draft, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-missing-output]' }]] }] } };
    const uncertainQuote = await operations.estimateGeneration(project.id, session.id, uncertain);
    const uncertainTake = await operations.generate(project.id, session.id, { composition: uncertain, approvedEstimateJpy: uncertainQuote.cost.estimatedJpy });
    await runner.dispatch(); await Promise.all([...runner.running.values()]);
    const unknown = (await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === uncertainTake.id);
    assert.equal(unknown.status, 'failed'); assert.equal(unknown.job.error.step, 'retrieve');
    assert.ok(unknown.cost.actualJpy > 0);
    const before = await readFile(path.join(directory, 'openai/requests.jsonl'), 'utf8');
    const adapter = operations.adapters.find((item) => item.id === 'openai');
    assert.equal((await adapter.submit(unknown, [], undefined, new AbortController().signal)).engineJobId, unknown.id);
    assert.equal(await readFile(path.join(directory, 'openai/requests.jsonl'), 'utf8'), before);
    await writeFile(path.join(directory, 'results.json'), JSON.stringify({ events, runwayGroups, usage, checks: ['12 API model/count groups', '28 API images', '16 Runway mock groups, 40 images', 'Runway 2 rejected', 'approval and cancellation by group', 'monthly budget', 'video reference candidates', 'manual rename/delete', 'session copy identity', 'Unlimited image concurrency', 'API response recovery', 'missing output retains actual spending and is not resent'] }, null, 2));
    console.log(`Image verification passed: ${events.length} API groups, 28 images; ${runwayGroups.length} Runway mock groups, 40 images; evidence: ${directory}`);
} finally {
    await runner?.close(); await operations?.media.release(config.projectsRoot); await sync?.close();
    for (const child of children) {
        if (child.exitCode !== null) continue;
        const stopped = new Promise((resolve) => child.once('exit', resolve));
        child.send('stop'); const timer = setTimeout(() => child.kill(), 5000); await stopped; clearTimeout(timer);
    }
    loader.unregister();
}
