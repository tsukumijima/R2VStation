import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';


import { configSchema } from '~/.server/config';
import { TransientPollError } from '~/.server/engines/adapter';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { dispatchOnce, replaceAdapter, runnerInternals } from '../helpers/internals';
import { solidPng } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { Take } from '~/.server/schema';


const directory = await createTempDirectory('budget-ledger');
let fixtureCount = 0;

type SessionKind = 'image' | 'video';
type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** 一時作品と操作層を組み立て、テストの終了時に投入処理と追随を閉じる。
 * @returns 一時作品と操作層
 */
async function createFixture() {
    const root = path.join(directory, String(fixtureCount++), 'projects');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, path.join(path.dirname(root), 'data'));
    const runner = new GenerationRunner(operations, operations.dataDirectory);
    onTestFinished(async () => {
        await runner.close();
        await sync.close();
    });
    const project = await operations.createProject('Sample Project');
    return { root, project, operations, sync, runner };
}

/** 台帳のファイルを読む。
 * @param f 一時作品
 * @returns 台帳の内容
 */
async function readLedger(f: Fixture): Promise<{ entries: { submissionID: string; phase: string; engineJobId?: string; approvedAt?: string }[] }> {
    return JSON.parse(await readFile(path.join(f.operations.dataDirectory, 'budget/ledger.json'), 'utf8'));
}

/** 課金履歴を作り、API への投入をせずに状態を記録する。
 * @param f 一時作品
 * @param kind セッションの種類
 * @param options 記録する状態・実績額 (null は未確定)・台帳を通さずに Session.json だけへ書くか・使う提供元
 * @returns セッションとテイク
 */
async function history(f: Fixture, kind: SessionKind, options: { status?: Take['status']; actualJpy?: number | null; shouldBypassLedger?: boolean; engineId?: NonNullable<Take['engine']>['engineId'] } = {}) {
    const { status = 'completed', actualJpy = 30, shouldBypassLedger = false, engineId = kind === 'image' ? 'openai' : 'modelark' } = options;
    const session = await f.operations.createSession(f.project.id, 'Billing history', undefined, kind);
    const now = new Date().toISOString();
    const take = {
        id: randomUUID(), number: 1, version: 0, origin: 'generated', engine: { ...session.draft.engine, engineId, draft: false }, status,
        cost: { estimatedJpy: 40, actualJpy: actualJpy === null ? undefined : actualJpy, fxRate: 150, fxDate: '2026-01-01' },
        approval: { approvedAt: now, estimateJpy: 40, via: 'ui' },
        job: { engineJobId: randomUUID(), submittedAt: now, ...(status === 'completed' ? { completedAt: now } : {}) },
        createdAt: now, ratings: { video: null, audio: null }, memo: '',
    } as Take;
    // 台帳に記録されていない既存の履歴は、Session.json へ直接書いて作る
    if (shouldBypassLedger) {
        const filePath = path.join(f.root, session.path, 'Session.json');
        const data = JSON.parse(await readFile(filePath, 'utf8'));
        data.takes.push(take);
        await writeFile(filePath, JSON.stringify(data));
    } else {
        await f.operations.changeSession(f.project.id, session.id, (data) => { data.takes.push(take); });
    }
    return { session, take };
}

/** 一時フォルダの中にあることを確認したパスを返す。
 * @param target 操作する絶対パス
 * @returns 同じパス
 */
function insideTemp(target: string): string {
    expect(path.resolve(target).startsWith(path.resolve(directory) + path.sep)).toBe(true);
    return target;
}

describe.each<SessionKind>(['image', 'video'])('%s のセッション', (kind) => {
    it('参照を準備している間も自律生成の本数と金額の枠を確保する', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Preparing references', undefined, kind);
        const quote = await f.operations.estimateGeneration(f.project.id, session.id);
        const engineID = quote.composition.engine.engineId;
        await f.operations.updateSessionAutoPolicy(f.project.id, session.id, {
            enabled: true,
            providers: { [engineID]: { enabled: true, maxTakes: 1, maxCredits: null, maxJpy: quote.cost.estimatedJpy } },
        });
        const take = await f.operations.submitAutonomousGeneration(f.project.id, session.id);
        await f.operations.changeSession(f.project.id, session.id, (record) => {
            record.takes.find((item) => item.id === take.id)!.status = 'preparing';
        });
        const status = await f.operations.readSessionAutoPolicy(f.project.id, session.id);
        expect(status.providers.find((provider) => provider.engineId === engineID)?.remaining).toEqual({ takes: 0, credits: null, jpy: 0 });
        await expect(f.operations.submitAutonomousGeneration(f.project.id, session.id)).rejects.toMatchObject({ remaining: { takes: 0, credits: null, jpy: 0 } });
    });

    it('取り消しの保存に失敗しても、確保した予算は残る', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Readonly cancellation', undefined, kind);
        const quote = await f.operations.estimateGeneration(f.project.id, session.id);
        f.operations.config.budget.monthlyLimitJpy = quote.cost.estimatedJpy;
        const take = await f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        const filePath = insideTemp(path.resolve(f.root, session.path, 'Session.json'));
        // 正本を読み取り専用にして、取り消しの書き込みを失敗させる
        await chmod(filePath, 0o444);
        try {
            await expect(f.operations.cancelGeneration(f.project.id, session.id, take.id)).rejects.toThrow(/EPERM|EACCES/);
        } finally {
            await chmod(filePath, 0o666);
        }
        expect((await f.operations.readSession(f.project.id, session.id)).session.takes[0].status).toBe('queued');
        await f.operations.initializeBudget();
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(quote.cost.estimatedJpy);
        await expect(f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy })).rejects.toThrow(/上限/);
    });

    it('待ち行列のセッションを削除すると、未投入の分だけ予算を戻す', async () => {
        const f = await createFixture();
        await history(f, kind);
        const session = await f.operations.createSession(f.project.id, 'Queued deletion', undefined, kind);
        const quote = await f.operations.estimateGeneration(f.project.id, session.id);
        f.operations.config.budget.monthlyLimitJpy = 30 + quote.cost.estimatedJpy;
        const take = await f.operations.generate(f.project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await f.operations.deleteSession(f.project.id, session.id);
        await f.operations.initializeBudget();
        expect(await f.operations.monthlyUsage()).toEqual({ actualJpy: 30, committedJpy: 0, monthlyLimitJpy: 30 + quote.cost.estimatedJpy });
        expect((await readLedger(f)).entries.find((entry) => entry.submissionID === take.id)?.phase).toBe('released');
        const next = await f.operations.createSession(f.project.id, 'Next submission', undefined, kind);
        expect((await f.operations.generate(f.project.id, next.id, { approvedEstimateJpy: quote.cost.estimatedJpy })).status).toBe('queued');
    });

    it('作品を管理外へ移動しても、再起動後に課金を残す', async () => {
        const f = await createFixture();
        await history(f, kind);
        const expected = await f.operations.monthlyUsage();
        expect(expected.actualJpy).toBe(30);
        await rename(insideTemp(path.join(f.root, f.project.path)), insideTemp(path.join(path.dirname(f.root), 'Moved project')));
        const restarted = new Operations(f.operations.config, f.sync, f.operations.dataDirectory);
        await restarted.initializeBudget();
        expect(await restarted.monthlyUsage()).toEqual(expected);
    });

    it('エクスプローラーでセッションを削除しても、課金を残す', async () => {
        const f = await createFixture();
        const { session } = await history(f, kind);
        const expected = await f.operations.monthlyUsage();
        await rm(insideTemp(path.join(f.root, session.path)), { recursive: true });
        expect(await f.operations.monthlyUsage()).toEqual(expected);
    });

    it('生成中に複製しても、実績額のない完了は元のセッションだけを数える', async () => {
        const f = await createFixture();
        const { session, take } = await history(f, kind, { status: 'generating', actualJpy: null });
        const copy = await f.operations.duplicateSession(f.project.id, session.id, 'Pending copy');
        await f.operations.changeSession(f.project.id, session.id, (data) => {
            data.takes[0].status = 'completed';
            data.takes[0].job!.completedAt = new Date().toISOString();
        });
        expect((await f.operations.readSession(f.project.id, copy.id)).session.takes[0].status).toBe('reserved');
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(40);
        await f.operations.initializeBudget();
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(40);
        const ledger = await readLedger(f);
        expect(ledger.entries).toHaveLength(1);
        expect(ledger.entries[0].engineJobId).toBe(take.job!.engineJobId);
    });

    it('完了したセッションの複製と起動時の取り込みは、何度行っても1件として数える', async () => {
        const f = await createFixture();
        const { session } = await history(f, kind, { shouldBypassLedger: true });
        expect((await f.operations.monthlyUsage()).actualJpy).toBe(0);
        await f.operations.duplicateSession(f.project.id, session.id, 'Completed copy');
        await f.operations.initializeBudget();
        await f.operations.initializeBudget();
        expect((await f.operations.monthlyUsage()).actualJpy).toBe(30);
        expect((await readLedger(f)).entries).toHaveLength(1);
    });

    it('完了確認の一時的な失敗では、再開できる組を残す', async () => {
        const f = await createFixture();
        const { session } = await history(f, kind, { status: 'generating', actualJpy: null, engineId: kind === 'image' ? 'openai' : 'modelark' });
        let polls = 0;
        const engine = { ...session.draft.engine, draft: false, ...(kind === 'image' ? { imageCount: 2 as const } : {}) };
        const png = await solidPng(16, 16);
        await f.operations.changeSession(f.project.id, session.id, async (data, folder) => {
            const take = data.takes[0];
            take.engine = engine;
            // 画像は2枚の組のうち1枚目だけを先に取り込んだ状態にする
            if (kind === 'image') {
                take.groupID = take.id;
                take.groupIndex = 1;
                take.groupSize = 2;
                const name = 'Take01a_GPTImage2.6Flare.png';
                await writeFile(path.join(folder, name), png);
                take.file = { name, identity: await identify(path.join(folder, name)) };
                data.takes.push({ ...structuredClone(take), id: randomUUID(), groupIndex: 2, file: undefined, cost: undefined });
            }
        });
        replaceAdapter(f.operations, {
            id: engine.engineId,
            poll: async () => {
                if (++polls === 1) throw new TransientPollError('Mock temporary outage');
                return kind === 'image' ? { status: 'succeeded', imageUrls: ['first', 'second'], actualUsd: 0.2 } : { status: 'failed', error: 'Mock terminal failure' };
            },
            download: async (_url, destination) => writeFile(destination, png),
        });
        await dispatchOnce(f.runner);
        let current = (await f.operations.readSession(f.project.id, session.id)).session;
        expect(current.takes.every((take) => take.status === 'generating')).toBe(true);
        expect((await f.operations.monthlyUsage()).committedJpy).toBe(40);
        // 再試行の待ち時間を飛ばして、次の確認を始める
        runnerInternals(f.runner).pollRetryAt.clear();
        await dispatchOnce(f.runner);
        current = (await f.operations.readSession(f.project.id, session.id)).session;
        expect(polls).toBe(2);
        expect(current.takes.every((take) => take.status === (kind === 'image' ? 'completed' : 'failed'))).toBe(true);
        const usage = await f.operations.monthlyUsage();
        expect(usage.committedJpy).toBe(0);
        expect(usage.actualJpy).toBe(kind === 'image' ? 30 : 0);
    });
});

describe('台帳への取り込み', () => {
    it('過去の Runway テイクを読み直し、クレジットの利用額だけを計上する', async () => {
        const f = await createFixture();
        for (const engineId of ['runway-unlimited', 'runway-credits']) {
            const { session, take } = await history(f, 'video', { engineId, shouldBypassLedger: true });
            await f.operations.changeSession(f.project.id, session.id, (data) => {
                data.runway = { sessionUrl: 'https://example.test/history' };
                data.draft.engine.engineId = engineId;
                data.takes[0].memo = '過去の評価';
            });
            const loaded = (await f.operations.readSession(f.project.id, session.id)).session;
            expect(loaded.takes[0]).toMatchObject({ id: take.id, engine: { engineId }, memo: '過去の評価' });
            expect(loaded.runway?.sessionUrl).toBe('https://example.test/history');
        }
        await f.operations.initializeBudget();
        expect((await f.operations.monthlyUsage()).actualJpy).toBe(30);
    });

    it('既存の履歴は1回だけ台帳へ取り込み、月の利用額は台帳だけから読む', async () => {
        const f = await createFixture();
        await history(f, 'image', { shouldBypassLedger: true });
        await f.operations.initializeBudget();
        await f.operations.initializeBudget();
        f.operations.listGenerationTakes = async () => { throw new Error('Monthly usage must not scan projects'); };
        expect(await f.operations.monthlyUsage()).toEqual({ actualJpy: 30, committedJpy: 0, monthlyLimitJpy: null });
        expect((await readLedger(f)).entries).toHaveLength(1);
    });

    it('未承認の予約は台帳に入れず、承認した組は1件として記録する', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Reservations', undefined, 'image');
        const reserved = await f.operations.reserveGeneration(f.project.id, session.id);
        await f.operations.cancelGeneration(f.project.id, session.id, reserved.id);
        await f.operations.initializeBudget();
        await expect(access(path.join(f.operations.dataDirectory, 'budget/ledger.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 as const } };
        const quote = await f.operations.estimateGeneration(f.project.id, session.id, composition);
        const take = await f.operations.generate(f.project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        let ledger = await readLedger(f);
        expect(ledger.entries).toHaveLength(1);
        expect(ledger.entries[0].phase).toBe('pending');
        expect(ledger.entries[0].approvedAt).toBe(take.approval?.approvedAt);
        await f.operations.changeSession(f.project.id, session.id, (data) => {
            const target = data.takes.find((item) => item.id === take.id)!;
            target.status = 'generating';
            target.job = { engineJobId: 'accepted-job', submittedAt: new Date().toISOString() };
        });
        ledger = await readLedger(f);
        expect(ledger.entries).toHaveLength(1);
        expect(ledger.entries[0].engineJobId).toBe('accepted-job');
    });

    it('ModelArk を自律生成ポリシーで投入した場合も isAutoPolicy を記録し、MCP の取り消し条件を満たす', async () => {
        const f = await createFixture();
        replaceAdapter(f.operations, { id: 'modelark' });
        const session = await f.operations.createSession(f.project.id, 'AutoPolicy', undefined, 'video');
        await f.operations.updateSessionAutoPolicy(f.project.id, session.id, {
            enabled: true,
            providers: { 'modelark': { enabled: true, maxTakes: null, maxCredits: null, maxJpy: null } },
        });
        const composition = {
            ...session.draft,
            engine: { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 15, generateAudio: true, draft: false },
        };
        const take = await f.operations.submitAutonomousGeneration(f.project.id, session.id, { composition, via: 'mcp' });
        expect(take.status).toBe('queued');
        expect(take.approval?.isAutoPolicy).toBe(true);
        expect(take.approval?.via).toBe('mcp');
        await f.operations.cancelGeneration(f.project.id, session.id, take.id, (target) => {
            if (target.status === 'reserved' || (target.status === 'queued' && target.approval?.isAutoPolicy === true)) return;
            throw new Error('取り消せません');
        });
        const updated = (await f.operations.readSession(f.project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
        expect(updated.status).toBe('deleted');
    });
});
