import type { AgentCutReviewEntry } from '~/.server/schema';

/**
 * 検品記録のスラグを、ブランドの表記を保ったモデル名に整形する
 * @param model 検品モデルのスラグ
 * @param brand ブランド名
 * @returns 講評と採点の内訳に表示するモデル名
 */
export function formatReviewModelName(model: string, brand: string): string {
    // 整形済みの表示名や独自の記号を含む名前はそのまま返す
    if (!/^[a-z0-9.]+(?:-[a-z0-9.]+)*$/i.test(model)) return model;

    const words = model.split('-').map((word, index) => {
        // DeepSeek などの固有の大文字表記は検品者が指定したブランド名から復元する
        if (index === 0 && word.toLowerCase() === brand.toLowerCase()) return brand;
        if (/^(gpt|glm|llm|vl|tts|asr|r2v)$/i.test(word)) return word.toUpperCase();
        return word.charAt(0).toUpperCase() + word.slice(1);
    });
    // GPT と直後のバージョンの間だけハイフンを残す
    return words.join(' ').replace(/\bGPT (?=\d)/g, 'GPT-');
}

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
