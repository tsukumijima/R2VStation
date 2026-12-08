import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';


import { configSchema, type Config } from '~/.server/config';
import { capabilities, type EngineSettings } from '~/.server/engines/capabilities';
import { estimateCost } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { imageDimensions } from '~/.server/engines/providers/openai/models';
import { selectNextTakes } from '~/.server/engines/providers/runway/queue';
import { imageModelSpecs } from '~/.server/engines/providers/shared';
import { GenerationRunner } from '~/.server/generation';
import { createMcpServer } from '~/.server/mcp/server';
import { Operations } from '~/.server/operations';
import { approvalsLoader, operationsAction, sessionLoader } from '~/.server/route-handlers';
import { sessionSchema, type Composition, type Take } from '~/.server/schema';
import { FileSync } from '~/.server/sync';

import { dispatchOnce } from '../helpers/internals';
import { solidPng } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';
import { startGoogleMock, type GoogleMock } from '../mocks/google';
import { startOpenAIMock, type OpenAIMock } from '../mocks/openai';

import type { StartSubmission } from '~/.server/engines/adapter';


const directory = await createTempDirectory('images');
const dataDirectory = path.join(directory, 'data');
const imageModels = Object.keys(imageModelSpecs) as EngineSettings['model'][];
const landscapePrompt = { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A landscape study.' }]] }] } as Composition['prompt'];
let openai: OpenAIMock;
let google: GoogleMock;
let config: Config;
let sync: FileSync;
let operations: Operations;
let runner: GenerationRunner;
let project: Awaited<ReturnType<Operations['createProject']>>;
let session: Awaited<ReturnType<Operations['createSession']>>;
let image: Buffer;

/** loader と action に渡す引数を、常駐処理の代わりにこのテストの操作層で組み立てる。
 * @param request 渡すリクエスト
 * @returns route の引数
 */
function routeArgs(request = new Request('http://localhost/')) {
    return { params: { projectId: project.id, sessionId: session.id }, context: { get: () => ({ operations }) }, request } as never;
}

/** 組の全テイクを読む。
 * @param groupID 組の ID
 * @returns 組のテイク
 */
async function readGroup(groupID: string | undefined): Promise<Take[]> {
    return (await operations.readSession(project.id, session.id)).session.takes.filter((item) => item.groupID === groupID);
}

beforeAll(async () => {
    openai = await startOpenAIMock();
    google = await startGoogleMock();
    config = configSchema.parse({ projectsRoot: path.join(directory, 'projects'), openai: { apiKey: 'mock', baseUrl: `${openai.url}/v1` }, google: { apiKey: 'mock', baseUrl: google.url } });
    await mkdir(config.projectsRoot, { recursive: true });
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: dayjs().format('YYYY-MM-DD'), checkedOn: dayjs().format('YYYY-MM-DD') }));
    sync = new FileSync(config.projectsRoot);
    operations = new Operations(config, sync, dataDirectory);
    runner = new GenerationRunner(operations, dataDirectory);
    project = await operations.createProject('Sample Project');
    session = await operations.createSession(project.id, 'Image studies', undefined, 'image');
    image = await solidPng(64, 64);
});

afterAll(async () => {
    await runner?.close();
    await operations?.media.release(config.projectsRoot);
    await sync?.close();
    await openai?.close();
    await google?.close();
});

describe('画像のセッション', () => {
    it('画像のセッションは画像のモデルだけを能力に出す', async () => {
        expect(session.kind).toBe('image');
        expect(session.path).toMatch(/Generated\/Images\//);
        expect(session.draft.engine.model).toBe('gpt-image-2.6-flare');
        const loaded = await sessionLoader(routeArgs());
        expect(loaded.session.kind).toBe('image');
        expect(loaded.generation.capabilities).toHaveLength(12);
        expect(loaded.generation.capabilities.every((ability) => ability.kind === 'image' && ability.imageCounts.length)).toBe(true);
    });

    it('API の全モデルと枚数で、承認・投入・取り込み・課金・選別まで通す', async () => {
        const reference = await operations.uploadReference({ projectID: project.id, kind: 'Other' }, 'Reference.png', image);
        const ref = { ...reference, refId: randomUUID() };
        let index = 0;
        for (const model of imageModels) {
            for (const imageCount of [1, 2, 4] as const) {
                const composition = {
                    ...session.draft,
                    engine: { ...session.draft.engine, model, engineId: model.startsWith('gpt-') ? 'openai' : 'google', resolution: model.endsWith('lite-image') ? '1K' : '2K', imageCount },
                    references: index++ % 2 ? [ref] : [], prompt: landscapePrompt,
                } as Composition;
                const quote = await operations.estimateGeneration(project.id, session.id, composition);
                expect(quote.cost.estimatedJpy).toBeGreaterThan(0);
                await expect(operations.generate(project.id, session.id, { composition })).rejects.toThrow(/もう一度生成/);
                const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
                await dispatchOnce(runner);
                const current = (await operations.readSession(project.id, session.id)).session;
                const group = current.takes.filter((item) => item.groupID === take.groupID);
                expect(group).toHaveLength(imageCount);
                expect(group.map((item) => item.groupIndex)).toEqual(Array.from({ length: imageCount }, (_, n) => n + 1));
                expect(group.every((item) => item.status === 'completed'), JSON.stringify(group)).toBe(true);
                expect(group.every((item) => !item.tile)).toBe(true);
                expect(group[0].cost?.actualJpy).toBeGreaterThan(0);
                expect(group[0].cost?.usage).toBeTruthy();
                // 実績額と見積もりは公式の単価とモックの使用量から手で計算した値と比べる
                const referenceCount = composition.references.length;
                const isOpenAI = composition.engine.engineId === 'openai';
                const isLite = model.endsWith('lite-image');
                const expectedActualUsd = isOpenAI ? (100 * 5 + referenceCount * 200 * 8 + imageCount * 1120 * 30) / 1_000_000 :
                    imageCount * ((100 + referenceCount * 200) * (isLite ? 0.25 : 1.5) + (isLite ? 1120 : 1680) * 30 + 20 * (isLite ? 1.5 : 7.5)) / 1_000_000;
                expect(Math.abs(group[0].cost!.actualJpy! - expectedActualUsd * 150)).toBeLessThan(1e-8);
                const promptTokens = Math.ceil('A landscape study.'.length / 3);
                // 2K・16:9・Medium は OpenAI の公式計算機で1,578出力トークン
                const expectedEstimateUsd = isOpenAI ? (1578 * 30 * imageCount + promptTokens * 5 + referenceCount * 1000 * 8) / 1_000_000 :
                    imageCount * ((isLite ? 0.0336 : 0.0504) + (promptTokens + referenceCount * 1120) * (isLite ? 0.25 : 1.5) / 1_000_000 + (isLite ? 0 : 1000 * 7.5 / 1_000_000));
                expect(take.cost?.estimatedJpy).toBe(Math.ceil(expectedEstimateUsd * 150));
                expect(group.slice(1).every((item) => !item.cost)).toBe(true);
                for (const item of group) {
                    const suffix = imageCount === 1 ? '' : String.fromCharCode(96 + item.groupIndex!);
                    expect(item.file?.name).toMatch(new RegExp(`^Take${String(item.number).padStart(2, '0')}${suffix}_`));
                    const metadata = await sharp(path.join(config.projectsRoot, current.path, item.file!.name)).metadata();
                    if (isOpenAI) expect([metadata.width, metadata.height]).toEqual(imageDimensions(composition.engine));
                    else expect([metadata.width, metadata.height]).toEqual(composition.engine.resolution === '2K' ? [2752, 1536] : [1376, 768]);
                }
                await operations.rateTakes(project.id, session.id, [group[0].id], { video: 3 });
                await operations.saveTakeMemo(project.id, session.id, group[0].id, 'Useful composition');
                await operations.setRejected(project.id, session.id, [group[0].id], true);
                await operations.setRejected(project.id, session.id, [group[0].id], false);
            }
        }
    });

    it.each([['gpt-image-2.6-flare', 'xhigh'], ['gpt-image-2.6-sunburst', 'max']] as const)('%s の品質 %s と参照を下書きから生成リクエストまで引き継ぐ', async (model, quality) => {
        const generationProject = await operations.createProject(`Quality ${quality}`);
        const generationSession = await operations.createSession(generationProject.id, 'Quality and reference', undefined, 'image');
        const avif = await sharp(image).avif().toBuffer();
        const reference = await operations.uploadReference({ projectID: generationProject.id, kind: 'Other' }, 'Reference.avif', avif);
        const composition: Composition = {
            ...generationSession.draft, engine: { ...generationSession.draft.engine, model, quality, resolution: '2K', imageCount: 1 },
            references: [{ ...reference, refId: randomUUID() }], prompt: landscapePrompt,
        };
        await operations.saveDraft(generationProject.id, generationSession.id, composition);
        const quote = await operations.estimateGeneration(generationProject.id, generationSession.id);
        expect(quote.composition.engine).toMatchObject({ model, quality });
        const take = await operations.generate(generationProject.id, generationSession.id, { approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(openai.requests.at(-1)).toMatchObject({ path: '/v1/images/edits', body: { model, quality, size: '2560x1440', n: 1 }, references: [{ type: 'image/jpeg' }] });
        const completed = (await operations.readSession(generationProject.id, generationSession.id)).session.takes.find((item) => item.id === take.id);
        expect(completed).toMatchObject({ status: 'completed', engine: { model, quality } });
    });

    it('Runway の画像は1枚ずつしか選べない', async () => {
        for (const model of imageModels) {
            for (const engineId of ['runway-unlimited', 'runway-credits'] as const) {
                await expect(operations.estimateGeneration(project.id, session.id, { ...session.draft, engine: { ...session.draft.engine, model, engineId, imageCount: 2, resolution: '1K' } })).rejects.toThrow(/枚数/);
            }
        }
    });

    it('MCP と画面から予約した組を、組の単位で承認・取り消し・予算判定する', async () => {
        const composition = { ...session.draft, engine: { ...session.draft.engine, imageCount: 4 as const } };
        const mcp = createMcpServer(operations);
        const client = new Client({ name: 'image-verification', version: '1' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await mcp.connect(serverTransport);
        await client.connect(clientTransport);
        try {
            // MCP からの予約は保存済みの下書きを対象にするので、4枚の同時生成の設定を下書きへ保存してから予約する
            const draft = (await operations.readSession(project.id, session.id)).session.draft;
            await operations.saveDraft(project.id, session.id, composition);
            const result = await client.callTool({ name: 'reserve_generation', arguments: { projectID: project.id, sessionID: session.id } });
            await operations.saveDraft(project.id, session.id, draft);
            expect(result.isError, JSON.stringify(result)).toBeFalsy();
            const reservation = JSON.parse((result.content as { text: string }[])[0].text);
            expect(reservation.status).toBe('reserved');
            expect(reservation.groupSize).toBe(4);
            expect((await operations.readSession(project.id, session.id)).session.takes.filter((take) => take.groupID === reservation.groupID && take.status === 'reserved')).toHaveLength(4);
            const sessionArguments = { projectID: project.id, sessionID: session.id };
            await operations.saveTakeMemo(project.id, session.id, reservation.takeID, 'Human note');
            await operations.saveTakeMemo(project.id, session.id, reservation.takeID, 'Agent note', 'agentMemo');
            const sessionResult = await client.callTool({ name: 'get_session', arguments: { ...sessionArguments, takeID: reservation.takeID } });
            expect(sessionResult.isError).toBeFalsy();
            const details = JSON.parse((sessionResult.content as { text: string }[])[0].text);
            expect(details.takes.items).toContainEqual(expect.objectContaining({
                id: reservation.takeID, memo: 'Human note', agentMemo: 'Agent note',
            }));
            await operations.cancelGeneration(project.id, session.id, reservation.takeID);
        } finally {
            await client.close();
            await mcp.close();
        }
        const reserved = await operations.reserveGeneration(project.id, session.id, { composition });
        expect(reserved.status).toBe('reserved');
        expect((await approvalsLoader(routeArgs())).reserved).toHaveLength(1);
        // 組の3枚目を承認しても、組の全体が待ち行列に入る
        const reservedMember = (await readGroup(reserved.groupID)).find((take) => take.groupIndex === 3)!;
        await operations.approveReservation(project.id, session.id, reservedMember.id, reserved.cost!.estimatedJpy);
        expect((await readGroup(reserved.groupID)).filter((take) => take.status === 'queued')).toHaveLength(4);
        await operations.cancelGeneration(project.id, session.id, reserved.id);
        expect((await readGroup(reserved.groupID)).filter((take) => take.status === 'deleted')).toHaveLength(4);
        const usage = await operations.monthlyUsage();
        expect(usage.actualJpy).toBeGreaterThan(0);
        expect(usage.committedJpy).toBe(0);
        config.budget.monthlyLimitJpy = 0;
        try {
            const quote = await operations.estimateGeneration(project.id, session.id, composition);
            await expect(operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy })).rejects.toThrow(/上限/);
        } finally {
            config.budget.monthlyLimitJpy = null;
        }
    });

    it('生成した画像を動画の参照の候補に出す', async () => {
        const candidates = await operations.searchReferences('', project.id);
        expect(candidates.filter((item) => item.path.includes('/Generated/Images/'))).toHaveLength(28);
    });

    it('Runway の画像も共通の取り込みと課金を通す', async () => {
        const mockImage = path.join(directory, 'runway-output.png');
        await writeFile(mockImage, image);
        for (const engineId of ['runway-unlimited', 'runway-credits'] as const) {
            const jobs = new Map<string, number>();
            // 実画面の受付とダウンロードは専用検証で扱い、ここでは共通の取り込みと課金を通す
            operations.adapters.push({
                id: engineId, capabilities, formatReference, estimate: estimateCost,
                submit: async (take: Take, _references: unknown, _draft: unknown, _signal: AbortSignal, _project: unknown, startSubmission?: StartSubmission) => {
                    await startSubmission?.();
                    jobs.set(take.id, take.engine!.imageCount!);
                    return { engineJobId: take.id };
                },
                poll: async (id: string) => ({ status: 'succeeded' as const, imageUrls: Array.from({ length: jobs.get(id)! }, () => mockImage) }),
                download: async (url: string, destination: string) => copyFile(url, destination),
            } as never);
            for (const model of imageModels) {
                for (const imageCount of [1, 4] as const) {
                    const input = { ...session.draft, engine: { ...session.draft.engine, engineId, model, imageCount, resolution: '1K' } };
                    const quote = await operations.estimateGeneration(project.id, session.id, input);
                    const take = await operations.generate(project.id, session.id, { composition: input, approvedEstimateJpy: quote.cost.estimatedJpy });
                    await dispatchOnce(runner);
                    const group = await readGroup(take.groupID);
                    expect(group).toHaveLength(imageCount);
                    expect(group.every((item) => item.status === 'completed' && item.file?.name.endsWith('.png') && !item.tile)).toBe(true);
                    expect(group[0].cost?.estimatedJpy === 0).toBe(engineId === 'runway-unlimited');
                    if (engineId === 'runway-credits') expect(group[0].cost?.credits).toBeGreaterThan(0);
                }
            }
        }
    });

    it('受け取り済みの API の応答から結果を復元し、再送しない', async () => {
        const current = (await operations.readSession(project.id, session.id)).session;
        const completed = current.takes.find((take) => take.status === 'completed' && take.engine?.engineId === 'openai')!;
        const savedAdapter = new Operations(config, sync, dataDirectory).adapters.find((adapter) => adapter.id === 'openai')!;
        const before = openai.requests.length;
        expect((await savedAdapter.submit(completed, [], undefined, new AbortController().signal)).engineJobId).toBe(completed.id);
        expect((await savedAdapter.poll(completed.id, new AbortController().signal)).status).toBe('succeeded');
        expect(openai.requests).toHaveLength(before);
    });

    it.each(['1K', '2K', '4K'])('OpenAI の %s の寸法は API の制約を満たす', (resolution) => {
        for (const ratio of ['1:1', '16:9', '9:16', '21:9']) {
            const [width, height] = imageDimensions({ resolution, ratio });
            expect(width % 16).toBe(0);
            expect(height % 16).toBe(0);
            expect(width * height >= 655360 && width * height <= 8294400 && Math.max(width, height) <= 3840).toBe(true);
        }
    });

    it('種類のない古いセッションは動画として読み、正本には書き足さない', async () => {
        const video = await operations.createSession(project.id, 'Video');
        const filePath = path.join(config.projectsRoot, video.path, 'Session.json');
        const videoJSON = JSON.parse(await readFile(filePath, 'utf8'));
        delete videoJSON.kind;
        expect(sessionSchema.parse(videoJSON).kind).toBe('video');
        await writeFile(filePath, JSON.stringify(videoJSON));
        expect((await operations.openProject(project.id)).sessions.find((item) => item.id === video.id)?.kind).toBe('video');
        expect('kind' in JSON.parse(await readFile(filePath, 'utf8'))).toBe(false);
    });

    it('手での改名・削除・セッションのコピーに追随する', async () => {
        let current = (await operations.readSession(project.id, session.id)).session;
        const original = current.takes.find((take) => take.file)!;
        const oldPath = path.join(config.projectsRoot, current.path, original.file!.name);
        const newPath = path.join(path.dirname(oldPath), 'Renamed_tile.png');
        await rename(oldPath, newPath);
        await sync.scanProject(project.path);
        current = (await operations.readSession(project.id, session.id)).session;
        expect(current.takes.find((take) => take.id === original.id)?.file?.name).toBe('Renamed_tile.png');
        expect(current.takes.find((take) => take.id === original.id)?.ratings.video).toBe(3);
        await unlink(newPath);
        await sync.scanProject(project.path);
        expect((await operations.readSession(project.id, session.id)).session.takes.find((take) => take.id === original.id)?.status).toBe('deleted');
        const source = path.join(config.projectsRoot, current.path);
        const copy = path.join(path.dirname(source), 'Copy');
        await delay(20);
        await cp(source, copy, { recursive: true });
        await sync.scanProject(project.path);
        const copied = (await operations.openProject(project.id)).sessions.find((item) => item.path.endsWith('/Copy'))!;
        expect(copied.kind).toBe('image');
        expect(copied.id).not.toBe(session.id);
        expect(copied.takes[0].groupID).not.toBe(original.groupID);
    });

    it('action から画像のセッションを作り、複製・改名・削除できる', async () => {
        const request = new Request('http://localhost/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: 'createSession', name: 'Image action', kind: 'image' }) });
        const created = await operationsAction(routeArgs(request)) as { result: { id: string; kind: string } };
        expect(created.result.kind).toBe('image');
        const duplicated = await operations.duplicateSession(project.id, created.result.id, 'Image action copy');
        expect(duplicated.kind).toBe('image');
        await operations.renameSession(project.id, duplicated.id, 'Renamed image action');
        await operations.deleteSession(project.id, duplicated.id);
        expect((await operations.openProject(project.id)).sessions.some((item) => item.id === duplicated.id)).toBe(false);
    });

    it('Unlimited の画像と動画は同じ2枠を使う', () => {
        const imageJob = { engine: { ...session.draft.engine, engineId: 'runway-unlimited' } } as Take;
        expect(selectNextTakes([imageJob, structuredClone(imageJob)], [])).toHaveLength(1);
        expect(selectNextTakes([imageJob], [imageJob])).toHaveLength(0);
        // 画像と動画で同じ2枠を使い、動画2本の生成中は画像を待たせる
        const videoJob = { engine: { engineId: 'runway-unlimited', model: 'seedance-2.0' } } as Take;
        expect(selectNextTakes([imageJob], [videoJob, structuredClone(videoJob)])).toHaveLength(0);
        expect(selectNextTakes([imageJob, videoJob, structuredClone(videoJob)], [])).toEqual([imageJob, videoJob]);
        expect(selectNextTakes([videoJob], [imageJob, videoJob])).toHaveLength(0);
    });

    it('拒否された生成は予算を戻す', async () => {
        const rejected = { ...session.draft, engine: { ...session.draft.engine, engineId: 'google', model: 'gemini-nano-banana-2.1', imageCount: 2 }, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-reject]' }]] }] } } as Composition;
        const quote = await operations.estimateGeneration(project.id, session.id, rejected);
        const before = await operations.monthlyUsage();
        const take = await operations.generate(project.id, session.id, { composition: rejected, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const result = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
        expect(result.status).toBe('failed');
        expect(result.job?.error?.message).toMatch(/400.*Mock request rejected/);
        expect((await operations.monthlyUsage()).committedJpy).toBe(before.committedJpy);
    });

    it('画像が返らなかった生成は実績額を残し、再送しない', async () => {
        const uncertain = { ...session.draft, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-missing-output]' }]] }] } } as Composition;
        const quote = await operations.estimateGeneration(project.id, session.id, uncertain);
        const take = await operations.generate(project.id, session.id, { composition: uncertain, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const unknown = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
        expect(unknown.status).toBe('failed');
        expect(unknown.job?.error?.step).toBe('retrieve');
        expect(unknown.cost?.actualJpy).toBeGreaterThan(0);
        const before = openai.requests.length;
        const adapter = operations.adapters.find((item) => item.id === 'openai')!;
        expect((await adapter.submit(unknown, [], undefined, new AbortController().signal)).engineJobId).toBe(unknown.id);
        expect(openai.requests).toHaveLength(before);
    });
});
