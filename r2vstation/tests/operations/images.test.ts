import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';


import { configSchema, type Config } from '~/.server/config';
import { type EngineSettings } from '~/.server/engines/capabilities';
import { imageDimensions } from '~/.server/engines/providers/openai/models';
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
        expect(new Set(loaded.generation.capabilities.map((item) => item.engineId))).toEqual(new Set(['openai', 'google']));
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

    it('Nano Banana 3 は参照14枚まで受け付け、8K の透過 PNG をそのまま保存する', async () => {
        const reference = await operations.uploadReference({ projectID: project.id, kind: 'Other' }, 'Source.png', image);
        const composition: Composition = {
            ...session.draft,
            engine: { ...session.draft.engine, engineId: 'google', model: 'gemini-nano-banana-3', resolution: '8K', ratio: '1:1', imageCount: 1 },
            references: Array.from({ length: 14 }, () => ({ ...reference, refId: randomUUID() })),
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A transparent background' }]] }] },
        };
        const quote = await operations.estimateGeneration(project.id, session.id, composition);
        await expect(operations.estimateGeneration(project.id, session.id, {
            ...composition, references: [...composition.references, { ...reference, refId: randomUUID() }],
        })).rejects.toThrow(/画像14枚/);
        const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(google.requests.at(-1)?.response_format).toEqual({ type: 'image', image_size: '8K', aspect_ratio: '1:1' });
        const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
        expect(saved.file?.name, JSON.stringify(saved.job)).toMatch(/_NanoBanana3\.png$/);
        const output = sharp(path.join(config.projectsRoot, session.path, saved.file!.name));
        expect(await output.metadata()).toMatchObject({ width: 8192, height: 8192, hasAlpha: true });
        expect((await output.extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer())[3]).toBe(128);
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
        const current = (await operations.readSession(project.id, session.id)).session;
        const generated = current.takes.filter((take) => take.status === 'completed').map((take) => `${current.path}/${take.file!.name}`);
        expect(candidates.filter((item) => item.path.includes('/Generated/Images/')).map((item) => item.path).sort()).toEqual(generated.sort());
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
