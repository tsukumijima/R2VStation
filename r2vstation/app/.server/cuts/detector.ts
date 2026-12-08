import { probeVideo, type VideoProbe } from '~/.server/cuts/probe';
import { validateTakeCutsInvariants } from '~/.server/ratings';
import { readFrames } from '~/.server/tiles/ffmpeg';
import { ANALYSIS_HEIGHT, ANALYSIS_WIDTH, compareFrames, convertToHSV, type HSVFrame } from '~/.server/tiles/video-analyzer';

import type { TakeCut, TakeCutsAnalysis } from '~/.server/schema';

/** カット解析の規則の版。境界の検出規則を変えたら上げ、未評価のテイクを解析し直す */
export const CUT_ANALYZER_VERSION = 1;
// 最小カット長 (24fps で 0.25 秒)
const MIN_CUT_FRAMES = 6;
// 局所的に動き続ける区間では変化量の平均も上がるため、前後のフレームより突出した変化だけを境界にする
const ADAPTIVE_WINDOW = 3;
const ADAPTIVE_RATIO = 3.0;
const MIN_CUT_SCORE = 0.16;
// Closed GOP の IDR と一致するフレームでは、周囲より大きく突出していれば絶対値が少し低い切り替えもカットにする
// Seedance 2.5 の実素材で、周囲比 30 倍・77 倍の明確な切り替えが変化量 0.157・0.150 となり 0.16 を下回った
const IDR_ADAPTIVE_RATIO = 6.0;
const IDR_MIN_CUT_SCORE = 0.10;
// 視覚変化のピークから2フレーム以内に Closed GOP の IDR があれば、その IDR を境界とみなす
const IDR_SNAP_DISTANCE = 2;
// 吸着先の IDR のフレームにも、ピークの変化量の一定割合以上の変化があることを求める
const IDR_SNAP_RATIO = 0.35;

/** 解析で確定した1カット。フレーム番号は0始まりの半開区間 [startFrame, endFrame) */
export type AnalyzedCut = {
    id: string;
    startFrame: number;
    endFrame: number;
    startSec: number;
    endSec: number;
    averageMotion: number;
    isStatic: boolean;
};

/** 動画1本のカット解析の結果 */
export type CutAnalysis = {
    probe: VideoProbe;
    cuts: AnalyzedCut[];
};

/**
 * 動画の全フレームを 160x90 で1回だけ走査し、カット境界を確定する。
 * 生成動画の冒頭 0.25 秒のカットや末尾直前の切り替えを取りこぼさないよう、フレームを間引かずに隣接フレームをすべて比較する。
 * @param videoPath 動画の絶対パス
 * @param signal 中断の合図
 * @returns 動画の構造と、隙間・重複のないカット
 */
export async function analyzeCuts(videoPath: string, signal?: AbortSignal): Promise<CutAnalysis> {
    const probe = await probeVideo(videoPath, { signal });
    const changes: number[] = [];
    const motions: number[] = [];
    let previous: HSVFrame | null = null;
    const decodedCount = await readFrames(videoPath, 'all', ANALYSIS_WIDTH, ANALYSIS_HEIGHT, (pixels) => {
        const current = convertToHSV({ width: ANALYSIS_WIDTH, height: ANALYSIS_HEIGHT, data: pixels });
        const comparison = previous === null ? { change: 0, motion: 0 } : compareFrames(current, previous);
        changes.push(comparison.change);
        motions.push(comparison.motion);
        previous = current;
    }, signal);
    // ffprobe と ffmpeg で数えたフレーム数が違えば、フレーム番号が書き出しの select 式と対応しない
    if (decodedCount !== probe.totalFrames) {
        throw new Error(`動画のフレーム数を確定できませんでした (ffprobe ${probe.totalFrames} 枚、ffmpeg ${decodedCount} 枚)。`);
    }
    /**
     * 隣接フレームの変化量 (changes[i] はフレーム i - 1 と i の変化量) から、カットの先頭フレームの番号を決める。
     * 先頭と末尾のフレームも判定から除外せず、最小カット長を満たす範囲で変化の大きい境界から順に採用する。
     * @returns 昇順のカットの先頭フレームの番号 (0 は含まない)
     */
    function detectBoundaries(): number[] {
        const totalFrames = changes.length;
        const idrFrames = new Set(probe.closedGopIdrFrames);
        const candidates: { frame: number; score: number }[] = [];
        for (let frame = 1; frame < totalFrames; frame += 1) {
            let surroundingTotal = 0;
            let surroundingCount = 0;
            // 動画の端では、存在する側のフレームだけで周囲の平均を取る
            for (let offset = -ADAPTIVE_WINDOW; offset <= ADAPTIVE_WINDOW; offset += 1) {
                const neighbor = frame + offset;
                if (offset === 0 || neighbor < 1 || neighbor >= totalFrames) continue;
                surroundingTotal += changes[neighbor];
                surroundingCount += 1;
            }
            const surroundingAverage = surroundingCount === 0 ? 0 : surroundingTotal / surroundingCount;
            const ratio = changes[frame] / Math.max(surroundingAverage, 0.0001);
            const isIdrCut = idrFrames.has(frame) && changes[frame] >= IDR_MIN_CUT_SCORE && ratio >= IDR_ADAPTIVE_RATIO;
            if ((changes[frame] >= MIN_CUT_SCORE && ratio >= ADAPTIVE_RATIO) || isIdrCut) {
                candidates.push({ frame, score: changes[frame] });
            }
        }
        // 中間フレームを挟む切り替えでピークが IDR から1〜2フレームずれた場合だけ IDR へ吸着させる (IDR 単独ではカットにしない)
        for (const candidate of candidates) {
            if (idrFrames.has(candidate.frame)) continue;
            let bestDistance = Number.POSITIVE_INFINITY;
            for (let offset = -IDR_SNAP_DISTANCE; offset <= IDR_SNAP_DISTANCE; offset += 1) {
                const idr = candidate.frame + offset;
                if (offset === 0 || idr <= 0 || idr >= totalFrames || !idrFrames.has(idr)) continue;
                if (changes[idr] >= candidate.score * IDR_SNAP_RATIO && Math.abs(offset) < bestDistance) {
                    bestDistance = Math.abs(offset);
                    candidate.frame = idr;
                }
            }
        }
        // 最小カット長より近い境界が競合したら、変化の大きい境界を残す
        const accepted: number[] = [];
        for (const candidate of candidates.sort((left, right) => right.score - left.score || left.frame - right.frame)) {
            if (candidate.frame < MIN_CUT_FRAMES || totalFrames - candidate.frame < MIN_CUT_FRAMES) continue;
            if (accepted.some((frame) => Math.abs(frame - candidate.frame) < MIN_CUT_FRAMES)) continue;
            accepted.push(candidate.frame);
        }
        return accepted.sort((left, right) => left - right);
    }

    const starts = [0, ...detectBoundaries()];
    const cuts = starts.map((startFrame, index): AnalyzedCut => {
        const endFrame = starts[index + 1] ?? probe.totalFrames;
        const startSec = probe.frames[startFrame].startSec;
        const endSec = probe.frames[endFrame - 1].endSec;
        // カット先頭の比較値はカットをまたぐ変化なので、動き量の平均から除く
        const inner = motions.slice(startFrame + 1, endFrame);
        const averageMotion = inner.length === 0 ? 0 : inner.reduce((total, motion) => total + motion, 0) / inner.length;
        return { id: `cut-${startFrame}`, startFrame, endFrame, startSec, endSec, averageMotion, isStatic: averageMotion < 0.018 && endSec - startSec >= 0.8 };
    });
    return { probe, cuts };
}

/**
 * カット解析の結果を、Session.json のカットと解析メタデータへ変換する。
 * @param analysis カット解析の結果
 * @param contentFingerprint 解析した動画のファイルの指紋
 * @returns 未評価のカットと解析メタデータ
 */
export function toTakeCuts(analysis: CutAnalysis, contentFingerprint: string): { cuts: TakeCut[]; cutsAnalysis: TakeCutsAnalysis } {
    const { probe } = analysis;
    const cuts: TakeCut[] = analysis.cuts.map((cut) => ({
        id: cut.id, startFrame: cut.startFrame, endFrame: cut.endFrame, startSec: cut.startSec, endSec: cut.endSec,
        rating: null, memo: '', agentRating: null, hasAgentSplit: false, agentReviews: [],
    }));
    const cutsAnalysis: TakeCutsAnalysis = {
        contentFingerprint, analyzerVersion: CUT_ANALYZER_VERSION, totalFrames: probe.totalFrames,
        timeBase: `${probe.timeBase.numerator}/${probe.timeBase.denominator}`,
        closedGopIdrFrames: probe.closedGopIdrFrames, analyzedAt: new Date().toISOString(),
    };
    const problems = validateTakeCutsInvariants({ cuts, cutsAnalysis });
    // 解析の実装の誤りを、壊れたカットとして保存する前に止める
    if (problems.length > 0) throw new Error(`カット解析の結果が不整合です: ${problems.join(' ')}`);
    return { cuts, cutsAnalysis };
}
