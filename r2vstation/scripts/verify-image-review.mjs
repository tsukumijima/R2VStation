import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'image-review' });
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { capabilities } = await loader.import('../app/.server/engines/capabilities.ts', import.meta.url);
const { estimateCost } = await loader.import('../app/.server/engines/pricing.ts', import.meta.url);
const { formatReference } = await loader.import('../app/.server/engines/prompt.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-image-review-'));
const results = [];

/** 一時作品で指摘の経路を実行し、失敗も最後まで収集する。
 * @param name 確認する経路
 * @param operation 検証処理
 */
async function check(name, operation) {
    const root = path.join(directory, String(results.length), 'projects');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, path.join(path.dirname(root), 'data'));
    const runner = new GenerationRunner(operations, operations.dataDirectory);
    try {
        const project = await operations.createProject('Sample Project');
        await operation({ operations, project, runner, sync, root });
        results.push({ name, passed: true });
    } catch (error) {
        results.push({ name, passed: false, error: error.stack });
    } finally { await runner.close(); await sync.close(); }
}

/** 課金済み・完了確認待ちの履歴を、API を呼ばずに記録する。
 * @param operations 操作層
 * @param project 作品
 * @param kind セッションの種類
 * @returns 作ったセッション
 */
async function chargedSession(operations, project, kind) {
    const session = await operations.createSession(project.id, 'Charged session', undefined, kind);
    const engine = kind === 'image' ? session.draft.engine : { ...session.draft.engine, draft: false };
    await operations.changeSession(project.id, session.id, (data) => {
        for (const [index, actualJpy] of [30, undefined].entries()) data.takes.push({
            id: randomUUID(), version: 0, number: index + 1, origin: 'generated', engine,
            status: actualJpy === undefined ? 'failed' : 'completed',
            createdAt: new Date().toISOString(), ratings: { video: null, audio: null }, memo: '',
            job: { engineJobId: randomUUID(), submittedAt: new Date().toISOString(), ...(actualJpy === undefined ? { error: { step: 'poll', message: 'Mock poll unavailable' } } : { completedAt: new Date().toISOString() }) },
            cost: { estimatedJpy: 40, actualJpy, fxRate: 150, fxDate: '2026-01-01' },
        });
    });
    return session;
}

try {
    for (const kind of ['image', 'video']) {
        await check(`${kind}: deleted session retains actual and pending charges`, async ({ operations, project, root }) => {
            const session = await chargedSession(operations, project, kind);
            const before = await operations.monthlyUsage();
            assert.equal(before.actualJpy, 30); assert.equal(before.committedJpy, 40);
            await operations.deleteSession(project.id, session.id);
            assert.deepEqual(await operations.monthlyUsage(), before);
            const restarted = new Operations(operations.config, operations.sync, operations.dataDirectory);
            assert.deepEqual(await restarted.monthlyUsage(), before);
            assert.equal((await operations.openProject(project.id)).sessions.length, 0);
            const ledger = await readFile(path.join(operations.dataDirectory, 'budget/ledger.json'), 'utf8');
            assert.ok(ledger.length > 0 && !ledger.includes(root));
        });
        await check(`${kind}: app and shell copies count each job once, including deleted copies`, async ({ operations, project, root, sync }) => {
            const session = await chargedSession(operations, project, kind);
            const before = await operations.monthlyUsage();
            const copy = await operations.duplicateSession(project.id, session.id, 'App copy');
            assert.deepEqual(await operations.monthlyUsage(), before);
            const shellCopy = path.join(path.dirname(path.join(root, session.path)), 'Shell copy');
            await cp(path.join(root, session.path), shellCopy, { recursive: true });
            await sync.scanProject(project.path);
            assert.deepEqual(await operations.monthlyUsage(), before);
            for (const entry of (await operations.openProject(project.id)).sessions) await operations.deleteSession(project.id, entry.id);
            assert.deepEqual(await operations.monthlyUsage(), before);
            assert.notEqual(copy.id, session.id);
        });
    }
    await check('copies without an accepted job ID retain the original billing identity', async ({ operations, project }) => {
        const session = await chargedSession(operations, project, 'image');
        await operations.changeSession(project.id, session.id, (data) => { delete data.takes[1].job.engineJobId; });
        const before = await operations.monthlyUsage();
        const copy = await operations.duplicateSession(project.id, session.id, 'Unknown job copy');
        assert.deepEqual(await operations.monthlyUsage(), before);
        await operations.deleteSession(project.id, session.id); await operations.deleteSession(project.id, copy.id);
        assert.deepEqual(await operations.monthlyUsage(), before);
    });
    await check('definitive image failure releases the budget and starts the next group', async ({ operations, project, runner }) => {
        const session = await operations.createSession(project.id, 'Failed output', undefined, 'image');
        let submissions = 0;
        operations.adapters.splice(operations.adapters.findIndex((adapter) => adapter.id === 'openai'), 1, {
            id: 'openai', capabilities, estimate: estimateCost, formatReference,
            submit: async (_take, _references, _draft, _signal, _project, startSubmission) => {
                await startSubmission();
                return { engineJobId: `failed-image-${++submissions}` };
            },
            poll: async () => ({ status: 'failed', error: 'Generation failed' }),
        });
        const quote = await operations.estimateGeneration(project.id, session.id);
        const first = await operations.generate(project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await runner.dispatch(); await Promise.all([...runner.running.values()]);
        const failed = (await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === first.id);
        assert.equal(failed.status, 'failed'); assert.equal(failed.job.error.step, 'engine');
        assert.equal((await operations.monthlyUsage()).committedJpy, 0);
        await operations.generate(project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await runner.dispatch(); await Promise.all([...runner.running.values()]);
        assert.equal(submissions, 2);
    });
    await check('partial image import keeps saved images completed and other members failed', async ({ operations, project, runner }) => {
        const session = await operations.createSession(project.id, 'Partial import', undefined, 'image');
        const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#357087' } }).png().toBuffer();
        operations.adapters.splice(operations.adapters.findIndex((adapter) => adapter.id === 'openai'), 1, {
            id: 'openai', capabilities, estimate: estimateCost, formatReference,
            submit: async (_take, _references, _draft, _signal, _project, startSubmission) => {
                await startSubmission();
                return { engineJobId: 'partial-image-job' };
            },
            poll: async () => ({ status: 'succeeded', imageUrls: ['first', 'second', 'third', 'fourth'], actualUsd: 0.2 }),
            download: async (url, destination) => { if (url === 'second') throw new Error('Mock second image download failed'); await writeFile(destination, image); },
        });
        const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 } };
        const quote = await operations.estimateGeneration(project.id, session.id, composition);
        const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        await runner.dispatch(); await Promise.all([...runner.running.values()]);
        const group = (await operations.readSession(project.id, session.id)).session.takes.filter((member) => member.groupID === take.groupID);
        assert.deepEqual(group.map((member) => member.status), ['completed', 'failed', 'completed', 'completed']);
        assert.equal(group[1].file, undefined);
        assert.equal(group[1].job.error.step, 'download');
        assert.equal(group.filter((member) => member.file).length, 3);
        assert.equal(group[0].cost.actualJpy, 0.2 * quote.cost.fxRate);
        await operations.rateTakes(project.id, session.id, [group[0].id], { video: 3 });
        await runner.dispatch(); assert.equal(runner.running.size, 0);
    });
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    for (const result of results) console.log(`${result.passed ? 'PASS' : 'FAIL'}: ${result.name}${result.error ? '\n' + result.error : ''}`);
    console.log(`Image review evidence: ${directory}`);
    if (results.some((result) => !result.passed)) process.exitCode = 1;
} finally { loader.unregister(); }
