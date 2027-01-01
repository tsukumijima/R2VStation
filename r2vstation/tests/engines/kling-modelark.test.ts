import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { applyPromotion, estimateCost, priceFromUsage } from '~/.server/engines/pricing';
import { resolveModel } from '~/.server/engines/providers';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { dispatchOnce } from '../helpers/internals';
import { createTempDirectory } from '../helpers/temp';

import type { Composition, Reference, Take } from '~/.server/schema';

const directory = await createTempDirectory('kling-modelark');
const projectsRoot = path.join(directory, 'projects');
const config = configSchema.parse({ projectsRoot, fal: { apiKey: 'mock-key', baseUrl: 'https://mock.test' }, wavespeed: { apiKey: 'mock-key', baseUrl: 'https://wave.test' } });
const operations = new Operations(config, new FileSync(projectsRoot), directory);
const runner = new GenerationRunner(operations, directory);
const fal = operations.adapters.find((adapter) => adapter.id === 'fal')!;
const signal = new AbortController().signal;
const engine = { engineId: 'fal', model: 'kling/v4.5-preview/reference-to-video', resolution: '480p', draft: false, generateAudio: true, duration: 5, ratio: '16:9' };
const prompt: Composition['prompt'] = { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Landscape' }]] }] };
const image = await sharp({ create: { width: 600, height: 300, channels: 3, background: 'red' } }).png().toBuffer();
const references: Reference[] = [];
const sent: { url: string; body: any; headers: Headers }[] = [];
let projectID: string;
let sessionID: string;
const expiresAt = Date.now() + 14 * 86400000;
const exchangeRate = { rate: 150, date: '2027-01-01', source: 'api' } as const;
const pricingInput = { engine, referenceVideoSeconds: 0, imageCount: 1, referenceTokens: 0, promptCharacters: 9 };

beforeAll(async () => {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        const url = String(input);
        if (url.includes('frankfurter')) return Response.json({ date: '2027-01-01', rates: { JPY: 150 } });
        if (init.body) {
            sent.push({ url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
            if (url.includes('bytepluses')) return Response.json({ id: 'ark' });
            if (url.startsWith('https://wave.test/')) return Response.json({ code: 200, data: { id: 'prediction' } });
            return Response.json({ request_id: 'task' });
        }
        if (url === 'https://wave.test/predictions/prediction/result') {
            return Response.json({ code: 200, data: { id: 'prediction', status: 'completed', outputs: ['https://wave.test/video'] } });
        }
        if (url === 'https://mock.test/kling/v4.5-preview/requests/task/status') return Response.json({ status: 'COMPLETED' });
        expect(url).toBe('https://mock.test/kling/v4.5-preview/requests/task');
        const draft = sent.at(-1)?.body.resolution === '480p' ? { draft_id: 'draft-video', draft_expires_at: expiresAt } : {};
        return Response.json({ video: { url: 'https://mock.test/video' }, ...draft });
    });
    await mkdir(projectsRoot);
    projectID = (await operations.createProject('Mock')).id;
    sessionID = (await operations.createSession(projectID, 'Mock')).id;
    for (let index = 0; index < 10; index++) {
        const name = index + '.png';
        const filePath = path.join(projectsRoot, name);
        await writeFile(filePath, image);
        references.push({ kind: 'image', path: name, refId: randomUUID(), identity: await identify(filePath) });
    }
});

afterAll(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await runner.close();
    await operations.sync.close();
});

describe('期間限定割引', () => {
    it.each([
        ['2026-12-22T20:59:59+08:00', false],
        ['2026-12-22T21:00:00+08:00', true],
        ['2027-01-01T00:00:00+09:00', true],
        ['2027-01-15T00:59:59+09:00', true],
        ['2027-01-15T00:00:00+08:00', false],
    ] as const)('Seedance 2.6 Flash の見積もりと使用量換算に %s の料金を使う', (timestamp, isDiscounted) => {
        const settings = { ...engine, engineId: 'modelark', model: 'seedance-2.6-flash', resolution: '720p' };
        const at = new Date(timestamp);
        const estimate = estimateCost({ ...pricingInput, engine: settings }, exchangeRate, at);
        const actual = priceFromUsage(settings, 1_000_000, 2, at)!;
        expect(estimate.usd).toBeCloseTo(isDiscounted ? 0.40608 : 0.5076, 8);
        expect(estimate.estimatedJpy).toBe(isDiscounted ? 61 : 77);
        expect(actual.usd).toBeCloseTo(isDiscounted ? 2.24 : 2.8, 8);
        expect(estimate.note).toBe(actual.note ?? '');
        expect(Boolean(actual.note)).toBe(isDiscounted);
    });

    it('提供元の割引はモデル固有の割引がない場合だけ適用する', () => {
        const { provider, model } = resolveModel({ engineId: 'modelark', model: 'seedance-2.6-flash' });
        const definition = { provider: { ...provider, promotion: { discount: 0.5, note: '提供元' } }, model };
        const at = new Date('2027-01-01T00:00:00Z');
        expect(applyPromotion(engine, 0.33, at, { ...definition, model: { ...model, promotion: undefined } })).toEqual({ usd: 0.165, note: '提供元' });
        expect(applyPromotion(engine, 0.33, at, definition).usd).toBeCloseTo(0.264, 8);
    });
});

describe('Kling の画像参照生成', () => {
    it('旧プロバイダを指定した見積もりを他社へ振り替えず、過去のテイクは読み込める', async () => {
        const legacy = { ...engine, engineId: 'kling', model: 'kling-4.5-preview' };
        const session = await operations.createSession(projectID, 'Legacy');
        await operations.changeSession(projectID, session.id, (data) => {
            data.draft.engine = legacy;
            data.takes.push({
                id: randomUUID(), number: 1, version: 0, origin: 'generated', status: 'failed', createdAt: new Date().toISOString(),
                engine: legacy, ratings: { video: null, audio: null }, memo: '', agentMemo: '',
            });
        });
        const saved = (await operations.readSession(projectID, session.id)).session;
        expect(saved.takes[0].engine).toEqual(legacy);
        expect(saved.draft.engine.engineId).toBe('modelark');
        await expect(operations.estimateGeneration(projectID, session.id, { engine: legacy, references: [references[0]], prompt })).rejects.toThrow(/モデル/);
    });

    it('画像以外、0枚、10枚、空のプロンプトを承認前に拒否する', async () => {
        for (const items of [[], references, ...(['video', 'audio'] as const).map((kind) => [{ ...references[0], kind }])]) {
            await expect(operations.estimateGeneration(projectID, sessionID, { engine, references: items, prompt })).rejects.toThrow();
        }
        await expect(operations.estimateGeneration(projectID, sessionID, { engine, references: references.slice(0, 1), prompt: { segments: [] } })).rejects.toThrow(/プロンプト/);
    });

    it('fal.ai では英字と日本語を混ぜたプロンプトをそれぞれの上限に占める割合で検証する', async () => {
        const text = 'a'.repeat(26000) + 'あ'.repeat(11000);
        const estimate = (value: string) => operations.estimateGeneration(projectID, sessionID, {
            engine, references: [references[0]], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: value }]] }] },
        });
        expect((await estimate(text)).sentPrompt).toBe(text);
        await expect(estimate(text + 'あ')).rejects.toThrow(/22,000文字/);
    });

    it('9枚の番号と画像を照合し、保存された下書き ID だけで本生成する', async () => {
        const composition: Composition = {
            engine, references: references.slice(0, 9),
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'ref', refId: references[8].refId }]] }] },
        };
        const estimate = await operations.estimateGeneration(projectID, sessionID, composition);
        expect(estimate.cost.usd).toBeCloseTo(0.33);
        const draft = await operations.generate(projectID, sessionID, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
        vi.spyOn(fal, 'download').mockImplementation(async (_url, destination) => writeFile(destination, 'mock video'));
        await dispatchOnce(runner);
        const request = sent.at(-1)!;
        expect(request.url).toBe('https://mock.test/kling/v4.5-preview/reference-to-video');
        expect(request.headers.get('authorization')).toBe('Key mock-key');
        expect(request.body).toEqual({
            prompt: '@Image9', image_urls: Array(9).fill('data:image/png;base64,' + image.toString('base64')),
            resolution: '480p', aspect_ratio: '16:9', duration: 5,
        });
        const saved = (await operations.readSession(projectID, sessionID)).session.takes[0];
        expect(saved).toMatchObject({ status: 'completed', job: { draftVideoID: 'draft-video', draftExpiresAt: expiresAt } });
        const final = await operations.estimateGeneration(projectID, sessionID, undefined, draft.id);
        expect(final.cost.usd).toBeCloseTo(1.23);
        const take = await operations.generate(projectID, sessionID, { draftTakeID: draft.id, approvedEstimateJpy: final.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(sent.at(-1)?.url).toBe('https://mock.test/kling/v4.5-preview/draft-to-video');
        expect(sent.at(-1)?.body).toEqual({ draft_id: 'draft-video' });
        expect((await operations.readSession(projectID, sessionID)).session.takes.find((item) => item.id === take.id)?.status).toBe('completed');
        await operations.changeSession(projectID, sessionID, (data) => {
            data.takes.find((item) => item.id === draft.id)!.job!.draftExpiresAt = Date.now() - 1;
        });
        await expect(operations.estimateGeneration(projectID, sessionID, undefined, draft.id)).rejects.toThrow(/有効期限/);
        // 期限が省略された応答は完了時刻から14日で失効し、ID がない場合はキューの受付番号で代用できない
        await operations.changeSession(projectID, sessionID, (data) => {
            const job = data.takes.find((item) => item.id === draft.id)!.job!;
            delete job.draftExpiresAt;
            job.resultAvailableAt = new Date(Date.now() - 15 * 86400000).toISOString();
        });
        await expect(operations.estimateGeneration(projectID, sessionID, undefined, draft.id)).rejects.toThrow(/有効期限/);
        await operations.changeSession(projectID, sessionID, (data) => {
            delete data.takes.find((item) => item.id === draft.id)!.job!.draftVideoID;
        });
        await expect(operations.estimateGeneration(projectID, sessionID, undefined, draft.id)).rejects.toThrow(/動画 ID/);
    });

    it.each([
        ['fal', 'kling/v4.5-preview/reference-to-video', '1080p', 1.23],
        ['wavespeed', 'kwaivgi/kling-v4.5-preview/reference-to-video', '480p', 0.3135],
        ['wavespeed', 'kwaivgi/kling-v4.5-preview/reference-to-video', '1080p', 1.1685],
    ] as const)('%s の %s を %s で通常生成する', async (engineId, model, resolution, usd) => {
        const settings = { ...engine, engineId, model, resolution, ratio: 'Auto' };
        const estimate = await operations.estimateGeneration(projectID, sessionID, {
            engine: settings, references: [references[0]],
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'ref', refId: references[0].refId }]] }] },
        });
        expect(estimate.cost.usd).toBeCloseTo(usd, 6);
        expect(estimate.composition.engine.draft).toBe(false);
        const adapter = operations.adapters.find((item) => item.id === engineId)!;
        const url = 'https://mock.test/image.png';
        const task = await adapter.submit({ engine: settings, sentPrompt: estimate.sentPrompt } as Take, [{ kind: 'image', url }], undefined, signal);
        expect(sent.at(-1)?.url).toBe((engineId === 'fal' ? 'https://mock.test/' : 'https://wave.test/') + model);
        expect(sent.at(-1)?.body).toEqual({
            prompt: '@Image1', [engineId === 'fal' ? 'image_urls' : 'reference_images']: [url],
            duration: 5, aspect_ratio: 'auto', resolution,
        });
        expect((await adapter.poll(task.engineJobId, signal)).status).toBe('succeeded');
    });
});

describe('ModelArk Seedance 2.5 / 2.6', () => {
    it('完了待ちを再開しても投入時刻で割引を判定し、実績額を保存する', async () => {
        const adapter = operations.adapters.find((item) => item.id === 'modelark')!;
        const poll = vi.spyOn(adapter, 'poll').mockResolvedValue({ status: 'succeeded', tokens: 1_000_000, videoUrl: 'https://mock.test/video' });
        const download = vi.spyOn(adapter, 'download').mockImplementation(async (_url, destination) => writeFile(destination, 'mock video'));
        const composition = { engine: { ...engine, engineId: 'modelark', model: 'seedance-2.6-flash', resolution: '720p' }, references: [], prompt };
        try {
            // 同じ完了確認時刻でも、割引終了を挟んで投入した2件の料金は異なる
            for (const [submittedAt, expectedUSD] of [['2027-01-14T15:59:59Z', 3.76], ['2027-01-14T16:00:00Z', 4.7]] as const) {
                const estimate = await operations.estimateGeneration(projectID, sessionID, composition);
                const take = await operations.generate(projectID, sessionID, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
                await operations.changeSession(projectID, sessionID, (session) => {
                    const target = session.takes.find((item) => item.id === take.id)!;
                    target.status = 'generating';
                    target.job = { submittedAt, engineJobId: take.id };
                });
                await dispatchOnce(runner);
                const saved = (await operations.readSession(projectID, sessionID)).session.takes.find((item) => item.id === take.id)!;
                expect(saved.status).toBe('completed');
                expect(saved.cost?.usd).toBeCloseTo(expectedUSD, 8);
                expect(saved.cost?.actualJpy).toBeCloseTo(expectedUSD * 150, 8);
            }
        } finally {
            poll.mockRestore();
            download.mockRestore();
        }
    });

    it.each([
        ['seedance-2.6', '720p', 11.7, 7, 21600], ['seedance-2.6', '1080p', 12.8, 7.7, 48600], ['seedance-2.6', '4K', 5.2, 3.2, 194400],
        ['seedance-2.6-flash', '480p', 5.2, 3.2, 9607.5], ['seedance-2.6-flash', '720p', 4.7, 2.8, 21600], ['seedance-2.6-flash', '1080p', 4.2, 2.5, 48600],
        ['seedance-2.5', '480p', 10.7, 6.4, 9607.5], ['seedance-2.5', '720p', 10.7, 6.4, 21600],
        ['seedance-2.5', '1080p', 11.7, 7, 48600], ['seedance-2.5', '4K', 4.7, 2.9, 194400],
        ['seedance-2.5-flash', '480p', 7, 4.3, 9607.5], ['seedance-2.5-flash', '720p', 7, 4.3, 21600],
    ] as const)('%s %s の見積もりと実績換算', async (model, resolution, rate, videoRate, tokensPerSecond) => {
        const settings = { ...engine, engineId: 'modelark', model, resolution, duration: 30 };
        const definition = resolveModel(settings).model;
        for (const seconds of [0, 20]) {
            const price = definition.price({ engine: settings, referenceVideoSeconds: seconds, imageCount: 0, referenceTokens: 0, promptCharacters: 0 });
            expect(price.tokens).toBe((30 + seconds) * tokensPerSecond);
            expect(price.usd).toBeCloseTo(price.tokens! * (seconds ? videoRate : rate) / 1e6);
            expect(definition.priceFromUsage!(settings, 1e6, seconds)).toBe(seconds ? videoRate : rate);
        }
        const adapter = operations.adapters.find((item) => item.id === 'modelark')!;
        await adapter.submit({ engine: settings, sentPrompt: 'Test' } as Take, [], undefined, signal);
        const modelIDs = {
            'seedance-2.6': 'dreamina-seedance-2-6-261215', 'seedance-2.6-flash': 'dreamina-seedance-2-6-flash-261215',
            'seedance-2.5': 'dreamina-seedance-2-5-260628', 'seedance-2.5-flash': 'dreamina-seedance-2-5-flash-261115',
        };
        expect(sent.at(-1)?.body).toMatchObject({ model: modelIDs[model], resolution: resolution.toLowerCase(), duration: 30 });
    });

    it.each([
        ['seedance-2.6', '480p', 30, 10, 50], ['seedance-2.6-flash', '4K', 10, 5, 20],
        ['seedance-2.5', '2K', 30, 10, 50], ['seedance-2.5-flash', '1080p', 10, 5, 20],
    ] as const)('%s の尺・解像度・参照上限を適用する', async (model, unsupported, imageCount, video, total) => {
        const settings = { ...engine, engineId: 'modelark', model, resolution: '720p' };
        expect(resolveModel(settings).model.capabilities.referenceLimits).toEqual({ image: imageCount, video, audio: video, total, videoTotalSec: 30, audioTotalSec: 30 });
        for (const duration of [4, 30]) await operations.estimateGeneration(projectID, sessionID, { engine: { ...settings, duration }, references: [], prompt });
        const invalid: Partial<typeof settings>[] = [{ duration: 3 }, { duration: 31 }, { resolution: unsupported }];
        if (model === 'seedance-2.5-flash') invalid.push({ resolution: '4K' });
        if (model !== 'seedance-2.5') await expect(operations.estimateGeneration(projectID, sessionID, { engine: { ...settings, draft: true }, references: [], prompt })).rejects.toThrow(/下書き/);
        for (const patch of invalid) {
            await expect(operations.estimateGeneration(projectID, sessionID, { engine: { ...settings, ...patch }, references: [], prompt })).rejects.toThrow();
        }
    });

    it.each([
        ['2026-10-28T09:59:59+08:00', '2026-11-04T09:59:59+08:00'],
        ['2026-10-28T10:00:00+08:00', '2026-11-11T10:00:00+08:00'],
    ])('Seedance 2.5 の下書きは作成時刻 %s に応じて期限直前まで本生成できる', async (createdAt, expires) => {
        const adapter = operations.adapters.find(item => item.id === 'modelark')!;
        const composition = { engine: { ...engine, engineId: 'modelark', model: 'seedance-2.5', draft: true }, references: [], prompt };
        const estimate = await operations.estimateGeneration(projectID, sessionID, composition);
        const draft = await operations.generate(projectID, sessionID, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
        const download = vi.spyOn(adapter, 'download').mockImplementation(async (_url, destination) => writeFile(destination, 'mock video'));
        const fetchTask = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ id: 'draft' })).mockResolvedValueOnce(Response.json({
            id: 'draft', status: 'succeeded', created_at: Date.parse(createdAt) / 1000, content: { video_url: 'https://mock.test/video' },
        }));
        const now = vi.spyOn(Date, 'now');
        try {
            await dispatchOnce(runner);
            const saved = (await operations.readSession(projectID, sessionID)).session.takes.find(item => item.id === draft.id)!;
            expect(saved.job?.draftExpiresAt).toBe(Date.parse(expires));
            // 期限を保存する前のテイクも、投入時刻を使って同じ境界で判定する
            for (const legacy of [false, true]) {
                if (legacy) await operations.changeSession(projectID, sessionID, data => {
                    const job = data.takes.find(item => item.id === draft.id)!.job!;
                    delete job.draftExpiresAt;
                    job.submittedAt = createdAt;
                });
                now.mockReturnValue(Date.parse(expires) - 1);
                const quote = await operations.estimateGeneration(projectID, sessionID, undefined, draft.id, undefined, { finalResolution: '4K' });
                expect(quote.composition.engine).toMatchObject({ draft: false, resolution: '4K' });
                now.mockReturnValue(Date.parse(expires));
                await expect(operations.estimateGeneration(projectID, sessionID, undefined, draft.id)).rejects.toThrow(/有効期限/);
            }
        } finally {
            now.mockRestore();
            fetchTask.mockRestore();
            download.mockRestore();
        }
    });
});
