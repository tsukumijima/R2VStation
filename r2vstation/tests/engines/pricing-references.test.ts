import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';


import { configSchema } from '~/.server/config';
import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities, type EngineSettings } from '~/.server/engines/capabilities';
import { estimateCost, type ExchangeRate } from '~/.server/engines/pricing';
import { falModels, falVideoReferenceTokens } from '~/.server/engines/providers/fal/models';
import { prepareReferenceImage, ReferenceDelivery, referenceMediaInfo } from '~/.server/engines/references';
import { identify } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';
import { getReferenceLimitProblems } from '~/utils/PromptDoc';

import { runnerInternals } from '../helpers/internals';
import { createTestAudio, ffmpeg } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';
import { readBody, startMockServer, type MockServer } from '../mocks/http';

import type { Composition, Reference, Take } from '~/.server/schema';


const directory = await createTempDirectory('pricing-references');
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const fx: ExchangeRate = { rate: 150, date: dayjs().format('YYYY-MM-DD'), source: 'cache' };
const engine: EngineSettings = { engineId: 'modelark', model: 'seedance-2.5', resolution: '480p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const falEngine: EngineSettings = { ...engine, engineId: 'fal', model: 'minimax/h3-max/reference-to-video' };
const samplePrompt = { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample landscape' }]] }] } as Composition['prompt'];
const signal = new AbortController().signal;

/** 出力設定と参照の集計から見積もる。
 * @param settings 出力設定
 * @param referenceVideoSeconds 参照動画の合計秒数
 * @param imageCount 参照画像の枚数
 * @returns 見積もり
 */
function quote(settings: EngineSettings, referenceVideoSeconds: number, imageCount: number) {
    return estimateCost({ engine: settings, referenceVideoSeconds, imageCount, referenceTokens: 0, promptCharacters: 0 }, fx);
}

describe('送信用の参照画像の余白', () => {
    const rules = { cacheTag: 'sample', maxEdge: Infinity, maxBytes: 4_000_000 };

    it.each([
        ['white', 100, 80], ['black', 0, 80], ['transparent', 100, 80], ['#267688', 100, 0],
    ] as const)('%s の対向する余白を取り除き、原本と被写体の周囲6pxを残す', async (background, horizontal, vertical) => {
        const filePath = path.join(directory, background + '.png');
        const original = await sharp({ create: { width: 400, height: 320, channels: 3, background: '#bf5123' } })
            .extend({ left: horizontal, right: horizontal, top: vertical, bottom: vertical, background }).png().toBuffer();
        await writeFile(filePath, original);
        const identity = await identify(filePath);
        const result = await prepareReferenceImage(filePath, identity, dataDirectory, rules, signal);
        expect(await sharp(result.filePath).metadata()).toMatchObject({
            width: horizontal ? 412 : 400, height: vertical ? 332 : 320, hasAlpha: background === 'transparent',
        });
        expect(await readFile(filePath)).toEqual(original);
        for (const constraint of [{ shouldTrimReferenceMargins: false }, { minShortEdge: 350 }, { aspectRange: [1.25, 2.5] as [number, number] }]) {
            if (constraint.minShortEdge && !vertical) continue;
            if (constraint.aspectRange && (!vertical || !horizontal)) continue;
            const unchanged = await prepareReferenceImage(filePath, identity, dataDirectory, { ...rules, ...constraint }, signal);
            expect(unchanged.filePath).toBe(filePath);
        }
    });

    it('H3 Max は送信する縦横比で料金を見積もり、原本が制約を外れる場合は見積もり時に止める', async () => {
        const inspect = falModels.find((model) => model.id === falEngine.model)!.inspectReferences!;
        const filePath = path.join(directory, 'framed.png');
        const references = [{ kind: 'image' as const, filePath }];
        const square = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#345678' } }).png().toBuffer();
        await sharp(square).extend({ left: 200, right: 200, background: 'white' }).toFile(filePath);
        expect(await inspect(references, falEngine)).toEqual({ referenceTokens: 1376 });
        expect(await inspect(references, { ...falEngine, shouldTrimReferenceMargins: false })).toEqual({ referenceTokens: 2560 });
        await sharp(square).extend({ left: 400, right: 400, background: 'white' }).toFile(filePath);
        await expect(inspect(references, falEngine)).rejects.toThrow(/縦横比/);
    });

    it('輪郭が滑らかな人物の全身と細い線を残し、余白の有無で縮小キャッシュを分ける', async () => {
        const filePath = path.join(directory, 'figure.png');
        const sheet = Buffer.from(`<svg width="800" height="600" xmlns="http://www.w3.org/2000/svg">
            <rect width="800" height="600" fill="white"/>
            <circle cx="400" cy="150" r="70.1" fill="#333"/>
            <path d="M400 200V370L310 520M400 370L490 520M210 330L400 240L590 330" stroke="#333" fill="none" stroke-width="3"/>
        </svg>`);
        await sharp(sheet).png().toFile(filePath);
        const identity = await identify(filePath);
        const limits = { ...rules, maxEdge: 300 };
        const cropped = await prepareReferenceImage(filePath, identity, dataDirectory, limits, signal);
        const full = await prepareReferenceImage(filePath, identity, dataDirectory, { ...limits, shouldTrimReferenceMargins: false }, signal);
        expect(await sharp(cropped.filePath).metadata()).toMatchObject({ height: 300 });
        expect(await sharp(full.filePath).metadata()).toMatchObject({ width: 300, height: 225 });
    });

    it('明暗が緩やかに変わる背景や画面の片側だけが均一な写真は再圧縮しない', async () => {
        for (const brightness of [0, 240, 100]) {
            const filePath = path.join(directory, 'landscape-' + brightness + '.png');
            const pixels = Buffer.alloc(600 * 400 * 3);
            for (let row = 0; row < 400; row++) {
                const distance = Math.min(row, 399 - row);
                const color = brightness === 100 ? Math.max(0, row - 100) % 255 : brightness + Math.floor(distance / 12);
                pixels.fill(color, row * 1800, (row + 1) * 1800);
            }
            await sharp(pixels, { raw: { width: 600, height: 400, channels: 3 } }).png().toFile(filePath);
            const result = await prepareReferenceImage(filePath, await identify(filePath), dataDirectory, rules, signal);
            expect(result.filePath).toBe(filePath);
        }
    });
});

describe('ModelArk の最低トークン数', () => {
    // 出典: ModelArk の最低トークン数の表。期待値は公式表から転記し、実装の式とは独立させる
    it.each<[EngineSettings['model'], string, string, number, number]>([
        ['seedance-2.0', '1080p', '16:9', 5, 437400],
        ['seedance-2.0', '1080p', '16:9', 15, 1215000],
        ['seedance-2.0', '480p', '16:9', 4, 70308],
        ['seedance-2.0', '480p', '4:3', 4, 69090],
        ['seedance-2.5', '480p', '16:9', 4, 67253],
        ['seedance-2.5', '480p', '16:9', 5, 86468],
        ['seedance-2.5', '480p', '16:9', 6, 96075],
    ])('%s %s %s %i 秒は %i トークン', (model, resolution, ratio, duration, expected) => {
        const cost = quote({ ...engine, model, resolution, ratio, duration }, 2, 0);
        expect(cost.tokens).toBe(expected);
        expect(cost.referenceVideoSeconds).toBe(2);
        expect(cost.note).toMatch(/公式の最低トークン数/);
    });

    it('参照動画が長い・ない・Draft の場合', () => {
        expect(quote(engine, 10, 0).tokens).toBe(144113);
        expect(quote(engine, 10, 0).note).not.toMatch(/最低トークン数/);
        expect(quote(engine, 0, 0).tokens).toBe(48038);
        expect(quote({ ...engine, draft: true, resolution: '1080p' }, 2, 0).tokens).toBe(86468);
    });
});

describe('fal の参照動画のトークン数', () => {
    // 出典: fal H3 Max Pricing の16:9・24fpsの4点。低フレーム数と360フレーム超の延長も確認する
    it.each([[48, 4680, 12096], [120, 12480, 32256], [240, 26130, 67536], [360, 39780, 102816], [24, 2340, 6048], [300, 32955, 85176], [480, 53430, 138096]])('%i フレームは 480p で %i、768p・1080p で %i', (frames, low, high) => {
        expect(['480p', '768p', '1080p'].map((resolution) => falVideoReferenceTokens(frames, resolution))).toEqual([low, high, high]);
    });
});

describe('操作層とアダプタを通した見積もりと参照の変換', () => {
    const received: { url: string; body: any }[] = [];
    let mock: MockServer;
    let operations: Operations;
    let project: Awaited<ReturnType<Operations['createProject']>>;
    let session: Awaited<ReturnType<Operations['createSession']>>;
    let referenceDirectory: string;

    /** 送信先のアダプタで参照を送信用に変換する。
     * @param engineID 送信先
     * @param items 固定した参照
     * @returns 送信用の参照
     */
    const prepareReferences = (engineID: string, items: Reference[]) => operations.adapters.find((adapter) => adapter.id === engineID)!.prepareReferences!(items, { delivery: new ReferenceDelivery('unused'), signal });

    beforeAll(async () => {
        await mkdir(projectsRoot);
        await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
        await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: fx.date, checkedOn: fx.date, fetchedOn: fx.date }));
        // アダプタから実際に送られた JSON だけを受け取り、課金 API の代わりに受付応答を返す
        mock = await startMockServer(async (request, response) => {
            received.push({ url: request.url ?? '', body: JSON.parse((await readBody(request)).toString()) });
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({ id: 'mock-task', request_id: 'mock-task' }));
        });
        const originalFetch = globalThis.fetch;
        // この検証の送信先はモックに限定する
        vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
            if (url.origin !== mock.url) throw new Error(`Unexpected outbound HTTP: ${url.origin}`);
            return originalFetch(input, init);
        });
        const config = configSchema.parse({ projectsRoot, modelark: { apiKey: 'mock-only', baseUrl: mock.url }, fal: { apiKey: 'mock-only', baseUrl: mock.url } });
        operations = new Operations(config, new FileSync(projectsRoot), dataDirectory);
        project = await operations.createProject('Sample Project');
        session = await operations.createSession(project.id, 'Pricing');
        referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
    });

    afterAll(async () => {
        vi.unstubAllGlobals();
        await operations.sync.close();
        await mock?.close();
    });

    it('本生成は下書きの元入力の尺を使い、最低量の補正は本生成の出力寸法で計算する', async () => {
        const draftID = randomUUID();
        const draftComposition = { engine: { ...engine, draft: true }, references: [], prompt: { segments: [] } } as Composition;
        await operations.changeSession(project.id, session.id, (record) => {
            record.versions.push({ version: 1, createdAt: new Date().toISOString(), composition: draftComposition });
            record.takes.push({
                id: draftID, number: 1, version: 1, origin: 'generated', status: 'completed', engine: draftComposition.engine,
                job: { engineJobId: 'mock-draft', submittedAt: new Date().toISOString() }, cost: quote(draftComposition.engine, 2, 0),
                ratings: { video: null, audio: null }, memo: '', createdAt: new Date().toISOString(),
            } as Take);
        });
        const finalQuote = await operations.estimateGeneration(project.id, session.id, undefined, draftID);
        expect(finalQuote.cost.referenceVideoSeconds).toBe(2);
        expect(finalQuote.cost.tokens).toBe(437400);
    });

    const images: [string, number, number, number][] = [
        ['opaque-large', 2904, 1452, 1],
        ['transparent-large', 2904, 1452, 0.5],
        ['opaque-limit', 2048, 1024, 1],
        ['transparent-small', 1024, 512, 0.5],
    ];
    const imageReferences: Reference[] = [];

    it('上限内の PNG は透過の有無にかかわらず元のファイルを送る', async () => {
        for (const [name, width, height, alpha] of images) {
            const filePath = path.join(referenceDirectory, name + '.png');
            await sharp({ create: { width, height, channels: 4, background: { r: 60, g: 120, b: 180, alpha } } }).png().toFile(filePath);
            imageReferences.push({ refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, filePath), identity: await identify(filePath) });
        }
        for (const engineID of ['modelark', 'fal']) {
            const prepared = await prepareReferences(engineID, imageReferences);
            const adapter = operations.adapters.find((item) => item.id === engineID)!;
            await adapter.submit({ engine: engineID === 'modelark' ? engine : falEngine, sentPrompt: 'Sample landscape' } as Take, prepared, undefined, signal);
            const body = received.at(-1)!.body;
            const urls: string[] = engineID === 'modelark' ? body.content.filter((entry: any) => entry.type === 'image_url').map((entry: any) => entry.image_url.url) : body.reference_image_urls;
            expect(urls).toHaveLength(images.length);
            for (const [index, url] of urls.entries()) {
                const [name] = images[index];
                expect(url).toBe(`data:image/png;base64,${(await readFile(path.join(referenceDirectory, name + '.png'))).toString('base64')}`);
            }
        }
        expect(received[0].body.content.slice(1).map((entry: any) => entry.image_url.url)).toEqual(received[1].body.reference_image_urls);
    });

    it('通常の投入処理でも、上限内の画像は元の大きさのままモックへ届く', async () => {
        const runner = new GenerationRunner(operations, dataDirectory);
        try {
            for (const engineID of ['modelark', 'fal'] as const) {
                const settings = { ...engine, engineId: engineID, model: engineID === 'modelark' ? 'seedance-2.5' : 'minimax/h3-max/reference-to-video' } as EngineSettings;
                const composition = { engine: settings, references: [imageReferences[0]], prompt: samplePrompt } as Composition;
                const estimate = await operations.estimateGeneration(project.id, session.id, composition);
                const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
                const adapter = operations.adapters.find((item) => item.id === engineID)!;
                // 投入までを実際のアダプタで行い、完了確認は止めておく
                await runnerInternals(runner).run({ projectID: project.id, sessionID: session.id, take } as never, {
                    id: engineID, prepareReferences: adapter.prepareReferences!.bind(adapter), submit: adapter.submit.bind(adapter),
                    poll: async () => { throw new TransientPollError('Mock polling paused'); },
                });
                const body = received.at(-1)!.body;
                const url: string = engineID === 'modelark' ? body.content.find((item: any) => item.type === 'image_url').image_url.url : body.reference_image_urls[0];
                const metadata = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata();
                expect([metadata.width, metadata.height]).toEqual([images[0][1], images[0][2]]);
                const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id);
                expect(saved?.status).toBe('generating');
            }
        } finally {
            await runner.close();
        }
    });

    it('元画像が各提供元の入力上限を超える場合だけ、上限へ縮小する', async () => {
        const largePath = path.join(referenceDirectory, 'large-reference.png');
        await sharp({ create: { width: 6400, height: 3200, channels: 3, background: '#356ca1' } }).png().toFile(largePath);
        const largeReference: Reference = { refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, largePath), identity: await identify(largePath) };
        for (const [engineID, expectedWidth] of [['modelark', 6000], ['fal', 5760]] as const) {
            const [prepared] = await prepareReferences(engineID, [largeReference]);
            const metadata = await sharp(Buffer.from(prepared.url.split(',')[1], 'base64')).metadata();
            expect([metadata.width, metadata.height]).toEqual([expectedWidth, expectedWidth / 2]);
        }
    });

    it('透過 PNG が30MBを超える場合は、透過を保持したまま容量内へ縮小する', async () => {
        const noisyPath = path.join(referenceDirectory, 'large-transparent-reference.png');
        await sharp(randomBytes(3000 * 3000 * 4), { raw: { width: 3000, height: 3000, channels: 4 } }).png().toFile(noisyPath);
        const noisyReference: Reference = { refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, noisyPath), identity: await identify(noisyPath) };
        expect(noisyReference.identity.size).toBeGreaterThanOrEqual(30_000_000);
        const [prepared] = await prepareReferences('modelark', [noisyReference]);
        const bytes = Buffer.from(prepared.url.split(',')[1], 'base64');
        expect(bytes.length).toBeLessThan(30_000_000);
        expect((await sharp(bytes).metadata()).width).toBeLessThan(3000);
        expect((await sharp(bytes).stats()).isOpaque).toBe(false);
    });

    // ffprobe の実測値を操作層まで通し、尺の上限と参照動画の料金まで確認する
    it.each([[24, 2, 3, 4680], [24, 5, 5, 12480], [24, 10, 10, 26130], [24, 15, 15, 39780], [60, 5, 5, 32955], [60, 5, 3, 19305]])('%i fps・%i 秒の参照動画で %i 秒を出力すると参照トークンは %i', async (fps, inputDuration, outputDuration, expectedTokens) => {
        const filePath = path.join(referenceDirectory, `video-${fps}-${inputDuration}-${outputDuration}.mp4`);
        await ffmpeg('-f', 'lavfi', '-i', `color=size=640x360:rate=${fps}`, '-t', String(inputDuration), '-c:v', 'libx264', '-threads', '1', filePath);
        const identity = await identify(filePath);
        const cacheDirectory = path.join(dataDirectory, 'cache/durations');
        const info = await referenceMediaInfo(filePath, cacheDirectory);
        expect(info.duration).toBe(inputDuration);
        expect(info.frameRate).toBe(fps);
        // 2回目はキャッシュから読み、ffprobe を実行し直さない
        const cachePath = path.join(cacheDirectory, identity.fingerprint + '-media.json');
        const before = (await stat(cachePath)).mtimeMs;
        expect(await referenceMediaInfo(filePath, cacheDirectory)).toEqual(info);
        expect((await stat(cachePath)).mtimeMs).toBe(before);
        const composition = { engine: { ...falEngine, duration: outputDuration }, references: [{ refId: randomUUID(), kind: 'video', path: path.relative(projectsRoot, filePath), identity }], prompt: samplePrompt } as Composition;
        const estimate = await operations.estimateGeneration(project.id, session.id, composition);
        expect(falVideoReferenceTokens(Math.min(info.duration, outputDuration) * info.frameRate!, '480p')).toBe(expectedTokens);
        expect(estimate.cost.usd).toBe(Math.round((outputDuration * 0.05 + (expectedTokens - 4096) * 0.02 / 1000) * 1e8) / 1e8);
        expect(estimate.cost.note).toMatch(/公式の 16:9 の例から補間/);
    });

    it('動画と音声は別々にモデルごとの合計秒数まで許可し、超えた場合は画面とサーバーの両方で止める', async () => {
        const audioPath = path.join(referenceDirectory, 'audio-15.wav');
        await createTestAudio(audioPath, 15);
        const videoPath = path.join(referenceDirectory, 'video-24-15-15.mp4');
        const pair = [
            { refId: randomUUID(), kind: 'video', path: path.relative(projectsRoot, videoPath), identity: await identify(videoPath), durationSec: 15 },
            { refId: randomUUID(), kind: 'audio', path: path.relative(projectsRoot, audioPath), identity: await identify(audioPath), durationSec: 15 },
        ] as const;
        for (const [engineId, model, seconds] of [
            ['modelark', 'seedance-2.0', 15], ['modelark', 'seedance-2.5', 30], ['modelark', 'seedance-2.5-flash', 30],
            ['fal', 'minimax/h3-max/reference-to-video', 15],
        ] as const) {
            // 15秒の素材を2件ずつ添えて、動画と音声を同時に30秒まで使う
            const mixed = seconds === 30 ? [...pair, ...pair.map(item => ({ ...item, refId: randomUUID() }))] : pair;
            const settings = { ...engine, engineId, model } as EngineSettings;
            const composition = { engine: settings, references: [...mixed], prompt: samplePrompt } as Composition;
            const limits = capabilities(settings).referenceLimits;
            // 画面の参照の一覧と同じ形 (表示名とサムネイル付き) にして、画面側の検査に渡す
            const toItems = (items: readonly Reference[]) => items.map((reference) => ({ ...reference, name: path.basename(reference.path), thumbnailUrl: '' }));
            expect(getReferenceLimitProblems(toItems(mixed), limits)).toEqual([]);
            await operations.estimateGeneration(project.id, session.id, composition);
            for (const kind of ['video', 'audio'] as const) {
                const extra = { ...mixed.find((reference) => reference.kind === kind)!, refId: randomUUID() };
                expect(getReferenceLimitProblems(toItems([...mixed, extra]), limits)).toHaveLength(1);
                await expect(operations.estimateGeneration(project.id, session.id, { ...composition, references: [...mixed, extra] } as Composition)).rejects.toThrow(`それぞれ合計${seconds}秒`);
            }
        }
    });

    it('ModelArk の Seedance 2.5 系は音声だけを参照に使え、2.0 は画像か動画を求める', async () => {
        const filePath = path.join(referenceDirectory, 'audio-only.wav');
        await createTestAudio(filePath, 3);
        const reference: Reference = { refId: randomUUID(), kind: 'audio', path: path.relative(projectsRoot, filePath), identity: await identify(filePath) };
        const adapter = operations.adapters.find((item) => item.id === 'modelark')!;
        for (const model of ['seedance-2.5', 'seedance-2.5-flash']) {
            const composition: Composition = { engine: { ...engine, model }, references: [reference], prompt: samplePrompt };
            const estimate = await operations.estimateGeneration(project.id, session.id, composition);
            const prepared = await prepareReferences('modelark', estimate.composition.references);
            await adapter.submit({ engine: estimate.composition.engine, sentPrompt: estimate.sentPrompt } as Take, prepared, undefined, signal);
            expect(received.at(-1)?.body.content[1]).toMatchObject({ type: 'audio_url', role: 'reference_audio', audio_url: { url: expect.stringMatching(/^data:audio\/wav;base64,/) } });
        }
        await expect(operations.estimateGeneration(project.id, session.id, { engine: { ...engine, model: 'seedance-2.0' }, references: [reference], prompt: samplePrompt })).rejects.toThrow(/画像か動画/);
    });
});
