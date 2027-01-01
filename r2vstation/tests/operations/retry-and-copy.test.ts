import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';


import { configSchema } from '~/.server/config';
import { ModelArkAdapter } from '~/.server/engines/providers/modelark/adapter';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';
import { TileGenerator } from '~/.server/tiles/index';
import { normalizeEngineSettings } from '~/components/GenerateBar';
import { toEngineOptions, toTakeItem } from '~/components/screens/viewModels';

import { createAnalysisQueue, dispatchOnce, operationsInternals, runnerInternals, type GenerationEntry } from '../helpers/internals';
import { createTestVideo } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { StartSubmission } from '~/.server/engines/adapter';
import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Composition, Take } from '~/.server/schema';


const directory = await createTempDirectory('retry-and-copy');
const engine: EngineSettings = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const composition = { engine, references: [], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Original directions' }]] }] } } as Composition;
const originalTile = TileGenerator.generate;

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** 一時作品に操作層と投入処理を組み立て、テストの終了時に閉じる。
 * ModelArk の接続先は名前解決できないホストにして、実際の API へは届かないようにする。
 * @param label ケース名
 * @returns 検証対象
 */
async function createFixture(label: string) {
    const root = path.join(directory, label, 'projects');
    const data = path.join(directory, label, 'data');
    await mkdir(root, { recursive: true });
    const config = configSchema.parse({ projectsRoot: root, modelark: { apiKey: 'mock', baseUrl: 'http://mock.invalid/api/v3' }, budget: { monthlyLimitJpy: 200 } });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A', composition);
    const runners: GenerationRunner[] = [new GenerationRunner(operations, data)];
    onTestFinished(async () => {
        for (const runner of runners) await runner.close();
        await sync.close();
    });
    return {
        root, data, project, session, sessionPath: path.join(root, session.path), operations, sync, runners,
        get runner() { return runners[0]; },
        /** 再起動を再現する新しい投入処理を作る。
         * @returns 新しい投入処理
         */
        restartRunner() {
            const runner = new GenerationRunner(operations, data);
            runners.push(runner);
            return runner;
        },
    };
}

/** セッションの正本を読む。
 * @param target セッションのフォルダ
 * @returns 記録
 */
async function sessionJSON(target: string) {
    return JSON.parse(await readFile(path.join(target, 'Session.json'), 'utf8'));
}

/** 受付済みの生成テイクを作る。
 * @param f 一時作品
 * @param status 状態
 * @returns 処理対象
 */
async function takeEntry(f: Fixture, status: Take['status'] = 'generating'): Promise<GenerationEntry> {
    const id = randomUUID();
    await f.operations.changeSession(f.project.id, f.session.id, (session) => {
        session.versions.push({ version: 1, createdAt: new Date().toISOString(), composition });
        session.takes.push({
            id, number: 1, version: 1, origin: 'generated', status, engine, sentPrompt: 'Original directions', sentReferences: [],
            job: { engineJobId: 'mock-task', submittedAt: new Date().toISOString() },
            cost: { estimatedJpy: 175, fxRate: 150, fxDate: '2026-01-01' },
            ratings: { video: 3, audio: 2 }, memo: 'Keep this take', agentMemo: '', createdAt: new Date().toISOString(),
        } as Take);
    });
    return (await f.operations.listGenerationTakes()).find((entry) => entry.take.id === id)!;
}

/** 時計を指定の時刻に固定し、テストの終了時に戻す。
 * @returns 時刻を進める処理
 */
function freezeClock() {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    return { advance: (milliseconds: number) => { now += milliseconds; } };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    TileGenerator.generate = originalTile;
});

describe('保存済みの下書きと版の復元', () => {
    const legacy = { ...engine, engineId: 'runway-unlimited', model: 'seedance-2.0' };

    it('Runway の版とテイクを残し、下書きだけを同じモデルで開く', async () => {
        const f = await createFixture('legacy-history');
        await takeEntry(f, 'completed');
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            session.draft.engine = legacy;
            session.versions[0].composition.engine = legacy;
            session.takes[0].engine = legacy;
            session.takes[0].cost!.credits = 80;
        });
        const file = path.join(f.sessionPath, 'Session.json');
        const before = await readFile(file, 'utf8');
        const { session } = await f.operations.openProjectSession(f.project.id, f.session.id);
        expect(session.draft.engine).toEqual({ ...legacy, engineId: 'modelark' });
        expect(session.versions[0].composition.engine).toEqual(legacy);
        expect(session.takes[0].engine).toEqual(legacy);
        expect(session.takes[0].cost?.credits).toBe(80);
        expect(await readFile(file, 'utf8')).toBe(before);
        const item = toTakeItem(session.takes[0], session.takes, f.operations.generationCapabilities('video'));
        expect(item).toMatchObject({ engineLabel: 'Runway Unlimited', modelLabel: 'Seedance 2.0' });
    });

    it('Runway の下書きへ素材を追加し、そのまま見積もりと予約に使える', async () => {
        const f = await createFixture('legacy-references');
        vi.stubGlobal('fetch', async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } }));
        await f.operations.changeSession(f.project.id, f.session.id, (session) => { session.draft.engine = legacy; });
        await sharp({ create: { width: 640, height: 480, channels: 3, background: 'blue' } }).png().toFile(path.join(f.root, 'sample.png'));
        const updated = await f.operations.appendReferences(f.project.id, f.session.id, ['sample.png']);
        expect(updated.draft.references).toHaveLength(1);
        const quote = await f.operations.estimateGeneration(f.project.id, f.session.id);
        expect(quote.composition.engine).toEqual({ ...legacy, engineId: 'modelark' });
        expect(quote.composition.references).toEqual(updated.draft.references);
        const reserved = await f.operations.reserveGeneration(f.project.id, f.session.id, {});
        expect(reserved.engine).toEqual(quote.composition.engine);
    });

    it.each([
        ['video', 'seedance-2.0', 'modelark'],
        ['image', 'gemini-nano-banana-2.1', 'google'],
    ] as const)('Runway の %s セッションを開くときと版を復元するときに同じモデルを選ぶ', async (kind, model, engineId) => {
        const f = await createFixture('legacy-' + kind);
        const original = { ...legacy, model, resolution: 'unknown', ratio: 'unknown', duration: 100 };
        const session = await f.operations.createSession(f.project.id, 'Legacy', { ...composition, engine: original }, kind);
        const restored = normalizeEngineSettings(toEngineOptions(f.operations.generationCapabilities(kind)), original);
        expect(restored).toMatchObject({ engineId, model });
        expect(session.draft.engine).toEqual(restored);
    });

    it('Kling の 480p を下書きとして保存し、尺を変更しても維持する', async () => {
        const f = await createFixture('kling-draft');
        const settings = { ...engine, engineId: 'fal', model: 'kling/v4.5-preview/reference-to-video', resolution: '480p' };
        await f.operations.savePromptDraft(f.project.id, f.session.id, undefined, undefined, settings);
        const saved = (await sessionJSON(f.sessionPath)).draft.engine;
        expect(saved).toEqual({ ...settings, draft: true });
        const engines = toEngineOptions(f.operations.generationCapabilities('video'));
        expect(normalizeEngineSettings(engines, { ...saved, duration: 6 })).toEqual({ ...saved, duration: 6 });
        expect(normalizeEngineSettings(engines, settings)).toEqual(saved);
        await f.operations.saveDraft(f.project.id, f.session.id, { ...composition, engine: { ...saved, resolution: '1080p' } });
        expect((await sessionJSON(f.sessionPath)).draft.engine).toEqual(saved);
    });
});

describe('セッションのコピー', () => {
    it.each(['json-first', 'video-first'])('%s の順でファイルをコピーし、途中の走査と再起動を挟んでも元の正本を変えずに複製を作る', async (order) => {
        const f = await createFixture(order);
        await takeEntry(f, 'completed');
        const video = path.join(f.sessionPath, 'source.mp4');
        await writeFile(video, 'sample video');
        const tile = path.join(f.sessionPath, 'source_tile.jpg');
        await writeFile(tile, 'sample tile');
        const record = await sessionJSON(f.sessionPath);
        record.takes[0].file = { name: 'source.mp4', identity: await identify(video) };
        record.takes[0].tile = { name: 'source_tile.jpg', identity: await identify(tile) };
        await writeFile(path.join(f.sessionPath, 'Session.json'), JSON.stringify(record));
        await f.sync.scanProject(f.project.path);
        const original = await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8');
        const target = path.join(path.dirname(f.sessionPath), '000Copy');
        await mkdir(target);
        const [first, second] = order === 'json-first' ? ['Session.json', 'source.mp4'] : ['source.mp4', 'Session.json'];
        await copyFile(path.join(f.sessionPath, first), path.join(target, first));
        await f.sync.scanProject(f.project.path);
        expect(await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8'), 'source record changed during copy').toBe(original);
        await copyFile(path.join(f.sessionPath, second), path.join(target, second));
        const restarted = new FileSync(f.root);
        await restarted.scanProject(f.project.path);
        await copyFile(tile, path.join(target, 'source_tile.jpg'));
        await restarted.scanProject(f.project.path);
        const copy = await sessionJSON(target);
        expect(copy.id).not.toBe(record.id);
        expect(copy.takes).toHaveLength(1);
        expect([copy.takes[0].status, copy.takes[0].origin]).toEqual(['completed', 'generated']);
        expect(copy.takes[0].sentPrompt).toBe(record.takes[0].sentPrompt);
        expect(copy.takes[0].ratings).toEqual(record.takes[0].ratings);
        expect(copy.takes[0].memo).toBe(record.takes[0].memo);
        expect(copy.versions).toEqual(record.versions);
        expect(copy.takes[0].file.identity).toEqual(await identify(path.join(target, 'source.mp4')));
        expect(copy.takes[0].tile.identity).toEqual(await identify(path.join(target, 'source_tile.jpg')));
        expect(await readFile(path.join(f.sessionPath, 'Session.json'), 'utf8'), 'source record changed after copy').toBe(original);
        expect(await readFile(tile, 'utf8')).toBe('sample tile');
    });
});

describe('ModelArk の完了確認', () => {
    it.each(['404', '401', 'unknown', 'schema'])('恒久的な失敗 (%s) では確認を止め、予算を残す', async (mode) => {
        const f = await createFixture(`poll-${mode}`);
        const entry = await takeEntry(f);
        let calls = 0;
        vi.stubGlobal('fetch', async () => {
            calls++;
            if (mode === 'unknown') return Response.json({ id: 'mock-task', status: 'new-state' });
            if (mode === 'schema') return Response.json({ status: 'running' });
            return new Response('mock rejection', { status: Number(mode) });
        });
        await runnerInternals(f.runner).run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('failed');
        expect(take.job.error.step).toBe('poll');
        expect(take.job.error.message).toBeTruthy();
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(175);
        await expect(operationsInternals(f.operations).checkGenerationBudget(30, 30, true)).rejects.toThrow(/上限/);
        await dispatchOnce(f.runner);
        expect(calls).toBe(1);
    });

    it.each(['network', '503', '429'])('一時的な失敗 (%s) では待ってから再試行する', async (mode) => {
        const f = await createFixture(`poll-${mode}`);
        const entry = await takeEntry(f);
        const clock = freezeClock();
        let calls = 0;
        vi.stubGlobal('fetch', async () => {
            calls++;
            if (mode === 'network') throw new TypeError('mock network failure');
            return new Response('mock transient', { status: Number(mode) });
        });
        await runnerInternals(f.runner).run(entry, new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory }));
        expect((await sessionJSON(f.sessionPath)).takes[0].status).toBe('generating');
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(175);
        await dispatchOnce(f.runner);
        expect(calls).toBe(1);
        clock.advance(30000);
        await dispatchOnce(f.runner);
        expect(calls).toBe(2);
    });
});

describe('タイル画像の作成', () => {
    it('間隔を空けて3回まで試し、再起動後と動画の差し替え後にもう一度試す', async () => {
        const f = await createFixture('tiles');
        const source = path.join(f.sessionPath, 'source.mp4');
        await writeFile(source, 'unsupported video');
        await f.sync.scanProject(f.project.path);
        const clock = freezeClock();
        let queue = createAnalysisQueue(f.operations, f.data);
        expect(await queue.processNext()).toBe(true);
        expect(await queue.processNext()).toBe(false);
        clock.advance(30000);
        expect(await queue.processNext()).toBe(true);
        clock.advance(120000);
        expect(await queue.processNext()).toBe(true);
        clock.advance(3600000);
        expect(await queue.processNext()).toBe(false);
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.status).toBe('completed');
        expect(take.job.error.message).toMatch(/3回失敗/);
        queue = createAnalysisQueue(f.operations, f.data);
        expect(await queue.processNext()).toBe(true);
        // 同じパスの動画を差し替えると、同じキューでもすぐに解析し直す
        await createTestVideo(source);
        await f.sync.scanProject(f.project.path);
        expect(await queue.processNext()).toBe(true);
        const retried = (await sessionJSON(f.sessionPath)).takes[0];
        expect(retried.tile).toBeTruthy();
        expect(retried.cuts.length).toBeGreaterThan(0);
        expect(retried.job?.error).toBeUndefined();
    });

    it('同名のタイル画像があれば上書きせずに止め、カットの解析結果は記録する', async () => {
        const f = await createFixture('tile-collision');
        await createTestVideo(path.join(f.sessionPath, 'source.mp4'));
        await writeFile(path.join(f.sessionPath, 'source_tile.jpg'), 'handmade');
        await f.sync.scanProject(f.project.path);
        const clock = freezeClock();
        const queue = createAnalysisQueue(f.operations, f.data);
        let attempts = 0;
        for (const advance of [0, 1000, 30000, 120000, 3600000]) {
            clock.advance(advance);
            if (await queue.processNext()) attempts++;
        }
        expect(attempts).toBe(3);
        expect(await readFile(path.join(f.sessionPath, 'source_tile.jpg'), 'utf8')).toBe('handmade');
        const take = (await sessionJSON(f.sessionPath)).takes[0];
        expect(take.job.error.message).toMatch(/同名のタイル画像/);
        expect(take.cuts.length).toBeGreaterThan(0);
    });

    it('作成中に動画が変わったら記録せず、差し替え後の動画ですぐに作り直す', async () => {
        const f = await createFixture('tile-changed');
        const source = path.join(f.sessionPath, 'source.mp4');
        await createTestVideo(source);
        await f.sync.scanProject(f.project.path);
        const replacement = path.join(directory, 'tile-changed', 'replacement.mp4');
        await createTestVideo(replacement, { duration: 3 });
        let calls = 0;
        TileGenerator.generate = async (...args) => {
            calls++;
            if (calls === 1) await writeFile(source, await readFile(replacement));
            return originalTile.apply(TileGenerator, args);
        };
        const queue = createAnalysisQueue(f.operations, f.data);
        expect(await queue.processNext()).toBe(true);
        const changed = (await sessionJSON(f.sessionPath)).takes[0];
        expect(changed.tile).toBeUndefined();
        expect(changed.cuts).toBeUndefined();
        await f.sync.scanProject(f.project.path);
        expect(await queue.processNext()).toBe(true);
        expect(calls).toBe(2);
        const retried = (await sessionJSON(f.sessionPath)).takes[0];
        expect(retried.tile).toBeTruthy();
        expect(retried.cutsAnalysis.totalFrames).toBe(72);
    });
});

describe('待ち行列と Runway', () => {
    it('ModelArk の待ち行列は並べ替えた順に並び、投入せずに取り消せる', async () => {
        const f = await createFixture('queue');
        const first = await takeEntry(f, 'queued');
        const second = await takeEntry(f, 'queued');
        await f.operations.reorderQueue([second.take.id, first.take.id]);
        const entries = await f.operations.listGenerationTakes();
        expect(entries.sort((left, right) => left.take.queueKey!.localeCompare(right.take.queueKey!)).map((entry) => entry.take.id)).toEqual([second.take.id, first.take.id]);
        for (const entry of entries) await f.operations.cancelGeneration(f.project.id, f.session.id, entry.take.id);
        expect((await f.operations.listGenerationTakes()).every((entry) => entry.take.status === 'deleted')).toBe(true);
    });

    it('廃止した Runway の生成・予約・承認を拒否する', async () => {
        const f = await createFixture('runway');
        vi.stubGlobal('fetch', async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } }));
        for (const engineId of ['runway-unlimited', 'runway-credits', 'model-ark'] as const) {
            const input = { ...composition, engine: { ...engine, engineId } };
            const options = { composition: input, approvedEstimateJpy: engineId === 'runway-credits' ? 180 : 0 };
            await expect(f.operations.savePromptDraft(f.project.id, f.session.id, undefined, undefined, input.engine), `savePromptDraft/${engineId}`).rejects.toThrow(/このエンジンでは選択したモデルを使えません/);
            await expect(f.operations.saveDraft(f.project.id, f.session.id, input), `saveDraft/${engineId}`).rejects.toThrow(/このエンジンでは選択したモデルを使えません/);
            await expect(f.operations.generate(f.project.id, f.session.id, options), `generate/${engineId}`).rejects.toThrow(/このエンジンでは選択したモデルを使えません/);
            await expect(f.operations.reserveGeneration(f.project.id, f.session.id, options), `reserve/${engineId}`).rejects.toThrow(/このエンジンでは選択したモデルを使えません/);
        }
        const entry = await takeEntry(f, 'reserved');
        await f.operations.changeSession(f.project.id, f.session.id, (session) => { session.takes.find((take) => take.id === entry.take.id)!.engine!.engineId = 'runway-credits'; });
        await expect(f.operations.approveReservation(f.project.id, f.session.id, entry.take.id, 175)).rejects.toThrow(/エンジンが接続されていません/);
        expect(f.operations.generationCapabilities().some((ability) => ability.engineId.startsWith('runway-'))).toBe(false);
    });

    it('アダプタを登録すると、能力・受付・投入が有効になる', async () => {
        const f = await createFixture('modelark-connected');
        vi.stubGlobal('fetch', async () => Response.json({ date: '2026-01-01', rates: { JPY: 150 } }));
        const adapter = new ModelArkAdapter({ config: f.operations.config, dataDirectory: f.operations.dataDirectory });
        let submissions = 0;
        const mock = Object.assign(adapter, {
            submit: async (_take: Take, _references: unknown, _draft: unknown, _signal: AbortSignal, startSubmission?: StartSubmission) => {
                await startSubmission?.();
                submissions++;
                return { engineJobId: 'mock-modelark-task' };
            },
            poll: async () => ({ status: 'failed' as const, error: 'Mock engine failure' }),
        });
        f.operations.adapters.unshift(mock);
        expect(f.operations.generationCapabilities().find((item) => item.engineId === mock.id)?.isConnected).toBe(true);
        const input = composition;
        const reserved = await f.operations.reserveGeneration(f.project.id, f.session.id, { composition: input });
        await f.operations.approveReservation(f.project.id, f.session.id, reserved.id, reserved.cost!.estimatedJpy);
        await dispatchOnce(f.runner);
        expect(submissions).toBe(1);
        expect((await sessionJSON(f.sessionPath)).takes.find((take: Take) => take.id === reserved.id).job.engineJobId).toBe('mock-modelark-task');
    });
});
