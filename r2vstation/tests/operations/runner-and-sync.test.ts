import { randomUUID } from 'node:crypto';
import fileSystem, { copyFile, cp, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';


import { configSchema } from '~/.server/config';
import { expandPrompt } from '~/.server/engines/prompt';
import { ModelArkAdapter } from '~/.server/engines/providers/modelark/adapter';
import { locateReference, type ReferenceSearch } from '~/.server/engines/references';
import { identify, serialize } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { serveThumbnail } from '~/.server/media';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';
import { TileGenerator } from '~/.server/tiles/index';
import { WorkerClient } from '~/.server/worker';

import { createAnalysisQueue, dispatchOnce, runnerInternals, type GenerationEntry } from '../helpers/internals';
import { createTempDirectory } from '../helpers/temp';
import { startModelArkMock, type ModelArkMock } from '../mocks/modelark';
import { startWorkerMock, type WorkerMock } from '../mocks/worker';

import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Composition, Reference, Take } from '~/.server/schema';


const directory = await createTempDirectory('runner-and-sync');
const engine: EngineSettings = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Original directions' }]] }] } } as Composition;
// 帯域の狭い経路で30秒を超える転送を実時間で確認するときだけ有効にする (通常は短い期限で同じ経路を通す)
const isSlowTransfer = process.env.R2V_TEST_SLOW_TRANSFER === '1';
const originalTile = TileGenerator.generate;
const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
const originalSetTimeout = globalThis.setTimeout;
const originalFetch = globalThis.fetch;
let modelark: ModelArkMock;
let worker: WorkerMock;
let sampleVideo: string;

type Fixture = Awaited<ReturnType<typeof createFixture>>;

beforeAll(async () => {
    modelark = await startModelArkMock(directory, { taskDelay: 30 });
    worker = await startWorkerMock(directory, { jobDelay: 30, fileChunkInterval: isSlowTransfer ? 1000 : 0 });
    sampleVideo = modelark.sampleVideoPath;
});

afterAll(async () => {
    await modelark?.close();
    await worker?.close();
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    TileGenerator.generate = originalTile;
});

/** ケースごとに作品とアプリの一時領域を分離し、テストの終了時に投入処理と追随を閉じる。
 * @param label ケース名
 * @returns 操作層と一時作品
 */
async function createFixture(label: string) {
    const root = path.join(directory, label, 'projects');
    const data = path.join(directory, label, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, modelark: { apiKey: 'mock', baseUrl: modelark.url + '/api/v3' }, worker: { url: worker.url }, budget: { monthlyLimitJpy: 200 } });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    const runners = [new GenerationRunner(operations, data)];
    onTestFinished(async () => {
        for (const runner of runners) await runner.close();
        operations.materials.close();
        await sync.close();
    });
    return {
        root, data, project, session, sessionPath: path.join(root, session.path), operations, sync,
        get runner() { return runners[0]; },
        /** 再起動を再現する新しい投入処理を作る。
         * @returns 新しい投入処理
         */
        restartRunner() {
            const runner = new GenerationRunner(operations, data);
            runners.push(runner);
            return runner;
        },
        /** モックへ向けた ModelArk のアダプタを作る。
         * @returns アダプタ
         */
        adapter: () => new ModelArkAdapter({ config: operations.config, dataDirectory: operations.dataDirectory }),
    };
}

/** 正本を読み出す。
 * @param target セッションのフォルダ
 * @returns 正本の内容
 */
async function sessionJSON(target: string) {
    return JSON.parse(await readFile(path.join(target, 'Session.json'), 'utf8'));
}

/** 生成済みテイクを再現に必要な状態で記録する。
 * @param f 一時作品
 * @param status 生成の状態
 * @param prompt モックの動作指定
 * @returns 処理対象
 */
async function takeEntry(f: Fixture, status: Take['status'] = 'queued', prompt = ''): Promise<GenerationEntry> {
    const id = randomUUID();
    await f.operations.changeSession(f.project.id, f.session.id, (session) => {
        session.versions.push({ version: 1, createdAt: new Date().toISOString(), composition });
        session.takes.push({
            id, number: 1, version: 1, origin: 'generated', status, engine, sentPrompt: prompt, sentReferences: [],
            approval: { approvedAt: new Date().toISOString(), estimateJpy: 175, via: 'ui' }, cost: { estimatedJpy: 175, fxRate: 150, fxDate: '2026-01-01' },
            ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt: new Date().toISOString(),
        } as Take);
    });
    return (await f.operations.listGenerationTakes()).find((entry) => entry.take.id === id)!;
}

/** 生成済みテイクに実物の動画を結び付ける。
 * @param f 一時作品
 * @returns 動画のパス
 */
async function attachVideo(f: Fixture): Promise<string> {
    const source = path.join(f.sessionPath, 'source.mp4');
    await copyFile(sampleVideo, source);
    const record = await sessionJSON(f.sessionPath);
    record.takes[0].file = { name: 'source.mp4', identity: await identify(source) };
    await writeFile(path.join(f.sessionPath, 'Session.json'), JSON.stringify(record));
    return source;
}

/** 外から解決できる Promise を作る。
 * @returns Promise と解決する処理
 */
function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

/** 30秒の期限だけを短くする。
 * @param milliseconds 置き換える期限
 */
function shortenThirtySecondTimers(milliseconds: number): void {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((value) => originalTimeout(value === 30000 ? milliseconds : value));
    vi.stubGlobal('setTimeout', ((callback: (...args: unknown[]) => void, value?: number, ...args: unknown[]) => originalSetTimeout(callback, value === 30000 ? milliseconds : value, ...args)) as typeof setTimeout);
}

describe('タイル画像と取り込み', () => {
    it('取り込みはタイルの作成を待たずに確定し、タイルの作成に失敗しても動画とカットは残って後から作り直せる', async () => {
        const f = await createFixture('tile-failure');
        const entry = await takeEntry(f);
        await runnerInternals(f.runner).run(entry, f.adapter());
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('completed');
        expect((await stat(path.join(f.sessionPath, take.file.name))).size).toBeGreaterThan(0);
        expect(take.tile).toBeUndefined();
        TileGenerator.generate = async () => { throw new Error('canvas unavailable'); };
        expect(await createAnalysisQueue(f.operations, f.data).processNext()).toBe(true);
        const failed = (await sessionJSON(f.sessionPath)).takes[0];
        expect(failed.file.name).toBe(take.file.name);
        expect(failed.tile).toBeUndefined();
        expect(failed.cuts.length).toBeGreaterThan(0);
        expect(failed.job.error.message).toMatch(/canvas unavailable/);
        // 再起動後のキューは、失敗の間隔を待たずにもう一度作る
        TileGenerator.generate = originalTile;
        expect(await createAnalysisQueue(f.operations, f.data).processNext()).toBe(true);
        const retried = (await sessionJSON(f.sessionPath)).takes[0];
        expect(retried.tile).toBeTruthy();
        expect(retried.job.error).toBeUndefined();
    });

    it('改名したタイルを身元で追い、元の名前に置かれた別のファイルとは取り違えない', async () => {
        const f = await createFixture('tile-identity');
        const source = path.join(f.sessionPath, 'source.mp4');
        await copyFile(sampleVideo, source);
        await f.sync.scanProject(f.project.path);
        const tile = path.join(f.sessionPath, 'source_tile.jpg');
        await writeFile(tile, 'original tile');
        await f.operations.changeSession(f.project.id, f.session.id, async (session) => { session.takes[0].tile = { name: path.basename(tile), identity: await identify(tile) }; });
        await rename(source, path.join(f.sessionPath, 'renamed.mp4'));
        await rename(tile, path.join(f.sessionPath, 'custom.jpg'));
        await writeFile(tile, 'unrelated');
        await f.sync.scanProject(f.project.path);
        expect(await readFile(path.join(f.sessionPath, 'renamed_tile.jpg'), 'utf8')).toBe('original tile');
        expect(await readFile(tile, 'utf8')).toBe('unrelated');
        // 同じパスのままタイルだけが置き換わった場合も取り違えない
        await rename(path.join(f.sessionPath, 'renamed_tile.jpg'), path.join(f.sessionPath, 'another.jpg'));
        await writeFile(path.join(f.sessionPath, 'renamed_tile.jpg'), 'other image');
        await expect(f.sync.scanProject(f.project.path)).rejects.toThrow(/同じ名前/);
    });

    it('セッションの ID が重複している間は書き込みを止め、複製に新しい ID を振る', async () => {
        const f = await createFixture('duplicate');
        await f.sync.scanProject(f.project.path);
        const originalEntry = await takeEntry(f, 'completed');
        await attachVideo(f);
        // ソート順でコピーが先に並ぶ名前でも、元のフォルダとテイクを保持する
        const destination = path.join(path.dirname(f.sessionPath), '000Copy');
        await cp(f.sessionPath, destination, { recursive: true });
        await expect(f.operations.saveDraft(f.project.id, f.session.id, { ...composition, references: [] })).rejects.toThrow(/重複/);
        await f.sync.scanProject(f.project.path);
        const original = await sessionJSON(f.sessionPath);
        const copy = await sessionJSON(destination);
        expect(original.id).toBe(f.session.id);
        expect(copy.id).not.toBe(original.id);
        expect(copy.identityRepair).toBeTruthy();
        expect(original.takes).toHaveLength(1);
        expect(original.takes[0].id).toBe(originalEntry.take.id);
        expect(copy.takes).toHaveLength(1);
        expect(copy.takes[0].id).not.toBe(original.takes[0].id);
        expect(copy.takes[0].status).toBe('completed');
        expect(copy.takes[0].file.identity.ino).not.toBe(original.takes[0].file.identity.ino);
        await f.operations.saveDraft(f.project.id, copy.id, { ...composition, prompt: { segments: [] } });
        expect((await sessionJSON(f.sessionPath)).draft).toEqual(composition);
        const pending = await f.operations.createSession(f.project.id, 'Pending', composition);
        const pendingPath = path.join(f.root, pending.path);
        const pendingJSON = await sessionJSON(pendingPath);
        pendingJSON.takes = [{ ...original.takes[0], id: randomUUID(), status: 'queued', file: undefined, tile: undefined }];
        await writeFile(path.join(pendingPath, 'Session.json'), JSON.stringify(pendingJSON));
        await delay(20);
        const pendingCopy = path.join(path.dirname(pendingPath), '000PendingCopy');
        await cp(pendingPath, pendingCopy, { recursive: true });
        // 再起動後の初回走査では、フォルダの作成日時を比較してコピーを識別する
        await new FileSync(f.root).scanProject(f.project.path);
        expect((await sessionJSON(pendingPath)).id).toBe(pending.id);
        expect((await sessionJSON(pendingPath)).takes[0].status).toBe('queued');
        const repaired = await sessionJSON(pendingCopy);
        expect(repaired.id).not.toBe(pending.id);
        expect(repaired.takes[0].status).toBe('reserved');
        expect(repaired.takes[0].approval).toBeUndefined();
    });

    it('別のセッションへ移したテイクは元の版を保ち、移動先の番号で記録する', async () => {
        const f = await createFixture('move');
        const entry = await takeEntry(f, 'completed');
        const source = await attachVideo(f);
        const other = await f.operations.createSession(f.project.id, 'Session B', composition);
        await f.operations.recordVersion(f.project.id, other.id, { ...composition, prompt: { segments: [] } });
        const target = path.join(f.root, other.path);
        await rename(source, path.join(target, 'source.mp4'));
        await f.sync.scanProject(f.project.path);
        const session = await sessionJSON(target);
        const take = session.takes.find((item: Take) => item.id === entry.take.id);
        expect(take.version).toBe(2);
        expect(session.versions.find((version: { version: number }) => version.version === take.version).composition).toEqual(composition);
    });
});

describe('生成の完了確認と予算', () => {
    it('完了確認の 503 では追跡と予算を残し、再起動後に同じタスクで再開する', async () => {
        const f = await createFixture('poll');
        const entry = await takeEntry(f, 'queued', '[mock-poll-503]');
        await runnerInternals(f.runner).run(entry, f.adapter());
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('generating');
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(175);
        await f.runner.close();
        const resumed = f.restartRunner();
        await resumed.start();
        clearTimeout(runnerInternals(resumed).timer);
        await runnerInternals(resumed).run({ ...entry, take }, f.adapter());
        expect((await sessionJSON(f.sessionPath)).takes[0].status).toBe('completed');
    });

    it('版の記録はブロックの編集と削除の後も、投入したプロンプトを復元できる', async () => {
        const f = await createFixture('blocks');
        const block = await f.operations.createBlock('Example block', { paragraphs: [[{ type: 'text', text: 'Original directions' }]] });
        const input = { ...composition, prompt: { segments: [{ type: 'block', blockId: block.id }] } } as Composition;
        await f.operations.recordVersion(f.project.id, f.session.id, input);
        await f.operations.recordVersion(f.project.id, f.session.id, input);
        expect((await sessionJSON(f.sessionPath)).versions).toHaveLength(1);
        vi.stubGlobal('fetch', async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } }));
        const first = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        const second = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        expect(first.version).toBe(second.version);
        expect(first.sentPrompt).toBe('Original directions');
        await f.operations.editBlock(block.id, 'Example block', { paragraphs: [[{ type: 'text', text: 'Changed directions' }]] });
        const version = (await sessionJSON(f.sessionPath)).versions[0];
        expect(expandPrompt(version.composition, version.blocks)).toBe('Original directions');
        expect(version.blocks[0].id).toBe(block.id);
        await rename(path.join(f.root, 'Library/PromptBlocks/Example block.json'), path.join(directory, 'removed-block.json'));
        expect(await f.operations.listBlocks()).toHaveLength(0);
        expect(expandPrompt(version.composition, version.blocks)).toBe('Original directions');
    });

    it('受付後に応答を失った投入は受付不明のまま予算を残し、再起動しても再送しない', async () => {
        const f = await createFixture('submit-drop');
        const entry = await takeEntry(f, 'queued', '[mock-submit-drop]');
        await runnerInternals(f.runner).run(entry, f.adapter());
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('submitting');
        expect(take.job.error.step).toBe('submit-unknown');
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(175);
        await runnerInternals(f.runner).dispatch();
        await delay(100);
        expect(runnerInternals(f.runner).running.size).toBe(0);
        await f.runner.close();
        const restarted = f.restartRunner();
        await restarted.start();
        clearTimeout(runnerInternals(restarted).timer);
        await runnerInternals(restarted).dispatch();
        await delay(100);
        const created = modelark.events.filter((event) => event.type === 'created' && event.request.content.some((content) => content.text?.includes('[mock-submit-drop]')));
        expect(created).toHaveLength(1);
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(175);
    });

    it('結果の受信が止まったら時間切れにし、失敗の回数が尽きるまで実績額を保って再試行する', async () => {
        shortenThirtySecondTimers(100);
        const controller = new AbortController();
        const watchdog = originalSetTimeout(() => controller.abort(new Error('watchdog')), 500);
        const start = Date.now();
        try {
            await expect(new ModelArkAdapter({ config: {} as never, dataDirectory: directory }).download(modelark.url + '/stalled.mp4', path.join(directory, 'stalled.mp4'), controller.signal)).rejects.toThrow();
            expect(Date.now() - start).toBeLessThan(350);
        } finally {
            clearTimeout(watchdog);
        }
        const f = await createFixture('download-stall');
        const entry = await takeEntry(f, 'queued', '[mock-download-stall]');
        const adapter = f.adapter();
        // 生成完了後に結果の受信を停止させ、テイクにダウンロードの失敗が記録されることを確認する
        const submitted = await adapter.submit(entry.take, [], undefined, new AbortController().signal);
        await delay(60);
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            session.takes[0].status = 'generating';
            session.takes[0].job = submitted as Take['job'];
        });
        await runnerInternals(f.runner).run((await f.operations.listGenerationTakes())[0], adapter);
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('generating');
        expect(take.job.error.step).toBe('download');
        expect(take.cost.actualJpy).toBeGreaterThan(0);
        expect(runnerInternals(f.runner).downloadFailures.get(take.id)).toBe(1);
        runnerInternals(f.runner).downloadFailures.set(take.id, 9);
        await runnerInternals(f.runner).run((await f.operations.listGenerationTakes())[0], adapter);
        const exhausted = (await sessionJSON(f.sessionPath)).takes[0];
        expect(exhausted.status).toBe('failed');
        expect(exhausted.job.error.step).toBe('download');
        expect(exhausted.cost.actualJpy).toBe(take.cost.actualJpy);
    });

    it('壊れた素材ツールの記録があっても投入を止めない', async () => {
        const f = await createFixture('corrupt-job');
        const entry = await takeEntry(f);
        const record = path.join(f.data, 'cache/materials', randomUUID(), 'job.json');
        await mkdir(path.dirname(record), { recursive: true });
        await writeFile(record, '{bad');
        await dispatchOnce(f.runner);
        expect((await sessionJSON(f.sessionPath)).takes.find((take: Take) => take.id === entry.take.id).status).toBe('completed');
    });
});

describe('作品のロック', () => {
    it('カット解析とタイルの作成中は作品のロックを解放する', async () => {
        const f = await createFixture('tile-lock');
        await copyFile(sampleVideo, path.join(f.sessionPath, 'source.mp4'));
        await f.sync.scanProject(f.project.path);
        const gate = deferred();
        const started = deferred();
        TileGenerator.generate = async (...args) => {
            started.resolve();
            await gate.promise;
            return originalTile.apply(TileGenerator, args);
        };
        const job = createAnalysisQueue(f.operations, f.data).processNext();
        await started.promise;
        let isUnlocked = false;
        const access = serialize(path.join(f.root, f.project.path), async () => { isUnlocked = true; });
        await delay(100);
        const wasUnlocked = isUnlocked;
        gate.resolve();
        await job;
        await access;
        expect(wasUnlocked).toBe(true);
    });

    it('サムネイルの作成中は作品のロックを解放する', async () => {
        const f = await createFixture('thumbnail-lock');
        const file = path.join(f.sessionPath, 'source.mp4');
        await copyFile(sampleVideo, file);
        const gate = deferred();
        const started = deferred();
        const originalBuffer = sharp.prototype.toBuffer;
        vi.spyOn(sharp.prototype, 'toBuffer').mockImplementation(async function (this: sharp.Sharp, ...args: unknown[]) {
            started.resolve();
            await gate.promise;
            return (originalBuffer as (...values: unknown[]) => Promise<Buffer>).apply(this, args);
        } as never);
        let isUnlocked = false;
        const job = serveThumbnail(f.root, path.join(f.data, 'thumbnails'), path.relative(f.root, file), f.operations.media);
        await started.promise;
        const access = serialize(path.join(f.root, f.project.path), async () => { isUnlocked = true; });
        await delay(100);
        const wasUnlocked = isUnlocked;
        gate.resolve();
        await job;
        await access;
        expect(wasUnlocked).toBe(true);
    });
});

describe('参照と素材ツール', () => {
    it('保存していない素材ツールの結果は25時間後も残す', async () => {
        const f = await createFixture('retention');
        const file = path.join(f.root, f.project.path, '02_Reference/Other/input.png');
        await writeFile(file, 'fixture image');
        const job = await f.operations.materials.execute(f.project.id, path.relative(f.root, file).split(path.sep).join('/'), { tool: 'image-rmbg' });
        await delay(60);
        await f.operations.materials.refresh();
        const record = path.join(f.data, 'cache/materials', job.id, 'job.json');
        const data = JSON.parse(await readFile(record, 'utf8'));
        data.updatedAt = new Date(Date.now() - 25 * 3600000).toISOString();
        await writeFile(record, JSON.stringify(data));
        await f.operations.materials.refresh();
        expect(await f.operations.materials.list(f.project.id)).toHaveLength(1);
    });

    it('見失った参照の検索は別の作品と大きさの違うファイルを除き、候補の一覧を共有する', async () => {
        const f = await createFixture('reference-search');
        const file = path.join(f.root, f.project.path, '02_Reference/Other/source.png');
        await writeFile(file, 'reference');
        const reference: Reference = { refId: randomUUID(), kind: 'image', path: path.relative(f.root, file).split(path.sep).join('/'), identity: await identify(file) };
        await rename(file, file + '.moved');
        await mkdir(path.join(f.root, 'Unrelated'));
        await writeFile(path.join(f.root, 'Unrelated/noise.bin'), Buffer.alloc(1024));
        const located = await locateReference(f.root, reference);
        expect(located.filePath.endsWith('.moved')).toBe(true);
        // 複数の参照検索で、候補の一覧と計算済みの身元を共有する
        const context: ReferenceSearch = { paths: new Map() };
        await locateReference(f.root, reference, context);
        expect(context.paths.size).toBeGreaterThan(0);
        const indexed = await context.paths.get(f.root)!;
        expect(indexed.filter((candidate) => candidate.identity)).toHaveLength(1);
        expect(indexed.find((candidate) => candidate.filePath.endsWith('noise.bin'))?.identity).toBeUndefined();
        const promise = context.paths.get(f.root);
        await locateReference(f.root, reference, context);
        expect(context.paths.get(f.root)).toBe(promise);
    });

    it('見失った参照は、大きさの合わないファイルの指紋を計算しない', async () => {
        const f = await createFixture('reference-missing');
        const source = path.join(f.root, f.project.path, '02_Reference/Other/source.png');
        await writeFile(source, 'reference');
        const reference: Reference = { refId: randomUUID(), kind: 'image', path: path.relative(f.root, source).split(path.sep).join('/'), identity: await identify(source) };
        await rename(source, path.join(directory, 'missing-reference.png'));
        await mkdir(path.join(f.root, 'Unrelated'));
        await writeFile(path.join(f.root, 'Unrelated/noise.bin'), Buffer.alloc(1024));
        const opened: string[] = [];
        const originalOpen = fileSystem.open;
        // 指紋の計算で開いたファイルを数えるため、組み込みの open の名前付き export も差し替える
        fileSystem.open = ((...args: Parameters<typeof originalOpen>) => {
            opened.push(String(args[0]));
            return originalOpen(...args);
        }) as typeof originalOpen;
        syncBuiltinESMExports();
        try {
            await expect(locateReference(f.root, reference)).rejects.toThrow(/見つからない/);
        } finally {
            fileSystem.open = originalOpen;
            syncBuiltinESMExports();
        }
        expect(opened).toHaveLength(0);
    });

    it('1分以内に名前なしのセッションを2つ作ると、2つ目に連番を付ける', async () => {
        const f = await createFixture('session-name');
        const first = await f.operations.createSession(f.project.id);
        const second = await f.operations.createSession(f.project.id);
        expect(first.path).not.toBe(second.path);
        expect(second.path.endsWith('-02')).toBe(true);
    });
});

describe('Worker との転送', () => {
    it('アップロードとダウンロードは、合計30秒の期限を超えても続ける', async () => {
        // 通常は30秒の期限を20ミリ秒にして同じ経路を通し、実時間の確認は R2V_TEST_SLOW_TRANSFER=1 のときだけ行う
        if (!isSlowTransfer) vi.spyOn(AbortSignal, 'timeout').mockImplementation((value) => originalTimeout(value === 30000 ? 20 : value));
        const client = new WorkerClient(worker.url);
        const input = path.join(directory, 'upload.bin');
        await writeFile(input, Buffer.alloc(2 * 1024 * 1024));
        if (isSlowTransfer) {
            // 同じ Worker API へ、帯域の狭い経路と同じペースで multipart を送る
            vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) => {
                if (init?.method !== 'POST' && !(url instanceof Request && url.method === 'POST')) return originalFetch(url, init);
                const outgoing = new Request(url, init);
                const reader = outgoing.body!.getReader();
                const body = new ReadableStream({
                    async pull(controller) {
                        const part = await reader.read();
                        if (part.done) controller.close();
                        else {
                            await delay(1000);
                            controller.enqueue(part.value);
                        }
                    },
                });
                return originalFetch(outgoing, { ...init, body, duplex: 'half' } as RequestInit);
            });
        }
        const started = Date.now();
        const job = await client.create(input, { tool: 'image-rmbg' }, new AbortController().signal);
        if (isSlowTransfer) expect(Date.now() - started).toBeGreaterThan(30000);
        await delay(60);
        const downloadStarted = Date.now();
        await client.download(job.id, 'result.png', path.join(directory, 'worker-result.png'), new AbortController().signal);
        if (isSlowTransfer) expect(Date.now() - downloadStarted).toBeGreaterThan(30000);
    }, isSlowTransfer ? 600000 : undefined);

    it('結果の受信が止まったら、続いている転送とは別に時間切れにする', async () => {
        const client = new WorkerClient(worker.url);
        // モックは prompt と出力形式だけを読むので、SAM の他の設定は省く
        const job = await client.create(sampleVideo, { tool: 'sam3', prompt: 'mock-stall', output_format: 'H.264 MP4' } as never, new AbortController().signal);
        await delay(60);
        vi.stubGlobal('setTimeout', ((callback: (...args: unknown[]) => void, value?: number, ...args: unknown[]) => originalSetTimeout(callback, value === 30000 ? 100 : value, ...args)) as typeof setTimeout);
        await expect(client.download(job.id, 'result.mp4', path.join(directory, 'worker-stalled.mp4'), new AbortController().signal)).rejects.toThrow(/30秒/);
    });
});
