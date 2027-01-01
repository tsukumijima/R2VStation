import dayjs from 'dayjs';

import { seedanceReferenceLimits, videoCapabilities } from '~/.server/engines/providers/shared';

import type { EngineSettings, ModelDefinition, PriceBreakdown, PricingInput } from '~/.server/engines/providers/types';

/** ModelArk のモデル。API に送るモデル ID と、100万トークンあたりの単価を持つ */
export interface ModelArkModel extends ModelDefinition {
    /** API に送るモデル ID */
    readonly apiModel: string;
}

// Seedance 2.5 系と 2.6 系は通常モデルと Flash でそれぞれ同じ上限を使う
// https://docs.byteplus.com/en/docs/modelark/seedance-2-6
const standardLimits = { image: 30, video: 10, audio: 10, total: 50, videoTotalSec: 30, audioTotalSec: 30 };
const flashLimits = { image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 };

// 出力の解像度と縦横比ごとの寸法。課金トークンは寸法から計算する
// https://docs.byteplus.com/en/docs/modelark/model-pricing
const dimensions: Record<string, Record<string, [number, number]>> = {
    '480p': { '16:9': [854, 480], '4:3': [752, 560], '1:1': [640, 640], '3:4': [560, 752], '9:16': [480, 854], '21:9': [992, 432] },
    '720p': { '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960], '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630] },
    '4K': { '16:9': [3840, 2160], '4:3': [3326, 2494], '1:1': [2880, 2880], '3:4': [2494, 3326], '9:16': [2160, 3840], '21:9': [4398, 1886] },
    '1080p': { '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440], '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946] },
};

/**
 * Seedance 2.5 の下書きタスクの作成時刻から本生成の期限を求める。
 * @param createdAt タスクの作成時刻 (Unix ミリ秒)
 * @returns 本生成の期限 (Unix ミリ秒)
 */
export function seedanceDraftExpiresAt(createdAt: number): number {
    // ModelArk の期限延長は切り替え時刻以降に発行された ID にだけ適用される
    // https://docs.byteplus.com/en/docs/modelark/seedance-2-6
    const retentionDays = createdAt >= dayjs('2026-10-28T10:00:00+08:00').valueOf() ? 14 : 7;
    return dayjs(createdAt).add(retentionDays * 24, 'hour').valueOf();
}

/**
 * Seedance のモデル定義を作る
 * @param options モデル ID・表示名・単価表など
 * @returns モデル定義
 */
function seedance(options: {
    id: string; label: string; fileLabel: string; apiModel: string; resolutions: string[]; supportsDraft: boolean;
    /** 100万トークンあたりの USD 単価を返す */
    tokenPrice: (resolution: string, hasVideo: boolean) => number;
    /** 480p の縦長・横長で公式の出力寸法が違うモデルの寸法 */
    dimensions480?: Partial<Record<string, [number, number]>>;
    /** 画像と動画を添えず、音声だけを参照に使えるか */
    allowsAudioOnlyReferences?: boolean;
    referenceLimits?: typeof seedanceReferenceLimits;
    maxDuration?: number;
    specialPrices?: ModelDefinition['specialPrices'];
}): ModelArkModel {
    /**
     * 100万トークンあたりの単価を返す
     * @param engine 出力設定
     * @param hasVideo 元の入力に参照動画があるか
     * @returns USD 単価
     */
    const unitPrice = (engine: EngineSettings, hasVideo: boolean): number => options.tokenPrice(engine.draft ? '480p' : engine.resolution, hasVideo);
    return {
        id: options.id, label: options.label, fileLabel: options.fileLabel, apiModel: options.apiModel,
        specialPrices: options.specialPrices,
        // ModelArk の固定の文字数上限は未確認のため、null で表す
        capabilities: videoCapabilities({
            resolutions: options.resolutions, durations: { min: 4, max: options.maxDuration ?? 15 }, supportsDraft: options.supportsDraft,
            referenceLimits: options.referenceLimits ?? seedanceReferenceLimits, allowsAudioOnlyReferences: options.allowsAudioOnlyReferences ?? false,
        }),
        ...(options.supportsDraft ? { draftExpiresAt: seedanceDraftExpiresAt } : {}),
        /**
         * 公開された料金計算式と参照動画の最低トークン数で見積もる
         * @param input 出力設定と参照の集計
         * @returns 価格の内訳
         */
        price({ engine, referenceVideoSeconds }: PricingInput): PriceBreakdown {
            const notes: string[] = [];
            const resolution = engine.draft ? '480p' : engine.resolution;
            const [width, height] = (resolution === '480p' ? options.dimensions480?.[engine.ratio] : undefined) ?? dimensions[resolution][engine.ratio];
            // 参照動画がある場合は、出力尺の3分の2を切り上げた秒数を課金上の最低秒数として扱う
            // https://docs.byteplus.com/en/docs/modelark/model-pricing
            const billableVideoSeconds = referenceVideoSeconds > 0 ? Math.max(referenceVideoSeconds, Math.ceil(engine.duration * 2 / 3)) : 0;
            const tokens = Math.ceil((engine.duration + billableVideoSeconds) * width * height * 24 / 1024);
            if (billableVideoSeconds > referenceVideoSeconds) notes.push('参照動画が短いため、公式の最低トークン数 (出力の尺の3分の2を参照動画の尺とみなす) で見積もっています。');
            if (engine.draft) notes.push('下書きは 480p で生成し、本生成は別途課金されます。');
            return { usd: tokens / 1_000_000 * unitPrice(engine, referenceVideoSeconds > 0), tokens, notes };
        },
        /**
         * 完了後の実績トークン数から実績額を求める
         * @param engine 出力設定
         * @param tokens 実績のトークン数
         * @param referenceVideoSeconds 参照動画の合計秒数
         * @returns 実績の USD
         */
        priceFromUsage(engine: EngineSettings, tokens: number, referenceVideoSeconds: number): number {
            return tokens / 1_000_000 * unitPrice(engine, referenceVideoSeconds > 0);
        },
    };
}

export const modelArkModels: ModelArkModel[] = [
    seedance({
        id: 'seedance-2.6', label: 'Seedance 2.6', fileLabel: 'Seedance2.6', apiModel: 'dreamina-seedance-2-6-261215',
        resolutions: ['720p', '1080p', '4K'], supportsDraft: false, maxDuration: 30, allowsAudioOnlyReferences: true,
        referenceLimits: standardLimits,
        tokenPrice: (resolution, hasVideo) => ({ '720p': [11.7, 7], '1080p': [12.8, 7.7], '4K': [5.2, 3.2] })[resolution]![hasVideo ? 1 : 0],
    }),
    seedance({
        id: 'seedance-2.6-flash', label: 'Seedance 2.6 Flash', fileLabel: 'Seedance2.6Flash', apiModel: 'dreamina-seedance-2-6-flash-261215',
        resolutions: ['480p', '720p', '1080p'], supportsDraft: false, maxDuration: 30, allowsAudioOnlyReferences: true,
        referenceLimits: flashLimits,
        tokenPrice: (resolution, hasVideo) => ({ '480p': [5.2, 3.2], '720p': [4.7, 2.8], '1080p': [4.2, 2.5] })[resolution]![hasVideo ? 1 : 0],
        specialPrices: [{
            startsAt: '2026-12-22T21:00:00+08:00', endsAt: '2027-01-15T00:00:00+08:00',
            kind: 'multiplier', multiplier: 0.8,
            note: '個人アカウント向けの 20% 割引を適用しています。対象期間は日本時間の 2026/12/22 22:00 から 2027/01/15 01:00 までです。',
        }],
    }),
    seedance({
        id: 'seedance-2.5', label: 'Seedance 2.5', fileLabel: 'Seedance2.5', apiModel: 'dreamina-seedance-2-5-260628',
        resolutions: ['480p', '720p', '1080p', '4K'], supportsDraft: true, maxDuration: 30, allowsAudioOnlyReferences: true,
        referenceLimits: standardLimits,
        tokenPrice: (resolution, hasVideo) => ({ '480p': [10.7, 6.4], '720p': [10.7, 6.4], '1080p': [11.7, 7], '4K': [4.7, 2.9] })[resolution]![hasVideo ? 1 : 0],
    }),
    seedance({
        id: 'seedance-2.5-flash', label: 'Seedance 2.5 Flash', fileLabel: 'Seedance2.5Flash', apiModel: 'dreamina-seedance-2-5-flash-261115', resolutions: ['480p', '720p'], supportsDraft: false,
        allowsAudioOnlyReferences: true, maxDuration: 30, referenceLimits: flashLimits,
        tokenPrice: (_resolution, hasVideo) => hasVideo ? 4.3 : 7,
    }),
    seedance({
        id: 'seedance-2.0', label: 'Seedance 2.0', fileLabel: 'Seedance2.0', apiModel: 'dreamina-seedance-2-0-260128', resolutions: ['480p', '720p', '1080p'], supportsDraft: false,
        tokenPrice: (resolution, hasVideo) => hasVideo ? (resolution === '1080p' ? 4.7 : 4.3) : (resolution === '1080p' ? 7.7 : 7),
        // 480p の縦長・横長だけは、2.0 と 2.5 で公式の出力寸法が違う
        dimensions480: { '16:9': [864, 496], '9:16': [496, 864] },
    }),
];
