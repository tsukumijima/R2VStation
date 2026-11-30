import type { capabilities, EngineSettings } from '~/.server/engines/capabilities';
import type { estimateCost } from '~/.server/engines/pricing';
import type { formatReference } from '~/.server/engines/prompt';
import type { Composition, Take } from '~/.server/schema';

export type PreparedReference = { kind: Composition['references'][number]['kind']; url: string };
export type GenerationProject = { id: string; name: string; path: string; sessionID: string };
export type GenerationConnection = NonNullable<NonNullable<Take['job']>['connection']>;
export type SubmissionReceipt = { engineJobId: string; connection?: GenerationConnection };
export type StartSubmission = () => Promise<void>;
export type PollResult = {
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown';
    queuePosition?: number; progress?: number;
    videoUrl?: string; tokens?: number; error?: string;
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

/** 投入と結果の取得を、画面や常駐処理から独立させるアダプタ。 */
export interface EngineAdapter {
    id: EngineSettings['engineId'];
    capabilities: typeof capabilities;
    formatReference: typeof formatReference;
    estimate: typeof estimateCost;
    submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, project?: GenerationProject, startSubmission?: StartSubmission): Promise<SubmissionReceipt>;
    poll(engineJobId: string, signal: AbortSignal, connection?: GenerationConnection, take?: Take): Promise<PollResult>;
    download(url: string, destination: string, signal: AbortSignal): Promise<void>;
    recoverSubmission?(takeID: string, signal: AbortSignal, take?: Take): Promise<SubmissionReceipt | undefined>;
    confirmSubmission?(takeID: string, engineJobId: string): Promise<void>;
}
