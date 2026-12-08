import { MediaAnalysisQueue } from '~/.server/cuts/queue';

import type { EngineAdapter } from '~/.server/engines/adapter';
import type { GenerationRunner } from '~/.server/generation';
import type { Operations } from '~/.server/operations';


/** 投入処理が扱う正本の1件 */
export type GenerationEntry = Awaited<ReturnType<Operations['listGenerationTakes']>>[number];

/** テストから直接呼ぶ GenerationRunner の内部。常駐の周期を待たずに1回分の処理を進めるために使う */
export interface GenerationRunnerInternals {
    running: Map<string, Promise<void>>;
    pollRetryAt: Map<string, number>;
    downloadFailures: Map<string, number>;
    timer?: ReturnType<typeof setTimeout>;
    dispatch(): Promise<void>;
    run(entry: GenerationEntry, adapter: Partial<EngineAdapter>): Promise<void>;
}

/** GenerationRunner の内部をテストから扱える型で返す。
 * @param runner 対象の投入処理
 * @returns 同じインスタンスの内部
 */
export function runnerInternals(runner: GenerationRunner): GenerationRunnerInternals {
    return runner as unknown as GenerationRunnerInternals;
}

/** テストから直接呼ぶ MediaAnalysisQueue の内部。常駐の解析ループを待たずに1本ずつ解析するために使う */
export interface MediaAnalysisQueueInternals {
    failures: Map<string, { fingerprint: string; attempts: number; retryAt: number }>;
    processNext(): Promise<boolean>;
}

/** 解析ループを起動せずに、操作層を渡したメディア解析キューを作る。
 * @param operations 対象の操作層
 * @param dataDirectory タイルの一時保存先を置くデータディレクトリ
 * @returns 1本ずつ解析を進められるキューの内部
 */
export function createAnalysisQueue(operations: Operations, dataDirectory: string): MediaAnalysisQueueInternals {
    const queue = new MediaAnalysisQueue();
    // start() を呼ぶと解析ループが動き出すため、ループが使う操作層とデータディレクトリだけを渡す
    Object.assign(queue, { operations, context: { dataDirectory } });
    return queue as unknown as MediaAnalysisQueueInternals;
}

/** テストから直接呼ぶ Operations の内部 */
export interface OperationsInternals {
    checkGenerationBudget(estimatedJpy: number, approvedEstimateJpy: number | undefined, isBillable: boolean): Promise<void>;
}

/** Operations の内部をテストから扱える型で返す。
 * @param operations 対象の操作層
 * @returns 同じインスタンスの内部
 */
export function operationsInternals(operations: Operations): OperationsInternals {
    return operations as unknown as OperationsInternals;
}

/** 待ち行列を1回処理し、始まった投入・完了確認・取り込みが終わるまで待つ。
 * @param runner 対象の投入処理
 */
export async function dispatchOnce(runner: GenerationRunner): Promise<void> {
    const internals = runnerInternals(runner);
    await internals.dispatch();
    await Promise.all([...internals.running.values()]);
}

/** 操作層に登録されたアダプタを、テスト用の実装へ差し替える。
 * @param operations 対象の操作層
 * @param adapter 差し替えるアダプタ (使う処理だけを実装する)
 */
export function replaceAdapter(operations: Operations, adapter: Partial<EngineAdapter> & { id: string }): void {
    const index = operations.adapters.findIndex((item) => item.id === adapter.id);
    operations.adapters.splice(index === -1 ? operations.adapters.length : index, index === -1 ? 0 : 1, adapter as EngineAdapter);
}
