import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { applyRatingUndo, captureRatingUndo, computeAgentCutConsensus, recomputeDerivedRatings, validateTakeCutsInvariants } from '~/.server/ratings';
import { sessionSchema, worldSchema, type AgentCutReviewEntry, type CutRating, type Session } from '~/.server/schema';
import { computeOverallVideoRating } from '~/utils/overallVideoRating';


/** テイクの Session.json 上の形を組み立てる。
 * @param overrides 既定値から変える項目
 * @returns 読み込み前のテイク
 */
function rawTake(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: randomUUID(), number: 1, version: 0, status: 'completed', origin: 'manual',
        createdAt: '2026-12-08T00:00:00Z', memo: '', ratings: { video: null, audio: null }, ...overrides,
    };
}

/** 3カットの動画テイクの Session.json 上の形を組み立てる。
 * @param ratings 各カットの人間の評価
 * @param overrides テイクの既定値から変える項目
 * @returns 読み込み前のテイク
 */
function rawCutTake(ratings: CutRating[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return rawTake({
        cuts: ratings.map((rating, index) => ({ id: `cut-${index + 1}`, startFrame: index * 24, endFrame: (index + 1) * 24, startSec: index, endSec: index + 1, rating })),
        cutsAnalysis: { contentFingerprint: 'fingerprint', analyzerVersion: 1, totalFrames: ratings.length * 24, timeBase: '1/12288', closedGopIdrFrames: [0, 24, 48], analyzedAt: '2026-12-08T00:00:00Z' },
        ...overrides,
    });
}

/** Session.json を組み立てて、読み込みと同じスキーマで解釈する。
 * @param takes 読み込み前のテイク
 * @param overrides セッションの既定値から変える項目
 * @returns 読み込んだセッション
 */
function parseSession(takes: Record<string, unknown>[], overrides: Record<string, unknown> = {}): Session {
    return sessionSchema.parse({
        schemaVersion: 1, id: randomUUID(), name: 'Sample Session', createdAt: '2026-12-08T00:00:00Z', kind: 'video',
        draft: { engine: { engineId: 'mock', model: 'mock-model', resolution: '720p', ratio: '16:9' }, references: [], prompt: { segments: [] } },
        versions: [], takes, ...overrides,
    });
}

/** AI レビュアーの記録を組み立てる。
 * @param model モデルのスラグ
 * @param rating 採点
 * @param gate 要件検査の結果
 * @returns レビュアーの記録
 */
function review(model: string, rating: CutRating, gate?: AgentCutReviewEntry['gate']): AgentCutReviewEntry {
    return { model, brand: model.split('-')[0], rating, memo: '', reviewedAt: '2026-12-08T00:00:00Z', ...gate ? { gate } : {} };
}

describe('全体の映像評価の算出', () => {
    it.each<[CutRating[], number | null]>([
        [[4, 4, 1], 5],
        [[4, 3, 3], 5],
        [[4], 5],
        // 本命が1カットあれば、残りが不可でも星4を下回らない
        [[4, 1, 1, 1], 4],
        [[4, 3, null], 4],
        [[3, 1, 2], 3],
        [[2, 1, null], 2],
        [[1, 1, null], 1],
        [[null, null], null],
        [[], null],
    ])('カット評価 %j から星 %s を算出する', (ratings, expected) => {
        expect(computeOverallVideoRating(ratings)).toBe(expected);
    });
});

describe('AI の合議評価', () => {
    it('審美の採点は各モデルの最小値を取り、要件検査の致命的な違反があれば星2を上限にする', () => {
        expect(computeAgentCutConsensus([review('claude-opus-5.5', 4), review('gemini-4-neon', 3)])).toEqual({ agentRating: 3, hasAgentSplit: false });
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'fatal'), review('claude-opus-5.5', 4), review('gemini-4-neon', 3)])).toEqual({ agentRating: 2, hasAgentSplit: false });
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'fatal'), review('claude-opus-5.5', 1)]).agentRating).toBe(1);
        // 審美の採点がまだないカットは、全カット fatal のアーリーエグジット時だけ星1にする
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'fatal')], { isAllCutsFatal: true }).agentRating).toBe(1);
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'fatal')]).agentRating).toBeNull();
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'pass')]).agentRating).toBeNull();
    });

    it('同じブランドの別モデルも独立に集計し、要件検査と採点の両方を反映する', () => {
        const reviews = [
            { ...review('claude-opus-5.5', 4), brand: 'Claude' },
            { ...review('claude-opus-5.6', 3), brand: 'Claude' },
            { ...review('deepseek-test', 2, 'fatal'), brand: 'DeepSeek' },
            review('gpt-6.2-sol', null, 'pass'),
        ];
        expect(computeAgentCutConsensus(reviews)).toEqual({ agentRating: 2, hasAgentSplit: true });
        reviews[2].rating = 4;
        expect(computeAgentCutConsensus(reviews)).toEqual({ agentRating: 2, hasAgentSplit: false });
    });

    it('各モデルの採点が2段階以上離れたときだけ合議割れにし、同じレビュアーは最新の記録を使う', () => {
        expect(computeAgentCutConsensus([review('claude-opus-5.5', 4), review('gemini-4-neon', 2)])).toEqual({ agentRating: 2, hasAgentSplit: true });
        expect(computeAgentCutConsensus([review('claude-opus-5.5', 4), review('gemini-4-neon', 3)]).hasAgentSplit).toBe(false);
        expect(computeAgentCutConsensus([review('claude-opus-5.5', 4)]).hasAgentSplit).toBe(false);
        expect(computeAgentCutConsensus([review('claude-opus-5.5', 1), review('gemini-4-neon', 4), review('claude-opus-5.5', 4)])).toEqual({ agentRating: 4, hasAgentSplit: false });
        expect(computeAgentCutConsensus([review('gpt-6.2-sol', null, 'fatal'), review('gpt-6.2-sol', null, 'pass'), review('claude-opus-5.5', 4)]).agentRating).toBe(4);
    });
});

describe('派生する評価の算出と旧データの移行', () => {
    it('人間の全体評価は人間のカット評価だけから算出し、AI の評価は agentRatings へ分けて算出する', () => {
        const session = parseSession([rawCutTake([null, 3, null])]);
        const take = session.takes[0];
        take.cuts![0].agentReviews = [review('claude-opus-5.5', 4), review('gemini-4-neon', 4)];
        take.cuts![2].agentReviews = [review('claude-opus-5.5', 4), review('gemini-4-neon', 4)];
        recomputeDerivedRatings(take, session.kind);
        expect(take.ratings.video).toBe(3);
        expect(take.agentRatings).toEqual({ video: 5, audio: null });
        expect(take.cuts!.map((cut) => cut.agentRating)).toEqual([4, null, 4]);
        // 算出後の保存と再読み込みで、改修前の手動評価と誤判定しない
        const reread = parseSession([JSON.parse(JSON.stringify(take))]).takes[0];
        expect(reread.isVideoRatingManual).toBe(false);
        expect(reread.isLegacyRating).toBeUndefined();
        expect(reread.ratings.video).toBe(3);
    });

    it('手動で固定した全体評価と、AI の音声評価は算出し直しても変えない', () => {
        const session = parseSession([rawCutTake([1, 1, 1], { ratings: { video: 5, audio: 2 }, isVideoRatingManual: true, agentRatings: { video: null, audio: 3 } })]);
        const take = session.takes[0];
        recomputeDerivedRatings(take, session.kind);
        expect(take.ratings).toEqual({ video: 5, audio: 2 });
        expect(take.agentRatings).toEqual({ video: null, audio: 3 });
    });

    it('カット解析前のテイクは記録済みの評価を残し、AI の評価がないテイクに agentRatings を作らない', () => {
        const session = parseSession([rawTake({ ratings: { video: 4, audio: null }, isVideoRatingManual: false })]);
        recomputeDerivedRatings(session.takes[0], session.kind);
        expect(session.takes[0].ratings.video).toBe(4);
        const analyzed = parseSession([rawCutTake([2, null, null])]).takes[0];
        recomputeDerivedRatings(analyzed, 'video');
        expect(analyzed.agentRatings).toBeUndefined();
    });

    it('改修前に評価済みの動画テイクは、星を残したまま手動かつ旧形式の評価として読み出す', () => {
        const session = parseSession([
            rawTake({ ratings: { video: 4, audio: null } }),
            rawTake({ ratings: { video: null, audio: 3 } }),
            rawTake({ ratings: { video: 2, audio: null }, isVideoRatingManual: false }),
        ]);
        expect(session.takes[0]).toMatchObject({ ratings: { video: 4 }, isVideoRatingManual: true, isLegacyRating: true });
        expect(session.takes[1].isVideoRatingManual).toBeUndefined();
        expect(session.takes[1].isLegacyRating).toBeUndefined();
        expect(session.takes[2].isLegacyRating).toBeUndefined();
        // kind を省略した古いセッションも動画として移行する
        expect(parseSession([rawTake({ ratings: { video: 3, audio: null } })], { kind: undefined }).takes[0].isLegacyRating).toBe(true);
    });

    it('画像のセッションはテイク単位の評価のまま移行しない', () => {
        const session = parseSession([rawTake({ ratings: { video: 4, audio: null } })], { kind: 'image' });
        expect(session.takes[0].isVideoRatingManual).toBeUndefined();
        expect(session.takes[0].isLegacyRating).toBeUndefined();
    });
});

describe('カット配列の不変条件', () => {
    it('連続して動画の終端まで覆うカットは不変条件を満たす', () => {
        expect(validateTakeCutsInvariants(parseSession([rawCutTake([null, null, null])]).takes[0])).toEqual([]);
        expect(validateTakeCutsInvariants(parseSession([rawTake()]).takes[0])).toEqual([]);
    });

    it('不整合なカットも Session.json は読み込め、不変条件の検査ですべての理由を返す', () => {
        const take = parseSession([rawCutTake([null, null, null])]).takes[0];
        const cuts = take.cuts!;
        cuts[0].startFrame = 2;
        cuts[1].id = 'cut-1';
        cuts[1].endFrame = 40;
        cuts[2].endFrame = 70;
        const problems = validateTakeCutsInvariants(take);
        expect(problems).toHaveLength(4);
        expect(problems.join('\n')).toMatch(/0フレーム目/);
        expect(problems.join('\n')).toMatch(/重複/);
        expect(problems.join('\n')).toMatch(/C2 の終了フレーム \(40\) と C3 の開始フレーム \(48\)/);
        expect(problems.join('\n')).toMatch(/総フレーム数 \(72\)/);
        // 手編集で壊れたカットがあっても、作品全体を開けなくしない
        expect(() => parseSession([JSON.parse(JSON.stringify(take))])).not.toThrow();
    });

    it('長さのないカットと、カットと解析結果の片方だけの記録を不整合とする', () => {
        const take = parseSession([rawCutTake([null, null])]).takes[0];
        take.cuts![1].startFrame = 48;
        take.cuts![0].endFrame = 48;
        expect(validateTakeCutsInvariants(take)).toEqual([expect.stringMatching(/C2 の終了フレーム \(48\) が開始フレーム \(48\)/)]);
        const valid = parseSession([rawCutTake([null, null])]).takes[0];
        expect(validateTakeCutsInvariants({ cuts: undefined, cutsAnalysis: valid.cutsAnalysis })).toHaveLength(1);
        expect(validateTakeCutsInvariants({ cuts: valid.cuts, cutsAnalysis: undefined })).toEqual([expect.stringMatching(/カット解析の結果がありません/)]);
    });
});

describe('評価の取り消し', () => {
    it('カット評価の取り消しで、カット評価・算出した全体評価・旧形式の印を操作前へ戻す', () => {
        const session = parseSession([rawCutTake([null, null, null], { ratings: { video: 2, audio: null } })]);
        const take = session.takes[0];
        expect(take.isLegacyRating).toBe(true);
        const operationId = randomUUID();
        // 人間がカットを評価すると、旧形式の手動評価から算出した評価へ移る
        captureRatingUndo(session, { id: operationId, actor: 'human', cuts: [{ takeId: take.id, cutId: 'cut-2' }] });
        take.cuts![1].rating = 4;
        take.isVideoRatingManual = false;
        take.isLegacyRating = false;
        recomputeDerivedRatings(take, session.kind);
        expect(take.ratings.video).toBe(4);
        const stored = parseSession(JSON.parse(JSON.stringify(session.takes)), { undo: session.undo });
        applyRatingUndo(stored, 0);
        expect(stored.takes[0].cuts![1].rating).toBeNull();
        expect(stored.takes[0]).toMatchObject({ ratings: { video: 2 }, isVideoRatingManual: true, isLegacyRating: true });
        expect(stored.undo![0]).toMatchObject({ id: operationId, actor: 'human' });
    });

    it('後の操作が同じカットを変えていれば、現在の評価を残して後の操作の取り消し先を付け替える', () => {
        const session = parseSession([rawCutTake([1, null, null])]);
        const take = session.takes[0];
        recomputeDerivedRatings(take, session.kind);
        captureRatingUndo(session, { id: randomUUID(), actor: 'agent', cuts: [{ takeId: take.id, cutId: 'cut-1' }] });
        take.cuts![0].rating = 3;
        recomputeDerivedRatings(take, session.kind);
        captureRatingUndo(session, { id: randomUUID(), actor: 'human', cuts: [{ takeId: take.id, cutId: 'cut-1' }] });
        take.cuts![0].rating = 4;
        recomputeDerivedRatings(take, session.kind);
        // 先の操作を取り消しても、後の操作の結果 (星4) は残る
        applyRatingUndo(session, 0);
        session.undo!.splice(0, 1);
        expect(take.cuts![0].rating).toBe(4);
        expect(take.ratings.video).toBe(4);
        // 残った後の操作を取り消すと、両方の操作より前の評価へ戻る
        applyRatingUndo(session, 0);
        expect(take.cuts![0].rating).toBe(1);
        expect(take.ratings.video).toBe(1);
    });

    it('旧形式の評価の取り消し履歴とも同じ値として連鎖させ、actor のない履歴は人間の操作として読む', () => {
        const takeId = randomUUID();
        const session = parseSession([rawTake({ id: takeId, ratings: { video: 4, audio: 1 }, isVideoRatingManual: true })], {
            undo: [{ id: randomUUID(), takes: [{ id: takeId, ratings: { video: 2 } }] }],
        });
        expect(session.undo![0].actor).toBe('human');
        captureRatingUndo(session, { id: randomUUID(), actor: 'agent', takes: [{ takeId, ratingKeys: ['video', 'audio'] }] });
        session.takes[0].ratings = { video: 5, audio: 3 };
        applyRatingUndo(session, 0);
        session.undo!.splice(0, 1);
        expect(session.takes[0].ratings).toEqual({ video: 5, audio: 3 });
        applyRatingUndo(session, 0);
        expect(session.takes[0].ratings).toEqual({ video: 2, audio: 1 });
    });

    it('再解析で消えたカットと削除されたテイクの取り消しは、残りの値だけを戻す', () => {
        const session = parseSession([rawCutTake([2, null, null]), rawTake({ ratings: { video: null, audio: 1 } })]);
        const [analyzed, removed] = session.takes;
        captureRatingUndo(session, { id: randomUUID(), actor: 'human', cuts: [{ takeId: analyzed.id, cutId: 'cut-1' }], takes: [{ takeId: removed.id, ratingKeys: ['audio'] }] });
        analyzed.cuts = analyzed.cuts!.map((cut) => ({ ...cut, id: `${cut.id}-new` }));
        session.takes = [analyzed];
        expect(() => applyRatingUndo(session, 0)).not.toThrow();
        expect(analyzed.cuts!.map((cut) => cut.rating)).toEqual([2, null, null]);
    });
});

describe('3D プリビズのワールド', () => {
    it('ショットのない既存の World.json を読み込め、深度の範囲が逆転したショットは拒否する', () => {
        const world = { schemaVersion: 1, id: 'world-a', name: 'Sample World' };
        expect(worldSchema.parse(world)).toMatchObject({ shots: [], characterOverrides: {} });
        const camera = { position: [0, 1.5, 3], target: [0, 1, 0], fovMm: 35, fStop: 2.8, focusDistance: 3, bokehStrength: 1, exposureEv: 0, lensShiftY: 0.2, panFocus: false };
        const shot = { id: 'shot-a', name: 'Wide', camera, output: { width: 1280, height: 720 }, updatedAt: '2026-12-08T00:00:00Z' };
        const parsed = worldSchema.parse({ ...world, shots: [{ ...shot, depth: { nearMeters: 0.5, farMeters: 10 } }] });
        // 保存と読み込みで再現できない lensShiftY はショットのカメラに残さない
        expect(parsed.shots[0].camera).not.toHaveProperty('lensShiftY');
        expect(parsed.shots[0].depth.excludeFloor).toBe(false);
        expect(worldSchema.safeParse({ ...world, shots: [{ ...shot, depth: { nearMeters: 10, farMeters: 10 } }] }).success).toBe(false);
    });

    it('要件検査の pass と fatal が混在して審美レビュー待ちの間は未評価を保ち、全カット fatal なら星1に確定する', () => {
        const session = parseSession([rawCutTake([null, null])]);
        const take = session.takes[0];
        take.cuts![0].agentReviews = [review('gpt-6.2-sol', null, 'pass')];
        take.cuts![1].agentReviews = [review('gpt-6.2-sol', null, 'fatal')];
        recomputeDerivedRatings(take, session.kind);
        expect(take.cuts!.map((cut) => cut.agentRating)).toEqual([null, null]);
        expect(take.agentRatings).toBeUndefined();
        take.cuts![0].agentReviews = [review('gpt-6.2-sol', null, 'fatal')];
        recomputeDerivedRatings(take, session.kind);
        expect(take.cuts!.map((cut) => cut.agentRating)).toEqual([1, 1]);
        expect(take.agentRatings).toEqual({ video: 1, audio: null });
        take.cuts![0].agentReviews.push(review('deepseek-test', 4));
        recomputeDerivedRatings(take, session.kind);
        expect(take.cuts!.map(cut => cut.agentRating)).toEqual([2, null]);
    });

    it('旧形式の Undo 履歴から非 null の映像星を戻したとき、未評価カットの自動算出で消されず手動・旧形式として残る', () => {
        const takeId = randomUUID();
        const session = parseSession([rawCutTake([null, null], { id: takeId, ratings: { video: null, audio: null }, isVideoRatingManual: false })], {
            undo: [{ id: randomUUID(), takes: [{ id: takeId, ratings: { video: 3 } }] }],
        });
        applyRatingUndo(session, 0);
        expect(session.takes[0].ratings.video).toBe(3);
        expect(session.takes[0].isVideoRatingManual).toBe(true);
        expect(session.takes[0].isLegacyRating).toBe(true);
    });

    it('別動画へ差し替えた後に差し替え前の Undo を適用しても、別映像のカットと全体星へ旧評価を復元しない', () => {
        const takeAId = randomUUID();
        const takeBId = randomUUID();
        const fileA = { name: 'Take01.mp4', identity: { ino: '1', dev: '1', size: 100, fingerprint: 'fp-old-a' } };
        const fileB = { name: 'Take02.mp4', identity: { ino: '2', dev: '1', size: 100, fingerprint: 'fp-b' } };
        const session = parseSession([
            rawCutTake([4, null], { id: takeAId, file: fileA, ratings: { video: 4, audio: null }, isVideoRatingManual: false }),
            rawCutTake([3, null], { id: takeBId, file: fileB, ratings: { video: 3, audio: null }, isVideoRatingManual: false }),
        ]);
        captureRatingUndo(session, {
            id: randomUUID(), actor: 'human',
            cuts: [{ takeId: takeAId, cutId: 'cut-1' }, { takeId: takeBId, cutId: 'cut-1' }],
        });
        // TakeA は別動画へ差し替えられてカット評価が未評価になり、TakeB は同じ動画のまま星1へ変更されたとする
        session.takes[0].file = { name: 'Take01.mp4', identity: { ino: '1', dev: '1', size: 200, fingerprint: 'fp-new-a' } };
        session.takes[0].cuts![0].rating = null;
        session.takes[0].ratings.video = null;
        session.takes[1].cuts![0].rating = 1;
        recomputeDerivedRatings(session.takes[1], session.kind);
        applyRatingUndo(session, 0);
        // 差し替えられた TakeA には旧星4が付かず、差し替えていない TakeB だけ旧星3に戻る
        expect(session.takes[0].cuts![0].rating).toBeNull();
        expect(session.takes[0].ratings.video).toBeNull();
        expect(session.takes[1].cuts![0].rating).toBe(3);
        expect(session.takes[1].ratings.video).toBe(3);
    });

    it('検品基準の版を上げた後に再検品したときは、旧版の fatal が新版の審美評価を制限しない', () => {
        const previousGate = { ...review('gpt-6.2-sol', null, 'fatal'), qcCriteriaVersion: 1 };
        const currentRating = { ...review('claude-opus-5.5', 4), qcCriteriaVersion: 2 };
        expect(computeAgentCutConsensus([previousGate, currentRating])).toEqual({ agentRating: 4, hasAgentSplit: false });
    });
});
