import { imageCapabilities, imageModelSpecs } from '~/.server/engines/providers/shared';

import type { ImageModelID } from '~/.server/engines/providers/shared';
import type { EngineSettings, ModelDefinition, PriceBreakdown, PricingInput } from '~/.server/engines/providers/types';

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
 * GPT Image の公開価格を画素数で拡大縮小して見積もる
 * @param input 出力設定とプロンプトの文字数
 * @returns 価格の内訳
 */
function price({ engine, imageCount, promptCharacters }: PricingInput): PriceBreakdown {
    const count = engine.imageCount ?? 1;
    const [width, height] = imageDimensions(engine);
    const quality = engine.quality ?? 'medium';
    const base = width === height ? { low: 0.006, medium: 0.053, high: 0.211 } : { low: 0.005, medium: 0.041, high: 0.165 };
    // 入力は本文を3文字1トークン、参照画像を1枚1,000トークンとして概算する
    const promptTokens = Math.ceil(promptCharacters / 3);
    const usd = base[quality === 'xhigh' || quality === 'max' ? 'high' : quality] * width * height / (width === height ? 1048576 : 1572864) * count + (promptTokens * 5 + imageCount * 1000 * 8) / 1_000_000;
    const notes = ['GPT Image 2 の公開価格を画素数で拡大縮小した概算です。入力は本文の文字数と参照画像から概算しています。'];
    if (quality === 'xhigh' || quality === 'max') notes.push('Extra High・Max は High の価格を下限として見積もっています。');
    if (width * height > 2560 * 1440) notes.push('2560×1440 を超えるサイズは実験的です。');
    return { usd, notes };
}

export const openAIModels: ModelDefinition[] = (['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'] as const satisfies readonly ImageModelID[]).map((id) => ({
    id, label: imageModelSpecs[id].label, fileLabel: imageModelSpecs[id].label.replaceAll(' ', ''),
    capabilities: imageCapabilities(id, 'api'),
    price,
}));
