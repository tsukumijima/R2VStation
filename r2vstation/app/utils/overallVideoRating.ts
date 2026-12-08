/**
 * カット評価の並びから、テイク全体の映像評価 (5段階) を決定論的に算出する
 *
 * 平均を取ると1カットだけ突出して良いテイクが埋もれるため、良いカットの数で段階を決める。
 * 人間の全体評価には人間のカット評価だけを、AI の全体評価には AI の合議評価だけを渡す。
 * サーバーの評価の算出 (ratings.ts) と、画面の楽観的な更新の両方で同じ規則を使う。
 *
 * @param ratings テイク内の全カットの評価 (1〜4、未評価は null)
 * @returns 全体の映像評価 (1〜5。全カット未評価なら null)
 */
export function computeOverallVideoRating(ratings: readonly (1 | 2 | 3 | 4 | null)[]): 1 | 2 | 3 | 4 | 5 | null {
    const rated = ratings.filter((rating): rating is 1 | 2 | 3 | 4 => rating !== null);
    // 評価済みのカットが1つもなければ全体も未評価にする
    if (rated.length === 0) return null;
    const fourCount = rated.filter((rating) => rating === 4).length;
    const threeCount = rated.filter((rating) => rating === 3).length;
    // 1カットだけのテイクは、そのカットが本命なら全体でも最高評価にする
    if (fourCount >= 2 || fourCount >= 1 && threeCount >= 2 || ratings.length === 1 && ratings[0] === 4) return 5;
    // 本命のカットが1つでもあれば、ほかのカットが不可でも星4を下回らない
    if (fourCount >= 1) return 4;
    if (threeCount >= 1) return 3;
    return Math.max(...rated) === 2 ? 2 : 1;
}
