import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'budget-ledger-verification' });
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { TransientPollError } = await loader.import('../app/.server/engines/adapter.ts', import.meta.url);
const { identify } = await loader.import('../app/.server/fs.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-budget-ledger-'));
const results = [];

/** 各経路を一時作品で実行し、結果を最後まで収集する。
 * @param name 確認する経路
 * @param operation 検証処理
 */
async function check(name, operation) {
    const root = path.join(directory, String(results.length), 'projects');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, path.join(path.dirname(root), 'data'));
    const runner = new GenerationRunner(operations, operations.dataDirectory);
    try {
        const project = await operations.createProject('Sample Project');
        await operation({ root, project, operations, sync, runner });
        results.push({ name, passed: true });
    } catch (error) { results.push({ name, passed: false, error: error.stack }); }
    finally { await runner.close(); await sync.close(); }
}

/** 課金履歴を作り、API への投入をせずに状態を記録する。
 * @param fixture 検証対象
 * @param kind セッションの種類
 * @param status 記録する状態
 * @param actualJpy 実績額。未確定なら null
 * @param isLegacy 台帳の導入前のファイルだけを作るか
 * @param engineId 使う提供元
 * @returns セッションとテイク
 */
async function history(fixture, kind, status = 'completed', actualJpy = 30, isLegacy = false, engineId = 'runway-credits') {
    const { operations, project } = fixture;
    const session = await operations.createSession(project.id, 'Billing history', undefined, kind);
    const take = { id: randomUUID(), number: 1, version: 0, origin: 'generated', engine: { ...session.draft.engine, engineId, draft: false }, status,
        cost: { estimatedJpy: 40, actualJpy: actualJpy === null ? undefined : actualJpy, fxRate: 150, fxDate: '2026-01-01' },
        approval: { approvedAt: new Date().toISOString(), estimateJpy: 40, via: 'ui' },
        job: { engineJobId: randomUUID(), submittedAt: new Date().toISOString(), ...(status === 'completed' ? { completedAt: new Date().toISOString() } : {}) },
        createdAt: new Date().toISOString(), ratings: { video: null, audio: null }, memo: '' };
    if (isLegacy) {
        const filePath = path.join(fixture.root, session.path, 'Session.json');
        const data = JSON.parse(await readFile(filePath, 'utf8')); data.takes.push(take);
        await writeFile(filePath, JSON.stringify(data));
    } else await operations.changeSession(project.id, session.id, (data) => { data.takes.push(take); });
    return { session, take };
}

/** 一時領域の対象だけを、シェルで移動・削除する。
 * @param command Move-Item または Remove-Item
 * @param source 対象の絶対パス
 * @param destination 移動先
 */
function shellFileOperation(command, source, destination) {
    for (const target of [source, destination].filter(Boolean)) assert.ok(path.resolve(target).startsWith(path.resolve(directory) + path.sep));
    const quote = (value) => `'${value.replaceAll('\'', '\'\'')}'`;
    execFileSync('pwsh.exe', ['-NoProfile', '-Command', command === 'Move-Item' ? `Move-Item -LiteralPath ${quote(source)} -Destination ${quote(destination)}` : `Remove-Item -LiteralPath ${quote(source)} -Recurse`], { windowsHide: true });
}

try {
    for (const kind of ['image', 'video']) {
        await check(`${kind}: failed cancellation save retains committed budget`, async (f) => {
            const session = await f.operations.createSession(f.project.id, 'Readonly cancellation', undefined, kind);
            const quote = await f.operations.estimateGeneration(f.project.id, session.id);
            f.operations.config.budget.monthlyLimitJpy = quote.cost.estimatedJpy;
            const take = await f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
            const filePath = path.resolve(f.root, session.path, 'Session.json');
            assert.ok(filePath.startsWith(path.resolve(directory) + path.sep));
            const literal = `'${filePath.replaceAll('\'', '\'\'')}'`;
            execFileSync('pwsh.exe', ['-NoProfile', '-Command', `Set-ItemProperty -LiteralPath ${literal} -Name IsReadOnly -Value $true`], { windowsHide: true });
            try { await assert.rejects(f.operations.cancelGeneration(f.project.id, session.id, take.id), /EPERM|EACCES/); }
            finally { execFileSync('pwsh.exe', ['-NoProfile', '-Command', `Set-ItemProperty -LiteralPath ${literal} -Name IsReadOnly -Value $false`], { windowsHide: true }); }
            assert.equal((await f.operations.readSession(f.project.id, session.id)).session.takes[0].status, 'queued');
            await f.operations.initializeBudget();
            assert.equal((await f.operations.monthlyUsage()).committedJpy, quote.cost.estimatedJpy);
            await assert.rejects(f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy }), /上限/);
        });
        await check(`${kind}: deleting a queued session releases only the unsubmitted budget`, async (f) => {
            await history(f, kind);
            const session = await f.operations.createSession(f.project.id, 'Queued deletion', undefined, kind);
            const quote = await f.operations.estimateGeneration(f.project.id, session.id);
            f.operations.config.budget.monthlyLimitJpy = 30 + quote.cost.estimatedJpy;
            const take = await f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
            await f.operations.deleteSession(f.project.id, session.id); await f.operations.initializeBudget();
            assert.deepEqual(await f.operations.monthlyUsage(), { actualJpy: 30, committedJpy: 0, monthlyLimitJpy: 30 + quote.cost.estimatedJpy });
            const ledger = JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8'));
            assert.equal(ledger.entries.find((entry) => entry.submissionID === take.id).phase, 'released');
            const next = await f.operations.createSession(f.project.id, 'Next submission', undefined, kind);
            assert.equal((await f.operations.generate(f.project.id, next.id, { approvedEstimateJpy: quote.cost.estimatedJpy })).status, 'queued');
        });
        await check(`${kind}: project moved outside management retains charges after restart`, async (f) => {
            await history(f, kind);
            const expected = await f.operations.monthlyUsage(); assert.equal(expected.actualJpy, 30);
            shellFileOperation('Move-Item', path.join(f.root, f.project.path), path.join(path.dirname(f.root), 'Moved project'));
            const restarted = new Operations(f.operations.config, f.sync, f.operations.dataDirectory);
            if (restarted.initializeBudget) await restarted.initializeBudget();
            assert.deepEqual(await restarted.monthlyUsage(), expected);
        });
        await check(`${kind}: Explorer session deletion retains charges`, async (f) => {
            const { session } = await history(f, kind);
            const expected = await f.operations.monthlyUsage();
            shellFileOperation('Remove-Item', path.join(f.root, session.path));
            assert.deepEqual(await f.operations.monthlyUsage(), expected);
        });
        await check(`${kind}: copy while generating, only original completes without actual price`, async (f) => {
            const { session, take } = await history(f, kind, 'generating', null);
            const copy = await f.operations.duplicateSession(f.project.id, session.id, 'Pending copy');
            await f.operations.changeSession(f.project.id, session.id, (data) => { data.takes[0].status = 'completed'; data.takes[0].job.completedAt = new Date().toISOString(); });
            assert.equal((await f.operations.readSession(f.project.id, copy.id)).session.takes[0].status, 'reserved');
            assert.equal((await f.operations.monthlyUsage()).committedJpy, 40);
            await f.operations.initializeBudget();
            assert.equal((await f.operations.monthlyUsage()).committedJpy, 40);
            const ledger = JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8'));
            assert.equal(ledger.entries.length, 1); assert.equal(ledger.entries[0].engineJobId, take.job.engineJobId);
        });
        await check(`${kind}: completed session copies and startup import are idempotent`, async (f) => {
            const { session } = await history(f, kind, 'completed', 30, true);
            assert.equal((await f.operations.monthlyUsage()).actualJpy, 0);
            await f.operations.duplicateSession(f.project.id, session.id, 'Completed copy');
            await f.operations.initializeBudget(); await f.operations.initializeBudget();
            assert.equal((await f.operations.monthlyUsage()).actualJpy, 30);
            assert.equal(JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8')).entries.length, 1);
        });
        await check(`${kind}: transient polling failure preserves restartable group`, async (f) => {
            const { session } = await history(f, kind, 'generating', null, false, kind === 'image' ? 'openai' : 'modelark');
            let polls = 0;
            const engine = { ...session.draft.engine, draft: false, ...(kind === 'image' ? { imageCount: 2 } : {}) };
            const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#357087' } }).png().toBuffer();
            await f.operations.changeSession(f.project.id, session.id, async (data, folder) => {
                const take = data.takes[0]; take.engine = engine;
                if (kind === 'image') {
                    take.groupID = take.id; take.groupIndex = 1; take.groupSize = 2;
                    const name = 'Take01a_GPTImage2.5Flare.png'; await writeFile(path.join(folder, name), png);
                    take.file = { name, identity: await identify(path.join(folder, name)) };
                    data.takes.push({ ...structuredClone(take), id: randomUUID(), groupIndex: 2, file: undefined, cost: undefined });
                }
            });
            f.operations.adapters.splice(f.operations.adapters.findIndex((adapter) => adapter.id === engine.engineId), 1, { id: engine.engineId,
                poll: async () => { if (++polls === 1) throw new TransientPollError('Mock temporary outage'); return kind === 'image' ? { status: 'succeeded', imageUrls: ['first', 'second'], actualUsd: 0.2 } : { status: 'failed', error: 'Mock terminal failure' }; },
                download: async (_url, destination) => writeFile(destination, png),
            });
            await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
            let current = (await f.operations.readSession(f.project.id, session.id)).session;
            assert.ok(current.takes.every((take) => take.status === 'generating'));
            assert.equal((await f.operations.monthlyUsage()).committedJpy, 40);
            f.runner.pollRetryAt.clear();
            await f.runner.dispatch(); await Promise.all([...f.runner.running.values()]);
            current = (await f.operations.readSession(f.project.id, session.id)).session;
            assert.equal(polls, 2);
            assert.ok(current.takes.every((take) => take.status === (kind === 'image' ? 'completed' : 'failed')));
            const usage = await f.operations.monthlyUsage(); assert.equal(usage.committedJpy, 0); assert.equal(usage.actualJpy, kind === 'image' ? 30 : 0);
        });
    }
    await check('legacy deleted records migrate once and monthly usage reads only the ledger', async (f) => {
        const { take } = await history(f, 'image', 'completed', 30, true);
        const legacyPath = path.join(f.operations.dataDirectory, 'budget/deleted.json');
        await mkdir(path.dirname(legacyPath), { recursive: true });
        await writeFile(legacyPath, JSON.stringify({ entries: [
            { id: JSON.stringify(['openai', 'old-completed-job']), chargedAt: new Date().toISOString(), estimatedJpy: 30, actualJpy: 25, isPending: false, isUnsettled: true },
            { id: JSON.stringify(['modelark', 'old-pending-job']), chargedAt: new Date().toISOString(), estimatedJpy: 40, isPending: true, isUnsettled: false },
            { id: JSON.stringify([take.engine.engineId, take.job.engineJobId]), chargedAt: new Date().toISOString(), estimatedJpy: 40, isPending: true, isUnsettled: false },
            { id: JSON.stringify([take.engine.engineId, take.id]), chargedAt: new Date().toISOString(), estimatedJpy: 40, isPending: true, isUnsettled: false },
        ] }));
        await f.operations.initializeBudget(); await f.operations.initializeBudget();
        await assert.rejects(access(legacyPath), { code: 'ENOENT' });
        f.operations.listGenerationTakes = async () => { throw new Error('Monthly usage must not scan projects'); };
        assert.deepEqual(await f.operations.monthlyUsage(), { actualJpy: 55, committedJpy: 40, monthlyLimitJpy: null });
        assert.equal(JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8')).entries.length, 3);
    });
    await check('unapproved reservations stay outside the ledger, approved groups have one entry', async (f) => {
        const session = await f.operations.createSession(f.project.id, 'Reservations', undefined, 'image');
        const reserved = await f.operations.reserveGeneration(f.project.id, session.id);
        await f.operations.cancelGeneration(f.project.id, session.id, reserved.id);
        await f.operations.initializeBudget();
        await assert.rejects(access(path.join(f.operations.dataDirectory, 'budget/ledger.json')), { code: 'ENOENT' });
        const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 } };
        const quote = await f.operations.estimateGeneration(f.project.id, session.id, composition);
        const take = await f.operations.generate(f.project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        let ledger = JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8'));
        assert.equal(ledger.entries.length, 1); assert.equal(ledger.entries[0].phase, 'pending');
        assert.equal(ledger.entries[0].approvedAt, take.approval.approvedAt);
        await f.operations.changeSession(f.project.id, session.id, (data) => { const target = data.takes.find((item) => item.id === take.id); target.status = 'generating'; target.job = { engineJobId: 'accepted-job', submittedAt: new Date().toISOString() }; });
        ledger = JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8'));
        assert.equal(ledger.entries.length, 1); assert.equal(ledger.entries[0].engineJobId, 'accepted-job');
    });
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    for (const result of results) console.log(`${result.passed ? 'PASS' : 'FAIL'}: ${result.name}${result.error ? '\n' + result.error : ''}`);
    console.log(`Budget ledger evidence: ${directory}`);
    if (results.some((result) => !result.passed)) process.exitCode = 1;
} finally { loader.unregister(); }
