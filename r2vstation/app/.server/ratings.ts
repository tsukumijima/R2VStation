import type { AgentCutReviewEntry, CutRating, Ratings, Session, Take, UndoEntry } from '~/.server/schema';

/** 評価済みのカット評価 (1〜4) */
type RatedCut = Exclude<CutRating, null>;

/** カット評価の並びから、テイク全体の映像評価 (5段階) を決定論的に算出する。
 * 平均を取ると1カットだけ突出して良いテイクが埋もれるため、良いカットの数で段階を決める。
 * 人間の全体評価には人間のカット評価だけを、AI の全体評価には AI の合議評価だけを渡す。
 * @param ratings テイク内の全カットの評価 (未評価は null)
 * @returns 全体の映像評価 (全カット未評価なら null)
 */
export function computeOverallVideoRating(ratings: readonly CutRating[]): Ratings['video'] {
    const rated = ratings.filter((rating): rating is RatedCut => rating !== null);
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

/** カット内の AI レビュアー記録から、合議の計算に使う最新の検品基準版に属する記録だけを抽出する。
 * 基準版が記録された採点がある場合は最大の版番号のものだけを揃え、異なる基準で付けた点数が混ざるのを防ぐ。
 * @param agentReviews カットの AI レビュアーの記録
 * @returns 合議の計算対象となる記録
 */
function activeCriteriaReviews(agentReviews: readonly AgentCutReviewEntry[]): readonly AgentCutReviewEntry[] {
    const versions = agentReviews.map((review) => review.qcCriteriaVersion).filter((version): version is number => version !== undefined);
    if (versions.length === 0) return agentReviews;
    const latestVersion = Math.max(...versions);
    return agentReviews.filter((review) => review.qcCriteriaVersion === latestVersion);
}

/** AI レビュアーの記録から、1カットの AI の合議評価を算出する。
 * Sol は機械的な要件検査だけを担い、審美の採点は Opus と Neon の保守的な最小値を取る。
 * 同じレビュアーの記録が複数ある場合は、検品し直した最新の記録として配列の最後のものを使う。
 * @param agentReviews カットの AI レビュアーの記録
 * @param options 計算の前提 (全カットが Sol で致命的違反となり第2段を省いたか)
 * @returns 合議評価と、Opus と Neon の採点が2段階以上割れているか
 */
export function computeAgentCutConsensus(
    agentReviews: readonly AgentCutReviewEntry[],
    options?: { isAllCutsFatal?: boolean },
): { agentRating: CutRating; hasAgentSplit: boolean } {
    const scopedReviews = activeCriteriaReviews(agentReviews);
    const latestRating = (reviewer: AgentCutReviewEntry['reviewer']) => scopedReviews.filter((review) => review.reviewer === reviewer).at(-1)?.rating ?? null;
    const isSolFatal = scopedReviews.filter((review) => review.reviewer === 'sol').at(-1)?.gate === 'fatal';
    const opusRating = latestRating('opus');
    const neonRating = latestRating('neon');
    const hasAgentSplit = opusRating !== null && neonRating !== null && Math.abs(opusRating - neonRating) >= 2;
    const aestheticRatings = [opusRating, neonRating].filter((rating): rating is RatedCut => rating !== null);
    // 審美の採点がまだないカットは、全カットが Sol で致命的違反となり第2段を省いたときだけ不可 (星1) に確定する
    if (aestheticRatings.length === 0) return { agentRating: options?.isAllCutsFatal === true && isSolFatal ? 1 : null, hasAgentSplit };
    const minimumRating = Math.min(...aestheticRatings) as RatedCut;
    // 致命的な要件違反があるカットは、審美の採点が高くても消極的 (星2) を上限にする
    return { agentRating: isSolFatal ? Math.min(2, minimumRating) as RatedCut : minimumRating, hasAgentSplit };
}

/** カットの評価から派生する値 (カットの AI 合議評価・AI の全体評価・人間の全体評価) を算出し直す。
 * カット解析前のテイク (cuts がない) は算出の元がないため、記録済みの評価をそのまま残す。
 * @param take 算出し直すテイク (直接書き換える)
 * @param sessionKind テイクを含むセッションの種類
 */
export function recomputeDerivedRatings(take: Take, sessionKind: Session['kind']): void {
    if (take.cuts === undefined) return;
    const isAllCutsFatal = take.cuts.length > 0 && take.cuts.every((cut) => activeCriteriaReviews(cut.agentReviews).filter((review) => review.reviewer === 'sol').at(-1)?.gate === 'fatal');
    for (const cut of take.cuts) Object.assign(cut, computeAgentCutConsensus(cut.agentReviews, { isAllCutsFatal }));
    const agentVideoRating = computeOverallVideoRating(take.cuts.map((cut) => cut.agentRating));
    // AI の評価が1つもないテイクには agentRatings を作らない。音声の AI 評価はカットから算出しないので維持する
    if (take.agentRatings !== undefined || agentVideoRating !== null) take.agentRatings = { video: agentVideoRating, audio: take.agentRatings?.audio ?? null };
    // 人間が全体評価を手動で固定していない動画テイクだけ、人間のカット評価から全体評価を算出する (AI の評価は混ぜない)
    if (sessionKind === 'video' && take.isVideoRatingManual !== true) {
        take.ratings.video = computeOverallVideoRating(take.cuts.map((cut) => cut.rating));
        // 未記録のままだと、次の読み込みで改修前の手動評価と判定されるため false を明示する
        take.isVideoRatingManual = false;
    }
}

/** テイクのカット配列の不変条件を検査する。
 * Session.json の読み込み時に検査すると手編集の誤りで作品全体を開けなくなるため、カットを書き込む前と解析の直後に呼ぶ。
 * @param take 検査するテイク
 * @returns 満たしていない不変条件の説明 (空ならすべて満たす)
 */
export function validateTakeCutsInvariants(take: Pick<Take, 'cuts' | 'cutsAnalysis'>): string[] {
    const { cuts, cutsAnalysis } = take;
    // 解析の結果とカットは常に組で記録するため、片方だけある状態も不整合とする
    if (cuts === undefined || cuts.length === 0) return cutsAnalysis === undefined ? [] : ['カット解析の結果があるのに、カットが記録されていません。'];
    const problems: string[] = [];
    if (cutsAnalysis === undefined) problems.push('カットに対応するカット解析の結果がありません。');
    if (new Set(cuts.map((cut) => cut.id)).size !== cuts.length) problems.push('カットの ID が重複しています。');
    if (cuts[0].startFrame !== 0) problems.push(`C1 が0フレーム目から始まっていません (開始は ${cuts[0].startFrame} フレーム目)。`);
    for (const [index, cut] of cuts.entries()) {
        if (cut.startFrame >= cut.endFrame) problems.push(`C${index + 1} の終了フレーム (${cut.endFrame}) が開始フレーム (${cut.startFrame}) より後にありません。`);
        const next = cuts[index + 1];
        // 隣のカットとは隙間も重複もなく接していなければならない
        if (next !== undefined && cut.endFrame !== next.startFrame) {
            problems.push(`C${index + 1} の終了フレーム (${cut.endFrame}) と C${index + 2} の開始フレーム (${next.startFrame}) が一致しません。`);
        }
    }
    const lastEndFrame = cuts[cuts.length - 1].endFrame;
    if (cutsAnalysis !== undefined && lastEndFrame !== cutsAnalysis.totalFrames) {
        problems.push(`最後のカットの終了フレーム (${lastEndFrame}) が動画の総フレーム数 (${cutsAnalysis.totalFrames}) と一致しません。`);
    }
    return problems;
}

/** 評価の操作を取り消せるよう、操作前の値を Undo 履歴へ記録する。
 * カットの評価を変えると全体評価と旧形式の評価の印も変わるため、カットを含むテイクの全体評価と手動・旧形式の印も記録する。
 * @param session テイクを含むセッション (直接書き換える)
 * @param operation 操作 ID・操作した主体・変更するカットとテイクの評価の種類
 * @param operation.id 操作 ID
 * @param operation.actor 操作した主体
 * @param operation.cuts 評価を変更するカット
 * @param operation.takes 全体評価を変更するテイクと、変更する評価の種類
 */
export function captureRatingUndo(session: Session, operation: {
    id: string;
    actor: UndoEntry['actor'];
    cuts?: { takeId: string; cutId: string }[];
    takes?: { takeId: string; ratingKeys: (keyof Ratings)[] }[];
}): void {
    const findTake = (takeId: string) => {
        const take = session.takes.find((item) => item.id === takeId);
        if (take === undefined) throw new Error('テイクが見つかりません。一覧を読み直してください。');
        return take;
    };
    const cutChanges = (operation.cuts ?? []).map(({ takeId, cutId }) => {
        const take = findTake(takeId);
        const cut = take.cuts?.find((item) => item.id === cutId);
        if (cut === undefined) throw new Error('カットが見つかりません。テイクを読み直してください。');
        const contentFingerprint = take.file?.identity.fingerprint;
        return { takeId, cutId, previousRating: cut.rating, ...contentFingerprint !== undefined ? { contentFingerprint } : {} };
    });
    // 同じテイクを重複して記録しないよう、テイクごとに変更する評価の種類をまとめる
    const ratingKeysByTake = new Map<string, Set<keyof Ratings>>();
    for (const { takeId } of cutChanges) ratingKeysByTake.set(takeId, new Set(['video']));
    for (const { takeId, ratingKeys } of operation.takes ?? []) ratingKeysByTake.set(takeId, new Set([...ratingKeysByTake.get(takeId) ?? [], ...ratingKeys]));
    const takeRatingChanges = [...ratingKeysByTake].map(([takeId, ratingKeys]) => {
        const take = findTake(takeId);
        const previousRatings = Object.fromEntries([...ratingKeys].map((key) => [key, take.ratings[key]])) as Partial<Ratings>;
        const contentFingerprint = take.file?.identity.fingerprint;
        const fingerprintField = contentFingerprint !== undefined ? { contentFingerprint } : {};
        // 手動・旧形式の印は全体の映像評価と組で変わるため、映像評価を変えるときだけ記録する
        return ratingKeys.has('video')
            ? { takeId, previousRatings, previousIsVideoRatingManual: take.isVideoRatingManual === true, previousIsLegacyRating: take.isLegacyRating === true, ...fingerprintField }
            : { takeId, previousRatings, ...fingerprintField };
    });
    session.undo = [...session.undo ?? [], {
        id: operation.id, actor: operation.actor, takes: [],
        ...cutChanges.length > 0 ? { cutChanges } : {},
        ...takeRatingChanges.length > 0 ? { takeRatingChanges } : {},
    }].slice(-10);
}

/** Undo 履歴の1件のうち、評価に関わる値 (カット評価・全体評価・手動と旧形式の印) を操作前へ戻し、派生する評価を算出し直す。
 * 後の操作が同じ値を変更している場合は、現在の値を残したまま、その後の操作を取り消したときに戻す値を今回の操作前の値へ置き換える。
 * 旧形式の takes[].ratings も扱う。ファイルの移動の取り消しと、履歴からの削除は呼び出し元が行う。
 * @param session テイクを含むセッション (直接書き換える)
 * @param index 取り消す Undo 履歴の位置
 */
export function applyRatingUndo(session: Session, index: number): void {
    const history = session.undo ?? [];
    const entry = history[index];
    if (entry === undefined) throw new Error('指定した操作は取り消し済みか、直近10操作の範囲外です。');

    /** 1件の履歴が操作前の値を持つ評価を、対象の値を表すキーごとに列挙する。
     * @param target 列挙する Undo 履歴
     * @returns キーごとの操作前の値と、その値の書き換えと、現在の値を戻す処理
     */
    const listSlots = (target: UndoEntry) => {
        // キーは「値の種類/テイク ID[/カット ID]」で、テイク ID は2番目に置く
        const slots = new Map<string, { value: unknown; contentFingerprint?: string; assign: (value: unknown) => void; restore: (take: Take, value: unknown) => void }>();
        const add = (key: string, value: unknown, contentFingerprint: string | undefined, assign: (value: unknown) => void, restore: (take: Take, value: unknown) => void) => {
            if (!slots.has(key)) slots.set(key, { value, contentFingerprint, assign, restore });
        };
        for (const change of target.cutChanges ?? []) {
            add(`cut/${change.takeId}/${change.cutId}`, change.previousRating, change.contentFingerprint, (value) => { change.previousRating = value as CutRating; }, (take, value) => {
                // 再解析でカットが消えていれば戻す先がないので何もしない
                const cut = take.cuts?.find((item) => item.id === change.cutId);
                if (cut !== undefined) cut.rating = value as CutRating;
            });
        }
        for (const change of target.takeRatingChanges ?? []) {
            for (const key of ['video', 'audio'] as const) {
                if (change.previousRatings[key] === undefined) continue;
                add(`${key}/${change.takeId}`, change.previousRatings[key], change.contentFingerprint, (value) => { change.previousRatings = { ...change.previousRatings, [key]: value }; }, (take, value) => {
                    take.ratings = { ...take.ratings, [key]: value };
                });
            }
            if (change.previousIsVideoRatingManual !== undefined) {
                add(`manual/${change.takeId}`, change.previousIsVideoRatingManual, change.contentFingerprint, (value) => { change.previousIsVideoRatingManual = value as boolean; }, (take, value) => {
                    take.isVideoRatingManual = value as boolean;
                });
            }
            if (change.previousIsLegacyRating !== undefined) {
                add(`legacy/${change.takeId}`, change.previousIsLegacyRating, change.contentFingerprint, (value) => { change.previousIsLegacyRating = value as boolean; }, (take, value) => {
                    take.isLegacyRating = value as boolean;
                });
            }
        }
        // 旧形式の評価の取り消しは、新形式と同じキーで扱って連鎖させる
        for (const snapshot of target.takes) {
            for (const key of ['video', 'audio'] as const) {
                if (snapshot.ratings?.[key] === undefined) continue;
                add(`${key}/${snapshot.id}`, snapshot.ratings[key], undefined, (value) => { snapshot.ratings = { ...snapshot.ratings, [key]: value }; }, (take, value) => {
                    take.ratings = { ...take.ratings, [key]: value };
                    // 旧履歴から動画の非 null 星を復元した直後に、未評価カットの自動算出で消されないよう手動・旧形式の印も復元する
                    if (key === 'video' && value !== null && session.kind === 'video') {
                        take.isVideoRatingManual = true;
                        take.isLegacyRating = true;
                    }
                });
            }
        }
        return slots;
    };

    const laterSlots = history.slice(index + 1).map(listSlots);
    const touchedTakeIds = new Set<string>();
    for (const [key, slot] of listSlots(entry)) {
        // 後の操作が同じ値を変更していれば、現在の値は後の操作の結果なので残し、後の操作の取り消し先を付け替える
        const next = laterSlots.find((slots) => slots.has(key))?.get(key);
        if (next !== undefined) {
            next.assign(slot.value);
            continue;
        }
        const takeId = key.split('/')[1];
        const take = session.takes.find((item) => item.id === takeId);
        // 取り消しの対象のテイクがすでに削除されていれば戻す先がない
        if (take === undefined) continue;
        // 同じパスに別の動画が上書きされていたら、別の映像へ旧評価を誤って復元しない
        const currentFingerprint = take.file?.identity.fingerprint;
        if (slot.contentFingerprint !== undefined && currentFingerprint !== undefined && slot.contentFingerprint !== currentFingerprint) continue;
        slot.restore(take, slot.value);
        touchedTakeIds.add(takeId);
    }
    // 戻したカット評価と印に合わせて、全体評価と AI の合議評価を算出し直す
    for (const take of session.takes) {
        if (touchedTakeIds.has(take.id)) recomputeDerivedRatings(take, session.kind);
    }
}
