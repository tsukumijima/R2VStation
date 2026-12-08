import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { errors } from 'patchright';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'engine-recovery' });
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { RunwayBrowser, RunwayError } = await loader.import('../app/.server/engines/runway.ts', import.meta.url);
const { HeadlessBrowser } = await loader.import('../app/.server/headless-browser.ts', import.meta.url);
// Chrome は Windows の失敗ログオンを記録させないテスト共通の起動口から起動する
const { launchBrowser } = await loader.import('../tests/helpers/browser.ts', import.meta.url);
const { TransientPollError } = await loader.import('../app/.server/engines/adapter.ts', import.meta.url);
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
    for (const engineId of ['runway-credits', 'fal', 'modelark']) {
        const take = { id: randomUUID(), createdAt: new Date().toISOString(), engine: { ...engine, engineId, model: engineId === 'fal' ? engine.model : 'seedance-2.5' }, status: 'completed', cost: { estimatedJpy: 600 }, job: { completedAt: new Date().toISOString() } };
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
    draft.engine = { ...draft.engine, engineId: 'runway-credits', model: 'seedance-2.5', resolution: '720p' };
    await refresh.operations.changeSession(refresh.project.id, refresh.session.id, (session) => { session.draft = draft; });
    assert.equal((await refresh.operations.readSession(refresh.project.id, refresh.session.id)).session.referenceAvailability[0].isMissing, false);
    await refresh.operations.estimateGeneration(refresh.project.id, refresh.session.id);
    record('reference-refresh', { falMissingInViewAndEstimate: true, runwayRefreshesInBoth: true });

    // ファイル選択前の失敗から再送でき、既にアップロードされていれば ID の取得だけを再開する
    const upload = await fixture('upload');
    await mkdir(path.join(upload.data, 'runway'), { recursive: true });
    const cachePath = path.join(upload.data, 'runway/assets.json');
    const cache = { assets: [], folders: [{ projectID: upload.project.id, name: 'Sample Project', url: 'https://example.test/assets' }] };
    const filePath = path.join(upload.root, 'reference.png');
    await writeFile(filePath, 'reference');
    const uploadTake = { sentReferences: [{ refId: randomUUID(), kind: 'image', path: 'reference.png', identity: await identify(filePath) }] };
    const assetID = randomUUID();
    let isUploaded = false;
    let shouldFailUpload = true;
    let uploadCount = 0;
    /** Assets の確認・ファイル選択・詳細表示を模擬する。
     * @param isUpload アップロードボタンか
     * @returns 模擬した要素
     */
    const locator = (isUpload = false) => {
        return { filter: () => locator(), or: () => locator(), first: () => locator(), nth: () => locator(), getByRole: () => locator(),
            waitFor: async () => {}, click: async () => { if (isUpload) uploadCount++; }, dblclick: async () => {},
            getAttribute: async () => `https://example.test/?assetId=${assetID}`, inputValue: async () => 'reference.png', isVisible: async () => false };
    };
    const uploadPage = { url: () => 'https://example.test/assets', goto: async () => {}, waitForURL: async () => {}, getByRole: (_role, options) => locator(options?.name === 'Upload'), getByText: () => locator(),
        waitForEvent: async () => ({ setFiles: async () => { if (shouldFailUpload) throw Error('Simulated chooser failure'); isUploaded = true; } }) };
    const uploader = new RunwayBrowser(upload.config, upload.data, new HeadlessBrowser(upload.data));
    uploader.assetIDs = async () => isUploaded ? [assetID] : [];
    for (const isAlreadyUploaded of [false, true]) {
        await writeFile(cachePath, JSON.stringify(cache)); isUploaded = false; shouldFailUpload = true; uploadCount = 0;
        await assert.rejects(uploader.uploadReferences(uploadPage, uploadTake, upload.project, new URL('https://example.test/ai-tools/generate'), new AbortController().signal), /chooser/);
        isUploaded = isAlreadyUploaded; shouldFailUpload = false;
        await uploader.uploadReferences(uploadPage, uploadTake, upload.project, new URL('https://example.test/ai-tools/generate'), new AbortController().signal);
        assert.equal(uploadCount, isAlreadyUploaded ? 1 : 2);
        assert.equal(JSON.parse(await readFile(cachePath, 'utf8')).assets[0].assetID, assetID);
    }
    record('upload-recovery', { missingAssetUploaded: true, existingAssetReused: true });

    // 完了確認中の時間切れは再試行し、DOM の不一致や受付不明のエラーも区別する
    const pollingHeadless = new HeadlessBrowser(refresh.data);
    pollingHeadless.context = {}; pollingHeadless.page = { isClosed: () => false, screenshot: async () => {},
        context: () => ({ newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }) };
    const polling = new RunwayBrowser(refresh.config, refresh.data, pollingHeadless);
    for (const error of [new Error('page.goto: net::ERR_INTERNET_DISCONNECTED'), new errors.TimeoutError('page.goto: Timeout 30000ms exceeded.')]) {
        await assert.rejects(polling.operate(new AbortController().signal, async (_page, setStep) => { setStep('poll'); throw error; }), TransientPollError);
    }
    await assert.rejects(polling.operate(new AbortController().signal, async (_page, setStep) => { setStep('poll'); throw new Error('Unexpected result DOM'); }), RunwayError);
    await assert.rejects(polling.operate(new AbortController().signal, async (_page, setStep) => { setStep('submit'); throw new errors.TimeoutError('locator.click: Timeout'); }), RunwayError);
    await assert.rejects(polling.operate(new AbortController().signal, async (_page, setStep) => { setStep('submit'); throw new RunwayError('submit', 'Unknown submission', undefined, true); }), (error) => error instanceof RunwayError && error.isSubmissionUnknown);
    const pendingTake = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } };
    const fakeOperations = { config: refresh.config, changeSession: async (_project, _session, change) => { await change({ takes: [pendingTake] }); } };
    const runner = new GenerationRunner(fakeOperations, refresh.data);
    await runner.run({ take: pendingTake }, { poll: async () => { throw new TransientPollError('Offline'); } });
    assert.equal(pendingTake.status, 'generating'); assert.ok(runner.pollRetryAt.has(pendingTake.id));
    record('transient-poll', { retryScheduled: true, unknownSubmissionPreserved: true, domFailureStillPermanent: true });

    // 同じセッションの先頭でプロンプト入力に失敗しても、次の走査で後続の動画を準備できる
    const queued = ['seedance-2.5-flash', 'seedance-2.0'].map((model) => ({
        id: randomUUID(), status: 'queued', engine: { ...engine, model, engineId: 'runway-unlimited' },
    }));
    const attempted = [];
    const queueRunner = new GenerationRunner({
        config: refresh.config, materials: { refresh: async () => {} },
        listGenerationTakes: async () => queued.map((take) => ({ take, projectID: refresh.project.id, sessionID: refresh.session.id })),
        listProjects: async () => ({ projects: [refresh.project] }),
        changeSession: async (_project, _session, change) => { const session = { takes: queued }; change(session); return session; },
        adapters: [{ id: 'runway-unlimited', submit: async (take) => {
            attempted.push(take.id);
            throw new RunwayError(take === queued[0] ? 'prompt' : 'capacity', 'Preparation stopped');
        } }],
    }, refresh.data);
    for (const take of queued) {
        await queueRunner.dispatch();
        await Promise.all(queueRunner.running.values());
        assert.equal(attempted.at(-1), take.id);
    }
    assert.deepEqual(attempted, queued.map((take) => take.id));
    assert.equal(queued[0].status, 'failed');
    assert.equal(queued[0].job.error.step, 'prompt');
    assert.equal(queued[1].status, 'queued');
    record('prompt-failure', { nextTakeStarted: true, capacityWaitRetained: true });

    // HTML だけ読み込めた別セッションへ移動し、結果行を待つ時間切れを実際の Locator で再現する
    const mockBrowser = await launchBrowser();
    try {
        const context = await mockBrowser.newContext();
        context.setDefaultTimeout(500);
        let html = '<textarea aria-label="Prompt"></textarea><button aria-label="Feed view" aria-pressed="true"></button>';
        await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
        const mockPage = await context.newPage();
        await mockPage.goto('https://example.test/?sessionId=other');
        const loadingHeadless = new HeadlessBrowser(refresh.data);
        loadingHeadless.context = context; loadingHeadless.page = mockPage;
        const loading = new RunwayBrowser(refresh.config, refresh.data, loadingHeadless);
        const recordedJob = { sessionUrl: 'https://example.test/?sessionId=recorded', state: 'accepted', previousIndexes: [], resultIndex: 0 };
        loading.readJob = async () => recordedJob;
        await assert.rejects(loading.poll(pendingTake.job.engineJobId, new AbortController().signal), TransientPollError);
        assert.equal(mockPage.url(), recordedJob.sessionUrl);
        const sameJobID = pendingTake.job.engineJobId;
        await runner.run({ take: pendingTake }, { poll: (id, signal) => {
            assert.equal(id, sameJobID);
            return loading.poll(id, signal);
        } });
        assert.equal(pendingTake.status, 'generating'); assert.equal(pendingTake.job.engineJobId, sameJobID);
        assert.ok(runner.pollRetryAt.has(pendingTake.id));

        // 結果行とサムネイルが読み込めた一覧に該当番号がなければ、履歴の確認を求める
        html += '<div data-testid="virtuoso-scroller"><div data-item-index="0"><button>Result</button></div></div>' +
            '<div data-item-index="0"><div data-output-mode="video"><button>Cancel</button></div></div>';
        await mockPage.reload();
        recordedJob.resultIndex = 1;
        await assert.rejects(loading.poll(sameJobID, new AbortController().signal), error => error instanceof RunwayError && /結果を見つけられません/.test(error.message));
        recordedJob.resultIndex = 0;
        assert.equal((await loading.poll(sameJobID, new AbortController().signal)).status, 'running');
        record('result-row-loading', { timeoutIsTransient: true, sameJobRetained: true, loadedMissingResultIsPermanent: true, loadedResultResumes: true });

        // Runway が貼り付け時に作る段落・空行・チップを、長文と繰り返す参照番号で照合する
        const first = '冒頭の段落を改行まで保持します。'.repeat(40);
        const prompt = first + '\n\n本文@Image 2と @Image 1 @Image 2\n末尾\n';
        const ids = { '@Image 1': randomUUID(), '@Image 2': randomUUID(), '@Audio 1': randomUUID() };
        await mockPage.setContent('<div contenteditable="true" role="textbox" aria-label="Prompt"></div>');
        await mockPage.evaluate(({ first, prompt, ids }) => {
            const editor = document.querySelector('[contenteditable]');
            for (const label of Object.keys(ids)) {
                const remove = document.createElement('button');
                remove.setAttribute('aria-label', 'Remove ' + label.slice(1));
                document.body.append(remove);
            }
            /** 入力欄に表示する参照チップを作る。
             * @param label 添付素材の参照番号
             * @returns 表示名とアセット ID を持つチップの HTML
             */
            const chip = (label) => `<span contenteditable="false" data-reference="${label}" data-asset-id="${ids[label]}">${label.slice(1)}</span>`;
            editor.addEventListener('paste', (event) => {
                event.preventDefault();
                const text = event.clipboardData.getData('text/plain');
                if (text === prompt) editor.innerHTML = `<p>${first}</p><p><br></p><p>本文${chip('@Image 2')}と ${chip('@Image 1')} ${chip('@Image 2')}</p><p>末尾</p><p><br></p>`;
                else if (text === '@Audio 1') editor.innerHTML = `<p>${chip(text)}</p>`;
                else editor.textContent = text;
            });
        }, { first, prompt, ids });
        const labels = Object.keys(ids);
        const references = Object.entries(ids).map(([label, assetID]) => ({ label, assetID }));
        await loading.writePrompt(mockPage, prompt, labels);
        assert.equal(await loading.readPrompt(mockPage), prompt);
        assert.deepEqual(await loading.readReferenceAssetIDs(mockPage), references);
        assert.equal(await loading.readPrompt(mockPage), prompt);
        await assert.rejects(loading.writePrompt(mockPage, '未変換の @Image 1', labels), /チップ/);
        await loading.writePrompt(mockPage, prompt, labels);

        // 旧フィードの受付照合も、本文に登場しない添付素材まで検査する
        await mockPage.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button aria-label="Feed view" aria-pressed="true"></button>' +
            '<div data-testid="virtuoso-scroller"><div data-item-index="0"><div data-output-mode="video"><span>Seedance 2.5</span><button>Reuse settings</button></div></div></div>'));
        const job = { sessionUrl: mockPage.url(), state: 'attempted', previousIndexes: [], expectedModel: 'Seedance 2.5', inputPrompt: prompt, inputReferences: references };
        assert.ok(await loading.resultOnPage(mockPage, job));
        await assert.rejects(loading.resultOnPage(mockPage, { ...job, inputReferences: references.map((item, index) => index ? { ...item, assetID: randomUUID() } : item) }), /参照/);
        record('reference-asset-ids', { multilinePromptRestored: true, repeatedMentionsChecked: true, unmentionedAudioChecked: true, differentAssetRejected: true });

        // ビューワーのボタン名と実ファイルの拡張子は、元動画の形式によって異なる
        const generationKey = randomUUID();
        const videoID = randomUUID();
        loading.readJob = async () => ({ ...recordedJob, resultGenerationKey: generationKey, resultAssetIDs: [videoID], outputKind: 'video' });
        for (const [button, extension] of [['Download', '.mp4'], ['Download MOV', '.mov']]) {
            await mockPage.setContent(`<div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>
                <section data-generation-key="${generationKey}"><div role="button" data-asset-id="${videoID}">Video</div>
                <button onclick="document.querySelector('dialog').showModal()">Open in lightbox</button></section>
                <dialog aria-label="Asset viewer"><a role="button" href="data:application/octet-stream,fixture" download="output${extension}">${button}</a>
                <button onclick="document.querySelector('dialog').close()">Close lightbox</button></dialog>`);
            const destination = path.join(directory, 'download' + extension);
            assert.equal(await loading.download('runway:' + sameJobID, destination, new AbortController().signal), extension);
            assert.equal(await readFile(destination, 'utf8'), 'fixture');
        }
        record('video-download', { mp4Downloaded: true, movDownloaded: true });

        // Runway の生成枠が満杯の間は、ボタンがフォーカス可能でも受付処理へ進まない
        await mockPage.setContent('<button data-soft-disabled="true">Generate</button><div role="tooltip">Please wait, or switch to Credits</div>');
        loading.readJob = async () => undefined;
        loading.prepareOnPage = async () => ({ sessionUrl: mockPage.url(), state: 'prepared', previousIndexes: [] });
        await assert.rejects(loading.submit(queued[1], new AbortController().signal, undefined, () => assert.fail('Submission started at capacity')),
            (error) => error instanceof RunwayError && error.step === 'capacity');
        record('unlimited-capacity', { softDisabledWaitsBeforeSubmission: true });
    } finally { await mockBrowser.close(); }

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
    const state = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } };
    await mkdir(shutdown.data, { recursive: true });
    await writeFile(path.join(shutdown.data, 'config.json'), JSON.stringify(shutdown.config));
    try {
        process.env.R2VSTATION_DATA_DIR = shutdown.data;
        GenerationRunner.prototype.start = async function () {
            this.operations.changeSession = async (_project, _session, change) => { await change({ takes: [state] }); };
            const work = this.run({ take: state }, { poll: () => new Promise((_resolve, reject) => { releasePoll = () => reject(new RunwayError('poll', 'Browser closed')); }) });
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
