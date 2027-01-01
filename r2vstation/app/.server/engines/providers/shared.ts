import type { ModelCapabilities, PriceBreakdown, PricingInput, ReferenceLimits } from '~/.server/engines/providers/types';

/** 動画のモデルで共通の縦横比 */
export const videoRatios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];

/** Seedance 2.0 互換の参照の上限 */
export const seedanceReferenceLimits: ReferenceLimits = { image: 9, video: 3, audio: 3, total: 15, videoTotalSec: 15, audioTotalSec: 15 };

/** 参照を受け付けないモデルの上限 */
export const noReferences: ReferenceLimits = { image: 0, video: 0, audio: 0, total: 0, videoTotalSec: 0, audioTotalSec: 0 };

/**
 * 動画のモデルの能力を、既定値に差分を重ねて作る
 * @param overrides モデルごとの差分
 * @returns 能力
 */
export function videoCapabilities(overrides: Partial<ModelCapabilities> & Pick<ModelCapabilities, 'resolutions' | 'durations' | 'referenceLimits'>): ModelCapabilities {
    return {
        kind: 'video', ratios: videoRatios, imageCounts: [], qualities: [],
        supportsAudio: true, isAudioAlwaysOn: false, supportsDraft: false, promptMaxChars: null,
        requiresPrompt: false, isPromptOptional: false, requiresReference: false, allowsAudioOnlyReferences: false,
        ...overrides,
    };
}

/** Kling 4.5 Preview のマルチ画像参照で両社に共通する設定 */
export const klingPreview = {
    label: 'Kling 4.5 Preview', fileLabel: 'Kling4.5Preview',
    capabilities: videoCapabilities({
        resolutions: ['1080p', '480p'], ratios: ['Auto', ...videoRatios], durations: { min: 3, max: 45 },
        referenceLimits: { ...noReferences, image: 9, total: 9 },
        requiresReference: true, requiresPrompt: true, isAudioAlwaysOn: true,
    }),
    formatReference: (_kind: 'image' | 'video' | 'audio', number: number) => `@Image${number}`,
};

/** 画像のモデル (同じモデルを複数の提供元が扱う) */
export const imageModelSpecs = {
    'gpt-image-2.6-flare': { label: 'GPT Image 2.6 Flare', family: 'gpt' },
    'gpt-image-2.6-sunburst': { label: 'GPT Image 2.6 Sunburst', family: 'gpt' },
    'gemini-nano-banana-3': { label: 'Nano Banana 3', family: 'gemini' },
    'gemini-nano-banana-2.1': { label: 'Nano Banana 2.1', family: 'gemini' },
    'gemini-3.1-flash-lite-image': { label: 'Nano Banana 2 Lite', family: 'gemini-lite' },
} as const;
export type ImageModelID = keyof typeof imageModelSpecs;

const imageRatios = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'];

/**
 * 画像のモデルの能力を、提供元の制約と合わせて作る
 * @param model 画像のモデル
 * @returns 能力
 */
export function imageCapabilities(model: ImageModelID): ModelCapabilities {
    const family = imageModelSpecs[model].family;
    const isGPT = family === 'gpt';
    const isLite = family === 'gemini-lite';
    const isNanoBanana3 = model === 'gemini-nano-banana-3';
    const limit = isGPT ? 16 : isLite ? 18 : isNanoBanana3 ? 14 : 15;
    return {
        kind: 'image',
        resolutions: isLite ? ['1K'] : isNanoBanana3 ? ['1K', '2K', '4K', '8K'] : ['1K', '2K', '4K'],
        ratios: !isGPT && !isLite ? ['8:1', '4:1', ...imageRatios, '1:4', '1:8'] : [...imageRatios],
        durations: { min: 0, max: 0 },
        imageCounts: [1, 2, 4],
        qualities: isGPT ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
        supportsAudio: false, isAudioAlwaysOn: false, supportsDraft: false,
        promptMaxChars: null,
        referenceLimits: { ...noReferences, image: limit, total: limit },
        requiresPrompt: false, isPromptOptional: false, requiresReference: false, allowsAudioOnlyReferences: false,
    };
}

/**
 * WaveSpeedAI と Higgsfield で提供する MAGI のバージョン (新しい順)
 * https://dash.higgsfield.ai/models/sand/magi-2.5/reference-to-video/llms.txt
 * https://wavespeed.ai/docs/docs-api/sand-ai/magi-2.5/reference-to-video
 */
export const magiVersions = ['2.5', '2'] as const;

/**
 * MAGI R2V の能力
 * @param version モデルのバージョン
 * @param overrides 提供元ごとの差分 (参照やプロンプトの必須条件)
 * @returns 能力
 */
export function magiCapabilities(version: typeof magiVersions[number], overrides: Partial<ModelCapabilities>): ModelCapabilities {
    return videoCapabilities({
        resolutions: ['1080p'], durations: { min: 4, max: 30 }, promptMaxChars: 15000,
        referenceLimits: version === '2.5'
            ? { image: 50, video: 10, audio: 10, total: 70, videoTotalSec: 30, audioTotalSec: 30 }
            : { image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 },
        allowsAudioOnlyReferences: true,
        ...overrides,
    });
}

/**
 * MAGI は音声生成と参照メディアを含め、出力秒数で見積もる
 * @param version モデルのバージョン
 * @param input 出力設定
 * @returns 価格の内訳
 */
export function magiPrice(version: typeof magiVersions[number], { engine }: PricingInput): PriceBreakdown {
    // 秒単価をセントで掛けてからドルに直し、6秒 × $0.10 が $0.6000000000000001 になって円換算で切り上がるのを防ぐ
    // https://open.higgsfield.ai/pricing
    const centsPerSecond = version === '2.5' && engine.engineId === 'wavespeed' ? 10 : 8;
    const isHiggsfieldMagi25 = version === '2.5' && engine.engineId === 'higgsfield';
    return {
        usd: engine.duration * centsPerSecond / 100,
        notes: [
            isHiggsfieldMagi25 ? 'Higgsfield の MAGI-2.5 は定価の $0.08/秒で見積もっています。キャンペーン割引やアカウントの条件によって、実際の請求額が異なる場合があります。'
                : `MAGI-${version} は 1080p 固定で、音声生成と参照メディアを含め $${(centsPerSecond / 100).toFixed(2)}/秒です。`,
            '実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。',
        ],
    };
}
