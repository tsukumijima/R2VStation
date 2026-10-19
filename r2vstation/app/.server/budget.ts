import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { capabilities } from '~/.server/engines/capabilities';
import { readJSON, recycle, serialize, writeJSON } from '~/.server/fs';
import { generationBillingID } from '~/.server/schema';

import type { Take } from '~/.server/schema';

export const budgetLedgerSchema = z.object({ schemaVersion: z.literal(1), entries: z.array(z.object({
    id: z.string(), submissionID: z.string(), provider: z.string(), engineJobId: z.string().optional(),
    approvedAt: z.string(), submittedAt: z.string().optional(), completedAt: z.string().optional(),
    estimatedJpy: z.number(), actualJpy: z.number().optional(), phase: z.enum(['pending', 'completed', 'released']),
})) });
type BudgetEntry = z.infer<typeof budgetLedgerSchema>['entries'][number];

/** テイクから、月の計上に必要な項目だけを取り出す。
 * @param take 計上するテイク
 * @returns 計上する記録。承認待ちと課金のないテイクは undefined
 */
export function generationBudgetEntry(take: Take): BudgetEntry | undefined {
    if (!take.cost || !take.engine || !capabilities(take.engine).isBillable || take.status === 'reserved') return undefined;
    // 未承認の予約を取り消した履歴も、課金の台帳から外す
    if (take.status === 'deleted' && !take.approval && !take.job) return undefined;
    const isPending = ['queued', 'submitting', 'generating'].includes(take.status) || (take.status === 'failed' && take.job?.error?.step === 'poll');
    return {
        id: generationBillingID(take), submissionID: take.id, provider: take.engine.engineId, engineJobId: take.job?.engineJobId,
        approvedAt: take.approval?.approvedAt ?? take.job?.submittedAt ?? take.createdAt,
        submittedAt: take.job?.submittedAt, completedAt: take.job?.completedAt,
        estimatedJpy: take.cost.estimatedJpy, actualJpy: take.cost.actualJpy,
        phase: take.job?.completedAt ? 'completed' : isPending ? 'pending' : 'released',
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
 * @param shouldImportOnlyMissing 起動時の取り込みで、既存の計上を保持するか
 */
export async function recordBudgetEntries(dataDirectory: string, entries: BudgetEntry[], shouldImportOnlyMissing = false): Promise<void> {
    if (!entries.length) return;
    const filePath = path.join(dataDirectory, 'budget/ledger.json');
    await serialize(filePath, async () => {
        const ledger = await readBudgetLedger(dataDirectory);
        const before = JSON.stringify(ledger);
        // 起動時に複製を初めて読む場合も、実績額と完了の記録を先に取り込む
        const ordered = shouldImportOnlyMissing ? [...entries].sort((left, right) => Number(right.actualJpy !== undefined) - Number(left.actualJpy !== undefined) || Number(right.phase === 'completed') - Number(left.phase === 'completed')) : entries;
        for (const entry of ordered) {
            const index = ledger.findIndex((previous) => previous.provider === entry.provider && (previous.id === entry.id || previous.submissionID === entry.submissionID ||
                (previous.engineJobId !== undefined && previous.engineJobId === entry.engineJobId)));
            if (index < 0) ledger.push(entry);
            // 起動時は既存の台帳を保持し、通常の状態更新だけを反映する
            else if (!shouldImportOnlyMissing) ledger[index] = { ...entry, approvedAt: ledger[index].approvedAt, actualJpy: entry.actualJpy ?? ledger[index].actualJpy };
        }
        if (JSON.stringify(ledger) !== before) await writeJSON(filePath, budgetLedgerSchema, { schemaVersion: 1, entries: ledger });
    });
}

/** 既存の履歴を台帳へ移し、移行が済んだ旧削除記録をごみ箱へ送る。
 * @param dataDirectory サーバーのデータ保存先
 * @param entries 既存テイクの計上記録
 */
export async function initializeBudgetLedger(dataDirectory: string, entries: BudgetEntry[]): Promise<void> {
    const filePath = path.join(dataDirectory, 'budget/deleted.json');
    let source: string;
    try { source = await readFile(filePath, 'utf8'); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await recordBudgetEntries(dataDirectory, entries, true);
        return;
    }
    // 旧形式の記録を台帳の形式へ変換し、保存前にスキーマで検証する
    const legacy = JSON.parse(source) as { entries: { id: string; chargedAt: string; estimatedJpy: number; actualJpy?: number; isPending: boolean; isUnsettled: boolean }[] };
    const legacyEntries = legacy.entries.map((entry) => {
        const [provider, engineJobId] = JSON.parse(entry.id) as [string, string];
        const isCompleted = entry.actualJpy !== undefined || entry.isUnsettled;
        return { id: entry.id, submissionID: engineJobId, provider, engineJobId, approvedAt: entry.chargedAt, submittedAt: entry.chargedAt,
            completedAt: isCompleted ? entry.chargedAt : undefined, estimatedJpy: entry.estimatedJpy, actualJpy: entry.actualJpy,
            phase: isCompleted ? 'completed' : entry.isPending ? 'pending' : 'released' };
    });
    await recordBudgetEntries(dataDirectory, budgetLedgerSchema.parse({ schemaVersion: 1, entries: [...legacyEntries, ...entries] }).entries, true);
    await recycle([filePath]);
}
