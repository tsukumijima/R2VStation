import { videoCapabilities, videoRatios } from '~/.server/engines/providers/shared';

import type { ModelDefinition } from '~/.server/engines/providers/types';

// 東京など Global リージョンの SDR 単価 (USD/秒)
// https://www.alibabacloud.com/help/en/model-studio/model-pricing
const rates: Record<string, Record<string, { output: number; input: number }>> = {
    happywan: {
        '480p': { output: 0.041256, input: 0.041256 },
        '720p': { output: 0.082513, input: 0.082513 },
        '1080p': { output: 0.165025, input: 0.165025 },
    },
    'happywan-prime': {
        '480p': { output: 0.0636, input: 0.03816 },
        '720p': { output: 0.127199, input: 0.076319 },
        '1080p': { output: 0.254399, input: 0.152639 },
        '4K': { output: 0.466398, input: 0.279839 },
    },
};

/** 出力解像度に対応する単価で動画の料金を求める
 * @param model モデル ID
 * @param resolution 出力解像度
 * @param outputSeconds 生成した動画の秒数
 * @param inputSeconds 参照動画の合計秒数
 * @returns ドル建ての料金
 */
export function happyWanCost(model: string, resolution: string, outputSeconds: number, inputSeconds: number): number {
    const rate = rates[model][resolution];
    return outputSeconds * rate.output + inputSeconds * rate.input;
}

export const alibabaModels: ModelDefinition[] = [
    { id: 'happywan', label: 'HappyWan', fileLabel: 'HappyWan' },
    { id: 'happywan-prime', label: 'HappyWan Prime', fileLabel: 'HappyWanPrime' },
].map<ModelDefinition>(model => ({
    ...model,
    capabilities: videoCapabilities({
        resolutions: Object.keys(rates[model.id]), ratios: ['Auto', ...videoRatios], durations: { min: 2, max: 45 },
        referenceLimits: { image: 50, video: 10, audio: 10, total: 70, videoTotalSec: 45, audioTotalSec: 45 },
        allowsAudioOnlyReferences: true, requiresPrompt: true, promptMaxChars: 25000,
    }),
    price: ({ engine, referenceVideoSeconds }) => ({
        usd: happyWanCost(model.id, engine.resolution, engine.duration, referenceVideoSeconds),
        notes: ['東京などの Global リージョンの単価で見積もっています。シンガポールなどでは単価が異なります。参照動画にも出力解像度に応じた秒数分の料金がかかります。'],
    }),
}));
