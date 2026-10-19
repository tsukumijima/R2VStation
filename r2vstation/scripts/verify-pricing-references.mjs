import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'pricing-references' });
const { estimateCost, falVideoReferenceTokens } = await loader.import('../app/.server/engines/pricing.ts', import.meta.url);
const { prepareReferences, ReferenceDelivery, referenceMediaInfo } = await loader.import('../app/.server/engines/references.ts', import.meta.url);
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { TransientPollError } = await loader.import('../app/.server/engines/adapter.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { identify } = await loader.import('../app/.server/fs.ts', import.meta.url);
const { engineSchema } = await loader.import('../app/.server/schema.ts', import.meta.url);
const { capabilities } = await loader.import('../app/.server/engines/capabilities.ts', import.meta.url);
const { getReferenceLimitProblems } = await loader.import('../app/utils/PromptDoc.ts', import.meta.url);
const execute = promisify(execFile);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-pricing-references-'));
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const fx = { rate: 150, date: dayjs().format('YYYY-MM-DD'), source: 'cache' };
const engine = { engineId: 'modelark', model: 'seedance-2.5', resolution: '480p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };
const results = [];
assert.equal(engineSchema.parse(engine).referenceImageSize, 'max');
assert.equal(engineSchema.safeParse({ ...engine, referenceImageSize: 999 }).success, false);
assert.equal(capabilities(engine).supportsReferenceImageSize, true);
assert.equal(capabilities({ engineId: 'fal', model: 'minimax/h3-max/reference-to-video' }).supportsReferenceImageSize, true);
for (const engineId of ['runway-unlimited', 'runway-credits', 'openai', 'google']) {
    const model = engineId === 'google' ? 'gemini-nano-banana-2.1' : 'gpt-image-2.5-flare';
    assert.equal(capabilities({ engineId, model }).supportsReferenceImageSize, false);
}
results.push({ check: 'image-size-schema-capabilities', defaultSize: 'max', invalidSizeRejected: true, enabledProviders: ['modelark', 'fal'] });

// 出典: ModelArk の最低トークン数の表。期待値は公式表から転記し、実装の式とは独立させる
const minimums = [
    ['seedance-2.0', '1080p', '16:9', 5, 437400],
    ['seedance-2.0', '1080p', '16:9', 15, 1215000],
    ['seedance-2.0', '480p', '16:9', 4, 70308],
    ['seedance-2.0', '480p', '4:3', 4, 69090],
    ['seedance-2.5', '480p', '16:9', 4, 67253],
    ['seedance-2.5', '480p', '16:9', 5, 86468],
    ['seedance-2.5', '480p', '16:9', 6, 96075],
];
for (const [model, resolution, ratio, duration, expected] of minimums) {
    const cost = estimateCost({ ...engine, model, resolution, ratio, duration }, 2, 0, fx);
    assert.equal(cost.tokens, expected);
    assert.equal(cost.referenceVideoSeconds, 2);
    assert.match(cost.note, /公式の最低トークン数/);
    results.push({ check: 'modelark-minimum', model, resolution, ratio, duration, expected, actual: cost.tokens });
}
assert.equal(estimateCost(engine, 10, 0, fx).tokens, 144113);
assert.doesNotMatch(estimateCost(engine, 10, 0, fx).note, /最低トークン数/);
assert.equal(estimateCost(engine, 0, 0, fx).tokens, 48038);
assert.equal(estimateCost({ ...engine, draft: true, resolution: '1080p' }, 2, 0, fx).tokens, 86468);
results.push({ check: 'modelark-long-none-draft', expected: [144113, 48038, 86468], actual: [estimateCost(engine, 10, 0, fx).tokens, estimateCost(engine, 0, 0, fx).tokens, estimateCost({ ...engine, draft: true, resolution: '1080p' }, 2, 0, fx).tokens] });

// 出典: fal H3 Max Pricing の16:9・24fpsの4点。低フレーム数と360フレーム超の延長も確認する
for (const [frames, low, high] of [[48, 4680, 12096], [120, 12480, 32256], [240, 26130, 67536], [360, 39780, 102816], [24, 2340, 6048], [300, 32955, 85176], [480, 53430, 138096]]) {
    const actual = ['480p', '768p', '1080p'].map((resolution) => falVideoReferenceTokens(frames, resolution));
    assert.deepEqual(actual, [low, high, high]);
    results.push({ check: 'fal-frames', frames, expected: [low, high, high], actual });
}

await mkdir(projectsRoot);
await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: fx.date, checkedOn: fx.date, fetchedOn: fx.date }));
const received = [];
// アダプターから実際に送られた JSON だけを受け取り、課金 API の代わりに受付応答を返す
const mock = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ id: 'mock-task', request_id: 'mock-task' }));
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const mockURL = `http://127.0.0.1:${mock.address().port}`;
const config = configSchema.parse({ projectsRoot, modelark: { apiKey: 'mock-only', baseUrl: mockURL }, fal: { apiKey: 'mock-only', baseUrl: mockURL } });
const operations = new Operations(config, new FileSync(projectsRoot), dataDirectory);
const originalFetch = global.fetch;
// この検証の送信先はモックに限定する
global.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.equal(url.origin, mockURL);
    return originalFetch(input, init);
};
try {
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Pricing');
    assert.equal((await operations.readSession(project.id, session.id)).session.draft.engine.referenceImageSize, 'max');
    const referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
    const signal = new AbortController().signal;
    // 本生成は下書きに記録された元入力の尺を使い、最低量の補正は本生成の出力寸法で計算する
    const draftID = randomUUID();
    const draftComposition = { engine: { ...engine, draft: true }, references: [], prompt: { segments: [] } };
    await operations.changeSession(project.id, session.id, (record) => {
        record.versions.push({ version: 1, createdAt: new Date().toISOString(), composition: draftComposition });
        record.takes.push({ id: draftID, number: 1, version: 1, origin: 'generated', status: 'completed', engine: draftComposition.engine,
            job: { engineJobId: 'mock-draft', submittedAt: new Date().toISOString() }, cost: estimateCost(draftComposition.engine, 2, 0, fx),
            ratings: { video: null, audio: null }, memo: '', createdAt: new Date().toISOString() });
    });
    const finalQuote = await operations.estimateGeneration(project.id, session.id, undefined, draftID);
    assert.equal(finalQuote.cost.referenceVideoSeconds, 2);
    assert.equal(finalQuote.cost.tokens, 437400);
    results.push({ check: 'modelark-draft-final', originalVideoSeconds: 2, expected: 437400, actual: finalQuote.cost.tokens });
    // アルファチャンネルがあるだけの不透明画像も JPEG へ変換し、実際の透過部分で形式を選ぶ
    const images = [
        ['opaque-large', 2904, 1452, 1, 'image/jpeg', 2904, 1452],
        ['transparent-large', 2904, 1452, 0.5, 'image/png', 2904, 1452],
        ['opaque-limit', 2048, 1024, 1, 'image/jpeg', 2048, 1024],
        ['transparent-small', 1024, 512, 0.5, 'image/png', 1024, 512],
    ];
    const references = [];
    for (const [name, width, height, alpha] of images) {
        const filePath = path.join(referenceDirectory, name + '.png');
        await sharp({ create: { width, height, channels: 4, background: { r: 60, g: 120, b: 180, alpha } } }).png().toFile(filePath);
        references.push({ refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, filePath), identity: await identify(filePath) });
    }
    for (const engineID of ['modelark', 'fal']) {
        const prepared = await prepareReferences(config, dataDirectory, references, new ReferenceDelivery('unused'), signal, engineID);
        const adapter = operations.adapters.find((adapter) => adapter.id === engineID);
        const settings = engineID === 'modelark' ? engine : { ...engine, engineId: 'fal', model: 'minimax/h3-max/reference-to-video' };
        await adapter.submit({ engine: settings, sentPrompt: 'Sample landscape' }, prepared, undefined, signal);
        const body = received.at(-1).body;
        const urls = engineID === 'modelark' ? body.content.filter((entry) => entry.type === 'image_url').map((entry) => entry.image_url.url) : body.reference_image_urls;
        assert.equal(urls.length, images.length);
        for (const [index, url] of urls.entries()) {
            const [name, , , alpha, contentType, width, height] = images[index];
            assert.ok(url.startsWith(`data:${contentType};base64,`));
            const bytes = Buffer.from(url.split(',')[1], 'base64');
            const metadata = await sharp(bytes).metadata();
            assert.equal(metadata.width, width); assert.equal(metadata.height, height);
            assert.equal((await sharp(bytes).stats()).isOpaque, alpha === 1);
            // 縮小不要の透過 PNG はデコード後の画素もそのまま保たれる
            if (name === 'transparent-small') assert.deepEqual(await sharp(bytes).raw().toBuffer(), await sharp(path.join(referenceDirectory, name + '.png')).raw().toBuffer());
            results.push({ check: 'mock-image-received', engineID, name, expected: [contentType, width, height], actual: [contentType, metadata.width, metadata.height], hasTransparency: alpha < 1 });
        }
    }
    const cacheFiles = await readdir(path.join(dataDirectory, 'cache/modelark'));
    assert.equal(cacheFiles.length, images.length * 2);
    assert.deepEqual(received[0].body.content.slice(1).map((entry) => entry.image_url.url), received[1].body.reference_image_urls);
    // 固定値は長辺の上限として使い、小さい元画像と透過部分を保持する
    for (const engineID of ['modelark', 'fal']) {
        for (const size of [2048, 1440, 1024]) {
            const prepared = await prepareReferences(config, dataDirectory, references, new ReferenceDelivery('unused'), signal, engineID, size);
            for (const [index, reference] of prepared.entries()) {
                const bytes = Buffer.from(reference.url.split(',')[1], 'base64');
                const metadata = await sharp(bytes).metadata();
                const expectedWidth = Math.min(images[index][1], size);
                assert.deepEqual([metadata.width, metadata.height], [expectedWidth, expectedWidth / 2]);
                assert.equal((await sharp(bytes).stats()).isOpaque, images[index][3] === 1);
            }
            results.push({ check: 'fixed-image-size', engineID, size, images: prepared.length });
        }
    }
    assert.equal((await readdir(path.join(dataDirectory, 'cache/modelark'))).length, images.length * 2 * 4);
    // 保存したテイクの設定が、通常の投入処理からモックの受信画像まで引き継がれることを確かめる
    const runner = new GenerationRunner(operations, dataDirectory);
    try {
        for (const engineID of ['modelark', 'fal']) {
            const settings = { ...engine, engineId: engineID, model: engineID === 'modelark' ? 'seedance-2.5' : 'minimax/h3-max/reference-to-video', referenceImageSize: 1440 };
            const composition = { engine: settings, references: [references[0]], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample landscape' }]] }] } };
            const quote = await operations.estimateGeneration(project.id, session.id, composition);
            const maximumQuote = await operations.estimateGeneration(project.id, session.id, { ...composition, engine: { ...settings, referenceImageSize: 'max' } });
            assert.equal(quote.cost.usd, maximumQuote.cost.usd);
            const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: quote.cost.estimatedJpy });
            const adapter = operations.adapters.find((item) => item.id === engineID);
            await runner.run({ projectID: project.id, sessionID: session.id, take }, {
                id: engineID, submit: adapter.submit.bind(adapter), poll: async () => { throw new TransientPollError('Mock polling paused'); },
            });
            const body = received.at(-1).body;
            const url = engineID === 'modelark' ? body.content.find((item) => item.type === 'image_url').image_url.url : body.reference_image_urls[0];
            const metadata = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata();
            assert.deepEqual([metadata.width, metadata.height], [1440, 720]);
            const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id);
            assert.equal(saved.engine.referenceImageSize, 1440);
            assert.equal(saved.status, 'generating');
            results.push({ check: 'runner-image-size', engineID, savedSize: saved.engine.referenceImageSize, received: [metadata.width, metadata.height] });
        }
    } finally { await runner.close(); }
    // 元画像が6000pxを超える場合だけ、ModelArk の入力上限へ縮小する
    const largePath = path.join(referenceDirectory, 'large-reference.png');
    await sharp({ create: { width: 6400, height: 3200, channels: 3, background: '#356ca1' } }).png().toFile(largePath);
    const largeReference = { refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, largePath), identity: await identify(largePath) };
    for (const [engineID, expectedWidth] of [['modelark', 6000], ['fal', 6400]]) {
        const [prepared] = await prepareReferences(config, dataDirectory, [largeReference], new ReferenceDelivery('unused'), signal, engineID);
        const metadata = await sharp(Buffer.from(prepared.url.split(',')[1], 'base64')).metadata();
        assert.deepEqual([metadata.width, metadata.height], [expectedWidth, expectedWidth / 2]);
        results.push({ check: 'maximum-image-size', engineID, expectedWidth, actualWidth: metadata.width });
    }
    // 透過 PNG が30MBを超える場合は、透過を保持したまま容量内へ縮小する
    const noisyPath = path.join(referenceDirectory, 'large-transparent-reference.png');
    await sharp(randomBytes(3000 * 3000 * 4), { raw: { width: 3000, height: 3000, channels: 4 } }).png().toFile(noisyPath);
    const noisyReference = { refId: randomUUID(), kind: 'image', path: path.relative(projectsRoot, noisyPath), identity: await identify(noisyPath) };
    assert.ok(noisyReference.identity.size >= 30_000_000);
    const [noisyPrepared] = await prepareReferences(config, dataDirectory, [noisyReference], new ReferenceDelivery('unused'), signal);
    const noisyBytes = Buffer.from(noisyPrepared.url.split(',')[1], 'base64');
    const noisyMetadata = await sharp(noisyBytes).metadata();
    assert.ok(noisyBytes.length < 30_000_000);
    assert.ok(noisyMetadata.width < 3000);
    assert.equal((await sharp(noisyBytes).stats()).isOpaque, false);
    results.push({ check: 'maximum-image-bytes', originalBytes: noisyReference.identity.size, actualBytes: noisyBytes.length, width: noisyMetadata.width, alphaPreserved: true });
    // ffprobe の実測値を操作層まで通し、尺の上限と参照動画の料金まで確認する
    for (const [fps, inputDuration, outputDuration, expectedTokens] of [[24, 2, 3, 4680], [24, 5, 5, 12480], [24, 10, 10, 26130], [24, 15, 15, 39780], [60, 5, 5, 32955], [60, 5, 3, 19305]]) {
        const filePath = path.join(referenceDirectory, `video-${fps}-${inputDuration}-${outputDuration}.mp4`);
        await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `color=size=640x360:rate=${fps}`, '-t', String(inputDuration), '-c:v', 'libx264', '-threads', '1', filePath], { windowsHide: true });
        const identity = await identify(filePath);
        const cacheDirectory = path.join(dataDirectory, 'cache/durations');
        const info = await referenceMediaInfo(filePath, cacheDirectory);
        assert.equal(info.duration, inputDuration); assert.equal(info.frameRate, fps);
        const cachePath = path.join(cacheDirectory, identity.fingerprint + '-media.json');
        const before = (await stat(cachePath)).mtimeMs;
        assert.deepEqual(await referenceMediaInfo(filePath, cacheDirectory), info);
        assert.equal((await stat(cachePath)).mtimeMs, before);
        const composition = { engine: { ...engine, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', duration: outputDuration }, references: [{ refId: randomUUID(), kind: 'video', path: path.relative(projectsRoot, filePath), identity }], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample landscape' }]] }] } };
        const quote = await operations.estimateGeneration(project.id, session.id, composition);
        const expectedUsd = Math.round((outputDuration * 0.05 + (expectedTokens - 4096) * 0.02 / 1000) * 1e8) / 1e8;
        assert.equal(quote.cost.usd, expectedUsd);
        assert.match(quote.cost.note, /公式の 16:9 の例から補間/);
        results.push({ check: 'fal-probed-quote', fps, inputDuration, outputDuration, expectedTokens, actualTokens: falVideoReferenceTokens(Math.min(info.duration, outputDuration) * info.frameRate, '480p'), expectedUsd, actualUsd: quote.cost.usd });
    }
    // 動画と音声は別々に15秒まで許可し、それぞれが超えた場合は画面とサーバーの両方で止める
    const audioPath = path.join(referenceDirectory, 'audio-15.wav');
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=duration=15', '-threads', '1', audioPath], { windowsHide: true });
    const videoPath = path.join(referenceDirectory, 'video-24-15-15.mp4');
    const mixed = [
        { refId: randomUUID(), kind: 'video', path: path.relative(projectsRoot, videoPath), identity: await identify(videoPath), durationSec: 15 },
        { refId: randomUUID(), kind: 'audio', path: path.relative(projectsRoot, audioPath), identity: await identify(audioPath), durationSec: 15 },
    ];
    for (const [engineId, model] of [['modelark', 'seedance-2.0'], ['modelark', 'seedance-2.5'], ['fal', 'minimax/h3-max/reference-to-video']]) {
        const settings = { ...engine, engineId, model };
        const composition = { engine: settings, references: mixed, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample landscape' }]] }] } };
        const limits = capabilities(settings).referenceLimits;
        assert.deepEqual(getReferenceLimitProblems(mixed, limits), []);
        await operations.estimateGeneration(project.id, session.id, composition);
        for (const kind of ['video', 'audio']) {
            const extra = { ...mixed.find((reference) => reference.kind === kind), refId: randomUUID() };
            assert.equal(getReferenceLimitProblems([...mixed, extra], limits).length, 1);
            await assert.rejects(operations.estimateGeneration(project.id, session.id, { ...composition, references: [...mixed, extra] }), /それぞれ合計15秒/);
        }
        results.push({ check: 'separate-duration-limits', engineId, model, acceptedSeconds: [15, 15], rejectedSeconds: [[30, 15], [15, 30]] });
    }
} finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => mock.close(resolve));
}
await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
for (const result of results) console.log(JSON.stringify(result));
console.log(`Evidence: ${path.join(directory, 'results.json')}`);
