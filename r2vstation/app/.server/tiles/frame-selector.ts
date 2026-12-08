import type { AnalyzedCut, CutAnalysis } from '~/.server/cuts/detector';
import type { FramePlan, FramePlanOptions, SelectedFrame } from '~/.server/tiles/types';

const TARGET_ASPECT_RATIO = 16 / 9;
const CAPTION_RATIO = 0.15;
const MAX_FRAME_COUNT = 160;

/**
 * カットの秒数を求める。
 * @param cut 対象のカット
 * @returns カットの表示時間 (秒)
 */
function getDuration(cut: AnalyzedCut): number {
    return cut.endSec - cut.startSec;
}

/**
 * フレーム数と最小間隔から、カットに割り当てられる枚数の上限を求める。
 * @param cut 対象のカット
 * @returns 割り当て可能な最大枚数
 */
function getMaximumFrameCount(cut: AnalyzedCut): number {
    const frameCount = Math.max(1, cut.endFrame - cut.startFrame - (cut.isStatic ? 0 : 1));
    const temporalLimit = Math.max(cut.isStatic ? 1 : 2, Math.ceil(getDuration(cut) / 0.35) + 1);
    return Math.min(frameCount, temporalLimit);
}

/**
 * カットの動き量に応じた既定の枚数を求める。
 * @param cut 対象のカット
 * @returns 自動選択する枚数
 */
function getNaturalFrameCount(cut: AnalyzedCut): number {
    if (cut.isStatic) {
        return 1;
    }
    const targetInterval = cut.averageMotion >= 0.15 ? 0.5 : cut.averageMotion >= 0.07 ? 0.75 : 1.1;
    return Math.min(getMaximumFrameCount(cut), Math.max(2, Math.ceil(getDuration(cut) / targetInterval) + 1));
}

/**
 * 画像の縦横比の誤差と空きセル数から、グリッドを選ぶ。
 * @param analysis 動画の寸法とカット
 * @param desiredFrameCount 希望する枚数
 * @param requestedColumns 明示指定された列数
 * @returns グリッドの列数と行数
 */
function chooseGrid(analysis: CutAnalysis, desiredFrameCount: number, requestedColumns?: number): { columns: number; rows: number } {
    const boundedCount = Math.max(analysis.cuts.length, Math.min(desiredFrameCount, MAX_FRAME_COUNT));
    if (requestedColumns !== undefined) {
        const columns = Math.max(1, Math.min(Math.round(requestedColumns), boundedCount));
        return { columns, rows: Math.ceil(boundedCount / columns) };
    }

    const frameAspectRatio = analysis.probe.displayWidth / analysis.probe.displayHeight;
    const cellAspectRatio = 1 / (1 / frameAspectRatio + CAPTION_RATIO);
    let bestColumns = 1;
    let bestRows = boundedCount;
    let smallestError = Number.POSITIVE_INFINITY;

    for (let columns = 1; columns <= boundedCount; columns += 1) {
        const rows = Math.ceil(boundedCount / columns);
        const capacity = columns * rows;
        const canvasAspectRatio = columns * cellAspectRatio / rows;
        const aspectError = Math.abs(Math.log(canvasAspectRatio / TARGET_ASPECT_RATIO));
        const addedFrameRatio = (capacity - boundedCount) / boundedCount;
        const layoutError = aspectError + addedFrameRatio * 0.4;
        if (layoutError < smallestError) {
            smallestError = layoutError;
            bestColumns = columns;
            bestRows = rows;
        }
    }

    return { columns: bestColumns, rows: bestRows };
}

/**
 * 長さと動き量による利得が高い順に、各カットへ枚数を割り当てる。
 * @param analysis 動画のカットと動き量
 * @param targetCount グリッドに収める枚数
 * @returns 各カットの割り当て枚数
 */
function allocateFrames(analysis: CutAnalysis, targetCount: number): number[] {
    const allocations = analysis.cuts.map((cut) => Math.min(getMaximumFrameCount(cut), cut.isStatic ? 1 : 2));
    const maximumCounts = analysis.cuts.map(getMaximumFrameCount);
    let allocatedCount = allocations.reduce((total, count) => total + count, 0);

    while (allocatedCount < targetCount) {
        let bestCutIndex = -1;
        let bestGain = Number.NEGATIVE_INFINITY;
        for (let cutIndex = 0; cutIndex < analysis.cuts.length; cutIndex += 1) {
            if (allocations[cutIndex] >= maximumCounts[cutIndex]) {
                continue;
            }
            const cut = analysis.cuts[cutIndex];
            const nextCount = allocations[cutIndex] + 1;
            const motionWeight = 0.55 + Math.min(cut.averageMotion, 0.25) * 5;
            const coverageGain = getDuration(cut) / nextCount * motionWeight;
            if (coverageGain > bestGain) {
                bestGain = coverageGain;
                bestCutIndex = cutIndex;
            }
        }
        if (bestCutIndex < 0) {
            break;
        }
        allocations[bestCutIndex] += 1;
        allocatedCount += 1;
    }

    return allocations;
}

/**
 * カットの先頭直後から末尾まで、代表フレームを等間隔で選ぶ。
 * @param analysis 動画の解析結果
 * @param cutIndex 対象カットの添字
 * @param frameCount 割り当て枚数
 * @returns カットの添字・ID と、選んだフレームの番号と時刻
 */
function selectCutFrames(analysis: CutAnalysis, cutIndex: number, frameCount: number): SelectedFrame[] {
    const cut = analysis.cuts[cutIndex];
    const toFrame = (frameIndex: number): SelectedFrame => ({ cutIndex, cutId: cut.id, frameIndex, time: analysis.probe.frames[frameIndex].startSec });
    if (frameCount === 1) {
        return [toFrame(Math.floor((cut.startFrame + cut.endFrame - 1) / 2))];
    }

    const firstSafeIndex = Math.min(cut.startFrame + 1, cut.endFrame - 1);
    const lastIndex = cut.endFrame - 1;
    const frames: SelectedFrame[] = [];
    for (let order = 0; order < frameCount; order += 1) {
        const ratio = order / (frameCount - 1);
        const frameIndex = Math.round(firstSafeIndex + (lastIndex - firstSafeIndex) * ratio);
        if (frames.at(-1)?.frameIndex !== frameIndex) {
            frames.push(toFrame(frameIndex));
        }
    }
    return frames;
}

/**
 * 各カットの既定の枚数を合計する。
 * @param analysis 動画の解析結果
 * @returns 自動選択する総枚数
 */
function getAutomaticFrameCount(analysis: CutAnalysis): number {
    return Math.min(MAX_FRAME_COUNT, analysis.cuts.reduce((total, cut) => total + getNaturalFrameCount(cut), 0));
}

/**
 * 各カットの上限から、動画全体で選べる枚数を求める。
 * @param analysis 動画の解析結果
 * @returns 選択できる最大枚数
 */
function getFrameCountLimit(analysis: CutAnalysis): number {
    return Math.min(MAX_FRAME_COUNT, analysis.cuts.reduce((total, cut) => total + getMaximumFrameCount(cut), 0));
}

/**
 * 各カットの動きと長さから、完成グリッドを埋める代表フレームを選ぶ。
 * @param analysis カット解析で確定したカットと動き量
 * @param options 自動選択または枚数指定と、任意の列数
 * @returns 空きセルのないグリッドと代表フレーム
 */
export function createFramePlan(analysis: CutAnalysis, options: FramePlanOptions): FramePlan {
    const automaticFrameCount = getAutomaticFrameCount(analysis);
    const desiredFrameCount = options.mode === 'fixed'
        ? Math.max(analysis.cuts.length, options.targetCount ?? automaticFrameCount)
        : automaticFrameCount;
    const grid = chooseGrid(analysis, desiredFrameCount, options.columns);
    const maximumFrameCount = getFrameCountLimit(analysis);
    const gridCapacity = grid.columns * grid.rows;
    const targetCount = Math.min(maximumFrameCount, gridCapacity);
    const allocations = allocateFrames(analysis, targetCount);
    const frames = allocations.flatMap((frameCount, cutIndex) => selectCutFrames(analysis, cutIndex, frameCount));

    if (frames.length !== gridCapacity) {
        const adjustedGrid = chooseGrid(analysis, frames.length, options.columns);
        return { ...adjustedGrid, frames };
    }
    return { ...grid, frames };
}
