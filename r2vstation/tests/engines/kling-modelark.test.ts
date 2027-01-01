import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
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
const config = configSchema.parse({ projectsRoot, kling: { apiKey: 'mock-key', baseUrl: 'https://mock.test' } });
const operations = new Operations(config, new FileSync(projectsRoot), directory);
const runner = new GenerationRunner(operations, directory);
const kling = operations.adapters.find((adapter) => adapter.id === 'kling')!;
const signal = new AbortController().signal;
const engine = { engineId: 'kling', model: 'kling-4.5-preview', resolution: '480p', draft: false, generateAudio: true, duration: 5, ratio: '16:9' };
const prompt: Composition['prompt'] = { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Landscape' }]] }] };
const image = await sharp({ create: { width: 600, height: 300, channels: 3, background: 'red' } }).png().toBuffer();
const references: Reference[] = [];
const sent: { url: string; body: any; headers: Headers }[] = [];
let projectID: string;
let sessionID: string;
let status = 'succeeded';
let billing = [{ charge_type: 'cash', currency: 'USD', amount: '0.12' }, { charge_type: 'cash', currency: 'USD', amount: '0.09' }];
const completed = Date.now();

beforeAll(async () => {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
        const url = String(input);
        if (url.includes('frankfurter')) return Response.json({ date: '2027-01-01', rates: { JPY: 150 } });
        if (init.body) {
            sent.push({ url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
            return Response.json(url.includes('bytepluses') ? { id: 'ark' } : { code: 0, data: { id: 'task' } });
        }
        expect(url).toBe('https://mock.test/tasks?task_ids=task');
        return Response.json({ code: 0, data: [{
            id: 'task', status, update_time: completed, message: 'mock message',
            outputs: [{ type: 'video', id: 'video', url: 'https://mock.test/video' }], billing, usage: { output_duration: 6 },
        }] });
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

describe('Kling の画像参照生成', () => {
    it('画像以外、0枚、10枚、空のプロンプトを承認前に拒否する', async () => {
        for (const items of [[], references, ...(['video', 'audio'] as const).map((kind) => [{ ...references[0], kind }])]) {
            await expect(operations.estimateGeneration(projectID, sessionID, { engine, references: items, prompt })).rejects.toThrow();
        }
        await expect(operations.estimateGeneration(projectID, sessionID, { engine, references: references.slice(0, 1), prompt: { segments: [] } })).rejects.toThrow(/プロンプト/);
    });

    it('9枚の番号と画像を照合し、保存された出力動画 ID だけで本生成する', async () => {
        const composition: Composition = {
            engine, references: references.slice(0, 9),
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'ref', refId: references[8].refId }]] }] },
        };
        const estimate = await operations.estimateGeneration(projectID, sessionID, composition);
        expect(estimate.cost.usd).toBeCloseTo(0.245);
        const draft = await operations.generate(projectID, sessionID, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
        vi.spyOn(kling, 'download').mockImplementation(async (_url, destination) => writeFile(destination, 'mock video'));
        await dispatchOnce(runner);
        const request = sent.at(-1)!;
        expect(request.url).toBe('https://mock.test/image-to-video/kling-4.5-preview');
        expect(request.headers.get('authorization')).toBe('Bearer mock-key');
        expect(request.body).toEqual({
            contents: [{ type: 'prompt', text: '@image_9' }, ...composition.references.map((_, index) => ({
                type: 'refer_image', id: 'image_' + (index + 1), url: image.toString('base64'),
            }))],
            settings: { resolution: '480p', aspect_ratio: '16:9', duration: 5 }, options: { external_task_id: draft.id },
        });
        const saved = (await operations.readSession(projectID, sessionID)).session.takes[0];
        expect(saved).toMatchObject({ status: 'completed', job: { engineJobId: 'task', draftVideoID: 'video', providerCompletedAt: new Date(completed).toISOString() } });
        expect(saved.cost?.usd).toBeCloseTo(0.21);
        // 投入から14日を過ぎていても成功時刻から14日以内なら本生成できる
        await operations.changeSession(projectID, sessionID, (data) => {
            data.takes[0].job!.submittedAt = new Date(completed - 15 * 86400000).toISOString();
        });
        const final = await operations.estimateGeneration(projectID, sessionID, undefined, draft.id);
        expect(final.cost.usd).toBeCloseTo(0.985);
        const take = await operations.generate(projectID, sessionID, { draftTakeID: draft.id, approvedEstimateJpy: final.cost.estimatedJpy });
        await dispatchOnce(runner);
        expect(sent.at(-1)?.url).toBe('https://mock.test/draft-to-video/kling-4.5-preview');
        expect(sent.at(-1)?.body).toEqual({ draft_id: 'video', settings: { resolution: '1080p' }, options: { external_task_id: take.id } });
        await operations.changeSession(projectID, sessionID, (data) => {
            data.takes[0].job!.providerCompletedAt = new Date(completed - 14 * 86400000).toISOString();
        });
        await expect(operations.estimateGeneration(projectID, sessionID, undefined, draft.id)).rejects.toThrow(/有効期限14日/);
    });

    it('タスク状態を追跡し、単位決済では出力秒数で換算する', async () => {
        const take = { id: randomUUID(), engine: { ...engine, resolution: '1080p' }, sentPrompt: 'Landscape' } as Take;
        await kling.submit(take, [{ kind: 'image', url: image.toString('base64') }], undefined, signal);
        expect(sent.at(-1)?.body.settings.resolution).toBe('1080p');
        billing = [{ charge_type: 'unit', amount: '12', currency: 'USD' }];
        for (const [state, expected] of [['submitted', 'queued'], ['processing', 'running'], ['failed', 'failed'], ['succeeded', 'succeeded']]) {
            status = state;
            const result = await kling.poll('task', signal, undefined, take);
            expect(result.status).toBe(expected);
            if (state === 'succeeded') expect(result.actualUsd).toBeCloseTo(1.182);
        }
    });

    it('設定画面からキーだけを更新しても接続先を保ち、次の投入から反映する', async () => {
        await writeFile(path.join(directory, 'config.json'), JSON.stringify(config));
        await operations.updateSettings({ kling: { apiKey: 'updated-key' } });
        await kling.submit({ id: randomUUID(), engine, sentPrompt: 'Test' } as Take, [{ kind: 'image', url: image.toString('base64') }], undefined, signal);
        expect(sent.at(-1)?.url).toBe('https://mock.test/image-to-video/kling-4.5-preview');
        expect(sent.at(-1)?.headers.get('authorization')).toBe('Bearer updated-key');
        await operations.updateSettings({ kling: { apiKey: 'mock-key' } });
    });

    it('HTTP 成功でも API が拒否した投入は失敗にし、受付結果を失った場合と区別する', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(Response.json({ code: 1001, message: 'Rejected' }))
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 429 }));
        const take = { engine, sentPrompt: 'Test' } as Take;
        try {
            await expect(kling.submit(take, [{ kind: 'image', url: 'eA==' }], undefined, signal)).rejects.toThrow(/Rejected/);
            await expect(kling.submit(take, [{ kind: 'image', url: 'eA==' }], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
            await expect(kling.poll('task', signal)).rejects.toBeInstanceOf(TransientPollError);
        } finally { fetchMock.mockRestore(); }
    });

    it('投入の通信断は再送せず、状態確認の通信断だけ再試行できる', async () => {
        const failure = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
        try {
            await expect(kling.submit({ engine, sentPrompt: 'Test' } as Take, [{ kind: 'image', url: 'eA==' }], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
            await expect(kling.poll('task', signal)).rejects.toBeInstanceOf(TransientPollError);
        } finally { failure.mockRestore(); }
    });
});

describe('ModelArk Seedance 2.6', () => {
    it.each([
        ['seedance-2.6', '720p', 11.7, 7, 21600], ['seedance-2.6', '1080p', 12.8, 7.7, 48600], ['seedance-2.6', '4K', 5.2, 3.2, 194400],
        ['seedance-2.6-flash', '480p', 5.2, 3.2, 9607.5], ['seedance-2.6-flash', '720p', 4.7, 2.8, 21600], ['seedance-2.6-flash', '1080p', 4.2, 2.5, 48600],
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
        expect(sent.at(-1)?.body).toMatchObject({ model: model.endsWith('flash') ? 'dreamina-seedance-2-6-flash-261215' : 'dreamina-seedance-2-6-261215', resolution: resolution.toLowerCase() });
    });

    it.each([['seedance-2.6', '480p', 30, 10, 50], ['seedance-2.6-flash', '4K', 10, 5, 20]] as const)('%s の尺・解像度・参照上限を適用する', async (model, unsupported, imageCount, video, total) => {
        const settings = { ...engine, engineId: 'modelark', model, resolution: '720p' };
        expect(resolveModel(settings).model.capabilities.referenceLimits).toEqual({ image: imageCount, video, audio: video, total, videoTotalSec: 30, audioTotalSec: 30 });
        for (const duration of [4, 30]) await operations.estimateGeneration(projectID, sessionID, { engine: { ...settings, duration }, references: [], prompt });
        for (const patch of [{ duration: 3 }, { duration: 31 }, { draft: true }, { resolution: unsupported }]) {
            await expect(operations.estimateGeneration(projectID, sessionID, { engine: { ...settings, ...patch }, references: [], prompt })).rejects.toThrow();
        }
    });
});
