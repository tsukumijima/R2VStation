import { randomUUID } from 'node:crypto';
import { mkdir, readFile, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';


import { configSchema } from '~/.server/config';
import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { capabilities, engineCapabilities, isImageEngine, type EngineSettings } from '~/.server/engines/capabilities';
import { estimateCost, type ExchangeRate } from '~/.server/engines/pricing';
import { FalAdapter, falRequestMaxBytes } from '~/.server/engines/providers/fal/adapter';
import { falModels } from '~/.server/engines/providers/fal/models';
import { higgsfieldModels } from '~/.server/engines/providers/higgsfield/models';
import { providers, resolveModel } from '~/.server/engines/providers/index';
import { WaveSpeedAdapter } from '~/.server/engines/providers/wavespeed/adapter';
import { waveSpeedModels } from '~/.server/engines/providers/wavespeed/models';
import { ReferenceDelivery } from '~/.server/engines/references';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { engineSchema, type Composition, type Reference, type Take } from '~/.server/schema';
import { FileSync } from '~/.server/sync';

import { runnerInternals } from '../helpers/internals';
import { createTestAudio, createTestVideo, ffmpeg } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';
import { startWaveSpeedMock, type WaveSpeedMock } from '../mocks/wavespeed';

import type { PricingInput, ReferenceProbe } from '~/.server/engines/providers/types';


const directory = await createTempDirectory('provider-models');
const fx: ExchangeRate = { rate: 150, date: dayjs().format('YYYY-MM-DD'), source: 'api' };
const signal = new AbortController().signal;
const video = { generateAudio: true, draft: false, ratio: '16:9' };

/** 出力設定と参照の集計から見積もる。
 * @param engine 出力設定
 * @param input 参照の集計 (省略時は0)
 * @returns 見積もり
 */
function quote(engine: Partial<EngineSettings>, input: Partial<Omit<PricingInput, 'engine'>> = {}) {
    return estimateCost({ engine: engine as EngineSettings, referenceVideoSeconds: 0, imageCount: 0, referenceTokens: 0, promptCharacters: 0, ...input }, fx);
}

describe('宣言的な定義', () => {
    // すべての提供元とモデルが同じインターフェイスを実装し、能力表は登録内容だけから作られる
    it('提供元とモデルが共通のインターフェイスを持ち、能力表は登録内容だけから作られる', () => {
        const providerIDs = providers.map((provider) => provider.id);
        expect(new Set(providerIDs).size).toBe(providerIDs.length);
        expect([...providerIDs].sort()).toEqual(['alibaba', 'fal', 'google', 'higgsfield', 'modelark', 'openai', 'wavespeed']);
        const capabilityKeys = ['kind', 'resolutions', 'ratios', 'durations', 'imageCounts', 'qualities', 'supportsAudio', 'isAudioAlwaysOn', 'supportsDraft', 'promptMaxChars', 'referenceLimits', 'requiresPrompt', 'isPromptOptional', 'requiresReference', 'allowsAudioOnlyReferences'];
        let modelCount = 0;
        for (const provider of providers) {
            expect(typeof provider.label).toBe('string');
            expect(typeof provider.isBillable).toBe('boolean');
            expect(new Set(provider.models.map((model) => model.id)).size).toBe(provider.models.length);
            for (const model of provider.models) {
                modelCount++;
                expect(typeof model.id).toBe('string');
                expect(typeof model.label).toBe('string');
                expect(model.fileLabel).toMatch(/^[A-Za-z0-9.]+$/);
                expect(typeof model.price).toBe('function');
                expect(Object.keys(model.capabilities).sort()).toEqual([...capabilityKeys].sort());
                // 選択肢の先頭の組み合わせで価格計算が数値を返す
                const engine = {
                    engineId: provider.id, model: model.id, resolution: model.capabilities.resolutions[0], ratio: model.capabilities.ratios.at(-1), duration: model.capabilities.durations.min,
                    generateAudio: model.capabilities.isAudioAlwaysOn, draft: false, ...(model.capabilities.kind === 'image' ? { imageCount: 1, quality: model.capabilities.qualities.length ? 'medium' : undefined } : {}),
                } as EngineSettings;
                const cost = quote(engine, { promptCharacters: 30 });
                expect(Number.isFinite(cost.usd) && cost.usd! >= 0).toBe(true);
                expect(cost.estimatedJpy).toBe(Math.ceil(cost.usd! * fx.rate));
                expect(capabilities(engine)).toEqual(engineCapabilities.find((item) => item.engineId === provider.id && item.model === model.id));
                expect(isImageEngine(engine)).toBe(model.capabilities.kind === 'image');
            }
        }
        expect(engineCapabilities).toHaveLength(modelCount);
    });

    // 提供を終えた T2V・I2V は能力表に出ず、過去のテイクは読めるが新しく見積もれない
    it.each(['minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video', 'sand/magi-2/image-to-video', 'sand/magi-2/text-to-video'])('提供を終えた %s は過去のテイクとして読めるが見積もれない', (model) => {
        expect(engineCapabilities.some((item) => item.model === model)).toBe(false);
        const legacy = engineSchema.parse({ engineId: model.startsWith('sand/') ? 'higgsfield' : 'fal', model, resolution: '768p', ratio: '16:9', duration: 5 });
        expect(legacy.model).toBe(model);
        expect(() => resolveModel(legacy)).toThrow(/提供を終えました/);
    });

    it.each([
        [falModels, 'alibaba/happy-wan/prime/reference-to-video', 'reference_image_urls', 'reference_video_urls', 'audio', 'adaptive', 4.1],
        [waveSpeedModels, 'alibaba/happywan-prime/reference-to-video', 'reference_images', 'reference_videos', 'generate_audio', '16:9', 4.1],
        [higgsfieldModels, 'alibaba/happy-wan-prime/reference-to-video', 'image_urls', 'video_urls', 'generate_audio', 'auto', 3.69],
    ] as const)('HappyWan Prime は各社の参照配列と音声指定を使い、4K の入出力を別単価で計算する (%s)', (models, id, images, videos, audio, aspect, regular) => {
        const model = models.find(item => item.id === id)!;
        const engine = { engineId: 'fal', model: id, resolution: '4K', ratio: aspect === '16:9' ? aspect : 'Auto', duration: 5, generateAudio: false, draft: false };
        const body = model.buildRequest(engine, 'Image 1', [{ kind: 'image', url: 'a' }, { kind: 'video', url: 'b' }, { kind: 'image', url: 'c' }]);
        expect(body).toEqual({ prompt: 'Image 1', duration: 5, resolution: '4k', aspect_ratio: aspect, [audio]: false, [images]: ['a', 'c'], [videos]: ['b'] });
        expect(model.price({ engine, referenceVideoSeconds: 5, imageCount: 2, referenceTokens: 0, promptCharacters: 7 }).usd).toBeCloseTo(regular);
    });

    it('提供元と fal・Higgsfield・WaveSpeedAI のモデルの並び', () => {
        // 画面の選択肢・設定画面・自律生成ポリシーと同じ提供元の順に並ぶ
        expect(providers.map((provider) => provider.id)).toEqual(['modelark', 'alibaba', 'fal', 'wavespeed', 'higgsfield', 'openai', 'google']);
        expect(engineCapabilities.filter((item) => item.engineId === 'fal').map((item) => [item.model, item.modelLabel])).toEqual([
            ['minimax/h3/reference-to-video', 'H3'], ['minimax/h3-max/reference-to-video', 'H3 Max'], ['minimax/h3-max-turbo/reference-to-video', 'H3 Max Turbo'],
            ['kling/v4.5-preview/reference-to-video', 'Kling 4.5 Preview'],
            ['alibaba/happy-wan/reference-to-video', 'HappyWan'], ['alibaba/happy-wan/prime/reference-to-video', 'HappyWan Prime'],
        ]);
        expect(engineCapabilities.filter((item) => item.engineId === 'higgsfield').map((item) => item.model)).toEqual([
            'sand/magi-2.5/reference-to-video', 'sand/magi-2/reference-to-video', 'kling-video/v4.5-preview/image-to-video',
            'alibaba/happy-wan/reference-to-video', 'alibaba/happy-wan-prime/reference-to-video',
        ]);
        expect(engineCapabilities.filter((item) => item.engineId === 'wavespeed').map((item) => item.model)).toEqual([
            'sand-ai/magi-2.5/reference-to-video', 'sand-ai/magi-2/reference-to-video', 'kwaivgi/kling-v4.5-preview/reference-to-video',
            'alibaba/happywan/reference-to-video', 'alibaba/happywan-prime/reference-to-video',
        ]);
    });

    // 公式仕様の能力 (fal Turbo の OpenAPI と WaveSpeedAI の MAGI-2)
    it('公式仕様どおりの能力を宣言する', () => {
        const turbo = capabilities({ engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video' });
        expect(turbo.resolutions).toEqual(['480p', '768p', '1080p']);
        expect(turbo.ratios).toEqual(['Auto', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
        expect(turbo.durations).toEqual({ min: 1, max: 15 });
        expect([turbo.isAudioAlwaysOn, turbo.promptMaxChars, turbo.requiresPrompt, turbo.isPromptOptional]).toEqual([true, 50000, true, false]);
        expect(turbo.referenceLimits).toEqual({ image: 9, video: 3, audio: 3, total: 12, videoTotalSec: 15, audioTotalSec: 15 });
        const magi = capabilities({ engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video' });
        expect(magi.resolutions).toEqual(['1080p']);
        expect(magi.ratios).toEqual(['16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
        expect(magi.durations).toEqual({ min: 4, max: 30 });
        expect([magi.supportsAudio, magi.isAudioAlwaysOn, magi.promptMaxChars]).toEqual([true, false, 15000]);
        expect([magi.requiresPrompt, magi.isPromptOptional, magi.requiresReference, magi.allowsAudioOnlyReferences]).toEqual([true, false, false, true]);
        expect(magi.referenceLimits).toEqual({ image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 });
        const higgsfield = capabilities({ engineId: 'higgsfield', model: 'sand/magi-2/reference-to-video' });
        expect([higgsfield.requiresPrompt, higgsfield.isPromptOptional, higgsfield.requiresReference]).toEqual([false, true, true]);
        // Seedance と画像は空のプロンプトを画面で止める
        expect([...new Set(engineCapabilities.filter((item) => item.requiresPrompt).map((item) => item.engineId))]).toEqual(['alibaba', 'fal', 'wavespeed', 'higgsfield']);
        expect(engineCapabilities.filter((item) => item.isPromptOptional).map((item) => item.model)).toEqual(['sand/magi-2.5/reference-to-video', 'sand/magi-2/reference-to-video']);
    });
});

describe('価格計算', () => {
    // 期待値は公式の料金表から手で計算した値で、実装の式とは独立させる
    const prices: [string, Partial<EngineSettings>, Partial<PricingInput>, number][] = [
        // fal H3 R2V: 768p は $0.06/秒、6枚目以降の参照画像は $0.08/枚、参照動画は $0.26/秒
        ['fal H3 R2V', { ...video, engineId: 'fal', model: 'minimax/h3/reference-to-video', resolution: '768p', duration: 10 }, { imageCount: 7, referenceVideoSeconds: 3 }, 10 * 0.06 + 2 * 0.08 + 3 * 0.26],
        ['fal H3 R2V 4K', { ...video, engineId: 'fal', model: 'minimax/h3/reference-to-video', resolution: '4K', duration: 5 }, {}, 5 * 0.16],
        // fal H3 Max R2V: 1080p は $0.16/秒、参照トークンは4,096まで無料で超過分は $0.02/1,000
        ['fal H3 Max R2V', { ...video, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '1080p', duration: 5 }, { referenceTokens: 10000 }, 0.8 + (10000 - 4096) * 0.02 / 1000],
        ['fal H3 Max R2V free tokens', { ...video, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '480p', duration: 4 }, { referenceTokens: 4096 }, 4 * 0.05],
        ['fal H3 Max Turbo R2V', { ...video, engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video', resolution: '1080p', duration: 5 }, { referenceTokens: 10000 }, 0.8 + (10000 - 4096) * 0.02 / 1000],
        ['fal H3 Max Turbo R2V 768p', { ...video, engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video', resolution: '768p', duration: 5 }, {}, 0.4],
        ['fal H3 Max Turbo R2V 480p', { ...video, engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video', resolution: '480p', duration: 10 }, {}, 0.5],
        // MAGI-2 は提供元によらず 1080p 固定で音声と参照込み $0.08/秒
        ['WaveSpeedAI MAGI-2 R2V 5s', { ...video, engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video', resolution: '1080p', duration: 5 }, { imageCount: 10, referenceVideoSeconds: 30 }, 0.4],
        ['WaveSpeedAI MAGI-2 R2V 30s', { ...video, engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video', resolution: '1080p', duration: 30 }, {}, 2.4],
        ['Higgsfield MAGI-2 R2V 10s', { ...video, engineId: 'higgsfield', model: 'sand/magi-2/reference-to-video', resolution: '1080p', duration: 10 }, {}, 0.8],
        // ModelArk: 寸法×尺×24/1024 のトークンに100万トークン単価を掛ける
        ['ModelArk Seedance 2.5 720p', { ...video, engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', duration: 5 }, {}, Math.ceil(5 * 1280 * 720 * 24 / 1024) / 1e6 * 10.7],
        ['ModelArk Seedance 2.0 480p', { ...video, engineId: 'modelark', model: 'seedance-2.0', resolution: '480p', duration: 5 }, {}, Math.ceil(5 * 864 * 496 * 24 / 1024) / 1e6 * 7],
        ['ModelArk Seedance 2.5 Flash with video', { ...video, engineId: 'modelark', model: 'seedance-2.5-flash', resolution: '720p', duration: 6 }, { referenceVideoSeconds: 2 }, Math.ceil((6 + 4) * 1280 * 720 * 24 / 1024) / 1e6 * 4.3],
        // OpenAI の公式計算機は 1024×1024 の Medium に1,449トークンを見積もる
        ['OpenAI GPT Image 2.6 Flare', { engineId: 'openai', model: 'gpt-image-2.6-flare', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 1, quality: 'medium' }, { promptCharacters: 300 }, (1449 * 30 + 100 * 5) / 1e6],
        // Google: 1K は $0.0336、入力 $1.5/1M (参照画像1枚1,120トークン)、思考1,000トークン $7.5/1M
        ['Google Nano Banana 3 8K', { engineId: 'google', model: 'gemini-nano-banana-3', resolution: '8K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 2 }, { promptCharacters: 300, imageCount: 14 }, (0.3402 + (100 + 14 * 1120) * 1.5 / 1e6 + 1000 * 7.5 / 1e6) * 2],
        ['Google Nano Banana 2.1', { engineId: 'google', model: 'gemini-nano-banana-2.1', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 2 }, { promptCharacters: 300, imageCount: 1 }, (0.0336 + (100 + 1120) * 1.5 / 1e6 + 1000 * 7.5 / 1e6) * 2],
        ['Google Nano Banana 2 Lite', { engineId: 'google', model: 'gemini-3.1-flash-lite-image', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 1 }, { promptCharacters: 300 }, 0.0336 + 100 * 0.25 / 1e6],
    ];

    it.each(prices)('%s', (_label, engine, input, expected) => {
        const cost = quote(engine, input);
        expect(Math.abs(cost.usd! - expected)).toBeLessThan(1e-8);
        expect(cost.estimatedJpy).toBe(Math.ceil(Math.round(expected * 1e8) / 1e8 * fx.rate));
    });

    // OpenAI の公式計算機で 2560×1440 の各品質を選んで確認した出力トークン数
    it.each([['low', 861], ['medium', 1578], ['high', 1843], ['xhigh', 3276], ['max', 7370]] as const)('OpenAI の2K・%s の出力料金を見積もる', (quality, expectedTokens) => {
        const engine = { ...video, engineId: 'openai', model: 'gpt-image-2.6-sunburst', generateAudio: false, duration: 0, resolution: '2K', quality, imageCount: 4 } as const;
        expect(quote(engine).usd).toBeCloseTo(expectedTokens * 4 * 30 / 1_000_000, 8);
    });

    it('料金の注記', () => {
        expect(quote(prices[4][1], prices[4][2]).note).toMatch(/\$0\.02 /);
        expect(quote(prices[2][1], prices[2][2]).note).toMatch(/\$0\.02 /);
        expect(quote(prices[7][1]).note).toMatch(/\$0\.08\/秒/);
    });
});

describe('fal のモデルごとの参照の検証と本文', () => {
    const turboModel = falModels.find((model) => model.id === 'minimax/h3-max-turbo/reference-to-video')!;
    const turboEngine = { ...video, engineId: 'fal', model: turboModel.id, resolution: '480p', duration: 5 } as EngineSettings;

    it('参照トークンを画像・動画・音声から数え、極端な縦横比の画像は拒否する', async () => {
        const probeDirectory = path.join(directory, 'probes');
        await mkdir(probeDirectory, { recursive: true });
        const wide = path.join(probeDirectory, 'wide.png');
        const square = path.join(probeDirectory, 'square.png');
        const extreme = path.join(probeDirectory, 'extreme.png');
        await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#356ca1' } }).png().toFile(wide);
        await sharp({ create: { width: 1000, height: 1000, channels: 3, background: '#356ca1' } }).png().toFile(square);
        await sharp({ create: { width: 3000, height: 1000, channels: 3, background: '#356ca1' } }).png().toFile(extreme);
        const probes: ReferenceProbe[] = [{ kind: 'image', filePath: wide }, { kind: 'image', filePath: square }, { kind: 'video', filePath: wide, duration: 5, frameRate: 24 }, { kind: 'audio', filePath: wide, duration: 3 }];
        // 16:9 の画像は1,824、1:1 は1,024、24fps 5秒の動画は120フレームで480pなら12,480、音声は1秒80トークン
        const { referenceTokens } = await turboModel.inspectReferences!(probes, turboEngine);
        expect(referenceTokens).toBe(1824 + 1024 + 12480 + 3 * 80);
        await expect(turboModel.inspectReferences!([{ kind: 'image', filePath: extreme }], turboEngine)).rejects.toThrow(/縦横比 2:5〜5:2/);
        const cost = quote(turboEngine, { referenceTokens, referenceVideoSeconds: 5 });
        expect(Math.abs(cost.usd! - (5 * 0.05 + (referenceTokens! - 4096) * 0.02 / 1000))).toBeLessThan(1e-8);
        expect(cost.note).toMatch(/16:9 の例から補間/);
    });

    // fal の本文はモデルごとにプロンプトの書き換え設定を変え、解像度は大文字で送る
    it('プロンプトの書き換え設定はモデルごとに変え、解像度は大文字で送る', () => {
        const bodies = Object.fromEntries(falModels.map((model) => [model.id, model.buildRequest({ ...turboEngine, model: model.id, resolution: model.capabilities.resolutions[0], ratio: 'Auto' }, 'Sample', [{ kind: 'image', url: 'data:image/png;base64,AA' }]) as Record<string, unknown>]));
        expect(bodies['minimax/h3-max-turbo/reference-to-video'].prompt_expansion_mode).toBe('balanced');
        expect(bodies['minimax/h3-max/reference-to-video'].prompt_expansion_mode).toBe('disabled');
        expect(bodies['minimax/h3/reference-to-video'].prompt_expansion_mode).toBe('disabled');
        expect(bodies['minimax/h3-max-turbo/reference-to-video'].resolution).toBe('480P');
        expect(bodies['minimax/h3-max-turbo/reference-to-video'].aspect_ratio).toBe('adaptive');
        expect(bodies['minimax/h3-max-turbo/reference-to-video'].reference_image_urls).toEqual(['data:image/png;base64,AA']);
    });
});

describe('WaveSpeedAI のアダプタ (ローカルのモック)', () => {
    const projectsRoot = path.join(directory, 'projects');
    const dataDirectory = path.join(directory, 'data');
    const prompt = (text: string) => ({ segments: [{ type: 'text', paragraphs: [[{ type: 'text', text }]] }] }) as Composition['prompt'];
    const engine = { engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video', resolution: '1080p', ratio: '9:16', duration: 6, generateAudio: true, draft: false } as EngineSettings;
    const transportTake = { engine, sentPrompt: 'Sample' } as Take;
    const originalFetch = globalThis.fetch;
    let mock: WaveSpeedMock;
    let operations: Operations;
    let adapter: WaveSpeedAdapter;
    let project: Awaited<ReturnType<Operations['createProject']>>;
    let session: Awaited<ReturnType<Operations['createSession']>>;
    let referenceDirectory: string;
    let references: Reference[];

    /** 送信先をローカルのモックに限定し、課金のある外部 API を呼ばない。 */
    const restrictToMock = () => vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (target.origin !== mock.url) throw new Error(`Unexpected outbound HTTP: ${target.origin}`);
        return originalFetch(input, init);
    });

    /** 参照の記録を作る。
     * @param kind 参照の種類
     * @param filePath 参照のファイル
     * @returns 参照
     */
    const reference = async (kind: Reference['kind'], filePath: string): Promise<Reference> => ({ refId: randomUUID(), kind, path: path.relative(projectsRoot, filePath).split(path.sep).join('/'), identity: await identify(filePath) });

    beforeAll(async () => {
        await mkdir(projectsRoot, { recursive: true });
        await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
        await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: fx.date, checkedOn: fx.date, fetchedOn: fx.date }));
        const sampleVideo = path.join(directory, 'sample-output.mp4');
        await createTestVideo(sampleVideo, { hasAudio: true });
        mock = await startWaveSpeedMock(sampleVideo, 'mock-only');
        restrictToMock();
        const config = configSchema.parse({ projectsRoot, wavespeed: { apiKey: 'mock-only', baseUrl: `${mock.url}/api/v3` } });
        // 以前の版が保存した Runway のプロファイル設定が残っていても読み込める
        await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ wavespeed: { apiKey: 'mock-only', baseUrl: `${mock.url}/api/v3` }, runway: { userDataDir: 'data/runway-profile' } }));
        operations = new Operations(config, new FileSync(projectsRoot), dataDirectory, directory);
        adapter = operations.adapters.find((item) => item.id === 'wavespeed') as WaveSpeedAdapter;
        project = await operations.createProject('Sample Project');
        session = await operations.createSession(project.id, 'WaveSpeed');
        referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
        const files = {
            image: path.join(referenceDirectory, 'image.png'), transparent: path.join(referenceDirectory, 'transparent.png'),
            video: path.join(referenceDirectory, 'video.mp4'), mkv: path.join(referenceDirectory, 'video.mkv'),
            audio: path.join(referenceDirectory, 'audio.wav'), ogg: path.join(referenceDirectory, 'audio.ogg'),
        };
        await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#356ca1' } }).png().toFile(files.image);
        await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 60, g: 120, b: 180, alpha: 0.5 } } }).png().toFile(files.transparent);
        await createTestVideo(files.video, { duration: 3 });
        await createTestVideo(files.mkv, { duration: 3 });
        await createTestAudio(files.audio, 3);
        await ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libvorbis', '-threads', '1', files.ogg);
        references = [await reference('image', files.image), await reference('image', files.transparent), await reference('video', files.video), await reference('video', files.mkv), await reference('audio', files.audio), await reference('audio', files.ogg)];
    });

    afterAll(async () => {
        vi.unstubAllGlobals();
        await operations?.sync.close();
        await mock?.close();
    });

    it('既定の接続先は公式の API で、モックの接続先では接続済みになる', () => {
        expect(configSchema.parse({}).wavespeed.baseUrl).toBe('https://api.wavespeed.ai/api/v3');
        expect(adapter).toBeInstanceOf(WaveSpeedAdapter);
        expect(operations.generationCapabilities('video').find((item) => item.engineId === 'wavespeed')?.isConnected).toBe(true);
    });

    // 参照は WaveSpeedAI のストレージへ multipart でアップロードし、非対応の形式だけ MP4 / WAV へ変換する
    it('参照をアップロードし、非対応の形式だけ MP4・WAV へ変換する', async () => {
        const prepared = await adapter.prepareReferences(references, { delivery: new ReferenceDelivery('unused'), signal });
        expect(prepared.map((item) => item.kind)).toEqual(['image', 'image', 'video', 'video', 'audio', 'audio']);
        expect(prepared.every((item) => item.url.startsWith(`${mock.url}/files/`))).toBe(true);
        expect(mock.uploads.map((upload) => path.extname(upload.filename))).toEqual(['.png', '.png', '.mp4', '.mp4', '.wav', '.wav']);
        expect(mock.uploads.map((upload) => upload.contentType)).toEqual(['image/png', 'image/png', 'video/mp4', 'video/mp4', 'audio/wav', 'audio/wav']);
    });

    it('100MB を超える参照はアップロードせずに止める', async () => {
        const huge = path.join(referenceDirectory, 'huge.mp4');
        await writeFile(huge, '');
        await truncate(huge, 101 * 1024 * 1024);
        const uploadCount = mock.uploads.length;
        await expect(adapter.prepareReferences([await reference('video', huge)], { delivery: new ReferenceDelivery('unused'), signal })).rejects.toThrow(/100MB以下/);
        expect(mock.uploads).toHaveLength(uploadCount);
    });

    // 見積もりは操作層の能力の検証を通り、参照なしでもプロンプトがあれば見積もれる
    it('参照なしでもプロンプトがあれば見積もれ、能力の外の入力は拒否する', async () => {
        const composition = { engine, references: references.slice(0, 5), prompt: prompt('A quiet landscape at dusk') } as Composition;
        const estimate = await operations.estimateGeneration(project.id, session.id, composition);
        expect(Math.abs(estimate.cost.usd! - 6 * 0.08)).toBeLessThan(1e-8);
        expect(estimate.cost.estimatedJpy).toBe(Math.ceil(6 * 0.08 * 150));
        expect(estimate.capabilities.engineLabel).toBe('WaveSpeedAI');
        const textOnly = await operations.estimateGeneration(project.id, session.id, { ...composition, references: [] });
        expect(Math.abs(textOnly.cost.usd! - 0.48)).toBeLessThan(1e-8);
        await expect(operations.estimateGeneration(project.id, session.id, { ...composition, prompt: { segments: [] } })).rejects.toThrow(/プロンプトを入力/);
        await expect(operations.estimateGeneration(project.id, session.id, { ...composition, engine: { ...engine, resolution: '720p' } })).rejects.toThrow(/解像度/);
        await expect(operations.estimateGeneration(project.id, session.id, { ...composition, engine: { ...engine, duration: 31 } })).rejects.toThrow(/尺/);
    });

    it.each([
        ['wavespeed', 'sand-ai/magi-2.5/reference-to-video', 15000],
        ['higgsfield', 'sand/magi-2.5/reference-to-video', 20000],
    ] as const)('%s の MAGI-2.5 は参照70件を見積もり、提供元ごとの必須条件と文字数を検証する', async (engineId, model, limit) => {
        const settings = { ...engine, engineId, model, generateAudio: false };
        const inputs = [50, 10, 10].flatMap((count, index) => Array.from({ length: count }, () => ({ ...references[index * 2], refId: randomUUID() })));
        const estimate = (refs: Reference[], text: string) => operations.estimateGeneration(project.id, session.id, { engine: settings, references: refs, prompt: prompt(text) });
        const quote = await estimate(inputs, 'a'.repeat(limit));
        expect(quote.cost.usd).toBe(engineId === 'wavespeed' ? 0.60 : 0.48);
        expect(quote.cost.estimatedJpy).toBe(engineId === 'wavespeed' ? 90 : 72);
        expect(quote.capabilities.referenceLimits).toEqual({ image: 50, video: 10, audio: 10, total: 70, videoTotalSec: 30, audioTotalSec: 30 });
        await expect(estimate([...inputs, { ...references[0], refId: randomUUID() }], 'Scene')).rejects.toThrow(/画像50枚/);
        await expect(estimate([references[4]], 'a'.repeat(limit + 1))).rejects.toThrow(/文字以内/);
        if (engineId === 'wavespeed') {
            await expect(estimate([], 'Scene')).resolves.toBeDefined();
            await expect(estimate([references[4]], ' ')).rejects.toThrow(/プロンプトを入力/);
        } else {
            await expect(estimate([], 'Scene')).rejects.toThrow(/参照を1件以上/);
            await expect(estimate([references[4]], ' ')).resolves.toBeDefined();
            const body = higgsfieldModels.find((item) => item.id === model)!.buildRequest(settings, ' ', [
                { kind: 'image', url: 'https://example.com/a.png' }, { kind: 'video', url: 'https://example.com/b.mp4' }, { kind: 'audio', url: 'https://example.com/c.wav' },
            ]);
            expect(body).toEqual({ duration: 6, resolution: '1080p', aspect_ratio: '9:16', generate_audio: false,
                image_urls: ['https://example.com/a.png'], video_urls: ['https://example.com/b.mp4'], audio_urls: ['https://example.com/c.wav'] });
        }
    });

    // 承認した生成を常駐処理と同じ経路で投入し、ポーリング・ダウンロード・取り込みまで完了させる
    it.each(['2', '2.5'])('MAGI-%s の承認した生成を投入から取り込みまで完了させる', async (version) => {
        const composition = { engine: { ...engine, model: `sand-ai/magi-${version}/reference-to-video` }, references: references.slice(0, 5), prompt: prompt('A quiet landscape at dusk') } as Composition;
        const estimate = await operations.estimateGeneration(project.id, session.id, composition);
        const runner = new GenerationRunner(operations, dataDirectory);
        try {
            const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
            const entry = (await operations.listGenerationTakes()).find((item) => item.take.id === take.id)!;
            await runnerInternals(runner).run(entry, adapter);
            const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
            expect(saved.status, JSON.stringify(saved.job)).toBe('completed');
            expect(saved.file?.name).toBe(`Take${String(saved.number).padStart(2, '0')}_MAGI${version}.mp4`);
            const submitted = mock.submissions.at(-1)!;
            expect(Object.keys(submitted).sort()).toEqual(['aspect_ratio', 'duration', 'generate_audio', 'prompt', 'reference_audios', 'reference_images', 'reference_videos']);
            expect([submitted.aspect_ratio, submitted.duration, submitted.generate_audio]).toEqual(['9:16', 6, true]);
            expect([submitted.reference_images?.length, submitted.reference_videos?.length, submitted.reference_audios?.length]).toEqual([2, 2, 1]);
            expect(submitted.prompt).toBe('A quiet landscape at dusk');
            expect(mock.downloads).toBeGreaterThanOrEqual(1);
        } finally {
            await runner.close();
        }
    });

    it('WaveSpeedAI の受付不明時に履歴の予測 ID を紐付け、再投入せずに動画を取り込む', async () => {
        const composition = { engine, references: [], prompt: prompt('[mock-submit-drop]') } as Composition;
        const estimate = await operations.estimateGeneration(project.id, session.id, composition);
        const runner = new GenerationRunner(operations, dataDirectory);
        const submissionCount = mock.submissions.length;
        try {
            // 提供元が受け付けた直後に応答を失い、予測 ID が保存されなかった状態を作る
            const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
            const entry = (await operations.listGenerationTakes()).find((item) => item.take.id === take.id)!;
            await runnerInternals(runner).run(entry, adapter);
            const lost = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
            expect(lost.job?.error?.step).toBe('submit-unknown');
            expect(lost.job?.engineJobId).toBeUndefined();

            // 画面と同じ操作で予測 ID を登録し、同じテイクの取得を再開する
            const predictionID = mock.predictionIDs.at(-1)!;
            await operations.resumeGeneration(project.id, session.id, take.id, predictionID);
            const resumed = (await operations.listGenerationTakes()).find((item) => item.take.id === take.id)!;
            await runnerInternals(runner).run(resumed, adapter);
            const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id)!;
            expect(saved.status, JSON.stringify(saved.job)).toBe('completed');
            expect(saved.job?.engineJobId).toBe(predictionID);
            expect(saved.file?.name).toMatch(/_MAGI2\.mp4$/);
            expect(mock.submissions).toHaveLength(submissionCount + 1);
        } finally {
            await runner.close();
        }
    });

    // 状態の対応: created → queued、processing → running、completed → succeeded、failed → failed
    it('提供元の状態を共通の状態へ対応させる', async () => {
        const mapped = await adapter.submit(transportTake, [], undefined, signal);
        expect((await adapter.poll(mapped.engineJobId, signal)).status).toBe('queued');
        expect((await adapter.poll(mapped.engineJobId, signal)).status).toBe('running');
        const succeeded = await adapter.poll(mapped.engineJobId, signal);
        expect(succeeded.status).toBe('succeeded');
        expect(succeeded.videoUrl).toBe(`${mock.url}/outputs/200`);
        const failing = await adapter.submit({ ...transportTake, sentPrompt: '[mock-fail]' }, [], undefined, signal);
        await adapter.poll(failing.engineJobId, signal);
        await adapter.poll(failing.engineJobId, signal);
        const failed = await adapter.poll(failing.engineJobId, signal);
        expect(failed.status).toBe('failed');
        expect(failed.error).toMatch(/Revise the prompt/);
    });

    // エラーの分類: 投入の通信断・5xx は受付不明、4xx は拒否、ポーリングとダウンロードの 429・5xx・403・404・通信断は再試行
    it('投入・完了確認・ダウンロードのエラーを受付不明・拒否・再試行に分類する', async () => {
        await expect(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-drop]' }, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
        await expect(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-500]' }, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
        const rejected = await adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-400]' }, [], undefined, signal).catch((error: unknown) => error);
        expect(rejected).not.toBeInstanceOf(SubmissionUnknownError);
        expect(String((rejected as Error).message)).toMatch(/拒否しました \(400\)/);
        const retrying = await adapter.submit({ ...transportTake, sentPrompt: '[mock-poll-retry]' }, [], undefined, signal);
        for (let attempt = 0; attempt < 4; attempt++) await expect(adapter.poll(retrying.engineJobId, signal)).rejects.toBeInstanceOf(TransientPollError);
        expect((await adapter.poll(retrying.engineJobId, signal)).status).toBe('queued');
        for (const status of [404, 403, 429, 503]) await expect(adapter.download(`${mock.url}/outputs/${status}`, path.join(directory, `download-${status}.mp4`), signal)).rejects.toBeInstanceOf(TransientPollError);
        // 待ち受けのないポートで通信断を再現する
        const closed = await new Promise<number>((resolve) => {
            const probe = createServer();
            probe.listen(0, '127.0.0.1', () => {
                const address = probe.address();
                probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
            });
        });
        const offline = new WaveSpeedAdapter({ config: configSchema.parse({ projectsRoot, wavespeed: { apiKey: 'mock-only', baseUrl: `http://127.0.0.1:${closed}/api/v3` } }), dataDirectory });
        vi.stubGlobal('fetch', originalFetch);
        try {
            await expect(offline.poll('missing', signal)).rejects.toBeInstanceOf(TransientPollError);
            await expect(offline.submit(transportTake, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
            await expect(offline.download(`http://127.0.0.1:${closed}/video.mp4`, path.join(directory, 'offline.mp4'), signal)).rejects.toBeInstanceOf(TransientPollError);
            await expect(new WaveSpeedAdapter({ config: configSchema.parse({ projectsRoot }), dataDirectory }).submit(transportTake, [], undefined, signal)).rejects.toThrow(/API キーが設定されていません/);
        } finally {
            restrictToMock();
        }
    });

    // 設定画面の部分パッチで API キーを変えると、再起動せずに次の要求へ反映される
    it('設定画面で変えた API キーを再起動せずに使う', async () => {
        const settings = await operations.updateSettings({ wavespeed: { apiKey: 'rotated-key' } });
        expect(settings.config.wavespeed.apiKey).toBe('rotated-key');
        expect(settings.config.wavespeed.baseUrl).toBe(`${mock.url}/api/v3`);
        const savedConfig = JSON.parse(await readFile(path.join(dataDirectory, 'config.json'), 'utf8'));
        expect(savedConfig.wavespeed.apiKey).toBe('rotated-key');
        // 廃止したプロファイルの設定は、次の保存で config.json から落ちる
        expect('runway' in savedConfig).toBe(false);
        mock.expectedKey = 'rotated-key';
        await adapter.submit(transportTake, [], undefined, signal);
        expect(mock.authorizations.at(-1)).toBe('Bearer rotated-key');
    });

    // fal の参照は Base64 に展開する前にサイズの上限で止める (16MB の音声・201MB の動画・送信合計64MB超)
    it('fal の参照は Base64 に展開する前にサイズの上限で止める', async () => {
        const fal = operations.adapters.find((item) => item.id === 'fal') as FalAdapter;
        expect(fal).toBeInstanceOf(FalAdapter);
        for (const [kind, megabytes] of [['audio', 16], ['video', 201], ['video', 49]] as const) {
            const source = path.join(referenceDirectory, `${kind}-${megabytes}.${kind === 'audio' ? 'wav' : 'mp4'}`);
            await writeFile(source, '');
            await truncate(source, megabytes * 1024 * 1024);
            await expect(fal.prepareReferences([await reference(kind, source)], { delivery: new ReferenceDelivery('unused'), signal })).rejects.toThrow(/参照のファイルが大きすぎます/);
        }
        const turboEngine = { ...video, engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video', resolution: '480p', duration: 5 } as EngineSettings;
        await expect(fal.submit({ engine: turboEngine, sentPrompt: 'A'.repeat(falRequestMaxBytes) } as Take, [], undefined, signal)).rejects.toThrow(/参照のファイルが大きすぎます/);
        const prepared = await fal.prepareReferences([references[0], references[2]], { delivery: new ReferenceDelivery('unused'), signal });
        expect(prepared[0].url.startsWith('data:image/png;base64,')).toBe(true);
        expect(prepared[1].url.startsWith('data:video/mp4;base64,')).toBe(true);
        // 5760px を超える高解像度画像は送信前に長辺 5760px 以下へ自動で縮小する
        const oversized = path.join(referenceDirectory, 'oversized.jpg');
        await sharp({ create: { width: 5800, height: 290, channels: 3, background: '#356ca1' } }).jpeg({ quality: 80 }).toFile(oversized);
        const [resized] = await fal.prepareReferences([await reference('image', oversized)], { delivery: new ReferenceDelivery('unused'), signal });
        const resizedBuffer = Buffer.from(resized.url.replace(/^data:[^;]+;base64,/, ''), 'base64');
        const resizedMetadata = await sharp(resizedBuffer).metadata();
        expect(resizedMetadata.width).toBe(5760);
        expect(resizedMetadata.height).toBe(288);
    });
});
