import { imageCapabilities, imageModelSpecs } from '~/.server/engines/providers/shared';

import type { ImageModelID } from '~/.server/engines/providers/shared';
import type { ModelDefinition, PriceBreakdown, PricingInput } from '~/.server/engines/providers/types';

/** Gemini の画像モデル。100万トークンあたりの単価を持つ */
export interface GoogleImageModel extends ModelDefinition {
    /** 100万トークンあたりの USD 単価 (画像の出力・入力・思考とテキストの出力) */
    readonly rates: { imageOutput: number; input: number; thinking: number };
}

// 解像度ごとの出力画像1枚の価格と、トークンの単価
// https://ai.google.dev/gemini-api/docs/pricing
const imagePrices: Record<string, number> = { '1K': 0.0336, '2K': 0.0504, '4K': 0.113, '8K': 0.3402 };

/**
 * Gemini の画像モデルの定義を作る
 * @param id 画像のモデル
 * @param rates 100万トークンあたりの単価
 * @param estimatedThinkingTokens 見積もりに足す思考のトークン数 (思考を課金しないモデルは0)
 * @returns モデル定義
 */
function geminiImage(id: ImageModelID, rates: GoogleImageModel['rates'], estimatedThinkingTokens: number): GoogleImageModel {
    return {
        id, label: imageModelSpecs[id].label, fileLabel: imageModelSpecs[id].label.replaceAll(' ', ''), rates,
        capabilities: imageCapabilities(id),
        /**
         * 出力画像の価格に、本文と参照画像の入力トークンと思考のトークンを足す
         * @param input 出力設定とプロンプトの文字数
         * @returns 価格の内訳
         */
        price({ engine, imageCount, promptCharacters }: PricingInput): PriceBreakdown {
            const count = engine.imageCount ?? 1;
            // 入力は本文を3文字1トークン、参照画像を1枚1,120トークンとして概算する
            const inputTokens = Math.ceil(promptCharacters / 3) + imageCount * 1120;
            const usd = ((imagePrices[engine.resolution] ?? 0) + inputTokens * rates.input / 1_000_000 + estimatedThinkingTokens * rates.thinking / 1_000_000) * count;
            return { usd, notes: [estimatedThinkingTokens > 0 ? '入力トークンは本文の文字数と参照画像から、思考のトークンは約1,000トークンとして概算しています。完了後に使用量から更新します。' : '入力トークンは本文の文字数と参照画像から概算しています。完了後に使用量から更新します。'] };
        },
    };
}

export const googleModels: GoogleImageModel[] = [
    // 思考も $7.50/1M で課金されるため、2.1 で実測した約1,000トークンを両モデルに足す
    geminiImage('gemini-nano-banana-3', { imageOutput: 30, input: 1.5, thinking: 7.5 }, 1000),
    geminiImage('gemini-nano-banana-2.1', { imageOutput: 30, input: 1.5, thinking: 7.5 }, 1000),
    geminiImage('gemini-3.1-flash-lite-image', { imageOutput: 30, input: 0.25, thinking: 1.5 }, 0),
];
