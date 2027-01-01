import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { readBudgetLedger } from '~/.server/budget';
import { configSchema } from '~/.server/config';
import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { applySpecialPrice, estimateCost, priceFromUsage } from '~/.server/engines/pricing';
import { resolveModel } from '~/.server/engines/providers';
import { prepareKlingSheet } from '~/.server/engines/providers/higgsfield/kling';
import { higgsfieldModels } from '~/.server/engines/providers/higgsfield/models';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { dispatchOnce } from '../helpers/internals';
import { createTempDirectory } from '../helpers/temp';

import type { Composition, Reference, Take } from '~/.server/schema';

const directory = await createTempDirectory('kling-modelark');
const projectsRoot = path.join(directory, 'projects');
const config = configSchema.parse({
    projectsRoot, fal: { apiKey: 'mock-key', baseUrl: 'https://mock.test' }, wavespeed: { apiKey: 'mock-key', baseUrl: 'https://wave.test' },
    higgsfield: { apiKey: 'test:mock', baseUrl: 'https://higgsfield.test' },
});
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
    const adapter = operations.adapters.find(item => item.id === 'higgsfield')!;
    vi.spyOn(adapter, 'download').mockImplementation(async (_url, destination) => writeFile(destination, 'mock video'));
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        const url = String(input);
        if (url.includes('frankfurter')) return Response.json({ date: '2027-01-01', rates: { JPY: 150 } });
        if (url === 'https://higgsfield.test/requests/task/status') return Response.json({ status: 'completed', video: { url: 'https://higgsfield.test/video' } });
        if (url === 'https://upload.test/sheet') {
            const data = await new Response(init.body).arrayBuffer();
            expect(await sharp(data).metadata()).toMatchObject({ width: 1920, height: 1080 });
            return new Response();
        }
        if (init.body) {
            sent.push({ url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
            if (url === 'https://higgsfield.test/files/generate-upload-url') {
                return Response.json({ public_url: 'https://higgsfield.test/sheet', upload_url: 'https://upload.test/sheet' });
            }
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
        ['alibaba/happywan/reference-to-video', 1.6, 1.52],
        ['alibaba/happywan-prime/reference-to-video', 1.904, 1.8088],
    ] as const)('WaveSpeedAI の %s は参照動画の合計尺を切り上げてから割引を適用する', (model, regular, discounted) => {
        const settings = { ...engine, engineId: 'wavespeed', model, resolution: '1080p' };
        const input = { ...pricingInput, engine: settings, referenceVideoSeconds: 2.1 };
        expect(resolveModel(settings).model.price(input).usd).toBeCloseTo(regular, 8);
        const estimate = estimateCost(input, exchangeRate);
        expect(estimate.usd).toBeCloseTo(discounted, 8);
        expect(estimate.referenceVideoSeconds).toBe(2.1);
    });

    it.each([
        ['alibaba/happy-wan/reference-to-video', 1],
        ['alibaba/happy-wan/prime/reference-to-video', 1.12],
    ] as const)('fal.ai の %s は参照動画を含めて終了時刻の直前まで半額になる', (model, regular) => {
        const input = { ...pricingInput, engine: { ...engine, model, resolution: '720p' }, referenceVideoSeconds: 5 };
        expect(estimateCost(input, exchangeRate, new Date('2027-01-14T08:59:59.999+09:00')).usd).toBeCloseTo(regular / 2);
        expect(estimateCost(input, exchangeRate, new Date('2027-01-14T09:00:00+09:00')).usd).toBeCloseTo(regular);
    });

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
        const definition = { provider: { ...provider, specialPrices: [{ kind: 'multiplier', multiplier: 0.5, note: '提供元' }] }, model } as const;
        expect(applySpecialPrice(pricingInput, 0.33, new Date('2027-01-15T00:00:00+08:00'), definition)).toEqual({ usd: 0.165, note: '提供元' });
        expect(applySpecialPrice(pricingInput, 0.33, new Date('2027-01-01T00:00:00Z'), definition).usd).toBeCloseTo(0.264, 8);
    });

    it('期間の境界で解像度別の出力単価から参照動画込みの単価へ切り替える', () => {
        const { provider, model } = resolveModel(engine);
        const boundary = '2027-01-01T09:00:00+09:00';
        const definition = { provider, model: { ...model, specialPrices: [
            { kind: 'perSecond', rates: { '480p': 0.1, '720p': 0.2 }, endsAt: boundary, note: '出力のみ' },
            { kind: 'perSecondWithInputVideo', outputRates: { '480p': 0.2 }, inputVideoRates: { '480p': 0.125 }, startsAt: boundary, note: '参照込み' },
        ] } } as const;
        const input = { ...pricingInput, referenceVideoSeconds: 2 };
        const at = new Date('2027-01-01T00:00:00Z');
        expect(applySpecialPrice(input, 2, new Date(at.getTime() - 1), definition)).toEqual({ usd: 0.5, note: '出力のみ' });
        expect(applySpecialPrice(input, 2, at, definition)).toEqual({ usd: 1.25, note: '参照込み' });
        expect(applySpecialPrice({ ...input, engine: { ...engine, resolution: '720p' } }, 2, at, definition)).toEqual({ usd: 2 });
    });
});

describe('Kling の画像参照生成', () => {
    const settings = { ...engine, engineId: 'higgsfield', model: 'kling-video/v4.5-preview/image-to-video' };

    it('Higgsfield の本生成で受付応答を失ったときは、同じ宛先・下書き ID・冪等キーで照合する', async () => {
        const adapter = operations.adapters.find(item => item.id === 'higgsfield')!;
        const take = { id: randomUUID(), engine: { ...settings, resolution: '1080p' } } as Take;
        const draftID = randomUUID();
        const fetchRequest = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Connection lost'))
            .mockResolvedValueOnce(Response.json({ detail: 'Draft not found' }, { status: 404 }));
        try {
            await expect(adapter.submit(take, [], draftID, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
            // 再照合時の拒否だけでは初回の未受付を確定できないため、次の照合でも同じ記録を使う
            await expect(adapter.recoverSubmission!(take.id, signal)).rejects.toThrow(/404/);
            expect(await adapter.recoverSubmission!(take.id, signal)).toMatchObject({ engineJobId: 'task' });
            expect(fetchRequest).toHaveBeenCalledTimes(3);
            for (const [url, init] of fetchRequest.mock.calls) {
                expect(String(url)).toBe('https://higgsfield.test/kling-video/v4.5-preview/finalize-draft');
                expect(new Headers(init?.headers).get('Idempotency-Key')).toBe(take.id);
                expect(JSON.parse(String(init?.body))).toEqual({ draft_id: draftID });
            }
        } finally {
            fetchRequest.mockRestore();
        }
    });

    it('縦長と横長を同じ面積で黒地に並べ、文字や枠を描かず、単独の画像では余白設定を反映する', async () => {
        const context = { config, dataDirectory: directory };
        const filePath = path.join(projectsRoot, 'portrait.png');
        await sharp({ create: { width: 300, height: 600, channels: 3, background: 'blue' } }).png().toFile(filePath);
        const portrait = { ...references[1], path: 'portrait.png', identity: await identify(filePath) };
        const sheet = await prepareKlingSheet(context, [references[0], portrait], settings, signal);
        const { data, info } = await sharp(sheet.filePath).raw().toBuffer({ resolveWithObject: true });
        expect(info).toMatchObject({ width: 1920, height: 1080, channels: 3 });
        let red = 0;
        let blue = 0;
        for (let index = 0; index < data.length; index += 3) {
            if (data[index + 1] || data[index] + data[index + 2] > 255) throw new Error('Unexpected label or border');
            if (data[index] === 255) red++;
            if (data[index + 2] === 255) blue++;
        }
        expect(red).toBeGreaterThan(500000);
        expect(red / blue).toBeCloseTo(1, 2);
        const framed = path.join(projectsRoot, 'framed.png');
        await sharp(image).extend({ top: 150, bottom: 150, left: 0, right: 0, background: 'white' }).png().toFile(framed);
        const single = [{ ...references[0], path: 'framed.png', identity: await identify(framed) }];
        const trimmed = await prepareKlingSheet(context, single, { ...settings, ratio: '1:1' }, signal);
        const original = await prepareKlingSheet(context, single, { ...settings, ratio: '1:1', shouldTrimReferenceMargins: false }, signal);
        expect(original.filePath).toBe(framed);
        expect(await sharp(trimmed.filePath).metadata()).toMatchObject({ width: 1440, height: 1440 });
        expect(await sharp(trimmed.filePath).extract({ left: 720, top: 20, width: 1, height: 1 }).raw().toBuffer()).toEqual(Buffer.alloc(3));
    });

    it('Higgsfield では9枚を1回だけ送信し、下書きの request_id だけで本生成する', async () => {
        const start = sent.length;
        const session = await operations.createSession(projectID, 'Higgsfield');
        const composition: Composition = {
            engine: settings, references: references.slice(0, 9),
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'ref', refId: references[8].refId }]] }] },
        };
        const quote = await operations.estimateGeneration(projectID, session.id, composition);
        expect(quote.cost.usd).toBeCloseTo(0.245);
        const draft = await operations.generate(projectID, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const request = sent.at(-1)!;
        expect(request.url).toBe('https://higgsfield.test/' + settings.model);
        expect(request.body).toMatchObject({ image_url: 'https://higgsfield.test/sheet', draft: true, resolution: '480p', duration: 5 });
        expect(request.body.prompt).toMatch(/^REFERENCE SHEET.*\nPanel Map: Image 1 = top-left, .*Image 9 = bottom-right\.\n\nImage 9 \(bottom-right\)$/);
        expect((await operations.readSession(projectID, session.id)).session.takes[0].sentPrompt).toBe('@Image9');
        // expires_at がない場合は完了確認から7日後を期限として保存する
        const job = (await operations.readSession(projectID, session.id)).session.takes[0].job!;
        const availableAt = Date.parse(job.resultAvailableAt!);
        expect(job.draftExpiresAt).toBeGreaterThanOrEqual(Date.parse(job.submittedAt!) + 7 * 86400000);
        expect(job.draftExpiresAt).toBeLessThanOrEqual(availableAt + 7 * 86400000);
        const final = await operations.estimateGeneration(projectID, session.id, undefined, draft.id);
        expect(final.cost.usd).toBeCloseTo(0.985);
        const take = await operations.generate(projectID, session.id, { draftTakeID: draft.id, approvedEstimateJpy: final.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(sent.at(-1)?.url).toBe('https://higgsfield.test/kling-video/v4.5-preview/finalize-draft');
        expect(sent.at(-1)?.body).toEqual({ draft_id: 'task' });
        expect(sent.at(-1)?.headers.get('Idempotency-Key')).toBe(take.id);
        expect(sent.slice(start).filter(request => request.url.endsWith('/generate-upload-url'))).toHaveLength(1);
    });

    it('Higgsfield で同じ入力を再生成しても、参照シートの説明でバージョンが増えない', async () => {
        const session = await operations.createSession(projectID, 'Repeat');
        const composition = { engine: settings, references: references.slice(0, 1), prompt };
        const quote = await operations.estimateGeneration(projectID, session.id, composition);
        const options = { composition, approvedEstimateJpy: quote.cost.estimatedJpy };
        const first = await operations.generate(projectID, session.id, options);
        await dispatchOnce(runner);
        const second = await operations.generate(projectID, session.id, options);
        await dispatchOnce(runner);
        expect(second.version).toBe(first.version);
        expect((await operations.readSession(projectID, session.id)).session.versions).toHaveLength(1);
    });

    it('Higgsfield の見積もりでは参照シートの説明と本文の位置表記を含めて52,000文字まで受け付ける', async () => {
        const session = await operations.createSession(projectID, 'Length');
        const items = references.slice(0, 1);
        const model = higgsfieldModels.find(item => item.id === settings.model)!;
        const text = '@Image1'.repeat(100);
        const estimate = (value: string) => operations.estimateGeneration(projectID, session.id, {
            engine: settings, references: items, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: value }]] }] },
        });
        // 実際の送信文から残り文字数を求め、上限ちょうどと1文字超過を比較する
        const body = model.buildRequest(settings, text, [{ kind: 'image', url: 'https://mock.test/image', panels: ['center'] }]);
        const boundary = text + 'あ'.repeat(52000 - String(body.prompt).length);
        expect((await estimate(boundary)).sentPrompt).toBe(boundary);
        await expect(estimate(boundary + 'あ')).rejects.toThrow(/52,000/);
    });

    it('Higgsfield の下書きの expires_at を保存し、期限後の本生成を見積もりで止める', async () => {
        const session = await operations.createSession(projectID, 'Expired');
        const composition = { engine: settings, references: references.slice(0, 1), prompt };
        const quote = await operations.estimateGeneration(projectID, session.id, composition);
        const draft = await operations.generate(projectID, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        const expires = Date.now() - 1000;
        const fetch = globalThis.fetch;
        const mock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => String(url).endsWith('/status')
            ? Promise.resolve(Response.json({ status: 'completed', expires_at: new Date(expires).toISOString(), video: { url: 'https://higgsfield.test/video' } }))
            : fetch(url, init));
        try {
            await dispatchOnce(runner);
        } finally {
            mock.mockRestore();
        }
        expect((await operations.readSession(projectID, session.id)).session.takes[0].job?.draftExpiresAt).toBe(expires);
        await expect(operations.estimateGeneration(projectID, session.id, undefined, draft.id)).rejects.toThrow(/有効期限/);
    });

    it.each([401, 403, 404, 423])('Higgsfield の本生成が初回に%dで拒否されたら再送せず予算を解放する', async (status) => {
        const session = await operations.createSession(projectID, 'Rejected');
        const composition = { engine: settings, references: references.slice(0, 1), prompt };
        const quote = await operations.estimateGeneration(projectID, session.id, composition);
        const draft = await operations.generate(projectID, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
        await dispatchOnce(runner);
        const final = await operations.estimateGeneration(projectID, session.id, undefined, draft.id);
        const take = await operations.generate(projectID, session.id, { draftTakeID: draft.id, approvedEstimateJpy: final.cost.estimatedJpy });
        const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ detail: 'Rejected' }, { status }));
        const clock = vi.spyOn(Date, 'now');
        try {
            await dispatchOnce(runner);
            const saved = (await operations.readSession(projectID, session.id)).session;
            expect(saved.takes.find(item => item.id === take.id)).toMatchObject({ status: 'failed', job: { error: { step: 'submit' } } });
            expect((await readBudgetLedger(directory)).find(item => item.submissionID === take.id)?.phase).toBe('released');
            // 受付不明の再照合が始まる時刻を過ぎても再送しない
            clock.mockReturnValue(Date.now() + 31000);
            await dispatchOnce(runner);
            expect(mock).toHaveBeenCalledTimes(1);
            expect(String(mock.mock.calls[0][0])).toMatch(/finalize-draft$/);
        } finally {
            clock.mockRestore();
            mock.mockRestore();
        }
    });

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
