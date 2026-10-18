import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { readJSON, serialize, writeJSON } from '~/.server/fs';

import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Take } from '~/.server/schema';

const exchangeSchema = z.object({ rate: z.number().positive(), date: z.string(), checkedOn: z.string(), fetchedOn: z.string().optional() });
const exchangeResponseSchema = z.object({ date: z.string(), rates: z.object({ JPY: z.number().positive() }) });
export type ExchangeRate = { rate: number; date: string; fetchedOn?: string; source: 'api' | 'cache' | 'default' };
const dimensions: Record<string, Record<string, [number, number]>> = {
    '480p': { '16:9': [854, 480], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [480, 854], '21:9': [992, 432] },
    '720p': { '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630] },
    '1080p': { '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440], '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946] },
};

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
    return hasVideo ? (is1080 ? 4.7 : 4.3) : (is1080 ? 7.7 : 7);
}

/** 公開された料金式で見積もる。動画入力の最低課金量は不明のため注記する。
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
    if (engine.engineId === 'modelark') {
        const resolution = engine.draft ? '480p' : engine.resolution;
        let [width, height] = dimensions[resolution][engine.ratio];
        // 480p の縦長・横長だけは、2.0 と 2.5 で公式の出力寸法が違う
        if (resolution === '480p' && engine.model === 'seedance-2.0') {
            if (engine.ratio === '16:9') [width, height] = [864, 496];
            if (engine.ratio === '9:16') [width, height] = [496, 864];
        }
        tokens = Math.ceil((engine.duration + videoSeconds) * width * height * 24 / 1024);
        usd = tokens / 1_000_000 * modelarkTokenPrice(engine, videoSeconds > 0);
        if (videoSeconds > 0) notes.push('参照動画の最低課金量は未公表のため、実績額が見積もりを上回る場合があります。');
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
            notes.push('参照料金は合計4,096トークンまで無料、超過分は1,000トークンあたり $0.02です。画像は公式の縦横比の表から切り上げ、動画は16:9・24fpsの公式例から尺を切り上げた概算です。参照の縦横比・フレーム数で料金は変わります。');
        }
        notes.push('H3 系は常に音声付きで生成します。');
        notes.push('実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。');
        // 小数の計算誤差だけで円換算が1円切り上がることを防ぐ
        usd = Math.round(usd * 100_000_000) / 100_000_000;
    } else if (engine.engineId === 'runway-credits') {
        const resolution = engine.draft ? '480p' : engine.resolution;
        if (engine.model === 'seedance-2.5') {
            const output = { '480p': 20, '720p': 30, '1080p': 68 }[resolution]!;
            credits = engine.duration * output + videoSeconds * output / 2;
        } else if (engine.model === 'seedance-2.0') {
            credits = engine.duration * (resolution === '4K' ? 150 : resolution === '1080p' ? 40 : 36);
            if (videoSeconds > 0) notes.push('Seedance 2.0 の参照動画の追加料金は未公表です。');
        } else credits = engine.duration * (resolution === '2K' ? 15 : 10) + imageCount * 2 + videoSeconds * 13;
        usd = credits * 0.01;
        notes.push('追加購入単価での換算です。');
    }
    if (fx.source === 'cache') notes.push(`保存済みの相場で換算しています (相場の日付: ${fx.date}${fx.fetchedOn ? `、取得日: ${fx.fetchedOn}` : ''})。`);
    if (fx.source === 'default') notes.push('相場を取得できないため設定の既定値で換算しています。');
    return { estimatedJpy: Math.ceil(usd * fx.rate), usd, credits, tokens, fxRate: fx.rate, fxDate: fx.date, fxFetchedOn: fx.fetchedOn, fxSource: fx.source, note: notes.join(' '), referenceVideoSeconds: videoSeconds };
}
