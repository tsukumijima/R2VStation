import type { AgentCutReviewEntry } from '~/.server/schema';

/**
 * カットの最新の検品基準に揃え、同一モデルの再検品は最後の記録だけを合議と表示に使う。
 * @param reviews カットの検品記録
 * @returns モデルごとの最新の検品記録
 */
export function activeCutReviews(reviews: readonly AgentCutReviewEntry[]): AgentCutReviewEntry[] {
    const latestVersion = Math.max(0, ...reviews.map(review => review.qcCriteriaVersion ?? 0));
    const latest = new Map<string, AgentCutReviewEntry>();
    for (const review of reviews) {
        if ((review.qcCriteriaVersion ?? 0) === latestVersion) latest.set(review.model, review);
    }
    return [...latest.values()];
}
