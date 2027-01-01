import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { resolveModel } from '~/.server/engines/providers';
import { readJSON, serialize, writeJSON } from '~/.server/fs';

import type { EngineSettings, PricingInput } from '~/.server/engines/providers/types';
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

/** モデル固有の割引がある場合は、提供元の割引と重ねずにその期間だけ適用する。
 * @param input 出力設定と参照動画の合計秒数
 * @param regularUSD 割引前の金額
 * @param at 見積もり時刻または投入時刻
 * @param definition 提供元とモデルの定義
 * @returns 適用後の金額と割引の注記
 */
export function applySpecialPrice(input: Pick<PricingInput, 'engine' | 'referenceVideoSeconds'>, regularUSD: number, at: Date, definition = resolveModel(input.engine)): { usd: number; note?: string } {
    const { engine: { resolution, duration }, referenceVideoSeconds } = input;
    const time = dayjs(at);
    // 同じ期間の特別価格は、対象の解像度に適用できる最初の1件だけを使う
    for (const prices of [definition.model.specialPrices, definition.provider.specialPrices]) {
        for (const price of prices ?? []) {
            if (price.startsAt !== undefined && time.isBefore(price.startsAt)) continue;
            if (price.endsAt !== undefined && !time.isBefore(price.endsAt)) continue;

            const { note } = price;
            if (price.kind === 'multiplier') return { usd: regularUSD * price.multiplier, note };

            // 秒単価表は動画専用。参照動画の単価表を省略した場合は出力と同じ単価で計算する
            if (duration <= 0) continue;
            const rate = price.kind === 'perSecond' ? price.rates[resolution] : price.outputRates[resolution];
            if (rate === undefined) continue;
            if (price.kind === 'perSecond' || referenceVideoSeconds === 0) return { usd: duration * rate, note };
            const inputRate = (price.inputVideoRates ?? price.outputRates)[resolution];
            if (inputRate !== undefined) return { usd: duration * rate + referenceVideoSeconds * inputRate, note };
        }
    }
    return { usd: regularUSD };
}

/** 提供元が返したトークン数を投入時の料金で換算する。
 * @param engine 出力設定
 * @param tokens 実績のトークン数
 * @param referenceVideoSeconds 参照動画の合計秒数
 * @param at 投入時刻
 * @returns 割引適用後の実績額と注記。換算できない場合は undefined
 */
export function priceFromUsage(engine: EngineSettings, tokens: number, referenceVideoSeconds: number, at = new Date()) {
    const definition = resolveModel(engine);
    const regularUSD = definition.model.priceFromUsage?.(engine, tokens, referenceVideoSeconds);
    // トークン単価がないモデルでは見積もりを維持する
    if (regularUSD !== undefined) return applySpecialPrice({ engine, referenceVideoSeconds }, regularUSD, at, definition);
}

/** モデルの価格計算で USD を求め、相場で円に換算した見積もりにする。
 * @param input 出力設定と参照の集計
 * @param fx 円換算に使う相場
 * @param at 見積もり時刻
 * @returns テイクへ保存する見積もり
 */
export function estimateCost(input: PricingInput, fx: ExchangeRate, at = new Date()): NonNullable<Take['cost']> {
    const definition = resolveModel(input.engine);
    const breakdown = definition.model.price(input);
    const price = applySpecialPrice(input, breakdown.usd, at, definition);
    const notes = [...breakdown.notes];
    // 割引の対象期間だけ見積もりに適用条件を添える
    if (price.note) notes.push(price.note);
    // 小数の計算誤差だけで円換算が1円切り上がることを防ぐ
    const usd = Math.round(price.usd * 100_000_000) / 100_000_000;
    if (fx.source === 'cache') notes.push(`保存済みの相場で換算しています (相場の日付: ${fx.date}${fx.fetchedOn ? `、取得日: ${fx.fetchedOn}` : ''})。`);
    if (fx.source === 'default') notes.push('相場を取得できないため設定の既定値で換算しています。');
    return {
        estimatedJpy: Math.ceil(usd * fx.rate), usd, tokens: breakdown.tokens,
        fxRate: fx.rate, fxDate: fx.date, fxFetchedOn: fx.fetchedOn, fxSource: fx.source, note: notes.join(' '), referenceVideoSeconds: input.referenceVideoSeconds,
    };
}
