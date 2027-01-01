import type { Config } from '~/.server/config';
import type { EngineAdapter } from '~/.server/engines/adapter';
import type { Composition } from '~/.server/schema';

export type EngineSettings = Composition['engine'];
export type ReferenceKind = Composition['references'][number]['kind'];

/** 参照の件数と合計尺の上限 */
export type ReferenceLimits = { image: number; video: number; audio: number; total: number; videoTotalSec: number; audioTotalSec: number };

/** モデルが宣言する能力。画面の選択肢と投入前の検証は、この宣言だけから決まる */
export type ModelCapabilities = {
    kind: 'video' | 'image';
    resolutions: string[];
    ratios: string[];
    durations: { min: number; max: number };
    /** 1回に作れる画像の枚数 (動画のモデルは空) */
    imageCounts: number[];
    /** 選べる画像の品質 (品質を選べないモデルは空) */
    qualities: string[];
    supportsAudio: boolean;
    /** 音声を切る設定がなく、必ず音声付きで生成するか */
    isAudioAlwaysOn: boolean;
    supportsDraft: boolean;
    /** 展開後の文字数の上限 (上限が公表されていないモデルは null) */
    promptMaxChars: number | null;
    referenceLimits: ReferenceLimits;
    /** 提供元の API がプロンプトを必須とするか (空のプロンプトは見積もりの時点で止める) */
    requiresPrompt: boolean;
    /** 画面で空のプロンプトのまま生成できるか (意図しない課金を防ぐため、公式仕様で省略できるモデルだけ true) */
    isPromptOptional: boolean;
    /** 参照が1件以上必要か */
    requiresReference: boolean;
    /** 画像も動画もない、音声だけの参照で生成できるか */
    allowsAudioOnlyReferences: boolean;
};

/** 見積もりのために読み取った参照1件 */
export type ReferenceProbe = { kind: ReferenceKind; filePath: string; duration?: number; frameRate?: number };

/** 価格計算の入力 */
export type PricingInput = {
    engine: EngineSettings;
    /** 参照動画の合計秒数 */
    referenceVideoSeconds: number;
    /** 参照画像の枚数 */
    imageCount: number;
    /** モデルが参照から求めた課金上のトークン数 (inspectReferences の結果) */
    referenceTokens: number;
    /** 展開後のプロンプトの文字数 */
    promptCharacters: number;
};

/** 提供元またはモデルの期間限定割引。日時はタイムゾーン付き ISO 8601 で指定する */
export type SpecialPriceDefinition = {
    /** 開始日時を含む。省略時は開始済み */
    startsAt?: string;
    /** 終了日時を含まない。終了日が未公表なら省略する */
    endsAt?: string;
    note: string;
} & (
    | { kind: 'multiplier'; multiplier: number }
    | { kind: 'perSecond'; rates: Readonly<Record<string, number>> }
    | { kind: 'perSecondWithInputVideo'; outputRates: Readonly<Record<string, number>>; inputVideoRates?: Readonly<Record<string, number>> }
);

/** モデルが返す定価の内訳。割引・円換算とその注記は共通処理が付ける */
export type PriceBreakdown = { usd: number; tokens?: number; notes: string[] };

/** 1つのモデルの定義。能力・参照の検証・価格計算をこの中に閉じ込める */
export interface ModelDefinition {
    /** API やテイクに保存するモデルの識別子 */
    readonly id: string;
    /** 画面に出す名前 */
    readonly label: string;
    /** テイクのファイル名に入れる名前 (Take01_<fileLabel>.mp4) */
    readonly fileLabel: string;
    readonly capabilities: ModelCapabilities;
    /** 提供元の標準と異なる参照表記 */
    readonly formatReference?: ProviderDefinition['formatReference'];
    /**
     * 文字数だけでは判定できない入力制限を検証する。
     * @param prompt 参照チップと定型文を展開した送信全文
     */
    validatePrompt?(prompt: string, engine: EngineSettings, references: Composition['references'], context: ProviderContext): void | Promise<void>;
    /** 指定した場合は提供元の割引に優先する */
    readonly specialPrices?: readonly SpecialPriceDefinition[];
    /** 期限が記録されていない下書きの本生成期限を求める。
     * @param startedAt 提供元ごとの起算時刻 (Unix ミリ秒)
     * @returns 本生成の期限 (Unix ミリ秒)
     */
    readonly draftExpiresAt?: (startedAt: number) => number;
    /**
     * 参照の形式を検証し、課金に使う参照トークン数を求める
     * @param references 見積もりのために読み取った参照
     * @param engine 出力設定
     * @returns 参照トークン数
     */
    inspectReferences?(references: readonly ReferenceProbe[], engine: EngineSettings): Promise<{ referenceTokens: number }>;
    /**
     * 定価で見積もる
     * @param input 出力設定と参照の集計
     * @returns USD・クレジット・トークン数と注記
     */
    price(input: PricingInput): PriceBreakdown;
    /**
     * 完了後に提供元が返した使用量から割引前の実績額を求める
     * @param engine 出力設定
     * @param tokens 実績のトークン数
     * @param referenceVideoSeconds 参照動画の合計秒数
     * @returns 実績の USD
     */
    priceFromUsage?(engine: EngineSettings, tokens: number, referenceVideoSeconds: number): number;
}

/** アダプタの生成に渡す共通の文脈 */
export type ProviderContext = { config: Config; dataDirectory: string };

/** 1つの提供元の定義。モデルの一覧と、投入を受け持つアダプタの作り方を持つ */
export interface ProviderDefinition<Model extends ModelDefinition = ModelDefinition> {
    /** テイクに保存するエンジンの識別子 */
    readonly id: string;
    readonly label: string;
    /** 従量課金か (課金ありは2段階の承認を経て投入する) */
    readonly isBillable: boolean;
    readonly specialPrices?: readonly SpecialPriceDefinition[];
    readonly models: readonly Model[];
    /** 提供を終えたモデル。過去のテイクを読めるようにだけ残し、画面の選択肢には出さない */
    readonly retiredModels?: readonly string[];
    /**
     * プロンプト中の参照の表記を返す (省略時は @Image 1 の形)
     * @param kind 参照の種類
     * @param number 種類ごとの番号
     * @returns 送信する参照の表記
     */
    formatReference?(kind: ReferenceKind, number: number): string;
    /**
     * 投入を受け持つアダプタを作る
     * @param context 設定とデータの保存先
     * @returns アダプタ
     */
    createAdapter?(context: ProviderContext): EngineAdapter;
}
