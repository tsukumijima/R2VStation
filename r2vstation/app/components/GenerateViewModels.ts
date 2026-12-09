/**
 * 生成画面の部品が受け取るデータの形 (view model)
 *
 * 設計書 2章の Session.json・Composition・PromptDoc・Take の形に沿い、画面が表示と操作に使う項目だけを持つ。
 * サーバーの正本の型ではないので、loader で正本からこの形へ詰め替えて部品へ渡す。
 */

import type { SessionLoaderData } from '~/routes/projects.$projectId.sessions.$sessionId';
import type { BlockOverride } from '~/utils/blockOverrides';


/** ファイルの身元 (設計書 2.1)。参照の同一性の判定にだけ使う */
export interface FileIdentity {
    ino: string;
    dev: string;
    size: number;
    fingerprint: string;
}

/** 参照の種類 */
export type ReferenceKind = 'image' | 'video' | 'audio';

/** 参照欄に並ぶ1件の参照 */
export interface ReferenceItem {
    /** セッション内での参照の識別子 (Composition.references[].refId) */
    refId: string;
    kind: ReferenceKind;
    identity: FileIdentity;
    /** 作品の置き場からの相対パス */
    path: string;
    /** 表示するファイル名 */
    name: string;
    /** 格子とチップに出す小さいサムネイル (画像は縮小、動画は代表フレーム、音声は null) */
    thumbnailUrl: string | null;
    /** 大きいプレビューに出す画像 (画像は縮小した大きめの版、動画は代表フレーム)。null ならサムネイルを使う */
    previewUrl?: string | null;
    /** 動画と音声の長さ (秒) */
    durationSec?: number | null;
    /** 人が書いた説明文 */
    description?: string;
    /** 動画参照で元の音声を含めるか (false なら無劣化 Remux で音声を除去して送る。未指定は true) */
    includeAudio?: boolean;
    /** ファイルが見つからない (エクスプローラーで消された・動かされた) か */
    isMissing?: boolean;
}

/** 参照の上限 (エンジンの能力。設計書 4章の referenceLimits) */
export interface ReferenceLimits {
    image: number;
    video: number;
    audio: number;
    total: number;
    videoTotalSec: number;
    audioTotalSec: number;
}


// ***** プロンプト (設計書 2.4 の PromptDoc) *****

/** セッションのプロンプトの中の1要素。参照は refId で指す */
export type PromptInline = { type: 'text'; text: string } | { type: 'ref'; refId: string };

/** 定型文ブロックの中の1要素。ブロックはセッションをまたぐので、参照はファイルの身元で指す */
export type BlockInline = { type: 'text'; text: string } | { type: 'ref'; identity: FileIdentity; path: string };

/** プロンプトの区切り。本文の段落の並びか、定型文ブロックの差し込み (overrides はこのプロンプトだけ書き換えた段落) */
export type PromptSegment = { type: 'text'; paragraphs: PromptInline[][] } | { type: 'block'; blockId: string; overrides?: BlockOverride<BlockInline>[] };

/** セッションのプロンプト */
export interface PromptDoc {
    segments: PromptSegment[];
}

/** 定型文ブロック (Library/PromptBlocks/*.json) */
export interface PromptBlockItem {
    blockId: string;
    name: string;
    content: { paragraphs: BlockInline[][] };
    /** このブロックを使っているセッションの数 (元を編集するときに影響の範囲として出す) */
    usedSessionCount: number;
}


// ***** エンジンと見積もり *****

/** サーバーの能力の表の1件 (エンジンとモデルの組) */
type CapabilityEntry = SessionLoaderData['generation']['capabilities'][number];

/** エンジンとモデルの識別子は、サーバーの能力の表に合わせる (エンジンやモデルが増えても画面の型を直さずに済む) */
export type EngineId = CapabilityEntry['engineId'];
export type ModelId = CapabilityEntry['model'];

/** 生成の設定 (Composition.engine) */
export interface EngineSettings {
    engineId: EngineId;
    model: ModelId;
    resolution: string;
    ratio: string;
    duration: number;
    generateAudio: boolean;
    draft: boolean;
    /** 画像のセッションで1回に作る枚数 (動画では持たない) */
    imageCount?: ImageCount;
    /** 画像の品質 (品質を選べるモデルだけが持つ) */
    quality?: ImageQuality;
}

/** セッションの種類 */
export type SessionKind = 'video' | 'image';

/** タイル画像の寸法と、各フレームの矩形 (元のタイル画像の座標) と動画の中の時刻 (秒) */
export interface TileFrames {
    width: number;
    height: number;
    frames: { x: number; y: number; width: number; height: number; time: number }[];
}

/** 画像のセッションで1回に作る枚数 */
export type ImageCount = 1 | 2 | 4;

/** 画像の品質 */
export type ImageQuality = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 画像の品質の表示名 (OpenAI の段階の名前に合わせる) */
export const IMAGE_QUALITY_LABELS: Partial<Record<string, string>> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
};

/** モデルの能力 (エンジンとの組み合わせごと) */
export interface ModelCapability {
    model: ModelId;
    /** 表示名 (Seedance 2.5・H3 Max など) */
    label: string;
    resolutions: string[];
    ratios: string[];
    durations: { min: number; max: number };
    supportsAudio: boolean;
    /** 音声を切る設定がなく、必ず音声つきで生成するか (音の切り替えをオンに固定する) */
    isAudioAlwaysOn: boolean;
    supportsDraft: boolean;
    /** 展開後の文字数の上限 (上限が公表されていないエンジンは null) */
    promptMaxChars: number | null;
    referenceLimits: ReferenceLimits;
    /** プロンプトを空にしたまま生成できるか (公式仕様で省略できるモデルだけ true) */
    isPromptOptional: boolean;
    /** 参照が1件以上必要か */
    requiresReference: boolean;
    /** 1回に作れる画像の枚数 (動画のモデルは空) */
    imageCounts: number[];
    /** 選べる画像の品質 (品質を選べないモデルは空) */
    qualities: string[];
}

/** エンジンの選択肢 */
export interface EngineOption {
    engineId: EngineId;
    /** 表示名 (ModelArk・Runway Unlimited・Runway クレジット) */
    label: string;
    /** 従量課金か (課金ありは生成ボタンが2段階になる) */
    isBillable: boolean;
    models: ModelCapability[];
    /** 投入できない理由 (アダプタがまだないエンジン)。投入できるエンジンは null */
    unavailableReason: string | null;
}

/** 現在の入力での見積もり */
export interface CostEstimate {
    /** クレジットで課金するエンジンの消費クレジット (ModelArk は null) */
    credits: number | null;
    /** 円換算の額 */
    jpy: number;
    /** ドルの額 (ドルの記録がない古い見積もりは null) */
    usd: number | null;
    /** 円相場 (1 USD あたりの円) と、相場の日付 (YYYY-MM-DD) */
    fxRate: number | null;
    fxDate: string | null;
    /** 相場の取得元 (その日に取得した・保存済みの相場・設定の既定値)。円相場を使わない見積もりは null */
    fxSource: 'api' | 'cache' | 'default' | null;
    /** 相場を公開 API から取得した日 (YYYY-MM-DD) */
    fxFetchedOn: string | null;
    /** 見積もりの注記 (最低課金量が未公表など) */
    note: string | null;
}

/** 月の上限と実績 (上限なしなら limitJpy は null) */
export interface MonthlyBudget {
    limitJpy: number | null;
    /** 今月の実績額 */
    usedJpy: number;
    /** 投入済みでまだ完了していない分の見積もり (上限の判定に含める) */
    committedJpy: number;
}


// ***** セッションとテイク *****

export interface ProjectItem {
    projectId: string;
    name: string;
}

/** テイクの状態 (設計書 2.4 の Take.status。deleted は一覧に渡さない) */
type TakeStatus = 'reserved' | 'queued' | 'preparing' | 'submitting' | 'generating' | 'completed' | 'failed';

/** 評価の段階 (1 = 部分的に使える、2 = 使える、3 = 本命) */
export type AudioRatingValue = 1 | 2 | 3;
export type RatingValue = AudioRatingValue | 4 | 5;
export type RatingAxis = 'video' | 'audio';

/** 動画のカット単位の評価の段階 (1 = 不可、2 = 消極的、3 = 構成点はクリア、4 = 本命) */
export type CutRatingValue = 1 | 2 | 3 | 4;

/** カット単位の評価の段階の名前 */
export const CUT_RATING_LABELS: Record<CutRatingValue, string> = {
    1: '不可',
    2: '消極的',
    3: '構成点はクリア',
    4: '本命',
};

/** カットを検品した AI のレビュアー (Sol は機械的な要件検査、Opus と Neon は審美の採点) */
export type AgentReviewer = 'sol' | 'opus' | 'neon';

/** AI のレビュアーの表示名 */
export const AGENT_REVIEWER_LABELS: Record<AgentReviewer, string> = {
    sol: 'Sol',
    opus: 'Opus',
    neon: 'Neon',
};

/** 1つのカットに対する AI のレビュアー1人の採点と講評 */
export interface AgentCutReview {
    reviewer: AgentReviewer;
    /** 採点したモデルの識別子と推論の強さ */
    model: string;
    effort: string | null;
    /** Sol の機械的な要件検査の結果 (fatal は致命的な要件違反。Sol 以外は null) */
    gate: 'pass' | 'fatal' | null;
    rating: CutRatingValue | null;
    memo: string;
    /** 要件違反の項目と、根拠のフレーム番号 */
    violations: { criterion: string; frames: number[]; note: string }[];
    reviewedAt: string;
}

/** 動画テイクの1カットの境界と評価 */
export interface TakeCutItem {
    cutId: string;
    /** 表示上のカット番号 (C1 の 1。配列の順から求める) */
    number: number;
    /** 0始まりのフレーム番号の半開区間 [startFrame, endFrame) */
    startFrame: number;
    endFrame: number;
    startSec: number;
    endSec: number;
    /** 人間のカット評価とメモ */
    rating: CutRatingValue | null;
    memo: string;
    /** AI の合議評価と、Opus と Neon の採点が割れているか */
    agentRating: CutRatingValue | null;
    hasAgentSplit: boolean;
    agentReviews: AgentCutReview[];
}

export interface TakeItem {
    takeId: string;
    /** Take01 の 01 */
    number: number;
    version: number;
    status: TakeStatus;
    /** モデルの表示名 (Seedance 2.5 など) */
    modelLabel: string;
    /** エンジンの表示名 */
    engineLabel: string;
    resolution: string;
    ratio: string;
    duration: number;
    /** 音声ありで生成されたか (画像や不明時は null) */
    hasAudio?: boolean | null;
    /** HDR 変換など元素材からの変換注記 (該当なしは null) */
    conversionLabel?: string | null;
    isDraft: boolean;
    /** 手で置いた動画のテイク (エンジン設定を持たない) か */
    isManual: boolean;
    /** 投入の応答が失われ、エンジンが受け付けたか分からないまま止まっているか (自動では投入し直さない) */
    isSubmissionUnknown: boolean;
    recovery?: 'attach' | 'resume';
    /** Rejected フォルダにあるか */
    isRejected: boolean;
    /** 生成完了後に一度も人間が確認していないテイクか */
    isUnviewed: boolean;
    /** 生成した動画か画像のファイルそのもの */
    fileUrl: string | null;
    thumbnailUrl: string | null;
    /** タイル画像 (フレームの位置と時刻の記録があれば、カードの幅の縮小版と記録。なければ元の画像) */
    tile: { url: string; frames: TileFrames | null } | null;
    ratings: { video: RatingValue | null; audio: AudioRatingValue | null };
    /** 動画のカット (カット解析がまだ済んでいない動画と、画像は null) */
    cuts: TakeCutItem[] | null;
    /** AI の全体評価 (人間の評価とは別に記録する。AI の評価がなければ null) */
    agentRatings: { video: RatingValue | null; audio: AudioRatingValue | null } | null;
    /** 映像の全体評価を人間が手動で固定しているか (false ならカットの評価から自動で求めた値) */
    isVideoRatingManual: boolean;
    /** 人間と AI が同じ欄へ書き込んでいた改修前の全体評価か */
    isLegacyRating: boolean;
    memo: string;
    agentMemo: string;
    /** 送った全文 (展開後) */
    sentPrompt: string | null;
    submittedAt: string | null;
    /** エンジン側の状態 (順番待ちか生成中か。分からなければ null) */
    engineState: 'queued' | 'running' | null;
    /** エンジン側の順番待ちの何番目か (分からなければ null) */
    queuePosition: number | null;
    /** エンジンが自分の画面に出している進み具合 (0〜1。Runway だけ。分からなければ null) */
    engineProgress: number | null;
    /** 同じ条件で過去に完了したテイクの所要時間の中央値 (秒。目安がなければ null) */
    expectedSeconds: number | null;
    createdAt: string;
    /** 失敗の理由 (工程名と内容) */
    error: { step: string; message: string } | null;
    /** 本生成の元の下書きのテイク番号 */
    draftOfNumber: number | null;
    /** 同時に作った画像の組の識別子 (動画と手で置いたテイクは null) */
    groupId: string | null;
    /** 組の中の何枚目か (1 始まり。組でなければ null) */
    groupIndex: number | null;
    /** 組の枚数 (組でなければ null) */
    groupSize: number | null;
    /** 画像の品質 (品質を選べないモデルと動画は null) */
    quality: string | null;
    /** 生成した時刻、または手動テイクを追加した時刻 */
    timestamp: string;
    /** 生成が終わった時刻 (提供元の完了、なければ取り込みの完了。完了していなければ null) */
    completedAt: string | null;
    /** 生成にかかった時間 (秒。完了していないか記録が足りなければ null) */
    generationDurationSeconds: number | null;
    /** 情報のダイアログに出す内部の記録 */
    details: TakeDetails;
}

/** テイクの内部の記録 (情報のダイアログに出す。正本の Take の項目をそのまま詰める) */
export interface TakeDetails {
    origin: 'generated' | 'manual';
    /** テイクを作った時刻 */
    createdAt: string;
    /** 承認した時刻と経路と、自律生成ポリシーの枠内で投入したか */
    approvedAt: string | null;
    approvalVia: 'ui' | 'mcp' | null;
    isAutoPolicy: boolean;
    approvalEstimateJpy: number | null;
    /** 投入した時刻 */
    submittedAt: string | null;
    /** 提供元が生成を終えた時刻 */
    providerCompletedAt: string | null;
    /** 提供元から結果を取得できるようになった時刻 */
    resultAvailableAt: string | null;
    /** 結果を作品フォルダへ取り込み終えた時刻 */
    completedAt: string | null;
    engineId: string | null;
    modelId: string | null;
    /** 提供元のジョブの識別子 */
    engineJobId: string | null;
    /** 画面から投入したときの冪等の識別子と、承認の要求の識別子 */
    clientRequestId: string | null;
    approvalRequestId: string | null;
    queueKey: string | null;
    /** エンジン側の状態と順番と進み具合 */
    engineStatus: 'queued' | 'running' | null;
    queuePosition: number | null;
    progress: number | null;
    /** 料金の記録 (記録がなければ null) */
    cost: {
        billingId: string | null;
        estimatedJpy: number;
        actualJpy: number | null;
        usd: number | null;
        credits: number | null;
        tokens: number | null;
        fxRate: number;
        fxDate: string;
        fxSource: 'api' | 'cache' | 'default' | null;
        fxFetchedOn: string | null;
        note: string | null;
        referenceVideoSeconds: number | null;
    } | null;
    /** 課金が確定していないか (提供元の応答が途切れたなど) */
    isChargeUncertain: boolean;
    /** 生成したファイル (セッションのフォルダからの名前と、作品の置き場からのパスと身元) */
    file: { name: string; path: string | null; size: number; identity: FileIdentity; isIdentityPending: boolean } | null;
    tile: { name: string; path: string | null } | null;
    /** 送った参照 (記録したパスと、身元から求めた今の場所) */
    references: { kind: ReferenceKind; path: string; currentPath: string | null; includeAudio: boolean }[];
    /** Runway 履歴から取り込んだテイクの来歴 */
    runwaySource: { model: string; mode: string | null; taskId: string; assetId: string; createdAt: string; conversion: string | null } | null;
    /** 失敗の記録 (工程名・内容・画面の記録のパス) */
    error: { step: string; message: string; screenshot: string | null } | null;
}

/** セッションの事前検品要件の現行版 (検品で照らし合わせる必須要素・致命的な NG・加点と減点の要素・カットごとの期待内容) */
export interface QcCriteriaItem {
    /** 版番号 (まだ一度も保存していなければ null) */
    version: number | null;
    /** 凍結した版か (凍結した版を編集すると、サーバーが新しい版として保存する) */
    isFrozen: boolean;
    updatedAt: string | null;
    mustHavePositive: string[];
    mustAvoidNegative: string[];
    niceToHavePositive: string[];
    niceToHaveNegative: string[];
    /** カットごとの期待内容。参照はファイルの身元とパスで指し、画面では編集せずにそのまま送り返す */
    cutExpectations: { cutNumber: number; summary: string; references: { identity: FileIdentity; path: string }[] }[];
}

/** 事前検品要件のうち画面で編集して保存する項目 */
export type QcCriteriaInput = Omit<QcCriteriaItem, 'version' | 'isFrozen' | 'updatedAt'>;

/** セッションの設計意図の現行版 (プロンプトに書かない感情の背景・所作や参照を選んだ理由・あえて省いた要素) */
export interface DesignIntentItem {
    /** 版番号 (まだ一度も保存していなければ null) */
    version: number | null;
    /** 生成に使って凍結した版か (凍結した版を編集すると、サーバーが新しい版として保存する) */
    isFrozen: boolean;
    updatedAt: string | null;
    /** 最後に書き込んだのが画面 (人間) か MCP (AI エージェント) か */
    updatedVia: 'ui' | 'mcp' | null;
    text: string;
}

/** 下書きの本生成で選べる解像度と、その見積もり */
export interface FinalizeOption {
    resolution: string;
    estimateJpy: number;
    estimateUsd: number | null;
    isBillable: boolean;
}

/** 承認待ちの予約と待ち行列の1件 */
export interface ApprovalItem {
    takeId: string;
    status: 'reserved' | 'queued';
    projectName: string;
    sessionName: string;
    takeNumber: number;
    engineLabel: string;
    modelLabel: string;
    resolution: string;
    ratio: string;
    duration: number;
    /** 画像の組の枚数 (動画は null) */
    imageCount: number | null;
    isDraft: boolean;
    /** 送るプロンプトの全文 (行では冒頭だけを出し、開くと全文を出す) */
    prompt: string;
    /** 送る参照 (種類ごとの番号と縮小画像) */
    references: { label: string; kind: 'image' | 'video' | 'audio'; name: string; thumbnailUrl: string | null; isMissing: boolean }[];
    /** そのテイクを開く URL (作品・セッションが分からないときは null) */
    takePath: string | null;
    estimateJpy: number;
    /** 見積もりのドルの額 (ドルの記録がない予約は null) */
    estimateUsd: number | null;
    /** どこから来た予約か */
    via: 'ui' | 'mcp';
    /** 投入できない理由 (アダプタがまだないエンジンの予約)。投入できるなら null */
    unavailableReason: string | null;
    createdAt: string;
}


/**
 * テイクの表示名を「Take03」の形にする。2枚以上の画像の組は、組の中の順を a〜d で付ける (Take03b)
 *
 * @param take テイク番号と、画像の組の中の順と枚数
 * @returns 表示名
 */
export function formatTakeName(take: { number: number; groupIndex?: number | null; groupSize?: number | null }): string {
    const name = `Take${String(take.number).padStart(2, '0')}`;
    // 1枚だけの組はファイル名にも a を付けないので、表示も番号だけにする
    if (take.groupIndex === null || take.groupIndex === undefined || (take.groupSize ?? 1) <= 1) {
        return name;
    }
    return `${name}${String.fromCharCode(96 + take.groupIndex)}`;
}
