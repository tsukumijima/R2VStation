import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { errors } from 'patchright';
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
import { HeadlessBrowser } from '~/.server/headless-browser';
import { Operations } from '~/.server/operations';
import { respond } from '~/.server/route-handlers';
import { startServices } from '~/.server/services';
import { FileSync } from '~/.server/sync';

import { launchBrowser } from '../helpers/browser';
import { operationsInternals, runnerInternals } from '../helpers/internals';
import { headlessInternals, runwayInternals, type RunwayJobRecord } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';

import type { EngineAdapter } from '~/.server/engines/adapter';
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
        const uploader = runwayInternals(new RunwayBrowser(upload.config, upload.data, new HeadlessBrowser(upload.data)));
        uploader.assetIDs = async () => isUploaded ? [assetID] : [];
        const homeUrl = new URL('https://example.test/ai-tools/generate');
        await expect(uploader.uploadReferences(uploadPage, uploadTake, upload.project, homeUrl, new AbortController().signal)).rejects.toThrow(/chooser/);
        isUploaded = isAlreadyUploaded;
        shouldFailUpload = false;
        await uploader.uploadReferences(uploadPage, uploadTake, upload.project, homeUrl, new AbortController().signal);
        expect(uploadCount).toBe(isAlreadyUploaded ? 1 : 2);
        expect(JSON.parse(await readFile(cachePath, 'utf8')).assets[0].assetID).toBe(assetID);
    });

    // 完了確認中の時間切れ・通信断・再描画による要素の消失は再試行し、DOM の不一致や受付不明のエラーも区別する
    it('完了確認中の時間切れ・通信断・要素の消失は再試行にし、DOM の不一致と受付不明は区別する', async () => {
        const f = await createFixture('transient-poll');
        const headless = new HeadlessBrowser(f.data);
        headlessInternals(headless).context = {};
        headlessInternals(headless).page = {
            isClosed: () => false, screenshot: async () => {},
            context: () => ({ newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }),
        };
        const polling = runwayInternals(new RunwayBrowser(f.config, f.data, headless));
        const signal = () => new AbortController().signal;
        for (const error of [
            new Error('page.goto: net::ERR_INTERNET_DISCONNECTED'), new errors.TimeoutError('page.goto: Timeout 30000ms exceeded.'),
            new Error('locator.scrollIntoViewIfNeeded: Element is not attached to the DOM'),
        ]) {
            await expect(polling.operate(signal(), async (_page, setStep) => { setStep('poll'); throw error; })).rejects.toBeInstanceOf(TransientPollError);
        }
        await expect(polling.operate(signal(), async (_page, setStep) => { setStep('poll'); throw new Error('Unexpected result DOM'); })).rejects.toBeInstanceOf(RunwayError);
        await expect(polling.operate(signal(), async (_page, setStep) => { setStep('submit'); throw new errors.TimeoutError('locator.click: Timeout'); })).rejects.toBeInstanceOf(RunwayError);
        const unknown = await polling.operate(signal(), async (_page, setStep) => { setStep('submit'); throw new RunwayError('submit', 'Unknown submission', undefined, true); }).catch((error: unknown) => error);
        expect(unknown instanceof RunwayError && unknown.isSubmissionUnknown).toBe(true);
        const engineJobId = randomUUID();
        const pendingTake = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId } } as Take;
        const fakeOperations = { config: f.config, changeSession: async (_project: string, _session: string, change: (session: { takes: Take[] }) => Promise<void>) => { await change({ takes: [pendingTake] }); } };
        const runner = new GenerationRunner(fakeOperations as never, f.data);
        const adapter = {
            poll: vi.fn(async () => { throw new TransientPollError('Offline'); }),
            submit: vi.fn(),
        };
        await runnerInternals(runner).run({ take: pendingTake } as never, adapter);
        expect(pendingTake.status).toBe('generating');
        expect(runnerInternals(runner).pollRetryAt.has(pendingTake.id)).toBe(true);
        // 状態を確認できないまま再試行を使い切ったら、受付を保って生成枠を解放する
        for (let attempt = 0; pendingTake.status === 'generating' && attempt < 30; attempt++) {
            await runnerInternals(runner).run({ take: pendingTake } as never, adapter);
        }
        expect(pendingTake).toMatchObject({ status: 'failed', job: { engineJobId, error: { step: 'poll', message: expect.stringContaining('Offline') } } });
        expect(adapter.submit).not.toHaveBeenCalled();
    });

    // 同じセッションの先頭でプロンプト入力に失敗しても、次の走査で後続の動画を準備できる
    it('プロンプト入力の失敗時は無限に再試行せず失敗を記録し、後続の待機テイクを進める', async () => {
        const f = await createFixture('prompt-failure');
        const queued = ['seedance-2.5-flash', 'seedance-2.0'].map((model) => ({
            id: randomUUID(), status: 'queued', engine: { ...engine, model, engineId: 'runway-unlimited' },
        })) as Take[];
        const attempted: string[] = [];
        const queueRunner = new GenerationRunner({
            config: f.config, materials: { refresh: async () => {} },
            listGenerationTakes: async () => queued.map((take) => ({ take, projectID: f.project.id, sessionID: f.session.id })),
            listProjects: async () => ({ projects: [f.project] }),
            changeSession: async (_project: string, _session: string, change: (session: { takes: Take[] }) => void) => { const session = { takes: queued }; change(session); return session; },
            adapters: [{
                id: 'runway-unlimited',
                submit: async (take: Take) => {
                    attempted.push(take.id);
                    throw new RunwayError(take === queued[0] ? 'prompt' : 'capacity', 'Preparation stopped');
                },
            }],
        } as never, f.data);
        for (const take of queued) {
            await runnerInternals(queueRunner).dispatch();
            await Promise.all(runnerInternals(queueRunner).running.values());
            expect(attempted.at(-1)).toBe(take.id);
        }
        expect(attempted).toEqual(queued.map((take) => take.id));
        expect(queued[0].status).toBe('failed');
        expect(queued[0].job?.error?.step).toBe('prompt');
        expect(queued[1].status).toBe('queued');
    });

    it.each([
        ['runway-unlimited', undefined],
        ['runway-credits', undefined],
        ['runway-unlimited', 'references'],
        ['runway-unlimited', 'capacity'],
        ['runway-unlimited', 'popover'],
        ['runway-credits', 'settings'],
    ] as const)('%s で 2.5 の準備エラーが %s のとき、同じセッションの 2.0 も投入できる', async (engineID, failureStep) => {
        const fixture = await createFixture(`runway-retry-${engineID}-${failureStep}`);
        const now = new Date().toISOString();
        const takes: Take[] = ['seedance-2.5', 'seedance-2.0'].map((model, index) => ({
            id: randomUUID(), number: index + 1, version: 1, status: 'queued', origin: 'generated',
            engine: { ...engine, engineId: engineID, model, resolution: '720p' },
            approval: { via: 'ui', approvedAt: now, estimateJpy: 20 },
            queueKey: String(index), ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt: now,
        }));
        await fixture.operations.changeSession(fixture.project.id, fixture.session.id, (session) => { session.takes = takes; });
        const readTakes = async () => (await fixture.operations.readSession(fixture.project.id, fixture.session.id)).session.takes;
        const attempted: string[] = [];
        const submit: EngineAdapter['submit'] = async (take, _references, _draftID, _signal, _project, startSubmission) => {
            attempted.push(take.id);
            if (failureStep && take.id === takes[0].id) throw new RunwayError(failureStep, 'Preparation stopped');
            await startSubmission!();
            return { engineJobId: take.id };
        };
        fixture.operations.adapters.unshift({
            id: engineID, submit,
            poll: async (_jobID, signal) => {
                if (failureStep) return { status: 'failed', error: 'Mock generation ended' };
                return delay(100, { status: 'running' as const, progress: 0.49 }, { signal });
            },
            download: async () => { throw new Error('Unexpected download'); },
        });
        const runner = new GenerationRunner(fixture.operations, fixture.data);
        try {
            await runnerInternals(runner).dispatch();
            if (failureStep) {
                await Promise.all(runnerInternals(runner).running.values());
                expect((await readTakes())[0].status).toBe('queued');
                expect(runnerInternals(runner).pollRetryAt.get(takes[0].id)).toBeGreaterThan(Date.now());
            } else {
                await vi.waitFor(async () => expect((await readTakes())[0].status).toBe('generating'), { timeout: 5000 });
            }
            expect(attempted).toEqual([takes[0].id]);

            await runnerInternals(runner).dispatch();
            if (failureStep) {
                await Promise.all(runnerInternals(runner).running.values());
                expect((await readTakes())[0].status).toBe('queued');
            } else {
                await vi.waitFor(async () => {
                    const updated = await readTakes();
                    expect(updated.map(({ status }) => status)).toEqual(['generating', 'generating']);
                    expect(updated.map(({ job }) => job?.progress)).toEqual([0.49, 0.49]);
                }, { timeout: 5000 });
            }
            expect(attempted).toEqual(takes.map(({ id }) => id));
            expect((await readTakes())[1].job?.engineJobId).toBe(takes[1].id);
        } finally {
            await runner.close();
        }
    });

    it('同じ入力の先行テイクが仮キーを持つ間だけ、次の投入を準備段階で待機させる', async () => {
        const fixture = await createFixture('runway-provisional-receipt');
        const now = new Date().toISOString();
        const earlier: Take = {
            id: randomUUID(), number: 1, version: 1, origin: 'generated', status: 'generating',
            engine: { ...engine, engineId: 'runway-unlimited', model: 'seedance-2.0', resolution: '720p' },
            sentPrompt: 'Sample prompt', ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt: now,
        };
        const later: Take = { ...earlier, id: randomUUID(), number: 2, status: 'queued' };
        await fixture.operations.changeSession(fixture.project.id, fixture.session.id, (session) => { session.takes = [earlier, later]; });
        const jobs = path.join(fixture.data, 'runway/jobs');
        await mkdir(jobs, { recursive: true });
        const earlierJobPath = path.join(jobs, earlier.id + '.json');
        const earlierJob = {
            state: 'accepted', sessionUrl: 'https://example.test/?sessionId=sample', previousIndexes: [], resultGenerationKey: `client-${randomUUID()}`,
        };
        await writeFile(earlierJobPath, JSON.stringify(earlierJob));

        const goto = vi.fn(async () => { throw new Error('Login reached'); });
        const browser = new HeadlessBrowser(fixture.data);
        headlessInternals(browser).context = {};
        headlessInternals(browser).page = { isClosed: () => false, screenshot: async () => {}, goto };
        const runway = new RunwayBrowser(fixture.config, fixture.data, browser, fixture.operations);
        const project = { ...fixture.project, sessionID: fixture.session.id };
        const signal = new AbortController().signal;
        await expect(runway.submit(later, signal, project)).rejects.toMatchObject({ step: 'ready' });
        expect(goto).not.toHaveBeenCalled();

        await writeFile(earlierJobPath, JSON.stringify({ ...earlierJob, resultGenerationKey: randomUUID() }));
        await expect(runway.submit(later, signal, project)).rejects.toMatchObject({ step: 'login', message: expect.stringContaining('Login reached') });
        expect(goto).toHaveBeenCalledOnce();
    });

    it.each([false, true])('既存セッションの操作が有効になるまで待ち、別セッションへの遷移 (%s) を検出する', async (isRedirected) => {
        const fixture = await createFixture(`runway-session-loading-${isRedirected}`);
        const sessionURL = 'https://example.test/generate?sessionId=stored';
        await fixture.operations.changeSession(fixture.project.id, fixture.session.id, (session) => { session.runway = { sessionUrl: sessionURL }; });
        const chrome = await launchBrowser();
        try {
            const context = await chrome.newContext({ serviceWorkers: 'block' });
            const engineSettings = { ...engine, engineId: 'runway-unlimited', model: 'seedance-2.5', resolution: '720p' };
            await context.route('**/*', (route) => {
                const url = new URL(route.request().url());
                // 本番のホームやセッションに接続せず、読み込み途中の DOM と有効化の順序を再現する
                if (url.href === 'https://app.runwayml.com/') {
                    return route.fulfill({ contentType: 'text/html', body: '<a href="https://example.test/generate">Home</a>' });
                }
                if (url.origin !== 'https://example.test' || url.pathname !== '/generate') return route.abort();
                return route.fulfill({
                    contentType: 'text/html',
                    body: `
                        <textarea aria-label="Prompt"></textarea>
                        <ul aria-label="Breadcrumb"><li data-current><button>Untitled session</button></li></ul>
                        <button aria-label="Session actions" aria-disabled="true">Actions</button>
                        <script>
                            document.querySelector('[data-current] button').onclick = () => {
                                throw new Error('The loading title was edited');
                            };
                            setTimeout(() => {
                                if (${isRedirected}) history.replaceState(null, '', '?sessionId=different');
                                document.querySelector('[data-current] button').textContent = ${JSON.stringify(`${fixture.project.name} / ${fixture.session.name}`)};
                                document.querySelector('[aria-label="Session actions"]').removeAttribute('aria-disabled');
                            }, 900);
                        </script>
                    `,
                });
            });
            const page = await context.newPage();
            const browser = new HeadlessBrowser(fixture.data);
            headlessInternals(browser).context = context;
            headlessInternals(browser).page = page;
            const runway = new RunwayBrowser(fixture.config, fixture.data, browser, fixture.operations);
            const configureMode = vi.fn(async () => { throw new Error('Mode selection reached'); });
            runwayInternals(runway).requireGenerationMode = configureMode;
            const take = { id: randomUUID(), engine: engineSettings } as Take;
            const submission = runway.submit(take, AbortSignal.timeout(15000), { ...fixture.project, sessionID: fixture.session.id });
            if (isRedirected) {
                await expect(submission).rejects.toMatchObject({ step: 'session', message: expect.stringContaining('セッションを開けません') });
                expect(configureMode).not.toHaveBeenCalled();
            } else {
                await expect(submission).rejects.toMatchObject({ step: 'mode', message: expect.stringContaining('Mode selection reached') });
                expect(configureMode).toHaveBeenCalledOnce();
            }
        } finally {
            await chrome.close();
        }
    });

    // HTML だけ読み込めた別セッションへ移動し、結果行待ち・複数行一括貼付・履歴改行照合・MOV ダウンロード・枠待ちを実ブラウザで検証する
    it('結果行待ち・複数行プロンプトの一括貼付と履歴照合・MOV 取得・Unlimited 枠待ちを正しく扱う', async () => {
        const f = await createFixture('result-row-loading');
        const pendingTake = { id: randomUUID(), engine: { ...engine, engineId: 'runway-credits', model: 'seedance-2.5' }, status: 'generating', job: { engineJobId: randomUUID() } } as Take;
        const fakeOperations = { config: f.config, changeSession: async (_project: string, _session: string, change: (session: { takes: Take[] }) => Promise<void>) => { await change({ takes: [pendingTake] }); } };
        const runner = new GenerationRunner(fakeOperations as never, f.data);
        const mockBrowser = await launchBrowser();
        try {
            const context = await mockBrowser.newContext({ acceptDownloads: true });
            context.setDefaultTimeout(500);
            let html = '<textarea aria-label="Prompt"></textarea><button aria-label="Feed view" aria-pressed="true"></button>';
            await context.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: html }));
            const mockPage = await context.newPage();
            await mockPage.goto('https://example.test/?sessionId=other');
            const headless = new HeadlessBrowser(f.data);
            headlessInternals(headless).context = context;
            headlessInternals(headless).page = mockPage;
            headlessInternals(headless).resultPages.set('status', mockPage);
            headlessInternals(headless).resultPages.set('download', mockPage);
            const loading = new RunwayBrowser(f.config, f.data, headless);
            const loadingInternals = runwayInternals(loading);
            const recordedJob: RunwayJobRecord = { sessionUrl: 'https://example.test/?sessionId=recorded', state: 'accepted', previousIndexes: [], resultIndex: 0 };
            loadingInternals.readJob = async () => recordedJob;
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

            // Runway が貼り付け時に作る段落・空行・チップを、長文と繰り返す参照番号で照合する
            const first = '冒頭の段落を改行まで保持します。'.repeat(40);
            const prompt = first + '\n\n本文@Image 2と @Image 1 @Image 2\n末尾\n';
            const ids: Record<string, string> = { '@Image 1': randomUUID(), '@Image 2': randomUUID(), '@Audio 1': randomUUID() };
            await mockPage.setContent('<div contenteditable="true" role="textbox" aria-label="Prompt"></div>');
            await mockPage.evaluate(({ first: firstLine, prompt: fullPrompt, ids: assetMap }) => {
                const editor = document.querySelector('[contenteditable]')!;
                for (const label of Object.keys(assetMap)) {
                    const remove = document.createElement('button');
                    remove.setAttribute('aria-label', 'Remove ' + label.slice(1));
                    document.body.append(remove);
                }
                /** 入力欄に表示する参照チップを作る。
                 * @param label 添付素材の参照番号
                 * @returns 表示名とアセット ID を持つチップの HTML
                 */
                const chip = (label: string) => `<span contenteditable="false" data-reference="${label}" data-asset-id="${assetMap[label]}">${label.slice(1)}</span>`;
                editor.addEventListener('paste', (event) => {
                    const clipboardEvent = event as ClipboardEvent;
                    clipboardEvent.preventDefault();
                    const text = clipboardEvent.clipboardData?.getData('text/plain') ?? '';
                    if (text === fullPrompt) editor.innerHTML = `<p>${firstLine}</p><p><br></p><p>本文${chip('@Image 2')}と ${chip('@Image 1')} ${chip('@Image 2')}</p><p>末尾</p><p><br></p>`;
                    else if (text === '@Audio 1') editor.innerHTML = `<p>${chip(text)}</p>`;
                    else editor.textContent = text;
                });
            }, { first, prompt, ids });
            const labels = Object.keys(ids);
            const references = Object.entries(ids).map(([label, assetID]) => ({ label, assetID }));
            await loadingInternals.writePrompt(mockPage, prompt, labels);
            expect(await loadingInternals.readPrompt(mockPage)).toBe(prompt);
            expect(await loadingInternals.readReferenceAssetIDs(mockPage)).toEqual(references);
            expect(await loadingInternals.readPrompt(mockPage)).toBe(prompt);
            await expect(loadingInternals.writePrompt(mockPage, '未変換の @Image 1', labels)).rejects.toThrow(/チップ/);
            await loadingInternals.writePrompt(mockPage, prompt, labels);

            // 旧フィードの受付照合も、本文に登場しない添付素材まで検査する
            await mockPage.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button aria-label="Feed view" aria-pressed="true"></button>' +
                '<div data-testid="virtuoso-scroller"><div data-item-index="0"><div data-output-mode="video"><span>Seedance 2.5</span><button>Reuse settings</button></div></div></div>'));
            const job: RunwayJobRecord = { sessionUrl: mockPage.url(), state: 'attempted', previousIndexes: [], expectedModel: 'Seedance 2.5', inputPrompt: prompt, inputReferences: references };
            expect(await loadingInternals.resultOnPage(mockPage, job)).toBeTruthy();
            await expect(loadingInternals.resultOnPage(mockPage, { ...job, inputReferences: references.map((item, index) => index ? { ...item, assetID: randomUUID() } : item) })).rejects.toThrow(/参照/);

            // Column view の履歴ヘッダで段落区切りの改行が2つに展開されても一致と判定する
            const generationKey = randomUUID();
            const videoID = randomUUID();
            await mockPage.setContent('<div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>' +
                `<section data-generation-key="${generationKey}"><header><span aria-label="Seedance 2.0"></span><span title=""></span></header>` +
                `<div role="button" data-asset-id="${videoID}">Video</div></section>`);
            await mockPage.locator('header span[title]').evaluate((node, title) => node.setAttribute('title', title), prompt.replace(/\n/g, '\n\n'));
            expect(await loadingInternals.columnResultOnPage(mockPage, {
                sessionUrl: mockPage.url(), state: 'attempted', previousIndexes: [], previousGenerationKeys: [],
                expectedModel: 'Seedance 2.0', inputPrompt: prompt,
            })).toBeTruthy();

            // ビューワーのボタン名と実ファイルの拡張子は、元動画の形式によって異なる
            loadingInternals.readJob = async () => ({ ...recordedJob, resultGenerationKey: generationKey, resultAssetIDs: [videoID], outputKind: 'video' });
            for (const [button, extension] of [['Download', '.mp4'], ['Download MOV', '.mov']] as const) {
                await mockPage.setContent(`<div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>
                    <section data-generation-key="${generationKey}"><div role="button" data-asset-id="${videoID}">Video</div>
                    <button onclick="document.querySelector('dialog').showModal()">Open in lightbox</button></section>
                    <dialog aria-label="Asset viewer"><a role="button" href="data:application/octet-stream,fixture" download="output${extension}">${button}</a>
                    <button onclick="document.querySelector('dialog').close()">Close lightbox</button></dialog>`);
                const destination = path.join(directory, 'download' + extension);
                expect(await loading.download('runway:' + sameJobID, destination, new AbortController().signal)).toBe(extension);
                expect(await readFile(destination, 'utf8')).toBe('fixture');
            }

            // Runway の生成枠が満杯の間は、ボタンがフォーカス可能でも受付処理へ進まない
            await mockPage.setContent('<button data-soft-disabled="true">Generate</button><div role="tooltip">Please wait, or switch to Credits</div>');
            loadingInternals.readJob = async () => undefined;
            loadingInternals.prepareOnPage = async () => ({ sessionUrl: mockPage.url(), state: 'prepared', previousIndexes: [] });
            const waitingTake = { id: randomUUID(), status: 'queued', engine: { ...engine, model: 'seedance-2.0', engineId: 'runway-unlimited' } } as Take;
            const capacityError = await loading.submit(waitingTake, new AbortController().signal, undefined, () => {
                throw new Error('Submission started at capacity');
            }).catch((error: unknown) => error);
            expect(capacityError instanceof RunwayError && capacityError.step === 'capacity').toBe(true);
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
        vi.spyOn(HeadlessBrowser.prototype, 'close').mockImplementation(async () => { releasePoll?.(); });
        await expect(startServices(path.join(directory, 'shutdown'))).rejects.toThrow(/Simulated startup failure/);
        expect(state.status).toBe('generating');
    });
});
