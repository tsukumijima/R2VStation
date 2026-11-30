import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { resolveModel } from '~/.server/engines/providers';
import { readJSON, serialize, writeJSON } from '~/.server/fs';

import type { PricingInput } from '~/.server/engines/providers/types';
import type { Take } from '~/.server/schema';

const exchangeSchema = z.object({ rate: z.number().positive(), date: z.string(), checkedOn: z.string(), fetchedOn: z.string().optional() });
const exchangeResponseSchema = z.object({ date: z.string(), rates: z.object({ JPY: z.number().positive() }) });
export type ExchangeRate = { rate: number; date: string; fetchedOn?: string; source: 'api' | 'cache' | 'default' };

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

/** モデルの価格計算で USD を求め、相場で円に換算した見積もりにする。
 * @param input 出力設定と参照の集計
 * @param fx 円換算に使う相場
 * @returns テイクへ保存する見積もり
 */
export function estimateCost(input: PricingInput, fx: ExchangeRate): NonNullable<Take['cost']> {
    const { model } = resolveModel(input.engine);
    const breakdown = model.price(input);
    const notes = [...breakdown.notes];
    // 小数の計算誤差だけで円換算が1円切り上がることを防ぐ
    const usd = Math.round(breakdown.usd * 100_000_000) / 100_000_000;
    if (fx.source === 'cache') notes.push(`保存済みの相場で換算しています (相場の日付: ${fx.date}${fx.fetchedOn ? `、取得日: ${fx.fetchedOn}` : ''})。`);
    if (fx.source === 'default') notes.push('相場を取得できないため設定の既定値で換算しています。');
    return {
        estimatedJpy: Math.ceil(usd * fx.rate), usd, credits: breakdown.credits, tokens: breakdown.tokens,
        fxRate: fx.rate, fxDate: fx.date, fxFetchedOn: fx.fetchedOn, fxSource: fx.source, note: notes.join(' '), referenceVideoSeconds: input.referenceVideoSeconds,
    };
}
