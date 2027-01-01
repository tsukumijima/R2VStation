import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'engine-recovery' });
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { HeadlessBrowser } = await loader.import('../app/.server/headless-browser.ts', import.meta.url);
const { FalAdapter, falRequestMaxBytes } = await loader.import('../app/.server/engines/providers/fal/adapter.ts', import.meta.url);
const { ReferenceDelivery } = await loader.import('../app/.server/engines/references.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { generationBudgetEntry, recordBudgetEntries } = await loader.import('../app/.server/budget.ts', import.meta.url);
const { identify } = await loader.import('../app/.server/fs.ts', import.meta.url);
const { listSessions } = await loader.import('../app/.server/catalog.ts', import.meta.url);
const { respond } = await loader.import('../app/.server/route-handlers.ts', import.meta.url);
const { startServices } = await loader.import('../app/.server/services.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-engine-recovery-'));
const originalFetch = global.fetch;
const RealDate = Date;
const results = [];
const engine = { engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '768p', ratio: '16:9', duration: 10, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample prompt' }]] }] } };

/** 課金 API への通信を拒否し、為替だけ固定値で返す (2026年10月31日までは予約後の相場の変動を再現する低い値)。
 * @param input 取得先
 * @returns 模擬した為替の応答
 */
global.fetch = async (input) => {
    assert.equal(String(input), 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY');
    const date = new Date().toISOString().slice(0, 10);
    return Response.json({ date, rates: { JPY: date <= '2026-10-31' ? 97.5 : 150 } });
};

/** 一時作品を作り、監視やエンジンの投入を起動せずに操作層を組み立てる。
 * @param name ケースの名前
 * @returns 一時作品と操作層
 */
async function fixture(name) {
    const root = path.join(directory, name, 'projects');
    const data = path.join(directory, name, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, budget: { monthlyLimitJpy: 100 } });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    return { root, data, config, sync, operations, project, session, sessionPath: path.join(root, session.path) };
}

/** 成功した検証を記録する。
 * @param name 確認した経路
 * @param details 観測した結果
 */
function record(name, details) {
    results.push({ check: name, ...details });
    console.log(JSON.stringify(results.at(-1)));
}

try {
    // 実績額のない完了分は全課金エンジンで残り、実績額があれば二重計上にならない
    for (const engineId of ['wavespeed', 'fal', 'modelark']) {
        const take = { id: randomUUID(), createdAt: new Date().toISOString(), engine: { ...engine, engineId, model: engineId === 'fal' ? engine.model : engineId === 'wavespeed' ? 'kwaivgi/kling-v4.5-preview/reference-to-video' : 'seedance-2.5' }, status: 'completed', cost: { estimatedJpy: 600 }, job: { completedAt: new Date().toISOString() } };
        const operations = Object.create(Operations.prototype);
        operations.config = { budget: { monthlyLimitJpy: 1000 } };
        operations.dataDirectory = path.join(directory, 'budget-data', engineId);
        operations.listGenerationTakes = async () => [{ take }];
        await operations.initializeBudget();
        assert.equal((await operations.monthlyUsage()).committedJpy, 600);
        await assert.rejects(operations.checkGenerationBudget(600, 600, true), /上限/);
        take.cost.actualJpy = 590;
        await recordBudgetEntries(operations.dataDirectory, [generationBudgetEntry(take)]);
        assert.deepEqual(await operations.monthlyUsage(), { actualJpy: 590, committedJpy: 0, monthlyLimitJpy: 1000 });
    }
    record('monthly-budget', { completedWithoutActualRetained: 3, actualNotCountedTwice: true });

    // 相場の更新をまたいだ予約は更新額で承認し直し、月の上限も更新額で判定する
    let now = '2026-10-31T12:00:00+09:00';
    global.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return new RealDate(now).getTime(); }
    };
    const reserved = await fixture('reservation');
    const take = await reserved.operations.reserveGeneration(reserved.project.id, reserved.session.id);
    assert.equal(take.cost.estimatedJpy, 78);
    now = '2026-11-01T12:00:00+09:00';
    const response = await respond(() => reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 78));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).estimatedJpy, 120);
    let updated = (await reserved.operations.readSession(reserved.project.id, reserved.session.id)).session.takes[0];
    assert.equal(updated.status, 'reserved'); assert.equal(updated.cost.estimatedJpy, 120); assert.equal(updated.approval, undefined);
    await assert.rejects(reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 120), /上限/);
    reserved.config.budget.monthlyLimitJpy = 200;
    await reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 120);
    updated = (await reserved.operations.readSession(reserved.project.id, reserved.session.id)).session.takes[0];
    assert.equal(updated.status, 'queued'); assert.equal(updated.approval.estimateJpy, 120);
    record('reservation-requote', { oldJpy: 78, newJpy: 120, staleApprovalRejected: true, newApprovalAccepted: true });
    global.Date = RealDate;

    // 複製先は Runway の URL と受付中の記録を持たず、元のセッションは保持する
    const duplicate = await fixture('duplicate');
    await duplicate.operations.changeSession(duplicate.project.id, duplicate.session.id, (session) => {
        session.runway = { sessionUrl: 'https://example.test/?sessionId=original', pendingTakeID: randomUUID() };
    });
    await duplicate.sync.scanProject(duplicate.project.path);
    const copy = duplicate.sessionPath + '-copy';
    await mkdir(copy); await copyFile(path.join(duplicate.sessionPath, 'Session.json'), path.join(copy, 'Session.json'));
    await duplicate.sync.scanProject(duplicate.project.path);
    const sessions = await listSessions(path.join(duplicate.root, duplicate.project.path));
    assert.ok(sessions.find((item) => item.data.id === duplicate.session.id).data.runway);
    assert.equal(sessions.find((item) => item.data.id !== duplicate.session.id).data.runway, undefined);
    record('duplicate-session', { originalRetained: true, copiedRunwayMappingRemoved: true });

    // 同じファイル ID の内容更新に対し、表示と見積もりが同じ可否を返す
    const refresh = await fixture('reference-refresh');
    const referencePath = path.join(refresh.root, 'reference.png');
    await writeFile(referencePath, 'before');
    const reference = { refId: randomUUID(), kind: 'image', path: 'reference.png', identity: await identify(referencePath) };
    const draft = { ...composition, engine: { ...engine, model: 'minimax/h3/reference-to-video' }, references: [reference] };
    await refresh.operations.changeSession(refresh.project.id, refresh.session.id, (session) => { session.draft = draft; });
    await writeFile(referencePath, 'after content change');
    assert.equal((await refresh.operations.readSession(refresh.project.id, refresh.session.id)).session.referenceAvailability[0].isMissing, true);
    await assert.rejects(refresh.operations.estimateGeneration(refresh.project.id, refresh.session.id), /内容が変わって/);

    record('reference-refresh', { falMissingInViewAndEstimate: true });

    // 容量の大きい参照はスパースファイルで再現し、Base64 に展開される前に拒否されることを確認する
    const size = await fixture('sizes');
    const delivery = new ReferenceDelivery('unused');
    for (const [kind, megabytes] of [['audio', 16], ['video', 201], ['video', 49]]) {
        const name = `${kind}-${megabytes}.${kind === 'audio' ? 'wav' : 'mp4'}`;
        const source = path.join(size.root, name);
        await writeFile(source, ''); await truncate(source, megabytes * 1024 * 1024);
        const ref = { refId: randomUUID(), kind, path: name, identity: await identify(source) };
        await assert.rejects(new FalAdapter({ config: size.config, dataDirectory: size.data }).prepareReferences([ref], { delivery, signal: new AbortController().signal }), /参照のファイルが大きすぎます/);
    }
    const fal = new FalAdapter({ config: configSchema.parse({ projectsRoot: size.root, fal: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:1' } }), dataDirectory: size.data });
    let submittedTimeout;
    fal.request = async (_suffix, _init, _schema, timeout) => { submittedTimeout = timeout; return { request_id: 'mock' }; };
    await fal.submit({ engine: { ...engine, model: 'minimax/h3/reference-to-video' }, sentPrompt: 'Sample' }, [{ kind: 'image', url: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) }], undefined, new AbortController().signal);
    assert.ok(submittedTimeout > 30000);
    await assert.rejects(fal.submit({ engine, sentPrompt: 'A'.repeat(falRequestMaxBytes) }, [], undefined, new AbortController().signal), /参照のファイルが大きすぎます/);
    record('fal-request-size', { oversizedAudioRejected: true, oversizedVideoRejected: true, encodedTotalRejected: true, jsonTotalRejected: true, uploadTimeoutMs: submittedTimeout });

    // 起動失敗の後始末がブラウザを閉じても、生成中の状態は再起動へ引き継がれる
    const shutdown = await fixture('shutdown');
    const originalStart = GenerationRunner.prototype.start;
    const originalClose = HeadlessBrowser.prototype.close;
    const originalDataDir = process.env.R2VSTATION_DATA_DIR;
    let releasePoll;
    const state = { id: randomUUID(), engine: { ...engine, engineId: 'modelark', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } };
    await mkdir(shutdown.data, { recursive: true });
    await writeFile(path.join(shutdown.data, 'config.json'), JSON.stringify(shutdown.config));
    try {
        process.env.R2VSTATION_DATA_DIR = shutdown.data;
        GenerationRunner.prototype.start = async function () {
            this.operations.changeSession = async (_project, _session, change) => { await change({ takes: [state] }); };
            const work = this.run({ take: state }, { poll: () => new Promise((_resolve, reject) => { releasePoll = () => reject(new Error('Browser closed')); }) });
            this.running.set(state.id, work);
            throw Error('Simulated startup failure');
        };
        HeadlessBrowser.prototype.close = async () => { releasePoll(); };
        await assert.rejects(startServices(path.join(directory, 'shutdown')), /Simulated startup failure/);
        assert.equal(state.status, 'generating');
    } finally {
        GenerationRunner.prototype.start = originalStart; HeadlessBrowser.prototype.close = originalClose;
        if (originalDataDir === undefined) delete process.env.R2VSTATION_DATA_DIR;
        else process.env.R2VSTATION_DATA_DIR = originalDataDir;
    }
    record('startup-shutdown', { generatingPreserved: true });
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`Evidence: ${directory}`);
} finally {
    global.fetch = originalFetch; global.Date = RealDate; loader.unregister();
}
