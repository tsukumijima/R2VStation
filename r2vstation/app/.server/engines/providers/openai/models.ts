import { imageCapabilities, imageModelSpecs } from '~/.server/engines/providers/shared';

import type { ImageModelID } from '~/.server/engines/providers/shared';
import type { EngineSettings, ModelDefinition, PriceBreakdown, PricingInput } from '~/.server/engines/providers/types';

// 公式の Image output cost calculator が使う GPT Image 2.6 の品質別の係数
// https://developers.openai.com/api/docs/guides/image-generation#image-output-cost-calculator
const outputTokenParameters = {
    low: { longEdge: 16, multiplier: 4.2 },
    medium: { longEdge: 24, multiplier: 3.3 },
    high: { longEdge: 48, multiplier: 1 },
    xhigh: { longEdge: 64, multiplier: 1 },
    max: { longEdge: 96, multiplier: 1 },
};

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

/**
 * 公式の計算式で GPT Image 2.6 の出力トークン数を見積もる。
 * @param input 出力設定とプロンプトの文字数
 * @returns 価格の内訳
 */
function price({ engine, imageCount, promptCharacters }: PricingInput): PriceBreakdown {
    const count = engine.imageCount ?? 1;
    const [width, height] = imageDimensions(engine);
    const { longEdge, multiplier } = outputTokenParameters[engine.quality ?? 'medium'];
    const aspectRatio = Math.max(width, height) / Math.min(width, height);
    const shortEdge = longEdge / aspectRatio;
    // 公式計算式では短辺を整数に丸め、端数がちょうど 0.5 のときは偶数を選ぶ
    const lowerShortEdge = Math.floor(shortEdge);
    const roundedShortEdge = shortEdge - lowerShortEdge === 0.5 ? lowerShortEdge + lowerShortEdge % 2 : Math.round(shortEdge);
    const baseTokens = Math.ceil(longEdge * roundedShortEdge * (2_000_000 + width * height) / 4_000_000);
    const outputTokens = Math.ceil(baseTokens * multiplier);
    // 入力は本文を3文字1トークン、参照画像を1枚1,000トークンとして概算する
    const promptTokens = Math.ceil(promptCharacters / 3);
    const usd = (outputTokens * count * 30 + promptTokens * 5 + imageCount * 1000 * 8) / 1_000_000;
    return { usd, notes: ['出力は OpenAI の公式計算式で見積もっています。入力は本文の文字数と参照画像から概算しています。'] };
}

export const openAIModels: ModelDefinition[] = (['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'] as const satisfies readonly ImageModelID[]).map((id) => ({
    id, label: imageModelSpecs[id].label, fileLabel: imageModelSpecs[id].label.replaceAll(' ', ''),
    capabilities: imageCapabilities(id, 'api'),
    price,
}));
