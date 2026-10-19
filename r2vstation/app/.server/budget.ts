import { z } from 'zod';

import { capabilities } from '~/.server/engines/capabilities';
import { readJSON } from '~/.server/fs';
import { generationBillingID } from '~/.server/schema';

import type { Take } from '~/.server/schema';

export const deletedBudgetSchema = z.object({ entries: z.array(z.object({
    id: z.string(), chargedAt: z.string(), estimatedJpy: z.number(), actualJpy: z.number().optional(),
    isPending: z.boolean(), isUnsettled: z.boolean(),
})) });
type BudgetEntry = z.infer<typeof deletedBudgetSchema>['entries'][number];

/** テイクから、月の計上に必要な項目だけを取り出す。
 * @param take 計上するテイク
 * @returns 計上する記録。見積もりのないテイクは undefined
 */
export function generationBudgetEntry(take: Take): BudgetEntry | undefined {
    if (!take.cost) return undefined;
    return {
        id: generationBillingID(take), chargedAt: take.job?.completedAt ?? take.job?.submittedAt ?? take.createdAt,
        estimatedJpy: take.cost.estimatedJpy, actualJpy: take.cost.actualJpy,
        isPending: ['queued', 'submitting', 'generating'].includes(take.status) || (take.status === 'failed' && take.job?.error?.step === 'poll'),
        isUnsettled: !!(take.engine && capabilities(take.engine).isBillable && take.job?.completedAt),
    };
}

/** 削除したセッションの計上記録を読む。
 * @param filePath 記録のパス
 * @returns 記録がなければ空の一覧
 */
export async function readDeletedBudget(filePath: string): Promise<BudgetEntry[]> {
    try { return (await readJSON(filePath, deletedBudgetSchema)).entries; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return [];
    }
}

/** 同じ生成は、実績額、投入済みの見積もりの順に優先して1件にまとめる。
 * @param entries 現在と削除済みの計上記録
 * @returns 生成ごとの記録
 */
export function mergeBudgetEntries(entries: BudgetEntry[]): BudgetEntry[] {
    const unique = new Map<string, BudgetEntry>();
    for (const entry of entries) {
        const previous = unique.get(entry.id);
        // 複製側が承認待ちでも、確定額と投入済みの計上を優先する
        if (previous?.actualJpy !== undefined && entry.actualJpy === undefined) continue;
        if (previous?.isPending && entry.actualJpy === undefined && !entry.isPending && !entry.isUnsettled) continue;
        unique.set(entry.id, entry);
    }
    return [...unique.values()];
}
