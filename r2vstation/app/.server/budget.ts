import path from 'node:path';

import { z } from 'zod';

import { findProvider } from '~/.server/engines/providers';
import { readJSON, serialize, writeJSON } from '~/.server/fs';
import { generationBillingID } from '~/.server/schema';

import type { Take } from '~/.server/schema';

export const budgetLedgerSchema = z.object({ schemaVersion: z.literal(1), entries: z.array(z.object({
    id: z.string(), submissionID: z.string(), provider: z.string(), engineJobId: z.string().optional(),
    approvedAt: z.string(), submittedAt: z.string().optional(), completedAt: z.string().optional(),
    providerCompletedAt: z.string().optional(), resultAvailableAt: z.string().optional(),
    isChargeUncertain: z.boolean().optional(),
    estimatedJpy: z.number(), actualJpy: z.number().optional(), phase: z.enum(['pending', 'completed', 'released']),
})) });
type BudgetEntry = z.infer<typeof budgetLedgerSchema>['entries'][number];

/** テイクから、月の計上に必要な項目だけを取り出す。
 * @param take 計上するテイク
 * @returns 計上する記録。承認待ちと課金のないテイクは undefined
 */
export function generationBudgetEntry(take: Take): BudgetEntry | undefined {
    if (!take.cost || !take.engine || take.status === 'reserved') return undefined;
    // 提供終了後も当時の課金履歴を取り込めるよう、現行モデルの能力表には照会しない
    if (!(findProvider(take.engine.engineId)?.isBillable ?? (take.engine.engineId === 'runway-credits'))) return undefined;
    // 未承認の予約を取り消した履歴も、課金の台帳から外す
    if (take.status === 'deleted' && !take.approval && !take.job) return undefined;
    const isPending = ['queued', 'preparing', 'submitting', 'generating'].includes(take.status) ||
        (take.status === 'failed' && ['poll', 'download', 'import', 'retrieve'].includes(take.job?.error?.step ?? ''));
    return {
        id: generationBillingID(take), submissionID: take.id, provider: take.engine.engineId, engineJobId: take.job?.engineJobId,
        approvedAt: take.approval?.approvedAt ?? take.job?.submittedAt ?? take.createdAt,
        submittedAt: take.job?.submittedAt, completedAt: take.job?.completedAt, providerCompletedAt: take.job?.providerCompletedAt,
        resultAvailableAt: take.job?.resultAvailableAt,
        isChargeUncertain: take.job?.isChargeUncertain,
        estimatedJpy: take.cost.estimatedJpy, actualJpy: take.cost.actualJpy,
        phase: take.job?.providerCompletedAt || take.job?.resultAvailableAt || take.job?.completedAt ? 'completed' : isPending ? 'pending' : 'released',
    };
}

/** 作品フォルダから独立した台帳を読む。
 * @param dataDirectory サーバーのデータ保存先
 * @returns 台帳がなければ空の一覧
 */
export async function readBudgetLedger(dataDirectory: string): Promise<BudgetEntry[]> {
    try { return (await readJSON(path.join(dataDirectory, 'budget/ledger.json'), budgetLedgerSchema)).entries; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return [];
    }
}

/** 承認・受付・完了・失敗の記録を、同じ生成の台帳へ反映する。
 * @param dataDirectory サーバーのデータ保存先
 * @param entries 変化した課金の記録
 */
export async function recordBudgetEntries(dataDirectory: string, entries: BudgetEntry[]): Promise<void> {
    if (!entries.length) return;
    const filePath = path.join(dataDirectory, 'budget/ledger.json');
    await serialize(filePath, async () => {
        const ledger = await readBudgetLedger(dataDirectory);
        const before = JSON.stringify(ledger);
        for (const entry of entries) {
            const index = ledger.findIndex((previous) => previous.provider === entry.provider && (previous.id === entry.id || previous.submissionID === entry.submissionID ||
                (previous.engineJobId !== undefined && previous.engineJobId === entry.engineJobId)));
            if (index < 0) ledger.push(entry);
            // 複製したテイクは元の行を上書きせず、元の生成が後から見つかったときは正本の内容に揃える
            else if (entry.submissionID === ledger[index].submissionID || entry.submissionID === entry.id) {
                ledger[index] = { ...entry, approvedAt: ledger[index].approvedAt, actualJpy: entry.actualJpy ?? ledger[index].actualJpy };
            }
        }
        if (JSON.stringify(ledger) !== before) await writeJSON(filePath, budgetLedgerSchema, { schemaVersion: 1, entries: ledger });
    });
}
