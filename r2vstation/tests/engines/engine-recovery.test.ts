import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { chromium, errors } from 'patchright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';


import { generationBudgetEntry, recordBudgetEntries } from '~/.server/budget';
import { listSessions } from '~/.server/catalog';
import { configSchema, type Config } from '~/.server/config';
import { TransientPollError } from '~/.server/engines/adapter';
import { FalAdapter, falRequestMaxBytes } from '~/.server/engines/providers/fal/adapter';
import { ReferenceDelivery } from '~/.server/engines/references';
import { RunwayBrowser, RunwayError } from '~/.server/engines/runway';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { respond } from '~/.server/route-handlers';
import { startServices } from '~/.server/services';
import { FileSync } from '~/.server/sync';

import { operationsInternals, runnerInternals } from '../helpers/internals';
import { runwayInternals, type RunwayJobRecord } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';

import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Composition, Reference, Take } from '~/.server/schema';


const directory = await createTempDirectory('engine-recovery');
const engine: EngineSettings = { engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '768p', ratio: '16:9', duration: 10, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample prompt' }]] }] } } as Composition;
const syncs: FileSync[] = [];

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** 一時作品を作り、監視やエンジンの投入を起動せずに操作層を組み立てる。
 * @param name ケースの名前
 * @returns 一時作品と操作層
 */
async function createFixture(name: string) {
    const root = path.join(directory, name, 'projects');
    const data = path.join(directory, name, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, budget: { monthlyLimitJpy: 100 } });
    const sync = new FileSync(root);
    syncs.push(sync);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    return { root, data, config, sync, operations, project, session, sessionPath: path.join(root, session.path) };
}

beforeAll(() => {
    // 課金 API への通信を拒否し、為替だけ固定値で返す (2026年10月31日までは予約後の相場の変動を再現する低い値)
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        if (String(input) !== 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY') throw new Error(`Unexpected outbound HTTP: ${String(input)}`);
        const date = new Date().toISOString().slice(0, 10);
        return Response.json({ date, rates: { JPY: date <= '2026-10-31' ? 97.5 : 150 } });
    });
});

afterAll(async () => {
    vi.unstubAllGlobals();
    for (const sync of syncs) await sync.close();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe('予算と予約', () => {
    // 実績額のない完了分は全課金エンジンで残り、実績額があれば二重計上にならない
    it.each(['runway-credits', 'fal', 'modelark'] as const)('%s の実績額のない完了分は確保額として残り、実績額が付けば二重に数えない', async (engineId) => {
        const take = { id: randomUUID(), createdAt: new Date().toISOString(), engine: { ...engine, engineId, model: engineId === 'fal' ? engine.model : 'seedance-2.5' }, status: 'completed', cost: { estimatedJpy: 600 }, job: { completedAt: new Date().toISOString() } } as Take;
        // 正本を走査せず、指定したテイクだけを返す操作層を作る
        const operations = Object.create(Operations.prototype) as Mutable<Operations>;
        operations.config = { budget: { monthlyLimitJpy: 1000 } } as Config;
        operations.dataDirectory = path.join(directory, 'budget-data', engineId);
        operations.listGenerationTakes = async () => [{ take }] as never;
        await operations.initializeBudget();
        expect((await operations.monthlyUsage()).committedJpy).toBe(600);
        await expect(operationsInternals(operations as Operations).checkGenerationBudget(600, 600, true)).rejects.toThrow(/上限/);
        take.cost!.actualJpy = 590;
        await recordBudgetEntries(operations.dataDirectory, [generationBudgetEntry(take)!]);
        expect(await operations.monthlyUsage()).toEqual({ actualJpy: 590, committedJpy: 0, monthlyLimitJpy: 1000 });
    });

    // 相場の更新をまたいだ予約は更新額で承認し直し、月の上限も更新額で判定する
    it('相場の更新をまたいだ予約は更新後の見積もりで承認し直し、月の上限も更新後の額で判定する', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-10-31T12:00:00+09:00'));
        const reserved = await createFixture('reservation');
        const take = await reserved.operations.reserveGeneration(reserved.project.id, reserved.session.id);
        expect(take.cost?.estimatedJpy).toBe(78);
        vi.setSystemTime(new Date('2026-11-01T12:00:00+09:00'));
        // 見積もりが変わった承認は、画面へ更新後の金額を返す失敗の応答になる
        const response = await respond(() => reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 78)) as Response;
        expect(response.status).toBe(400);
        expect((await response.json()).estimatedJpy).toBe(120);
        let updated = (await reserved.operations.readSession(reserved.project.id, reserved.session.id)).session.takes[0];
        expect([updated.status, updated.cost?.estimatedJpy, updated.approval]).toEqual(['reserved', 120, undefined]);
        await expect(reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 120)).rejects.toThrow(/上限/);
        reserved.config.budget.monthlyLimitJpy = 200;
        await reserved.operations.approveReservation(reserved.project.id, reserved.session.id, take.id, 120);
        updated = (await reserved.operations.readSession(reserved.project.id, reserved.session.id)).session.takes[0];
        expect(updated.status).toBe('queued');
        expect(updated.approval?.estimateJpy).toBe(120);
    });
});

describe('セッションと参照の追随', () => {
    // 複製先は Runway の URL と受付中の記録を持たず、元のセッションは保持する
    it('複製先は Runway の URL と受付中の記録を持たず、元のセッションは保持する', async () => {
        const duplicate = await createFixture('duplicate');
        await duplicate.operations.changeSession(duplicate.project.id, duplicate.session.id, (session) => {
            session.runway = { sessionUrl: 'https://example.test/?sessionId=original', pendingTakeID: randomUUID() };
        });
        await duplicate.sync.scanProject(duplicate.project.path);
        const copy = duplicate.sessionPath + '-copy';
        await mkdir(copy);
        await copyFile(path.join(duplicate.sessionPath, 'Session.json'), path.join(copy, 'Session.json'));
        await duplicate.sync.scanProject(duplicate.project.path);
        const sessions = await listSessions(path.join(duplicate.root, duplicate.project.path));
        expect(sessions.find((item) => item.data.id === duplicate.session.id)?.data.runway).toBeTruthy();
        expect(sessions.find((item) => item.data.id !== duplicate.session.id)?.data.runway).toBeUndefined();
    });

    // 同じファイル ID の内容更新に対し、表示と見積もりが同じ可否を返す
    it('同じファイル ID の内容が変わったとき、表示と見積もりが同じ可否を返す', async () => {
        const refresh = await createFixture('reference-refresh');
        const referencePath = path.join(refresh.root, 'reference.png');
        await writeFile(referencePath, 'before');
        const reference: Reference = { refId: randomUUID(), kind: 'image', path: 'reference.png', identity: await identify(referencePath) };
        const draft = { ...composition, engine: { ...engine, model: 'minimax/h3/reference-to-video' }, references: [reference] } as Composition;
        await refresh.operations.changeSession(refresh.project.id, refresh.session.id, (session) => { session.draft = draft; });
        await writeFile(referencePath, 'after content change');
        expect((await refresh.operations.readSession(refresh.project.id, refresh.session.id)).session.referenceAvailability[0].isMissing).toBe(true);
        await expect(refresh.operations.estimateGeneration(refresh.project.id, refresh.session.id)).rejects.toThrow(/内容が変わって/);
        draft.engine = { ...draft.engine, engineId: 'runway-credits', model: 'seedance-2.5', resolution: '720p' };
        await refresh.operations.changeSession(refresh.project.id, refresh.session.id, (session) => { session.draft = draft; });
        expect((await refresh.operations.readSession(refresh.project.id, refresh.session.id)).session.referenceAvailability[0].isMissing).toBe(false);
        await refresh.operations.estimateGeneration(refresh.project.id, refresh.session.id);
    });
});

describe('Runway の自動操作', () => {
    // 本文にない音声も既存の参照チップから読み、照合後のプロンプトを復元する
    it('本文にない参照も参照チップから読み、照合後にプロンプトを元へ戻す', async () => {
        const f = await createFixture('reference-asset-ids');
        const assetIDs: Record<string, string> = { '@Image 1': randomUUID(), '@Audio 1': randomUUID() };
        let prompt = 'Only @Image 1 is mentioned';
        const browser = new RunwayBrowser(f.config, f.data);
        const internals = runwayInternals(browser);
        internals.readPrompt = async () => prompt;
        const referenceChip = { evaluateAll: async () => [{ label: '@Image 1', assetID: assetIDs['@Image 1'] }], last: () => ({ evaluate: async () => {} }) };
        const chipPage = {
            keyboard: {
                insertText: async (value: string) => { prompt += value; },
                press: async (key: string) => { if (key === 'Backspace') prompt = prompt.slice(0, -1); },
            },
            getByRole: (role: string, { name }: { name?: RegExp } = {}) => role === 'textbox' ? {
                fill: async (value: string) => { prompt = value; },
                press: async () => {}, locator: () => referenceChip,
            } : role === 'option' ? {
                click: async () => {
                    const label = Object.keys(assetIDs).find((item) => name!.test(item.slice(1)))!;
                    prompt += label.slice(1) + ' ';
                },
            } : { evaluateAll: async () => Object.keys(assetIDs) },
            locator: () => ({ filter: () => ({ waitFor: async () => {}, getAttribute: async () => assetIDs[prompt.trim()] }) }),
        };
        const references = await internals.readReferenceAssetIDs(chipPage);
        expect(references).toEqual(Object.entries(assetIDs).map(([label, assetID]) => ({ label, assetID })));
        expect(prompt).toBe('Only @Image 1 is mentioned');
        const row = { getByText: () => ({ waitFor: async () => {} }), getByRole: () => ({ click: async () => {} }), locator: () => ({ count: async () => 0 }), count: async () => 1 };
        const feedView = { waitFor: async () => {}, getAttribute: async () => 'true' };
        const page = {
            url: () => 'https://example.test/?sessionId=fixture', locator: () => ({}),
            getByRole: (role: string) => role === 'radio' ? { or: () => ({ first: () => feedView }), isVisible: async () => false } : feedView,
        };
        internals.resultRows = () => ({ first: () => ({ waitFor: async () => {} }), and: () => row });
        internals.lastResultIndex = async () => 0;
        internals.readReferenceAssetIDs = async () => references;
        const job: RunwayJobRecord = { sessionUrl: page.url(), state: 'attempted', previousIndexes: [], expectedModel: 'Seedance 2.5', inputPrompt: prompt, inputReferences: references };
        expect(await internals.resultOnPage(page, job)).toBeTruthy();
        await expect(internals.resultOnPage(page, { ...job, inputReferences: references.map((item, index) => index ? { ...item, assetID: randomUUID() } : item) })).rejects.toThrow(/参照/);
    });

    // ファイル選択前の失敗から再送でき、既にアップロードされていれば ID の取得だけを再開する
    it.each([false, true])('ファイル選択の失敗後に再送し、アップロード済み (%s) なら ID の取得だけを再開する', async (isAlreadyUploaded) => {
        const upload = await createFixture(`upload-${isAlreadyUploaded}`);
        await mkdir(path.join(upload.data, 'runway'), { recursive: true });
        const cachePath = path.join(upload.data, 'runway/assets.json');
        await writeFile(cachePath, JSON.stringify({ assets: [], folders: [{ projectID: upload.project.id, name: 'Sample Project', url: 'https://example.test/assets' }] }));
        const filePath = path.join(upload.root, 'reference.png');
        await writeFile(filePath, 'reference');
        const uploadTake = { sentReferences: [{ refId: randomUUID(), kind: 'image', path: 'reference.png', identity: await identify(filePath) }] } as Partial<Take>;
        const assetID = randomUUID();
        let isUploaded = false;
        let shouldFailUpload = true;
        let uploadCount = 0;
        /** Assets の確認・ファイル選択・詳細表示を模擬する。
         * @param isUpload アップロードボタンか
         * @returns 模擬した要素
         */
        const locator = (isUpload = false): Record<string, unknown> => ({
            filter: () => locator(), or: () => locator(), first: () => locator(), nth: () => locator(), getByRole: () => locator(),
            waitFor: async () => {}, click: async () => { if (isUpload) uploadCount++; }, dblclick: async () => {},
            getAttribute: async () => `https://example.test/?assetId=${assetID}`, inputValue: async () => 'reference.png', isVisible: async () => false,
        });
        const uploadPage = {
            url: () => 'https://example.test/assets', goto: async () => {}, waitForURL: async () => {},
            getByRole: (_role: string, options?: { name?: string }) => locator(options?.name === 'Upload'), getByText: () => locator(),
            waitForEvent: async () => ({
                setFiles: async () => {
                    if (shouldFailUpload) throw Error('Simulated chooser failure');
                    isUploaded = true;
                },
            }),
        };
        const uploader = runwayInternals(new RunwayBrowser(upload.config, upload.data));
        uploader.assetIDs = async () => isUploaded ? [assetID] : [];
        const homeUrl = new URL('https://example.test/ai-tools/generate');
        await expect(uploader.uploadReferences(uploadPage, uploadTake, upload.project, homeUrl, new AbortController().signal)).rejects.toThrow(/chooser/);
        isUploaded = isAlreadyUploaded;
        shouldFailUpload = false;
        await uploader.uploadReferences(uploadPage, uploadTake, upload.project, homeUrl, new AbortController().signal);
        expect(uploadCount).toBe(isAlreadyUploaded ? 1 : 2);
        expect(JSON.parse(await readFile(cachePath, 'utf8')).assets[0].assetID).toBe(assetID);
    });

    // 完了確認中の時間切れは再試行し、DOM の不一致や受付不明のエラーも区別する
    it('完了確認中の時間切れと通信断は再試行にし、DOM の不一致と受付不明は区別する', async () => {
        const f = await createFixture('transient-poll');
        const polling = runwayInternals(new RunwayBrowser(f.config, f.data));
        polling.context = {};
        polling.page = {
            isClosed: () => false, screenshot: async () => {},
            context: () => ({ newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }),
        };
        const signal = () => new AbortController().signal;
        for (const error of [new Error('page.goto: net::ERR_INTERNET_DISCONNECTED'), new errors.TimeoutError('page.goto: Timeout 30000ms exceeded.')]) {
            await expect(polling.operate(signal(), async (_page, setStep) => { setStep('poll'); throw error; })).rejects.toBeInstanceOf(TransientPollError);
        }
        await expect(polling.operate(signal(), async (_page, setStep) => { setStep('poll'); throw new Error('Unexpected result DOM'); })).rejects.toBeInstanceOf(RunwayError);
        await expect(polling.operate(signal(), async (_page, setStep) => { setStep('submit'); throw new errors.TimeoutError('locator.click: Timeout'); })).rejects.toBeInstanceOf(RunwayError);
        const unknown = await polling.operate(signal(), async (_page, setStep) => { setStep('submit'); throw new RunwayError('submit', 'Unknown submission', undefined, true); }).catch((error: unknown) => error);
        expect(unknown instanceof RunwayError && unknown.isSubmissionUnknown).toBe(true);
        const pendingTake = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } } as Take;
        const fakeOperations = { config: f.config, changeSession: async (_project: string, _session: string, change: (session: { takes: Take[] }) => Promise<void>) => { await change({ takes: [pendingTake] }); } };
        const runner = new GenerationRunner(fakeOperations as never, f.data);
        await runnerInternals(runner).run({ take: pendingTake } as never, { poll: async () => { throw new TransientPollError('Offline'); } });
        expect(pendingTake.status).toBe('generating');
        expect(runnerInternals(runner).pollRetryAt.has(pendingTake.id)).toBe(true);
    });

    // HTML だけ読み込めた別セッションへ移動し、結果行を待つ時間切れを実際の Locator で再現する
    it('結果行の読み込み待ちの時間切れは同じジョブで再試行し、読み込めた一覧に結果がなければ止める', async () => {
        const f = await createFixture('result-row-loading');
        const pendingTake = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } } as Take;
        const fakeOperations = { config: f.config, changeSession: async (_project: string, _session: string, change: (session: { takes: Take[] }) => Promise<void>) => { await change({ takes: [pendingTake] }); } };
        const runner = new GenerationRunner(fakeOperations as never, f.data);
        const mockBrowser = await chromium.launch({ channel: 'chrome', headless: true });
        try {
            const context = await mockBrowser.newContext();
            context.setDefaultTimeout(500);
            let html = '<textarea aria-label="Prompt"></textarea><button aria-label="Feed view" aria-pressed="true"></button>';
            await context.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: html }));
            const mockPage = await context.newPage();
            await mockPage.goto('https://example.test/?sessionId=other');
            const loading = new RunwayBrowser(f.config, f.data);
            runwayInternals(loading).context = context;
            runwayInternals(loading).page = mockPage;
            const recordedJob: RunwayJobRecord = { sessionUrl: 'https://example.test/?sessionId=recorded', state: 'accepted', previousIndexes: [], resultIndex: 0 };
            runwayInternals(loading).readJob = async () => recordedJob;
            const sameJobID = pendingTake.job!.engineJobId!;
            await expect(loading.poll(sameJobID, new AbortController().signal)).rejects.toBeInstanceOf(TransientPollError);
            expect(mockPage.url()).toBe(recordedJob.sessionUrl);
            await runnerInternals(runner).run({ take: pendingTake } as never, {
                poll: (id: string, signal: AbortSignal) => {
                    expect(id).toBe(sameJobID);
                    return loading.poll(id, signal);
                },
            });
            expect(pendingTake.status).toBe('generating');
            expect(pendingTake.job?.engineJobId).toBe(sameJobID);
            expect(runnerInternals(runner).pollRetryAt.has(pendingTake.id)).toBe(true);
            // 結果行とサムネイルが読み込めた一覧に該当番号がなければ、履歴の確認を求める
            html += '<div data-testid="virtuoso-scroller"><div data-item-index="0"><button>Result</button></div></div>' +
                '<div data-item-index="0"><div data-output-mode="video"><button>Cancel</button></div></div>';
            await mockPage.reload();
            recordedJob.resultIndex = 1;
            const missing = await loading.poll(sameJobID, new AbortController().signal).catch((error: unknown) => error);
            expect(missing instanceof RunwayError && /結果を見つけられません/.test(missing.message)).toBe(true);
            recordedJob.resultIndex = 0;
            expect((await loading.poll(sameJobID, new AbortController().signal)).status).toBe('running');
        } finally {
            await mockBrowser.close();
        }
    });
});

describe('fal の送信容量', () => {
    // 容量の大きい参照はスパースファイルで再現し、Base64 に展開される前に拒否されることを確認する
    it('大きすぎる参照と本文を Base64 に展開する前に拒否し、大きな本文の送信には長い期限を使う', async () => {
        const size = await createFixture('sizes');
        const delivery = new ReferenceDelivery('unused');
        for (const [kind, megabytes] of [['audio', 16], ['video', 201], ['video', 49]] as const) {
            const name = `${kind}-${megabytes}.${kind === 'audio' ? 'wav' : 'mp4'}`;
            const source = path.join(size.root, name);
            await writeFile(source, '');
            await truncate(source, megabytes * 1024 * 1024);
            const ref: Reference = { refId: randomUUID(), kind, path: name, identity: await identify(source) };
            await expect(new FalAdapter({ config: size.config, dataDirectory: size.data }).prepareReferences([ref], { delivery, signal: new AbortController().signal })).rejects.toThrow(/参照のファイルが大きすぎます/);
        }
        const fal = new FalAdapter({ config: configSchema.parse({ projectsRoot: size.root, fal: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:1' } }), dataDirectory: size.data });
        let submittedTimeout = 0;
        // 実際の送信の代わりに、送信に使う期限だけを記録する
        (fal as unknown as { request: (...args: unknown[]) => Promise<unknown> }).request = async (_suffix, _init, _schema, timeout) => {
            submittedTimeout = timeout as number;
            return { request_id: 'mock' };
        };
        await fal.submit({ engine: { ...engine, model: 'minimax/h3/reference-to-video' }, sentPrompt: 'Sample' } as Take, [{ kind: 'image', url: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) }], undefined, new AbortController().signal);
        expect(submittedTimeout).toBeGreaterThan(30000);
        await expect(fal.submit({ engine, sentPrompt: 'A'.repeat(falRequestMaxBytes) } as Take, [], undefined, new AbortController().signal)).rejects.toThrow(/参照のファイルが大きすぎます/);
    });
});

describe('起動と終了', () => {
    // 起動失敗の後始末がブラウザを閉じても、生成中の状態は再起動へ引き継がれる
    it('起動に失敗した後始末でブラウザを閉じても、生成中の状態を残す', async () => {
        const shutdown = await createFixture('shutdown');
        let releasePoll: (() => void) | undefined;
        const state = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } } as Take;
        await mkdir(shutdown.data, { recursive: true });
        await writeFile(path.join(shutdown.data, 'config.json'), JSON.stringify(shutdown.config));
        vi.stubEnv('R2VSTATION_DATA_DIR', shutdown.data);
        // 起動の途中で、完了確認中のテイクを残したまま失敗させる
        vi.spyOn(GenerationRunner.prototype, 'start').mockImplementation(async function (this: GenerationRunner) {
            const internals = runnerInternals(this);
            (this as unknown as { operations: Operations }).operations.changeSession = (async (_project: string, _session: string, change: (session: { takes: Take[] }) => Promise<void>) => { await change({ takes: [state] }); }) as never;
            const work = internals.run({ take: state } as never, { poll: () => new Promise((_resolve, reject) => { releasePoll = () => reject(new RunwayError('poll', 'Browser closed')); }) });
            internals.running.set(state.id, work);
            throw Error('Simulated startup failure');
        });
        vi.spyOn(RunwayBrowser.prototype, 'close').mockImplementation(async () => { releasePoll?.(); });
        await expect(startServices(path.join(directory, 'shutdown'))).rejects.toThrow(/Simulated startup failure/);
        expect(state.status).toBe('generating');
    });
});
