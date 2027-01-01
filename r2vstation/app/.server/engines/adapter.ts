import type { ReferenceDelivery } from '~/.server/engines/references';
import type { Composition, Take } from '~/.server/schema';

export type ReferencePreparation = { delivery: ReferenceDelivery; signal: AbortSignal; engine?: Composition['engine'] };
export type PreparedReference = { kind: Composition['references'][number]['kind']; url: string; panels?: string[] };
export type GenerationConnection = NonNullable<NonNullable<Take['job']>['connection']>;
export type SubmissionReceipt = { engineJobId: string; connection?: GenerationConnection };
export type StartSubmission = () => Promise<void>;
export type PollResult = {
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown';
    queuePosition?: number; progress?: number;
    videoUrl?: string; draftVideoID?: string; draftExpiresAt?: number; tokens?: number; error?: string;
    imageUrls?: (string | null)[]; imageErrors?: (string | null)[]; failedImageIndexes?: number[];
    isChargeUncertain?: boolean; hasPendingImages?: boolean;
    actualUsd?: number; usage?: Record<string, unknown>; providerCompletedAt?: string;
};
/** 通信の回復を待ってから、同じ処理を再試行できるエラー。 */
export class TransientPollError extends Error {
    readonly retryAfterMs?: number;

    /**
     * @param message エラーメッセージ
     * @param options 原因例外と次回再試行までの待機ミリ秒
     */
    constructor(message: string, options?: ErrorOptions & { retryAfterMs?: number }) {
        super(message, options);
        this.retryAfterMs = options?.retryAfterMs;
    }
}

/** 受付の有無を確定できず、自動再投入してはいけない通信の失敗。 */
export class SubmissionUnknownError extends Error {}

/** 投入と結果の取得を、画面や常駐処理から独立させるアダプタ。 */
export interface EngineAdapter {
    id: string;
    /** 投入の応答までが生成時間になる同期型の API か (画像 API)。投入前に開始時刻を記録する */
    readonly isSynchronous?: boolean;
    /**
     * 固定した参照を、送信先が受け付ける data URI や公開 URL にする
     * @param references 固定した参照の並び
     * @param context この投入が所有する動画の配信口と終了通知
     * @returns API に送る参照
     */
    prepareReferences?(references: Composition['references'], context: ReferencePreparation): Promise<PreparedReference[]>;
    submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission): Promise<SubmissionReceipt>;
    poll(engineJobId: string, signal: AbortSignal, connection?: GenerationConnection, take?: Take): Promise<PollResult>;
    /** 動画の配信形式が結果ごとに異なる場合は、取り込みに使う拡張子を返す */
    download(url: string, destination: string, signal: AbortSignal): Promise<void | '.mp4' | '.mov'>;
    recoverSubmission?(takeID: string, signal: AbortSignal, take?: Take): Promise<SubmissionReceipt | undefined>;
    confirmSubmission?(takeID: string, engineJobId: string): Promise<void>;
}
