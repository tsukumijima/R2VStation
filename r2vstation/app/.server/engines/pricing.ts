import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { isImageEngine } from '~/.server/engines/capabilities';
import { readJSON, serialize, writeJSON } from '~/.server/fs';

import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Take } from '~/.server/schema';

const exchangeSchema = z.object({ rate: z.number().positive(), date: z.string(), checkedOn: z.string(), fetchedOn: z.string().optional() });
const exchangeResponseSchema = z.object({ date: z.string(), rates: z.object({ JPY: z.number().positive() }) });
export type ExchangeRate = { rate: number; date: string; fetchedOn?: string; source: 'api' | 'cache' | 'default' };

/** 縦横比を保ち、Images API の画素数・長辺・16の倍数の制約内で寸法を決める。
 * @param engine 解像度と縦横比
 * @returns 幅と高さ
 */
export function imageDimensions(engine: Pick<EngineSettings, 'resolution' | 'ratio'>): [number, number] {
    const [a, b] = engine.ratio.split(':').map(Number);
    if (!a || !b || a / b < 1 / 3 || a / b > 3) throw new Error('OpenAI の縦横比は 1:3〜3:1 にしてください。');
    let x = a; let y = b;
    while (y) { const rest = x % y; x = y; y = rest; }
    const width = a / x * 16; const height = b / x * 16;
    const pixels = engine.resolution === '1K' ? 1048576 : engine.resolution === '2K' ? 4194304 : 8294400;
    const scale = Math.floor(Math.min(Math.sqrt(pixels / (width * height)), 3840 / Math.max(width, height)));
    if (width * height * scale * scale < 655360) throw new Error('選択した縦横比と解像度から有効な画像サイズを作れません。');
    return [width * scale, height * scale];
}
const dimensions: Record<string, Record<string, [number, number]>> = {
    '480p': { '16:9': [854, 480], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [480, 854], '21:9': [992, 432] },
    '720p': { '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630] },
    '1080p': { '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440], '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946] },
};
// fal H3 Max R2V の16:9の公式例。列はフレーム数、480p、768p/1080p の参照トークン数
// https://fal.ai/models/minimax/h3-max/reference-to-video#pricing
const falVideoReferenceTable = [[0, 0, 0], [48, 4680, 12096], [120, 12480, 32256], [240, 26130, 67536], [360, 39780, 102816]];

/** 1日1回だけ公開 API を確認し、失敗時は直近の相場か既定値を返す。
 * @param dataDirectory 設定とキャッシュの保存先
 * @param defaultRate 設定の既定レート
 * @returns 相場の日付と取得元を含む換算レート
 */
export async function readExchangeRate(dataDirectory: string, defaultRate: number): Promise<ExchangeRate> {
    const filePath = path.join(dataDirectory, 'cache/usd-jpy.json');
    return serialize(filePath, async () => {
        const today = dayjs().format('YYYY-MM-DD');
        let cache;
        try { cache = await readJSON(filePath, exchangeSchema); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        // 休日も問い合わせ日は保持し、同じ日に何度も公開 API を呼ばない
        if (cache?.checkedOn === today) return { rate: cache.date ? cache.rate : defaultRate, date: cache.date, fetchedOn: cache.fetchedOn, source: cache.date ? 'cache' : 'default' };
        try {
            const response = await fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=JPY', { signal: AbortSignal.timeout(5000) });
            if (!response.ok) throw new Error(`Exchange API returned ${response.status}`);
            const result = exchangeResponseSchema.parse(await response.json());
            await writeJSON(filePath, exchangeSchema, { rate: result.rates.JPY, date: result.date, checkedOn: today, fetchedOn: today });
            return { rate: result.rates.JPY, date: result.date, fetchedOn: today, source: 'api' };
        } catch (error) {
            console.error('Exchange rate unavailable; using fallback', error);
        }
        const fallback = cache ?? { rate: defaultRate, date: '', checkedOn: today };
        await writeJSON(filePath, exchangeSchema, { ...fallback, checkedOn: today });
        return { rate: fallback.date ? fallback.rate : defaultRate, date: fallback.date, fetchedOn: cache?.fetchedOn, source: fallback.date ? 'cache' : 'default' };
    });
}

/** ModelArk の100万トークンあたりの単価を返す。
 * @param engine 出力設定
 * @param hasVideo 元の入力に参照動画があるか
 * @returns USD 単価
 */
export function modelarkTokenPrice(engine: EngineSettings, hasVideo: boolean): number {
    const is1080 = !engine.draft && engine.resolution === '1080p';
    if (engine.model === 'seedance-2.5') return hasVideo ? (is1080 ? 7 : 6.4) : (is1080 ? 11.7 : 10.7);
    if (engine.model === 'seedance-2.5-flash') return hasVideo ? 4.3 : 7;
    return hasVideo ? (is1080 ? 4.7 : 4.3) : (is1080 ? 7.7 : 7);
}

/** fal H3 Max が公開する16:9の例を、参照動画のフレーム数で補間する。
 * @param frames 出力の尺までに数える参照動画のフレーム数
 * @param resolution 出力の解像度
 * @returns 参照動画の概算トークン数
 */
export function falVideoReferenceTokens(frames: number, resolution: string): number {
    // 計算式が公開されていないため、表の区間内は線形補間し、末尾は最後の区間の傾きで延長する
    const upperIndex = falVideoReferenceTable.findIndex(([limit]) => frames <= limit);
    const index = upperIndex < 0 ? falVideoReferenceTable.length - 1 : Math.max(1, upperIndex);
    const lower = falVideoReferenceTable[index - 1];
    const upper = falVideoReferenceTable[index];
    const column = resolution === '480p' ? 1 : 2;
    return lower[column] + (frames - lower[0]) / (upper[0] - lower[0]) * (upper[column] - lower[column]);
}

/** 公開された料金計算式と参照動画の最低トークン数で見積もる。
 * @param engine 出力設定
 * @param videoSeconds 参照動画の合計尺
 * @param imageCount 参照画像の枚数
 * @param fx 円換算に使う相場
 * @param referenceTokens fal H3 Max R2V の参照トークンの概算
 * @returns テイクへ保存する見積もり
 */
export function estimateCost(engine: EngineSettings, videoSeconds: number, imageCount: number, fx: ExchangeRate, referenceTokens = 0): NonNullable<Take['cost']> {
    let usd = 0;
    let credits: number | undefined;
    let tokens: number | undefined;
    const notes: string[] = [];
    if (isImageEngine(engine)) {
        const count = engine.imageCount ?? 1;
        if (engine.engineId === 'openai') {
            const [width, height] = imageDimensions(engine);
            const quality = engine.quality ?? 'medium';
            const base = width === height ? { low: 0.006, medium: 0.053, high: 0.211 } : { low: 0.005, medium: 0.041, high: 0.165 };
            usd = base[quality === 'xhigh' || quality === 'max' ? 'high' : quality] * width * height / (width === height ? 1048576 : 1572864) * count;
            usd += (referenceTokens * 5 + imageCount * 1000 * 8) / 1_000_000;
            notes.push('GPT Image 2 の公開価格を画素数で拡大縮小した概算です。入力は本文の文字数と参照画像から概算しています。');
            if (quality === 'xhigh' || quality === 'max') notes.push('Extra High・Max は High の価格を下限として見積もっています。');
            if (width * height > 2560 * 1440) notes.push('2560×1440 を超えるサイズは実験的です。');
        } else if (engine.engineId === 'google') {
            const isLite = engine.model === 'gemini-3.1-flash-lite-image';
            // 2.1 は画像のほかに思考のトークンも $7.50/1M で課金されるので、実際の生成で見た約1,000トークンを足しておく
            // https://ai.google.dev/gemini-api/docs/pricing
            const thinkingUsd = isLite ? 0 : 1000 * 7.5 / 1_000_000;
            usd = (({ '1K': 0.0336, '2K': 0.0504, '4K': 0.113 }[engine.resolution] ?? 0) + (referenceTokens + imageCount * 1120) * (isLite ? 0.25 : 1.5) / 1_000_000 + thinkingUsd) * count;
            notes.push(isLite ? '入力トークンは本文の文字数と参照画像から概算しています。完了後に使用量から更新します。' : '入力トークンは本文の文字数と参照画像から、思考のトークンは約1,000トークンとして概算しています。完了後に使用量から更新します。');
        } else if (engine.engineId === 'runway-credits') {
            const isGPT = engine.model.startsWith('gpt-');
            const unit = isGPT ? (engine.resolution === '4K' ? 11 : 5) : engine.model === 'gemini-3.1-flash-lite-image' ? 4 : ({ '1K': 4, '2K': 6, '4K': 12 }[engine.resolution] ?? 0);
            credits = unit * count; usd = credits * 0.01;
            notes.push('画面で確認した 1:1・GPT Medium の単価による概算です。品質と縦横比で変わる場合があります。完了後も見積もり額を予算に計上します。');
        }
    } else if (engine.engineId === 'modelark') {
        const resolution = engine.draft ? '480p' : engine.resolution;
        let [width, height] = dimensions[resolution][engine.ratio];
        // 480p の縦長・横長だけは、2.0 と 2.5 で公式の出力寸法が違う
        if (resolution === '480p' && engine.model === 'seedance-2.0') {
            if (engine.ratio === '16:9') [width, height] = [864, 496];
            if (engine.ratio === '9:16') [width, height] = [496, 864];
        }
        // 参照動画がある場合は、出力尺の3分の2を切り上げた秒数を課金上の最低秒数として扱う
        // https://docs.byteplus.com/en/docs/modelark/model-pricing
        const billableVideoSeconds = videoSeconds > 0 ? Math.max(videoSeconds, Math.ceil(engine.duration * 2 / 3)) : 0;
        tokens = Math.ceil((engine.duration + billableVideoSeconds) * width * height * 24 / 1024);
        usd = tokens / 1_000_000 * modelarkTokenPrice(engine, videoSeconds > 0);
        if (billableVideoSeconds > videoSeconds) notes.push('参照動画が短いため、公式の最低トークン数 (出力の尺の3分の2を参照動画の尺とみなす) で見積もっています。');
        if (engine.draft) notes.push('下書きは 480p で生成し、本生成は別途課金されます。');
    } else if (engine.engineId === 'fal') {
        // 料金は各モデルの公開ページに従い、R2V と T2V の単価を分ける
        // https://fal.ai/models/minimax/h3/reference-to-video
        // https://fal.ai/models/minimax/h3-max/reference-to-video
        // https://fal.ai/models/minimax/h3-max/text-to-video
        // https://fal.ai/models/minimax/h3-max-turbo/text-to-video
        const isBaseH3 = engine.model === 'minimax/h3/reference-to-video';
        const isReference = engine.model === 'minimax/h3-max/reference-to-video';
        const isTurbo = engine.model.startsWith('minimax/h3-max-turbo/');
        const outputRate = isBaseH3 ? { '480p': 0.05, '768p': 0.06, '2K': 0.13, '4K': 0.16 }[engine.resolution]! :
            { '480p': 0.05, '768p': 0.08, '1080p': 0.16 }[engine.resolution]! * (isTurbo ? 0.5 : 1);
        // T2V と Turbo の35%割引は、公式に案内された2026年10月31日の終了後に外す
        const hasPromotion = !isBaseH3 && !isReference && dayjs().format('YYYY-MM-DD') <= '2026-10-31';
        usd = engine.duration * outputRate * (hasPromotion ? 0.65 : 1);
        if (hasPromotion) notes.push('2026年10月31日までの35%割引料金です。11月1日以降は通常料金になります。');
        if (isBaseH3) {
            // 参照動画は公式解説の入力単価を使う。現行モデルページには入力動画の単価がない
            // https://fal.ai/learn/tools/minimax-h3-explained
            usd += Math.max(0, imageCount - 5) * 0.08 + videoSeconds * 0.26;
            if (videoSeconds > 0) notes.push('参照動画は公式解説の $0.26/秒で概算しています。現行モデルページに入力動画の単価がないため、実績額と異なる場合があります。');
        }
        if (isReference) {
            usd += Math.max(0, referenceTokens - 4096) * 0.02 / 1000;
            notes.push('参照料金は合計4,096トークンまで無料、超過分は1,000トークンあたり $0.02 です。画像は公式の縦横比の表から切り上げています。');
            if (videoSeconds > 0) notes.push('参照動画は公式の 16:9 の例から補間した概算で、縦横比で実際の値は変わります。');
        }
        notes.push('H3 系は常に音声付きで生成します。');
        notes.push('実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。');
        // 小数の計算誤差だけで円換算が1円切り上がることを防ぐ
        usd = Math.round(usd * 100_000_000) / 100_000_000;
    } else if (engine.engineId === 'higgsfield') {
        // MAGI-2 は 1080p 固定で、音声生成と参照メディアを含め $0.08/秒
        // https://dash.higgsfield.ai/models/sand/magi-2/reference-to-video/llms.txt
        usd = Math.round(engine.duration * 0.08 * 100_000_000) / 100_000_000;
        notes.push('MAGI-2 は 1080p 固定で、音声生成と参照メディアを含め $0.08/秒です。');
        notes.push('実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。');
    } else if (engine.engineId === 'runway-credits') {
        const resolution = engine.draft ? '480p' : engine.resolution;
        if (engine.model === 'seedance-2.5') {
            const output = { '480p': 20, '720p': 30, '1080p': 68 }[resolution]!;
            credits = engine.duration * output + videoSeconds * output / 2;
        } else if (engine.model === 'seedance-2.5-flash') {
            const output = { '480p': 13, '720p': 20 }[resolution]!;
            credits = engine.duration * output + videoSeconds * output / 2;
        } else if (engine.model === 'seedance-2.0') {
            // 480p と 720p は Runway の画面で確認した秒単価を使う
            const output = { '480p': 14, '720p': 30, '1080p': 40, '4K': 150 }[resolution]!;
            credits = engine.duration * output;
            if (videoSeconds > 0) notes.push('Seedance 2.0 の参照動画の追加料金は未公表です。');
        } else credits = engine.duration * (resolution === '2K' ? 15 : 10) + imageCount * 2 + videoSeconds * 13;
        usd = credits * 0.01;
        notes.push('追加購入単価での換算です。');
    }
    if (fx.source === 'cache') notes.push(`保存済みの相場で換算しています (相場の日付: ${fx.date}${fx.fetchedOn ? `、取得日: ${fx.fetchedOn}` : ''})。`);
    if (fx.source === 'default') notes.push('相場を取得できないため設定の既定値で換算しています。');
    return { estimatedJpy: Math.ceil(usd * fx.rate), usd, credits, tokens, fxRate: fx.rate, fxDate: fx.date, fxFetchedOn: fx.fetchedOn, fxSource: fx.source, note: notes.join(' '), referenceVideoSeconds: videoSeconds };
}
