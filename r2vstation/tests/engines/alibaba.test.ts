import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { configPatchSchema, configSchema } from '~/.server/config';
import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { capabilities } from '~/.server/engines/capabilities';
import { estimateCost } from '~/.server/engines/pricing';
import { expandPrompt } from '~/.server/engines/prompt';
import { AlibabaAdapter } from '~/.server/engines/providers/alibaba/adapter';
import { referenceFormatter } from '~/.server/engines/providers/index';
import { identify } from '~/.server/fs';

import { createTestAudio, createTestVideo, solidPng } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { ReferenceDelivery } from '~/.server/engines/references';
import type { Composition, Reference, Take } from '~/.server/schema';

const directory = await createTempDirectory('alibaba');
const config = configSchema.parse({ projectsRoot: directory, alibaba: { apiKey: 'mock', baseUrl: 'https://mock.test/' } });
const adapter = new AlibabaAdapter({ config, dataDirectory: directory });
const engine = { engineId: 'alibaba', model: 'happywan', resolution: '720p', ratio: 'Auto', duration: 5, generateAudio: false, draft: false };
const take = { engine, sentPrompt: 'Landscape' } as Take;
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('Alibaba Cloud', () => {
    it.each([
        ['happywan', '480p', 0.041256, 0.041256], ['happywan', '720p', 0.082513, 0.082513], ['happywan', '1080p', 0.165025, 0.165025],
        ['happywan-prime', '480p', 0.0636, 0.03816], ['happywan-prime', '720p', 0.127199, 0.076319],
        ['happywan-prime', '1080p', 0.254399, 0.152639], ['happywan-prime', '4K', 0.466398, 0.279839],
    ] as const)('%s %s の動画参照の有無と音声設定ごとの見積もり', (model, resolution, output, input) => {
        const ability = capabilities({ engineId: 'alibaba', model });
        expect(ability.resolutions).toContain(resolution);
        expect(ability.resolutions.includes('4K')).toBe(model === 'happywan-prime');
        expect(ability).toMatchObject({
            durations: { min: 2, max: 45 }, allowsAudioOnlyReferences: true, supportsAudio: true, requiresPrompt: true,
            referenceLimits: { image: 50, video: 10, audio: 10, total: 70, videoTotalSec: 45, audioTotalSec: 45 },
        });
        for (const referenceVideoSeconds of [0, 2.5]) {
            for (const generateAudio of [true, false]) {
                const cost = estimateCost({
                    engine: { ...engine, model, resolution, generateAudio }, referenceVideoSeconds, imageCount: 2, referenceTokens: 0, promptCharacters: 8,
                }, { rate: 150, date: '2027-01-01', source: 'api' });
                expect(cost.usd).toBeCloseTo(5 * output + referenceVideoSeconds * input, 8);
            }
        }
    });

    it('画像と音声を埋め込み、動画だけを公開して種類別の番号で投入する', async () => {
        await writeFile(path.join(directory, 'image.png'), await solidPng(480, 240));
        await createTestVideo(path.join(directory, 'video.mp4'));
        await createTestAudio(path.join(directory, 'audio.wav'));
        const references: Reference[] = [];
        for (const [kind, name] of [['image', 'image.png'], ['video', 'video.mp4'], ['audio', 'audio.wav']] as const) {
            references.push({ kind, path: name, refId: randomUUID(), identity: await identify(path.join(directory, name)) });
        }
        const input = {
            engine, references, prompt: { segments: [{ type: 'text', paragraphs: [references.map(({ refId }) => ({ type: 'ref', refId }))] }] },
        } as Composition;
        const sentPrompt = expandPrompt(input, [], referenceFormatter('alibaba'));
        expect(sentPrompt).toBe('@Image1@Video1@Audio1');
        const start = vi.fn().mockResolvedValue(['https://mock.test/video.mp4']);
        const prepared = await adapter.prepareReferences(references, { delivery: { start } as unknown as ReferenceDelivery, signal });
        expect(start).toHaveBeenCalledWith([path.join(directory, 'video.mp4')], signal);
        const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ output: { task_id: 'task' } }));
        vi.stubGlobal('fetch', request);
        const prime = { ...take, sentPrompt, engine: { ...engine, model: 'happywan-prime', resolution: '4K' } };
        await expect(adapter.submit(prime, prepared, undefined, signal)).resolves.toEqual({ engineJobId: 'task' });
        const [url, init] = request.mock.calls[0];
        expect(url).toBe('https://mock.test/api/v1/services/aigc/video-generation/video-synthesis');
        expect(init?.method).toBe('POST');
        expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
            authorization: 'Bearer mock', 'x-dashscope-async': 'enable', 'content-type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual({
            model: 'happywan-prime',
            input: { prompt: sentPrompt, media: [
                { type: 'reference_image', url: expect.stringMatching(/^data:image\/png;base64,/) },
                { type: 'reference_video', url: 'https://mock.test/video.mp4' },
                { type: 'reference_audio', url: expect.stringMatching(/^data:audio\/wav;base64,/) },
            ] },
            parameters: { reference_task_type: 'reference', resolution: '4K', ratio: 'adaptive', duration: 5, audio: false },
        });
    });

    it('テキストだけの投入では media を省き、受け取った ID で進捗と結果を取得する', async () => {
        const usage = { duration: 8, output_video_duration: 5, input_video_duration: 3, SR: 720 };
        const request = vi.fn<typeof fetch>();
        for (const task_status of ['PENDING', 'PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELED', 'UNKNOWN']) {
            request.mockResolvedValueOnce(Response.json({ output: { task_id: 'job', task_status, video_url: 'https://mock.test/result', message: 'detail' }, usage }));
        }
        vi.stubGlobal('fetch', request);
        const { engineJobId } = await adapter.submit(take, [], undefined, signal);
        expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
            model: 'happywan', input: { prompt: 'Landscape' },
            parameters: { reference_task_type: 'auto', resolution: '720P', ratio: 'adaptive', duration: 5, audio: false },
        });
        for (const status of ['queued', 'running', 'succeeded', 'failed', 'failed', 'unknown']) {
            const result = await adapter.poll(engineJobId, signal, undefined, take);
            expect(result.status).toBe(status);
            if (status === 'succeeded') expect(result).toMatchObject({ videoUrl: 'https://mock.test/result', usage });
            if (status === 'failed') expect(result.error).toBe('detail');
        }
        expect(request.mock.calls[1][0]).toBe('https://mock.test/api/v1/tasks/job');
        expect(request.mock.calls[1][1]?.method).toBe('GET');
    });

    it('東京の Prime では合計尺を重複計上せず、単価が異なるシンガポールでは実績額を確定しない', async () => {
        const usage = { duration: 8, output_video_duration: 5, input_video_duration: 3, SR: 720 };
        vi.stubGlobal('fetch', async () => Response.json({ output: { task_id: 'job', task_status: 'SUCCEEDED', video_url: 'https://mock.test/result' }, usage }));
        const prime = { ...take, engine: { ...engine, model: 'happywan-prime' } };
        for (const region of ['ap-northeast-1', 'ap-southeast-1']) {
            const baseUrl = `https://mock.${region}.maas.aliyuncs.com`;
            const regional = new AlibabaAdapter({ config: { ...config, alibaba: { apiKey: 'mock', baseUrl } }, dataDirectory: directory });
            const result = await regional.poll('job', signal, undefined, prime);
            if (region === 'ap-northeast-1') expect(result.actualUsd).toBeCloseTo(5 * 0.127199 + 3 * 0.076319, 8);
            else expect(result.actualUsd).toBeUndefined();
        }
    });

    it('設定を空に戻せるが、未設定のままでは投入を記録せず送信もしない', async () => {
        expect(configPatchSchema.parse({ alibaba: { baseUrl: '' } }).alibaba?.baseUrl).toBe('');
        for (const baseUrl of ['ftp://mock.test', 'https:mock.test', 'invalid']) {
            expect(configPatchSchema.safeParse({ alibaba: { baseUrl } }).success).toBe(false);
        }
        const empty = new AlibabaAdapter({ config: configSchema.parse({}), dataDirectory: directory });
        const start = vi.fn();
        const request = vi.fn();
        vi.stubGlobal('fetch', request);
        await expect(empty.submit(take, [], undefined, signal, start)).rejects.toThrow(/設定画面.*Base URL/);
        expect(start).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
    });

    it('受付不明なら再投入せず、状態確認の一時障害だけを再試行する', async () => {
        const request = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', request);
        for (const status of [503, 408, 0]) {
            if (status) request.mockResolvedValueOnce(new Response('', { status })).mockResolvedValueOnce(new Response('', { status }));
            else request.mockRejectedValueOnce(new TypeError()).mockRejectedValueOnce(new TypeError());
            await expect(adapter.submit(take, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
            await expect(adapter.poll('job', signal)).rejects.toBeInstanceOf(TransientPollError);
        }
        request.mockResolvedValueOnce(new Response('', { status: 429 })).mockResolvedValueOnce(Response.json({ output: {} }));
        await expect(adapter.poll('job', signal)).rejects.toBeInstanceOf(TransientPollError);
        await expect(adapter.submit(take, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
        expect(request).toHaveBeenCalledTimes(8);
    });
});
