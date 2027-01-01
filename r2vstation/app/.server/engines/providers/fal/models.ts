import dayjs from 'dayjs';
import sharp from 'sharp';

import { happyWanModels } from '~/.server/engines/providers/happywan';
import { klingPreview, seedanceReferenceLimits, videoCapabilities, videoRatios } from '~/.server/engines/providers/shared';
import { referenceImageCrop, type ReferenceImageRules } from '~/.server/engines/references';

import type { PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition, PriceBreakdown, PricingInput, ReferenceProbe } from '~/.server/engines/providers/types';

/** fal のモデル。キューに投入する本文をモデルごとに組み立てる */
export interface FalModel extends ModelDefinition {
    /** 下書き ID から本生成するモデルの送信先 */
    readonly draftEndpoint?: string;
    readonly referenceImageRules?: Pick<ReferenceImageRules, 'minShortEdge' | 'aspectRange'>;
    /**
     * キューに投入する本文を組み立てる
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references data URI にした参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown>;
}

// fal の公開 OpenAPI に合わせ、アプリ共通の上限より厳しい制限を使う
// https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=minimax/h3-max/reference-to-video
const falReferenceLimits = { ...seedanceReferenceLimits, total: 12 };
const h3MaxAspectRange: [number, number] = [0.4, 2.5];
const falBillingNote = '実際の請求額を自動取得できないため、完了後も見積もり額を今月の予算に計上します。';
const falNotes = ['H3 系は常に音声付きで生成します。', falBillingNote];

// fal H3 Max R2V の16:9の公式例。列はフレーム数、480p、768p/1080p の参照トークン数
// https://fal.ai/models/minimax/h3-max/reference-to-video#pricing
const falVideoReferenceTable = [[0, 0, 0], [48, 4680, 12096], [120, 12480, 32256], [240, 26130, 67536], [360, 39780, 102816]];

/** fal H3 Max が公開する16:9の例を、参照動画のフレーム数で補間する。
 * @param frames 出力の尺までに数える参照動画のフレーム数
 * @param resolution 出力の解像度
 * @returns 参照動画の概算トークン数
 */
export function falVideoReferenceTokens(frames: number, resolution: string): number {
    // 計算式が公開されていないため、表の区間内は線形補間し、末尾は最後の区間の傾きで延長する
    const upperIndex = falVideoReferenceTable.findIndex(([limit]) => frames <= limit);
    const index = upperIndex < 0 ? falVideoReferenceTable.length - 1 : Math.max(1, upperIndex);
    const lower = falVideoReferenceTable[index - 1];
    const upper = falVideoReferenceTable[index];
    const column = resolution === '480p' ? 1 : 2;
    return lower[column] + (frames - lower[0]) / (upper[0] - lower[0]) * (upper[column] - lower[column]);
}

/**
 * H3 系の R2V の本文を組み立てる
 * @param engine 出力設定
 * @param prompt 送信するプロンプトの全文
 * @param references data URI にした参照
 * @param promptExpansionMode サービス側のプロンプト書き換えの設定
 * @returns API の本文
 */
function referenceRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[], promptExpansionMode: string): Record<string, unknown> {
    const body: Record<string, unknown> = {
        prompt, duration: engine.duration, resolution: engine.resolution.toUpperCase(),
        prompt_expansion_mode: promptExpansionMode,
        aspect_ratio: engine.ratio === 'Auto' ? 'adaptive' : engine.ratio,
    };
    for (const kind of ['image', 'video', 'audio'] as const) body[`reference_${kind}_urls`] = references.filter((reference) => reference.kind === kind).map((reference) => reference.url);
    return body;
}

/**
 * H3 Max 系の、出力とは別に課金される参照のトークン数を公開された表で概算する
 * https://fal.ai/models/minimax/h3-max/reference-to-video#pricing
 * @param references 見積もりのために読み取った参照
 * @param engine 出力設定
 * @returns 参照トークン数
 */
async function h3MaxReferenceTokens(references: readonly ReferenceProbe[], engine: EngineSettings): Promise<{ referenceTokens: number }> {
    let referenceTokens = 0;
    for (const reference of references) {
        // 画像は縦横比の表から切り上げる
        if (reference.kind === 'image') {
            const metadata = await sharp(reference.filePath).metadata();
            if (!metadata.width || !metadata.height) throw new Error('参照画像の大きさを読み取れません。別の画像を選んでください。');
            // 送信時と同じ順序で原本の制約を確認し、切り抜き後の縦横比で参照トークン数を求める
            const originalAspect = metadata.width / metadata.height;
            if (originalAspect < h3MaxAspectRange[0] || originalAspect > h3MaxAspectRange[1]) {
                throw new Error('H3 Max の参照画像は縦横比 2:5〜5:2 にしてください。');
            }
            const { width, height } = await referenceImageCrop(reference.filePath, metadata, {
                aspectRange: h3MaxAspectRange, shouldTrimReferenceMargins: engine.shouldTrimReferenceMargins,
            }) ?? metadata;
            const aspect = Math.max(width, height) / Math.min(width, height);
            referenceTokens += aspect <= 1 ? 1024 : aspect <= 4 / 3 ? 1376 : aspect <= 16 / 9 ? 1824 : 2560;
            continue;
        }
        // 動画は出力の尺までの実フレーム数を数え、16:9の公式例から補間する
        if (reference.kind === 'video') {
            if (!reference.frameRate) throw new Error('参照動画のフレームレートを読み取れません。別の動画を選んでください。');
            referenceTokens += falVideoReferenceTokens(Math.min(reference.duration ?? 0, engine.duration) * reference.frameRate, engine.resolution);
            continue;
        }
        referenceTokens += (reference.duration ?? 0) * 80;
    }
    return { referenceTokens };
}

/**
 * H3 Max 系の R2V のモデル定義を作る
 * @param options モデル ID・表示名・参照トークンの超過単価など
 * @returns モデル定義
 */
function h3Max(options: { id: string; label: string; fileLabel: string; referenceUsdPer1000: number; promptExpansionMode: string }): FalModel {
    const outputRates: Record<string, number> = { '480p': 0.05, '768p': 0.08, '1080p': 0.16 };
    return {
        id: options.id, label: options.label, fileLabel: options.fileLabel,
        capabilities: videoCapabilities({
            resolutions: ['480p', '768p', '1080p'], ratios: ['Auto', ...videoRatios], durations: { min: 1, max: 15 },
            isAudioAlwaysOn: true, promptMaxChars: 50000, referenceLimits: falReferenceLimits, allowsAudioOnlyReferences: true, requiresPrompt: true,
        }),
        referenceImageRules: { aspectRange: h3MaxAspectRange },
        inspectReferences: h3MaxReferenceTokens,
        /**
         * 出力の秒単価に、無料枠を超えた参照トークンの料金を加える
         * @param input 出力設定と参照トークン数
         * @returns 価格の内訳
         */
        price({ engine, referenceVideoSeconds, referenceTokens }: PricingInput): PriceBreakdown {
            const usd = engine.duration * outputRates[engine.resolution] + Math.max(0, referenceTokens - 4096) * options.referenceUsdPer1000 / 1000;
            const notes = [`参照料金は合計4,096トークンまで無料、超過分は1,000トークンあたり $${options.referenceUsdPer1000} です。画像は公式の縦横比の表から切り上げています。`];
            if (referenceVideoSeconds > 0) notes.push('参照動画は公式の 16:9 の例から補間した概算で、縦横比で実際の値は変わります。');
            return { usd, notes: [...notes, ...falNotes] };
        },
        buildRequest: (engine, prompt, references) => referenceRequest(engine, prompt, references, options.promptExpansionMode),
    };
}

export const falModels: FalModel[] = [
    {
        id: 'minimax/h3/reference-to-video', label: 'H3', fileLabel: 'H3',
        capabilities: videoCapabilities({
            resolutions: ['480p', '768p', '2K', '4K'], ratios: ['Auto', ...videoRatios], durations: { min: 5, max: 15 },
            isAudioAlwaysOn: true, promptMaxChars: 50000, referenceLimits: falReferenceLimits, allowsAudioOnlyReferences: true, requiresPrompt: true,
        }),
        /**
         * 出力の秒単価に、5枚を超えた参照画像と参照動画の入力料金を加える
         * https://fal.ai/models/minimax/h3/reference-to-video
         * @param input 出力設定と参照の集計
         * @returns 価格の内訳
         */
        price({ engine, referenceVideoSeconds, imageCount }: PricingInput): PriceBreakdown {
            const outputRate = ({ '480p': 0.05, '768p': 0.06, '2K': 0.13, '4K': 0.16 } as Record<string, number>)[engine.resolution];
            // 参照動画は公式解説の入力単価を使う。現行モデルページには入力動画の単価がない
            // https://fal.ai/learn/tools/minimax-h3-explained
            const usd = engine.duration * outputRate + Math.max(0, imageCount - 5) * 0.08 + referenceVideoSeconds * 0.26;
            const notes = referenceVideoSeconds > 0 ? ['参照動画は公式解説の $0.26/秒で概算しています。現行モデルページに入力動画の単価がないため、実績額と異なる場合があります。'] : [];
            return { usd, notes: [...notes, ...falNotes] };
        },
        // 展開済みのプロンプトをそのまま送り、サービス側の書き換えを無効にする
        buildRequest: (engine, prompt, references) => referenceRequest(engine, prompt, references, 'disabled'),
    },
    // 展開済みのプロンプトをそのまま送り、サービス側の書き換えを無効にする
    h3Max({ id: 'minimax/h3-max/reference-to-video', label: 'H3 Max', fileLabel: 'H3Max', referenceUsdPer1000: 0.02, promptExpansionMode: 'disabled' }),
    // プロンプトの書き換えは公式の既定値 balanced で送る
    // https://fal.ai/models/minimax/h3-max-turbo/reference-to-video
    // https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=minimax/h3-max-turbo/reference-to-video
    h3Max({ id: 'minimax/h3-max-turbo/reference-to-video', label: 'H3 Max Turbo', fileLabel: 'H3MaxTurbo', referenceUsdPer1000: 0.02, promptExpansionMode: 'balanced' }),
    {
        ...klingPreview,
        id: 'kling/v4.5-preview/reference-to-video',
        draftEndpoint: 'kling/v4.5-preview/draft-to-video',
        referenceImageRules: { minShortEdge: 300, aspectRange: [0.4, 2.5] },
        draftExpiresAt: completedAt => dayjs(completedAt).add(14, 'day').valueOf(),
        capabilities: { ...klingPreview.capabilities, supportsDraft: true, promptMaxChars: 52000 },
        // https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=kling/v4.5-preview/reference-to-video
        /**
         * 英文とその他の文字の上限を比率で合算する。
         * @param prompt 展開後のプロンプト
         */
        validatePrompt(prompt) {
            const asciiCount = prompt.match(/[\x20-\x7E\r\n\t]/g)?.length ?? 0;
            const otherCount = Array.from(prompt).length - asciiCount;
            // 上限ちょうどの入力を浮動小数点の誤差で拒否しないよう整数で比較する
            if (asciiCount * 22 + otherCount * 52 > 52000 * 22) {
                throw new Error('Kling のプロンプトは半角英数字・記号だけなら52,000文字、日本語だけなら22,000文字までです。混在する場合は割合に応じて短くしてください。');
            }
        },
        /**
         * 画像の最小寸法と縦横比を確認する。
         * @param references 参照画像
         * @returns 画像は枚数によらず追加料金なし
         */
        async inspectReferences(references) {
            // 上限を超えた画像の縮小は fal 共通の送信処理で行う
            for (const reference of references) {
                const { width, height } = await sharp(reference.filePath).metadata();
                if (Math.min(width, height) < 300 || width / height < 0.4 || width / height > 2.5) {
                    throw new Error('Kling の参照画像は幅・高さともに300px以上、縦横比は 2:5〜5:2 にしてください。');
                }
            }
            return { referenceTokens: 0 };
        },
        /**
         * https://fal.ai/models/kling/v4.5-preview/reference-to-video
         * @param input 出力設定
         * @returns 指定した解像度と尺に応じた料金
         */
        price({ engine }) {
            const notes = [falBillingNote];
            if (engine.resolution === '480p') notes.push('下書きは14日以内に別料金で 1080p に変換できます。');
            return { usd: engine.duration * (engine.resolution === '480p' ? 0.066 : 0.246), notes };
        },
        buildRequest: (engine, prompt, references) => ({
            prompt, image_urls: references.map((reference) => reference.url),
            duration: engine.duration, resolution: engine.resolution, aspect_ratio: engine.ratio.toLowerCase(),
        }),
    },
    ...happyWanModels('fal'),
];
