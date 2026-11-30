import type { ModelCapabilities, PriceBreakdown, PricingInput, ReferenceLimits } from '~/.server/engines/providers/types';

/** 動画のモデルで共通の縦横比 */
export const videoRatios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];

/** Seedance 2.0 互換の参照の上限 (ModelArk と Runway で共通) */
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

/** 画像のモデル (同じモデルを複数の提供元が扱う) */
export const imageModelSpecs = {
    'gpt-image-2.6-flare': { label: 'GPT Image 2.6 Flare', family: 'gpt' },
    'gpt-image-2.6-sunburst': { label: 'GPT Image 2.6 Sunburst', family: 'gpt' },
    'gemini-nano-banana-2.1': { label: 'Nano Banana 2.1', family: 'gemini' },
    'gemini-3.1-flash-lite-image': { label: 'Nano Banana 2 Lite', family: 'gemini-lite' },
} as const;
export type ImageModelID = keyof typeof imageModelSpecs;

const imageRatios = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'];

/**
 * 画像のモデルの能力を、提供元の制約と合わせて作る
 * @param model 画像のモデル
 * @param host 提供元 (公式 API か Runway か)
 * @returns 能力
 */
export function imageCapabilities(model: ImageModelID, host: 'api' | 'runway'): ModelCapabilities {
    const family = imageModelSpecs[model].family;
    const isGPT = family === 'gpt';
    const isLite = family === 'gemini-lite';
    const isRunway = host === 'runway';
    const limit = isGPT ? 16 : isRunway ? 14 : isLite ? 18 : 15;
    return {
        kind: 'image',
        resolutions: isLite ? ['1K'] : ['1K', '2K', '4K'],
        ratios: !isGPT && !isLite ? [...(isRunway ? ['Auto', '9:21'] : []), '8:1', '4:1', ...imageRatios, '1:4', '1:8'] : [...(!isGPT && isRunway ? ['Auto'] : []), ...imageRatios],
        durations: { min: 0, max: 0 },
        imageCounts: isRunway ? [1, 4] : [1, 2, 4],
        qualities: isGPT ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
        supportsAudio: false, isAudioAlwaysOn: false, supportsDraft: false,
        promptMaxChars: isRunway ? (isGPT ? 32000 : isLite ? 50000 : 55000) : null,
        referenceLimits: { ...noReferences, image: limit, total: limit },
        requiresPrompt: false, isPromptOptional: false, requiresReference: false, allowsAudioOnlyReferences: false,
    };
}

/**
 * MAGI-2 R2V の能力 (Higgsfield と WaveSpeedAI で共通の公式スキーマ)
 * https://dash.higgsfield.ai/models/sand/magi-2/reference-to-video/llms.txt
 * https://wavespeed.ai/docs/docs-api/sand-ai/magi-2/reference-to-video
 * @param overrides 提供元ごとの差分 (参照やプロンプトの必須条件)
 * @returns 能力
 */
export function magi2Capabilities(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
    return videoCapabilities({
        resolutions: ['1080p'], durations: { min: 4, max: 30 }, promptMaxChars: 15000,
        referenceLimits: { image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 },
        allowsAudioOnlyReferences: true,
        ...overrides,
    });
}

/**
 * MAGI-2 は 1080p 固定で、音声生成と参照メディアを含め $0.08/秒
 * @param input 出力設定
 * @returns 価格の内訳
 */
export function magi2Price({ engine }: PricingInput): PriceBreakdown {
    return {
        usd: engine.duration * 0.08,
        notes: ['MAGI-2 は 1080p 固定で、音声生成と参照メディアを含め $0.08/秒です。', '実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。'],
    };
}
