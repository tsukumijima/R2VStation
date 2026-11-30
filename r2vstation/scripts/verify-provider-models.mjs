import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';

// エラーのクラスも同じモジュールの実体を使い、instanceof の判定を本番の読み込み方に揃える
const loader = register({ namespace: 'provider-models' });
const { providers, resolveModel } = await loader.import('../app/.server/engines/providers/index.ts', import.meta.url);
const { engineCapabilities, capabilities, isImageEngine } = await loader.import('../app/.server/engines/capabilities.ts', import.meta.url);
const { estimateCost } = await loader.import('../app/.server/engines/pricing.ts', import.meta.url);
const { SubmissionUnknownError, TransientPollError } = await loader.import('../app/.server/engines/adapter.ts', import.meta.url);
const { FalAdapter, falRequestMaxBytes } = await loader.import('../app/.server/engines/providers/fal/adapter.ts', import.meta.url);
const { falModels } = await loader.import('../app/.server/engines/providers/fal/models.ts', import.meta.url);
const { WaveSpeedAdapter } = await loader.import('../app/.server/engines/providers/wavespeed/adapter.ts', import.meta.url);
const { ReferenceDelivery } = await loader.import('../app/.server/engines/references.ts', import.meta.url);
const { Operations } = await loader.import('../app/.server/operations.ts', import.meta.url);
const { GenerationRunner } = await loader.import('../app/.server/generation.ts', import.meta.url);
const { FileSync } = await loader.import('../app/.server/sync.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const { engineSchema } = await loader.import('../app/.server/schema.ts', import.meta.url);
const { identify } = await loader.import('../app/.server/fs.ts', import.meta.url);

const execute = promisify(execFile);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-provider-models-'));
const results = [];
const fx = { rate: 150, date: dayjs().format('YYYY-MM-DD'), source: 'api' };
const signal = new AbortController().signal;

/** 成功した検証を記録する。
 * @param check 確認した内容
 * @param details 観測した結果
 */
function record(check, details) {
    results.push({ check, ...details });
    console.log(JSON.stringify(results.at(-1)));
}

/** 出力設定と参照の集計から見積もる。
 * @param engine 出力設定
 * @param input 参照の集計 (省略時は0)
 * @returns 見積もり
 */
function quote(engine, input = {}) {
    return estimateCost({ engine, referenceVideoSeconds: 0, imageCount: 0, referenceTokens: 0, promptCharacters: 0, ...input }, fx);
}

/** USD の値を浮動小数の誤差の範囲で比べる。
 * @param actual 実際の値
 * @param expected 期待値
 * @param label 失敗時の説明
 */
function assertUsd(actual, expected, label) {
    assert.ok(Math.abs(actual - expected) < 1e-8, `${label}: ${actual} !== ${expected}`);
}

// ***** 1. 宣言的な定義 *****

// すべての提供元とモデルが同じインターフェイスを実装し、能力表は登録内容だけから作られる
const providerIDs = providers.map((provider) => provider.id);
assert.equal(new Set(providerIDs).size, providerIDs.length);
assert.deepEqual(providerIDs.sort(), ['fal', 'google', 'higgsfield', 'modelark', 'openai', 'runway-credits', 'runway-unlimited', 'wavespeed']);
const capabilityKeys = ['kind', 'resolutions', 'ratios', 'durations', 'imageCounts', 'qualities', 'supportsAudio', 'isAudioAlwaysOn', 'supportsDraft', 'promptMaxChars', 'referenceLimits', 'requiresPrompt', 'isPromptOptional', 'requiresReference', 'allowsAudioOnlyReferences'];
let modelCount = 0;
for (const provider of providers) {
    assert.equal(typeof provider.label, 'string'); assert.equal(typeof provider.isBillable, 'boolean');
    assert.equal(new Set(provider.models.map((model) => model.id)).size, provider.models.length);
    for (const model of provider.models) {
        modelCount++;
        assert.equal(typeof model.id, 'string'); assert.equal(typeof model.label, 'string'); assert.match(model.fileLabel, /^[A-Za-z0-9.]+$/);
        assert.equal(typeof model.price, 'function');
        assert.deepEqual(Object.keys(model.capabilities).sort(), [...capabilityKeys].sort());
        // 選択肢の先頭の組み合わせで価格計算が数値を返す
        const engine = { engineId: provider.id, model: model.id, resolution: model.capabilities.resolutions[0], ratio: model.capabilities.ratios.at(-1), duration: model.capabilities.durations.min, generateAudio: model.capabilities.isAudioAlwaysOn, draft: false, ...(model.capabilities.kind === 'image' ? { imageCount: 1, quality: model.capabilities.qualities.length ? 'medium' : undefined } : {}) };
        const cost = quote(engine, { promptCharacters: 30 });
        assert.ok(Number.isFinite(cost.usd) && cost.usd >= 0); assert.equal(cost.estimatedJpy, Math.ceil(cost.usd * fx.rate));
        assert.deepEqual(capabilities(engine), engineCapabilities.find((item) => item.engineId === provider.id && item.model === model.id));
        assert.equal(isImageEngine(engine), model.capabilities.kind === 'image');
    }
}
assert.equal(engineCapabilities.length, modelCount);
record('registry-interface', { providers: providers.length, models: modelCount });

// 提供を終えた T2V・I2V は能力表に出ず、過去のテイクは読めるが新しく見積もれない
const retired = ['minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video', 'sand/magi-2/image-to-video', 'sand/magi-2/text-to-video'];
for (const model of retired) {
    assert.equal(engineCapabilities.some((item) => item.model === model), false);
    const engineId = model.startsWith('sand/') ? 'higgsfield' : 'fal';
    const legacy = engineSchema.parse({ engineId, model, resolution: '768p', ratio: '16:9', duration: 5 });
    assert.equal(legacy.model, model);
    assert.throws(() => resolveModel(legacy), /提供を終えました/);
}
// 画面の選択肢・設定画面・自律生成ポリシーと同じ提供元の順に並ぶ
assert.deepEqual(providers.map((provider) => provider.id), ['runway-unlimited', 'runway-credits', 'modelark', 'fal', 'wavespeed', 'higgsfield', 'openai', 'google']);
assert.deepEqual(engineCapabilities.filter((item) => item.engineId === 'fal').map((item) => [item.model, item.modelLabel]), [
    ['minimax/h3/reference-to-video', 'H3'], ['minimax/h3-max/reference-to-video', 'H3 Max'], ['minimax/h3-max-turbo/reference-to-video', 'H3 Max Turbo'],
]);
assert.deepEqual(engineCapabilities.filter((item) => item.engineId === 'higgsfield').map((item) => item.model), ['sand/magi-2/reference-to-video']);
assert.deepEqual(engineCapabilities.filter((item) => item.engineId === 'wavespeed').map((item) => [item.model, item.modelLabel]), [['sand-ai/magi-2/reference-to-video', 'MAGI-2']]);
record('retired-models', { retired: retired.length, absentFromCapabilities: true, legacyTakesParse: true, newEstimatesRejected: true });

// 公式仕様の能力 (fal Turbo の OpenAPI と WaveSpeedAI の MAGI-2)
const turbo = capabilities({ engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video' });
assert.deepEqual(turbo.resolutions, ['480p', '768p', '1080p']);
assert.deepEqual(turbo.ratios, ['Auto', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
assert.deepEqual(turbo.durations, { min: 1, max: 15 });
assert.equal(turbo.isAudioAlwaysOn, true); assert.equal(turbo.promptMaxChars, 50000); assert.equal(turbo.requiresPrompt, true); assert.equal(turbo.isPromptOptional, false);
assert.deepEqual(turbo.referenceLimits, { image: 9, video: 3, audio: 3, total: 12, videoTotalSec: 15, audioTotalSec: 15 });
const magi = capabilities({ engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video' });
assert.deepEqual(magi.resolutions, ['1080p']);
assert.deepEqual(magi.ratios, ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9']);
assert.deepEqual(magi.durations, { min: 4, max: 30 });
assert.equal(magi.supportsAudio, true); assert.equal(magi.isAudioAlwaysOn, false); assert.equal(magi.promptMaxChars, 15000);
assert.equal(magi.requiresPrompt, true); assert.equal(magi.isPromptOptional, false); assert.equal(magi.requiresReference, false); assert.equal(magi.allowsAudioOnlyReferences, true);
assert.deepEqual(magi.referenceLimits, { image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 });
const higgsfield = capabilities({ engineId: 'higgsfield', model: 'sand/magi-2/reference-to-video' });
assert.equal(higgsfield.requiresPrompt, false); assert.equal(higgsfield.isPromptOptional, true); assert.equal(higgsfield.requiresReference, true);
// 空のプロンプトをサーバーで止めるのは API が必須とする fal と WaveSpeedAI だけで、Seedance と画像は画面で止める
assert.deepEqual([...new Set(engineCapabilities.filter((item) => item.requiresPrompt).map((item) => item.engineId))], ['fal', 'wavespeed']);
assert.deepEqual(engineCapabilities.filter((item) => item.isPromptOptional).map((item) => item.model), ['sand/magi-2/reference-to-video']);
record('declared-capabilities', { falTurbo: true, waveSpeedMagi2: true, higgsfieldMagi2: true });

// ***** 2. 価格計算 *****

// 期待値は公式の料金表から手で計算した値で、実装の式とは独立させる
const video = { generateAudio: true, draft: false, ratio: '16:9' };
const prices = [
    // fal H3 R2V: 768p は $0.06/秒、6枚目以降の参照画像は $0.08/枚、参照動画は $0.26/秒
    ['fal H3 R2V', { ...video, engineId: 'fal', model: 'minimax/h3/reference-to-video', resolution: '768p', duration: 10 }, { imageCount: 7, referenceVideoSeconds: 3 }, 10 * 0.06 + 2 * 0.08 + 3 * 0.26],
    ['fal H3 R2V 4K', { ...video, engineId: 'fal', model: 'minimax/h3/reference-to-video', resolution: '4K', duration: 5 }, {}, 5 * 0.16],
    // fal H3 Max R2V: 1080p は $0.16/秒、参照トークンは4,096まで無料で超過分は $0.02/1,000
    ['fal H3 Max R2V', { ...video, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '1080p', duration: 5 }, { referenceTokens: 10000 }, 0.8 + (10000 - 4096) * 0.02 / 1000],
    ['fal H3 Max R2V free tokens', { ...video, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', resolution: '480p', duration: 4 }, { referenceTokens: 4096 }, 4 * 0.05],
    // fal H3 Max Turbo R2V: 出力単価は H3 Max と同じで、超過分の参照トークンは $0.016/1,000
    ['fal H3 Max Turbo R2V', { ...video, engineId: 'fal', model: 'minimax/h3-max-turbo/reference-to-video', resolution: '1080p', duration: 5 }, { referenceTokens: 10000 }, 0.8 + (10000 - 4096) * 0.016 / 1000],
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
    // Runway クレジット: 1クレジット $0.01
    ['Runway credits Seedance 2.5', { ...video, engineId: 'runway-credits', model: 'seedance-2.5', resolution: '720p', duration: 10 }, { referenceVideoSeconds: 5 }, (10 * 30 + 5 * 15) * 0.01],
    ['Runway credits H3', { ...video, engineId: 'runway-credits', model: 'h3', resolution: '2K', duration: 10, generateAudio: false }, { imageCount: 2, referenceVideoSeconds: 5 }, (10 * 15 + 2 * 2 + 5 * 13) * 0.01],
    ['Runway credits GPT Image 4K', { engineId: 'runway-credits', model: 'gpt-image-2.6-flare', resolution: '4K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 4, quality: 'medium' }, {}, 4 * 11 * 0.01],
    ['Runway Unlimited', { ...video, engineId: 'runway-unlimited', model: 'seedance-2.5', resolution: '720p', duration: 15 }, { imageCount: 9, referenceVideoSeconds: 15 }, 0],
    // OpenAI: 1024×1024 の Medium は $0.053、本文は3文字1トークンで $5/1M
    ['OpenAI GPT Image 2.6 Flare', { engineId: 'openai', model: 'gpt-image-2.6-flare', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 1, quality: 'medium' }, { promptCharacters: 300 }, 0.053 + 100 * 5 / 1e6],
    // Google: 1K は $0.0336、入力 $1.5/1M (参照画像1枚1,120トークン)、思考1,000トークン $7.5/1M
    ['Google Nano Banana 2.1', { engineId: 'google', model: 'gemini-nano-banana-2.1', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 2 }, { promptCharacters: 300, imageCount: 1 }, (0.0336 + (100 + 1120) * 1.5 / 1e6 + 1000 * 7.5 / 1e6) * 2],
    ['Google Nano Banana 2 Lite', { engineId: 'google', model: 'gemini-3.1-flash-lite-image', resolution: '1K', ratio: '1:1', duration: 0, generateAudio: false, draft: false, imageCount: 1 }, { promptCharacters: 300 }, 0.0336 + 100 * 0.25 / 1e6],
];
for (const [label, engine, input, expected] of prices) {
    const cost = quote(engine, input);
    assertUsd(cost.usd, expected, label);
    assert.equal(cost.estimatedJpy, Math.ceil(Math.round(expected * 1e8) / 1e8 * fx.rate), label);
    results.push({ check: 'price', label, expectedUsd: expected, actualUsd: cost.usd, estimatedJpy: cost.estimatedJpy });
}
assert.match(quote(prices[4][1], prices[4][2]).note, /\$0\.016/);
assert.match(quote(prices[2][1], prices[2][2]).note, /\$0\.02 /);
assert.match(quote(prices[7][1]).note, /\$0\.08\/秒/);
assert.equal(quote(prices[13][1], prices[13][2]).credits, 375);
console.log(JSON.stringify({ check: 'prices', count: prices.length }));

// ***** 3. モデルごとの参照の検証と参照トークン *****

const probeDirectory = path.join(directory, 'probes');
await mkdir(probeDirectory, { recursive: true });
const wide = path.join(probeDirectory, 'wide.png');
const square = path.join(probeDirectory, 'square.png');
const extreme = path.join(probeDirectory, 'extreme.png');
await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#356ca1' } }).png().toFile(wide);
await sharp({ create: { width: 1000, height: 1000, channels: 3, background: '#356ca1' } }).png().toFile(square);
await sharp({ create: { width: 3000, height: 1000, channels: 3, background: '#356ca1' } }).png().toFile(extreme);
const turboModel = falModels.find((model) => model.id === 'minimax/h3-max-turbo/reference-to-video');
const turboEngine = { ...video, engineId: 'fal', model: turboModel.id, resolution: '480p', duration: 5 };
const probes = [{ kind: 'image', filePath: wide }, { kind: 'image', filePath: square }, { kind: 'video', filePath: wide, duration: 5, frameRate: 24 }, { kind: 'audio', filePath: wide, duration: 3 }];
// 16:9 の画像は1,824、1:1 は1,024、24fps 5秒の動画は120フレームで480pなら12,480、音声は1秒80トークン
const { referenceTokens } = await turboModel.inspectReferences(probes, turboEngine);
assert.equal(referenceTokens, 1824 + 1024 + 12480 + 3 * 80);
await assert.rejects(turboModel.inspectReferences([{ kind: 'image', filePath: extreme }], turboEngine), /縦横比 2:5〜5:2/);
const turboCost = quote(turboEngine, { referenceTokens, referenceVideoSeconds: 5 });
assertUsd(turboCost.usd, 5 * 0.05 + (referenceTokens - 4096) * 0.016 / 1000, 'turbo reference tokens');
assert.match(turboCost.note, /16:9 の例から補間/);
record('fal-reference-inspection', { model: turboModel.id, referenceTokens, usd: turboCost.usd, extremeAspectRejected: true });

// fal の本文はモデルごとにプロンプトの書き換え設定を変え、解像度は大文字で送る
const bodies = Object.fromEntries(falModels.map((model) => [model.id, model.buildRequest({ ...turboEngine, model: model.id, resolution: model.capabilities.resolutions[0], ratio: 'Auto' }, 'Sample', [{ kind: 'image', url: 'data:image/png;base64,AA' }])]));
assert.equal(bodies['minimax/h3-max-turbo/reference-to-video'].prompt_expansion_mode, 'balanced');
assert.equal(bodies['minimax/h3-max/reference-to-video'].prompt_expansion_mode, 'disabled');
assert.equal(bodies['minimax/h3/reference-to-video'].prompt_expansion_mode, 'disabled');
assert.equal(bodies['minimax/h3-max-turbo/reference-to-video'].resolution, '480P');
assert.equal(bodies['minimax/h3-max-turbo/reference-to-video'].aspect_ratio, 'adaptive');
assert.deepEqual(bodies['minimax/h3-max-turbo/reference-to-video'].reference_image_urls, ['data:image/png;base64,AA']);
record('fal-request-bodies', { turboExpansion: 'balanced', maxExpansion: 'disabled', resolutionUppercase: true });

// ***** 4. WaveSpeedAI のアダプタ (ローカルのモック) *****

const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
await mkdir(projectsRoot, { recursive: true });
await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: fx.date, checkedOn: fx.date, fetchedOn: fx.date }));
const sampleVideo = path.join(directory, 'sample-output.mp4');
await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', sampleVideo], { windowsHide: true });
const mockState = { uploads: [], submissions: [], predictions: new Map(), polls: new Map(), downloads: 0, authorizations: [] };
const validKeys = ['prompt', 'aspect_ratio', 'duration', 'generate_audio', 'images', 'videos', 'audios'];
// WaveSpeedAI の公式の応答の形 ({ code, message, data }) で返す
const mock = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    /** JSON の応答を返す。
     * @param status HTTP ステータス
     * @param data 本文
     */
    const reply = (status, data) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)); };
    if (request.method === 'GET' && url.pathname.startsWith('/outputs/')) {
        const status = Number(url.pathname.split('/').pop()) || 200;
        if (status !== 200) { response.writeHead(status); response.end(); return; }
        mockState.downloads++;
        response.writeHead(200, { 'Content-Type': 'video/mp4' }); response.end(await readFile(sampleVideo)); return;
    }
    mockState.authorizations.push(request.headers.authorization);
    if (request.headers.authorization !== `Bearer ${mockState.expectedKey}`) { reply(401, { code: 401, message: 'Unauthorized' }); return; }
    if (request.method === 'POST' && url.pathname === '/api/v3/media/upload/binary') {
        const text = body.toString('latin1');
        // file パートの見出し (ファイル名と MIME タイプ) だけを読む
        const header = /name="file"; filename="([^"]+)"\r\nContent-Type: ([^\r\n]+)\r\n\r\n/i.exec(text);
        const filename = header?.[1];
        const contentType = header?.[2];
        if (!/multipart\/form-data/.test(request.headers['content-type'] ?? '') || !/name="file"/.test(text) || !filename) { reply(400, { code: 400, message: 'file field required' }); return; }
        const id = randomUUID();
        mockState.uploads.push({ id, filename, contentType, bytes: body.length });
        reply(200, { code: 200, message: 'success', data: { type: 'file', download_url: `${mockState.base}/files/${id}/${filename}`, filename, size: body.length } }); return;
    }
    if (request.method === 'POST' && url.pathname === '/api/v3/sand-ai/magi-2/reference-to-video') {
        const input = JSON.parse(body.toString());
        mockState.submissions.push(input);
        if (input.prompt.includes('[mock-submit-drop]')) { response.destroy(); return; }
        if (input.prompt.includes('[mock-submit-500]')) { reply(502, { code: 502, message: 'Bad gateway' }); return; }
        // 公式スキーマに合わない入力は 400 で拒否する
        if (Object.keys(input).some((key) => !validKeys.includes(key)) || typeof input.prompt !== 'string' || input.prompt.length > 15000 || !['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(input.aspect_ratio) ||
            !Number.isInteger(input.duration) || input.duration < 4 || input.duration > 30 || typeof input.generate_audio !== 'boolean' ||
            (input.images?.length ?? 0) > 10 || (input.videos?.length ?? 0) > 5 || (input.audios?.length ?? 0) > 5 || input.prompt.includes('[mock-submit-400]')) {
            reply(400, { code: 400, message: 'Invalid input' }); return;
        }
        const id = randomUUID();
        mockState.predictions.set(id, input);
        reply(200, { code: 200, message: 'success', data: { id, model: 'sand-ai/magi-2/reference-to-video', status: 'created', outputs: [], urls: { get: `${mockState.base}/api/v3/predictions/${id}/result` }, error: '' } }); return;
    }
    const match = /^\/api\/v3\/predictions\/([^/]+)\/result$/.exec(url.pathname);
    if (request.method === 'GET' && match) {
        const input = mockState.predictions.get(match[1]);
        if (!input) { reply(404, { code: 404, message: 'Not found' }); return; }
        const polls = (mockState.polls.get(match[1]) ?? 0) + 1;
        mockState.polls.set(match[1], polls);
        if (input.prompt.includes('[mock-poll-retry]') && polls <= 4) { reply([429, 503, 403, 404][polls - 1], { code: 0, message: 'Retry later' }); return; }
        // 再試行させた分は数えず、成功した確認の回数で状態を進める
        const answered = input.prompt.includes('[mock-poll-retry]') ? polls - 4 : polls;
        const status = answered === 1 ? 'created' : answered === 2 ? 'processing' : input.prompt.includes('[mock-fail]') ? 'failed' : 'completed';
        const output = input.prompt.includes('[mock-download-')
            ? `${mockState.base}/outputs/${/\[mock-download-(\d+)\]/.exec(input.prompt)[1]}`
            : `${mockState.base}/outputs/200`;
        reply(200, { code: 200, message: 'success', data: { id: match[1], status, outputs: status === 'completed' ? [output] : [], error: status === 'failed' ? 'Mock generation failed. Revise the prompt.' : '' } }); return;
    }
    reply(404, { code: 404, message: 'Not found' });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
mockState.base = `http://127.0.0.1:${mock.address().port}`;
mockState.expectedKey = 'mock-only';
const config = configSchema.parse({ projectsRoot, wavespeed: { apiKey: 'mock-only', baseUrl: `${mockState.base}/api/v3` } });
assert.equal(configSchema.parse({}).wavespeed.baseUrl, 'https://api.wavespeed.ai/api/v3');
const originalFetch = global.fetch;
// この検証の送信先はローカルのモックに限定し、課金のある外部 API を呼ばない
global.fetch = (input, init) => {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    assert.equal(target.origin, mockState.base);
    return originalFetch(input, init);
};
try {
    // 以前の版が保存した Runway のプロファイル設定が残っていても読み込める
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ wavespeed: { apiKey: 'mock-only', baseUrl: `${mockState.base}/api/v3` }, runway: { userDataDir: 'data/runway-profile' } }));
    const operations = new Operations(config, new FileSync(projectsRoot), dataDirectory, directory);
    const adapter = operations.adapters.find((item) => item.id === 'wavespeed');
    assert.ok(adapter instanceof WaveSpeedAdapter);
    assert.equal(operations.generationCapabilities('video').find((item) => item.engineId === 'wavespeed').isConnected, true);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'WaveSpeed');
    const referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
    const files = {
        image: path.join(referenceDirectory, 'image.png'),
        transparent: path.join(referenceDirectory, 'transparent.png'),
        video: path.join(referenceDirectory, 'video.mp4'),
        mkv: path.join(referenceDirectory, 'video.mkv'),
        audio: path.join(referenceDirectory, 'audio.wav'),
        ogg: path.join(referenceDirectory, 'audio.ogg'),
    };
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#356ca1' } }).png().toFile(files.image);
    await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 60, g: 120, b: 180, alpha: 0.5 } } }).png().toFile(files.transparent);
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '3', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-y', files.video], { windowsHide: true });
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '3', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-y', files.mkv], { windowsHide: true });
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-threads', '1', '-y', files.audio], { windowsHide: true });
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libvorbis', '-threads', '1', '-y', files.ogg], { windowsHide: true });
    const reference = async (kind, filePath) => ({ refId: randomUUID(), kind, path: path.relative(projectsRoot, filePath).split(path.sep).join('/'), identity: await identify(filePath) });
    const references = [await reference('image', files.image), await reference('image', files.transparent), await reference('video', files.video), await reference('video', files.mkv), await reference('audio', files.audio), await reference('audio', files.ogg)];

    // 参照は WaveSpeedAI のストレージへ multipart でアップロードし、非対応の形式だけ MP4 / WAV へ変換する
    const prepared = await adapter.prepareReferences(references, { delivery: new ReferenceDelivery('unused'), signal });
    assert.deepEqual(prepared.map((item) => item.kind), ['image', 'image', 'video', 'video', 'audio', 'audio']);
    assert.ok(prepared.every((item) => item.url.startsWith(`${mockState.base}/files/`)));
    assert.deepEqual(mockState.uploads.map((upload) => path.extname(upload.filename)), ['.jpg', '.png', '.mp4', '.mp4', '.wav', '.wav']);
    assert.deepEqual(mockState.uploads.map((upload) => upload.contentType), ['image/jpeg', 'image/png', 'video/mp4', 'video/mp4', 'audio/wav', 'audio/wav']);
    record('wavespeed-upload', { uploads: mockState.uploads.length, transcoded: ['mkv→mp4', 'ogg→wav'], tunnelUsed: false });

    // 100MB を超える参照はアップロードせずに止める
    const huge = path.join(referenceDirectory, 'huge.mp4');
    await writeFile(huge, ''); await truncate(huge, 101 * 1024 * 1024);
    const uploadCount = mockState.uploads.length;
    await assert.rejects(adapter.prepareReferences([await reference('video', huge)], { delivery: new ReferenceDelivery('unused'), signal }), /100MB以下/);
    assert.equal(mockState.uploads.length, uploadCount);
    record('wavespeed-upload-limit', { rejectedMegabytes: 101, uploaded: false });

    // 見積もりは操作層の能力の検証を通り、参照なしでもプロンプトがあれば見積もれる
    const prompt = (text) => ({ segments: [{ type: 'text', paragraphs: [[{ type: 'text', text }]] }] });
    const engine = { engineId: 'wavespeed', model: 'sand-ai/magi-2/reference-to-video', resolution: '1080p', ratio: '9:16', duration: 6, generateAudio: true, draft: false };
    const composition = { engine, references: references.slice(0, 5), prompt: prompt('A quiet landscape at dusk') };
    const estimate = await operations.estimateGeneration(project.id, session.id, composition);
    assertUsd(estimate.cost.usd, 6 * 0.08, 'wavespeed estimate');
    assert.equal(estimate.cost.estimatedJpy, Math.ceil(6 * 0.08 * 150));
    assert.equal(estimate.capabilities.engineLabel, 'WaveSpeedAI');
    const textOnly = await operations.estimateGeneration(project.id, session.id, { ...composition, references: [] });
    assertUsd(textOnly.cost.usd, 0.48, 'wavespeed text only');
    await assert.rejects(operations.estimateGeneration(project.id, session.id, { ...composition, prompt: { segments: [] } }), /プロンプトを入力/);
    await assert.rejects(operations.estimateGeneration(project.id, session.id, { ...composition, engine: { ...engine, resolution: '720p' } }), /解像度/);
    await assert.rejects(operations.estimateGeneration(project.id, session.id, { ...composition, engine: { ...engine, duration: 31 } }), /尺/);
    record('wavespeed-estimate', { usd: estimate.cost.usd, estimatedJpy: estimate.cost.estimatedJpy, textOnlyAllowed: true, emptyPromptRejected: true });

    // 承認した生成を常駐処理と同じ経路で投入し、ポーリング・ダウンロード・取り込みまで完了させる
    const runner = new GenerationRunner(operations, dataDirectory);
    try {
        const take = await operations.generate(project.id, session.id, { composition, approvedEstimateJpy: estimate.cost.estimatedJpy });
        const entry = (await operations.listGenerationTakes()).find((item) => item.take.id === take.id);
        await runner.run(entry, adapter);
        const saved = (await operations.readSession(project.id, session.id)).session.takes.find((item) => item.id === take.id);
        assert.equal(saved.status, 'completed', JSON.stringify(saved.job));
        assert.match(saved.file.name, /^Take01_MAGI2\.mp4$/);
        const submitted = mockState.submissions.at(-1);
        assert.deepEqual(Object.keys(submitted).sort(), ['aspect_ratio', 'audios', 'duration', 'generate_audio', 'images', 'prompt', 'videos']);
        assert.equal(submitted.aspect_ratio, '9:16'); assert.equal(submitted.duration, 6); assert.equal(submitted.generate_audio, true);
        assert.deepEqual([submitted.images.length, submitted.videos.length, submitted.audios.length], [2, 2, 1]);
        assert.equal(submitted.prompt, 'A quiet landscape at dusk');
        assert.ok(mockState.downloads >= 1);
        record('wavespeed-end-to-end', { take: saved.file.name, status: saved.status, submittedKeys: Object.keys(submitted).length, polls: [...mockState.polls.values()].at(-1) });
    } finally { await runner.close(); }

    // 状態の対応: created → queued、processing → running、completed → succeeded、failed → failed
    const transportTake = { engine, sentPrompt: 'Sample' };
    const mapped = await adapter.submit(transportTake, [], undefined, signal);
    assert.equal((await adapter.poll(mapped.engineJobId, signal)).status, 'queued');
    assert.equal((await adapter.poll(mapped.engineJobId, signal)).status, 'running');
    const succeeded = await adapter.poll(mapped.engineJobId, signal);
    assert.equal(succeeded.status, 'succeeded'); assert.equal(succeeded.videoUrl, `${mockState.base}/outputs/200`);
    const failing = await adapter.submit({ ...transportTake, sentPrompt: '[mock-fail]' }, [], undefined, signal);
    await adapter.poll(failing.engineJobId, signal); await adapter.poll(failing.engineJobId, signal);
    const failed = await adapter.poll(failing.engineJobId, signal);
    assert.equal(failed.status, 'failed'); assert.match(failed.error, /Revise the prompt/);
    record('wavespeed-status-mapping', { created: 'queued', processing: 'running', completed: 'succeeded', failed: 'failed' });

    // エラーの分類: 投入の通信断・5xx は受付不明、4xx は拒否、ポーリングとダウンロードの 429・5xx・403・404・通信断は再試行
    await assert.rejects(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-drop]' }, [], undefined, signal), SubmissionUnknownError);
    await assert.rejects(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-500]' }, [], undefined, signal), SubmissionUnknownError);
    await assert.rejects(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-400]' }, [], undefined, signal), (error) => !(error instanceof SubmissionUnknownError) && /拒否しました \(400\)/.test(error.message));
    const retrying = await adapter.submit({ ...transportTake, sentPrompt: '[mock-poll-retry]' }, [], undefined, signal);
    for (let attempt = 0; attempt < 4; attempt++) await assert.rejects(adapter.poll(retrying.engineJobId, signal), TransientPollError);
    assert.equal((await adapter.poll(retrying.engineJobId, signal)).status, 'queued');
    for (const status of [404, 403, 429, 503]) await assert.rejects(adapter.download(`${mockState.base}/outputs/${status}`, path.join(directory, `download-${status}.mp4`), signal), TransientPollError);
    const closed = await new Promise((resolve) => { const probe = createServer(); probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
    const offline = new WaveSpeedAdapter({ config: configSchema.parse({ projectsRoot, wavespeed: { apiKey: 'mock-only', baseUrl: `http://127.0.0.1:${closed}/api/v3` } }), dataDirectory });
    global.fetch = originalFetch;
    await assert.rejects(offline.poll('missing', signal), TransientPollError);
    await assert.rejects(offline.submit(transportTake, [], undefined, signal), SubmissionUnknownError);
    await assert.rejects(offline.download(`http://127.0.0.1:${closed}/video.mp4`, path.join(directory, 'offline.mp4'), signal), TransientPollError);
    await assert.rejects(new WaveSpeedAdapter({ config: configSchema.parse({ projectsRoot }), dataDirectory }).submit(transportTake, [], undefined, signal), /API キーが設定されていません/);
    record('wavespeed-error-classes', { submitDropUnknown: true, submit5xxUnknown: true, submit4xxRejected: true, pollTransient: [429, 503, 403, 404, 'offline'], downloadTransient: [404, 403, 429, 503, 'offline'] });

    // 設定画面の部分パッチで API キーを変えると、再起動せずに次の要求へ反映される
    global.fetch = (input, init) => {
        const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        assert.equal(target.origin, mockState.base);
        return originalFetch(input, init);
    };
    const settings = await operations.updateSettings({ wavespeed: { apiKey: 'rotated-key' } });
    assert.equal(settings.config.wavespeed.apiKey, 'rotated-key');
    assert.equal(settings.config.wavespeed.baseUrl, `${mockState.base}/api/v3`);
    assert.equal(JSON.parse(await readFile(path.join(dataDirectory, 'config.json'), 'utf8')).wavespeed.apiKey, 'rotated-key');
    // 廃止したプロファイルの設定は、次の保存で config.json から落ちる
    assert.equal('runway' in JSON.parse(await readFile(path.join(dataDirectory, 'config.json'), 'utf8')), false);
    mockState.expectedKey = 'rotated-key';
    await adapter.submit(transportTake, [], undefined, signal);
    assert.equal(mockState.authorizations.at(-1), 'Bearer rotated-key');
    record('wavespeed-settings', { savedToConfig: true, appliedWithoutRestart: true, legacyRunwayProfileDropped: true });

    // fal の参照は Base64 に展開する前にサイズの上限で止める (16MB の音声・201MB の動画・送信合計64MB超)
    const fal = operations.adapters.find((item) => item.id === 'fal');
    assert.ok(fal instanceof FalAdapter);
    for (const [kind, megabytes] of [['audio', 16], ['video', 201], ['video', 49]]) {
        const name = `${kind}-${megabytes}.${kind === 'audio' ? 'wav' : 'mp4'}`;
        const source = path.join(referenceDirectory, name);
        await writeFile(source, ''); await truncate(source, megabytes * 1024 * 1024);
        await assert.rejects(fal.prepareReferences([await reference(kind, source)], { delivery: new ReferenceDelivery('unused'), signal }), /参照のファイルが大きすぎます/);
    }
    await assert.rejects(fal.submit({ engine: { ...turboEngine }, sentPrompt: 'A'.repeat(falRequestMaxBytes) }, [], undefined, signal), /参照のファイルが大きすぎます/);
    const falPrepared = await fal.prepareReferences([references[0], references[2]], { delivery: new ReferenceDelivery('unused'), signal });
    assert.ok(falPrepared[0].url.startsWith('data:image/jpeg;base64,')); assert.ok(falPrepared[1].url.startsWith('data:video/mp4;base64,'));
    record('fal-request-size', { oversizedAudioRejected: true, oversizedVideoRejected: true, encodedTotalRejected: true, jsonTotalRejected: true, dataUriPrepared: true });
} finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => mock.close(resolve));
}
await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
console.log(`All provider model checks passed: ${results.length}`);
console.log(`Evidence: ${path.join(directory, 'results.json')}`);
