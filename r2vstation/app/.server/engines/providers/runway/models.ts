import { imageCapabilities, imageModelSpecs, seedanceReferenceLimits, videoCapabilities, videoRatios } from '~/.server/engines/providers/shared';

import type { ImageModelID } from '~/.server/engines/providers/shared';
import type { ModelCapabilities, ModelDefinition, PriceBreakdown, PricingInput } from '~/.server/engines/providers/types';

/** Runway のモデル。Runway の画面のモデル選択に出る名前を持つ */
export interface RunwayModel extends ModelDefinition {
    /** Runway の画面のモデル一覧で選ぶ名前 */
    readonly uiLabel: string;
}
type Plan = 'unlimited' | 'credits';

// 追加購入のクレジット単価 (1クレジット = $0.01) で換算する
const creditUsd = 0.01;

/**
 * クレジットの消費量を USD に換算した内訳にする
 * @param credits 消費クレジット
 * @param notes 注記
 * @returns 価格の内訳
 */
function creditPrice(credits: number, notes: string[]): PriceBreakdown {
    return { usd: credits * creditUsd, credits, notes };
}

/** Unlimited は追加の料金がかからない */
const freePrice = (): PriceBreakdown => ({ usd: 0, notes: [] });

/**
 * Runway の Seedance の能力を作る (尺と参照数は全エンジンで 2.0 互換に保つ)
 * @param resolutions Runway の実画面で選べる解像度
 * @param overrides モデルごとの差分
 * @returns 能力
 */
function seedanceCapabilities(resolutions: string[], overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
    return videoCapabilities({ resolutions, ratios: ['Auto', ...videoRatios], durations: { min: 4, max: 15 }, promptMaxChars: 3500, referenceLimits: seedanceReferenceLimits, ...overrides });
}

/**
 * Seedance 2.5 系のクレジット単価で見積もる (参照動画は出力の半額)
 * @param rates 解像度ごとの出力1秒のクレジット
 * @returns 価格計算
 */
function seedance25Credits(rates: Record<string, number>) {
    return ({ engine, referenceVideoSeconds }: PricingInput): PriceBreakdown => {
        const output = rates[engine.draft ? '480p' : engine.resolution];
        return creditPrice(engine.duration * output + referenceVideoSeconds * output / 2, ['追加購入単価での換算です。']);
    };
}

/**
 * プランごとの動画のモデルを作る
 * @param plan Unlimited かクレジットか
 * @returns モデルの一覧
 */
function videoModels(plan: Plan): RunwayModel[] {
    const isCredits = plan === 'credits';
    const models: RunwayModel[] = [
        {
            id: 'seedance-2.5', label: 'Seedance 2.5', uiLabel: 'Seedance 2.5', fileLabel: 'Seedance2.5',
            capabilities: seedanceCapabilities(isCredits ? ['480p', '720p', '1080p'] : ['480p', '720p']),
            price: isCredits ? seedance25Credits({ '480p': 20, '720p': 30, '1080p': 68 }) : freePrice,
        },
        {
            id: 'seedance-2.5-flash', label: 'Seedance 2.5 Flash', uiLabel: 'Seedance 2.5 Flash', fileLabel: 'Seedance2.5Flash',
            capabilities: seedanceCapabilities(['480p', '720p']),
            price: isCredits ? seedance25Credits({ '480p': 13, '720p': 20 }) : freePrice,
        },
        {
            id: 'seedance-2.0', label: 'Seedance 2.0', uiLabel: 'Seedance 2.0', fileLabel: 'Seedance2.0',
            // クレジットの 2.0 は 4K まで選べ、縦横比の Auto はない
            // Runway の Seedance 2.0 は両プランとも最短5秒
            // https://help.runwayml.com/hc/en-us/articles/50488490233363
            capabilities: seedanceCapabilities(isCredits ? ['480p', '720p', '1080p', '4K'] : ['480p', '720p'], {
                ratios: isCredits ? videoRatios : ['Auto', ...videoRatios], durations: { min: 5, max: 15 },
            }),
            /**
             * 480p と 720p は Runway の画面で確認した秒単価を使う
             * @param input 出力設定と参照の集計
             * @returns 価格の内訳
             */
            price: isCredits ? ({ engine, referenceVideoSeconds }: PricingInput): PriceBreakdown => {
                const output = ({ '480p': 14, '720p': 30, '1080p': 40, '4K': 150 } as Record<string, number>)[engine.draft ? '480p' : engine.resolution];
                const notes = referenceVideoSeconds > 0 ? ['Seedance 2.0 の参照動画の追加料金は未公表です。'] : [];
                return creditPrice(engine.duration * output, [...notes, '追加購入単価での換算です。']);
            } : freePrice,
        },
    ];
    if (!isCredits) return models;
    return [...models, {
        id: 'h3', label: 'H3', uiLabel: 'MiniMax H3', fileLabel: 'H3',
        capabilities: seedanceCapabilities(['768p', '2K'], { ratios: videoRatios, durations: { min: 5, max: 15 }, supportsAudio: false }),
        /**
         * 出力の秒単価に、参照画像と参照動画のクレジットを足す
         * @param input 出力設定と参照の集計
         * @returns 価格の内訳
         */
        price: ({ engine, referenceVideoSeconds, imageCount }: PricingInput): PriceBreakdown =>
            creditPrice(engine.duration * (engine.resolution === '2K' ? 15 : 10) + imageCount * 2 + referenceVideoSeconds * 13, ['追加購入単価での換算です。']),
    }];
}

/**
 * プランごとの画像のモデルを作る
 * @param plan Unlimited かクレジットか
 * @returns モデルの一覧
 */
function imageModels(plan: Plan): RunwayModel[] {
    return (Object.keys(imageModelSpecs) as ImageModelID[]).map((id) => {
        const { label, family } = imageModelSpecs[id];
        return {
            id, label, uiLabel: label, fileLabel: label.replaceAll(' ', ''),
            capabilities: imageCapabilities(id, 'runway'),
            /**
             * 画面で確認した 1:1・GPT Medium の単価で見積もる
             * @param input 出力設定
             * @returns 価格の内訳
             */
            price: plan === 'credits' ? ({ engine }: PricingInput): PriceBreakdown => {
                const unit = family === 'gpt' ? (engine.resolution === '4K' ? 11 : 5) : family === 'gemini-lite' ? 4 : (({ '1K': 4, '2K': 6, '4K': 12 } as Record<string, number>)[engine.resolution] ?? 0);
                return creditPrice(unit * (engine.imageCount ?? 1), ['画面で確認した 1:1・GPT Medium の単価による概算です。品質と縦横比で変わる場合があります。完了後も見積もり額を予算に計上します。']);
            } : freePrice,
        };
    });
}

export const runwayUnlimitedModels: RunwayModel[] = [...videoModels('unlimited'), ...imageModels('unlimited')];
export const runwayCreditsModels: RunwayModel[] = [...videoModels('credits'), ...imageModels('credits')];
