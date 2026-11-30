import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';


import { configSchema } from '~/.server/config';
import { capabilities } from '~/.server/engines/capabilities';
import { estimateCost } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { dispatchOnce, replaceAdapter, runnerInternals } from '../helpers/internals';
import { solidPng } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { StartSubmission } from '~/.server/engines/adapter';
import type { Take } from '~/.server/schema';


const directory = await createTempDirectory('image-review');
let fixtureCount = 0;

type SessionKind = 'image' | 'video';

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
    return { operations, project, runner, sync, root };
}

/** 課金済み (30円) と完了確認待ち (見積もり40円) の履歴を、API を呼ばずに記録する。
 * @param operations 操作層
 * @param project 作品
 * @param kind セッションの種類
 * @returns 作ったセッション
 */
async function chargedSession(operations: Operations, project: { id: string }, kind: SessionKind) {
    const session = await operations.createSession(project.id, 'Charged session', undefined, kind);
    const engine = kind === 'image' ? session.draft.engine : { ...session.draft.engine, draft: false };
    await operations.changeSession(project.id, session.id, (data) => {
        for (const [index, actualJpy] of [30, undefined].entries()) {
            data.takes.push({
                id: randomUUID(), version: 0, number: index + 1, origin: 'generated', engine,
                status: actualJpy === undefined ? 'failed' : 'completed',
                createdAt: new Date().toISOString(), ratings: { video: null, audio: null }, memo: '',
                job: { engineJobId: randomUUID(), submittedAt: new Date().toISOString(), ...(actualJpy === undefined ? { error: { step: 'poll', message: 'Mock poll unavailable' } } : { completedAt: new Date().toISOString() }) },
                cost: { estimatedJpy: 40, actualJpy, fxRate: 150, fxDate: '2026-01-01' },
            } as Take);
        }
    });
    return session;
}

/** 投入だけを記録して受付 ID を返す OpenAI の代わりのアダプタの共通部分を作る。
 * @param engineJobId 受付 ID を作る処理
 * @returns submit の実装
 */
function acceptingSubmit(engineJobId: () => string) {
    return async (_take: Take, _references: unknown, _draft: unknown, _signal: AbortSignal, _project: unknown, startSubmission?: StartSubmission) => {
        await startSubmission?.();
        return { engineJobId: engineJobId() };
    };
}

describe.each<SessionKind>(['image', 'video'])('%s のセッションの課金', (kind) => {
    it('削除したセッションの実績額と確認待ちの見積もりを残す', async () => {
        const { operations, project, root } = await createFixture();
        const session = await chargedSession(operations, project, kind);
        const before = await operations.monthlyUsage();
        expect([before.actualJpy, before.committedJpy]).toEqual([30, 40]);
        await operations.deleteSession(project.id, session.id);
        expect(await operations.monthlyUsage()).toEqual(before);
        const restarted = new Operations(operations.config, operations.sync, operations.dataDirectory);
        expect(await restarted.monthlyUsage()).toEqual(before);
        expect((await operations.openProject(project.id)).sessions).toHaveLength(0);
        // 台帳には作品の置き場のパスを書かない
        const ledger = await readFile(path.join(operations.dataDirectory, 'budget/ledger.json'), 'utf8');
        expect(ledger.length).toBeGreaterThan(0);
        expect(ledger.includes(root)).toBe(false);
    });

    it('アプリとシェルでの複製は、削除した複製も含めて各ジョブを1回だけ数える', async () => {
        const { operations, project, root, sync } = await createFixture();
        const session = await chargedSession(operations, project, kind);
        const before = await operations.monthlyUsage();
        const copy = await operations.duplicateSession(project.id, session.id, 'App copy');
        expect(await operations.monthlyUsage()).toEqual(before);
        await cp(path.join(root, session.path), path.join(path.dirname(path.join(root, session.path)), 'Shell copy'), { recursive: true });
        await sync.scanProject(project.path);
        expect(await operations.monthlyUsage()).toEqual(before);
        for (const entry of (await operations.openProject(project.id)).sessions) await operations.deleteSession(project.id, entry.id);
        expect(await operations.monthlyUsage()).toEqual(before);
        expect(copy.id).not.toBe(session.id);
    });
});

describe('画像の生成の課金と取り込み', () => {
    it('受付 ID のない複製は元の課金の身元を引き継ぐ', async () => {
        const { operations, project } = await createFixture();
        const session = await chargedSession(operations, project, 'image');
        await operations.changeSession(project.id, session.id, (data) => { delete data.takes[1].job!.engineJobId; });
        const before = await operations.monthlyUsage();
        const copy = await operations.duplicateSession(project.id, session.id, 'Unknown job copy');
        expect(await operations.monthlyUsage()).toEqual(before);
        await operations.deleteSession(project.id, session.id);
        await operations.deleteSession(project.id, copy.id);
        expect(await operations.monthlyUsage()).toEqual(before);
    });

    it('確定した失敗は予算を戻し、次の組を投入する', async () => {
        const { operations, project, runner } = await createFixture();
        const session = await operations.createSession(project.id, 'Failed output', undefined, 'image');
        let submissions = 0;
        replaceAdapter(operations, {
            id: 'openai', capabilities, estimate: estimateCost, formatReference,
            submit: acceptingSubmit(() => `failed-image-${++submissions}`),
            poll: async () => ({ status: 'failed', error: 'Generation failed' }),
        } as never);
        const quote = await operations.estimateGeneration(project.id, session.id);
        const first = await operations.generate(project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const failed = (await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === first.id)!;
        expect(failed.status).toBe('failed');
        expect(failed.job?.error?.step).toBe('engine');
        expect((await operations.monthlyUsage()).committedJpy).toBe(0);
        await operations.generate(project.id, session.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(submissions).toBe(2);
    });

    it('一部だけ取り込めた画像の組は、保存できた画像を完了、残りを失敗にする', async () => {
        const { operations, project, runner } = await createFixture();
        const session = await operations.createSession(project.id, 'Partial import', undefined, 'image');
        const image = await solidPng(16, 16);
        replaceAdapter(operations, {
            id: 'openai', capabilities, estimate: estimateCost, formatReference,
            submit: acceptingSubmit(() => 'partial-image-job'),
            poll: async () => ({ status: 'succeeded', imageUrls: ['first', 'second', 'third', 'fourth'], actualUsd: 0.2 }),
            download: async (url: string, destination: string) => {
                if (url === 'second') throw new Error('Mock second image download failed');
                await writeFile(destination, image);
            },
        } as never);
        const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 as const } };
        const quote = await operations.estimateGeneration(project.id, session.id, composition);
        const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const group = (await operations.readSession(project.id, session.id)).session.takes.filter((member) => member.groupID === take.groupID);
        expect(group.map((member) => member.status)).toEqual(['completed', 'failed', 'completed', 'completed']);
        expect(group[1].file).toBeUndefined();
        expect(group[1].job?.error?.step).toBe('download');
        expect(group.filter((member) => member.file)).toHaveLength(3);
        expect(group[0].cost?.actualJpy).toBe(0.2 * quote.cost.fxRate!);
        await operations.rateTakes(project.id, session.id, [group[0].id], { video: 3 });
        await runnerInternals(runner).dispatch();
        expect(runnerInternals(runner).running.size).toBe(0);
    });
});
