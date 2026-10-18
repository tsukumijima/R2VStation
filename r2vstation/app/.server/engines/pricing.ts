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
 * @returns テイクへ保存する見積もり
 */
export function estimateCost(engine: EngineSettings, videoSeconds: number, imageCount: number, fx: ExchangeRate): NonNullable<Take['cost']> {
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
    if (fx.source === 'cache') notes.push(`保存済みの相場 (${fx.date}) で換算しています。`);
    if (fx.source === 'default') notes.push('相場を取得できないため設定の既定値で換算しています。');
    return { estimatedJpy: Math.ceil(usd * fx.rate), usd, credits, tokens, fxRate: fx.rate, fxDate: fx.date, fxFetchedOn: fx.fetchedOn, fxSource: fx.source, note: notes.join(' '), referenceVideoSeconds: videoSeconds };
}
