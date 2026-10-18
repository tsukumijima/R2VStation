import type { AnalysisResult, AnalysisSample, AnalyzedCut } from '~/.server/tiles/types';


export const ANALYSIS_WIDTH = 160;
export const ANALYSIS_HEIGHT = 90;
export const MAX_ANALYSIS_SAMPLES = 1800;
export const MIN_SAMPLE_INTERVAL = 0.12;
const ADAPTIVE_WINDOW = 3;
const ADAPTIVE_RATIO = 3.0;
const MIN_CUT_SCORE = 0.16;
const MIN_CUT_DURATION = 0.7;
type HSVFrame = {
    hue: Uint8Array;
    luminance: Uint8Array;
    saturation: Uint8Array;
};

/**
 * 解析サンプルの局所変化量からカット境界とカット内の動き量を組み立てる。
 * @param samples 時刻順に並んだ解析サンプル
 * @param duration 動画全体の長さ (秒)
 * @param sourceWidth 回転を反映した動画の横幅
 * @param sourceHeight 回転を反映した動画の高さ
 * @returns 動画寸法、解析サンプル、カット範囲
 */
export function buildAnalysisResult(
    samples: AnalysisSample[],
    duration: number,
    sourceWidth: number,
    sourceHeight: number,
): AnalysisResult {
    // 局所的に動き続ける区間では平均スコアも上がるため、突出した変化だけを境界として採用する
    const cutStartIndexes = [0];
    let previousCutTime = 0;
    for (let sampleIndex = ADAPTIVE_WINDOW; sampleIndex < samples.length - ADAPTIVE_WINDOW; sampleIndex += 1) {
        let surroundingTotal = 0;
        for (let offset = -ADAPTIVE_WINDOW; offset <= ADAPTIVE_WINDOW; offset += 1) {
            if (offset !== 0) {
                surroundingTotal += samples[sampleIndex + offset].change;
            }
        }
        const surroundingAverage = surroundingTotal / (ADAPTIVE_WINDOW * 2);
        const adaptiveRatio = samples[sampleIndex].change / Math.max(surroundingAverage, 0.0001);
        const hasMinimumLength = samples[sampleIndex].time - previousCutTime >= MIN_CUT_DURATION;

        if (samples[sampleIndex].change >= MIN_CUT_SCORE && adaptiveRatio >= ADAPTIVE_RATIO && hasMinimumLength) {
            cutStartIndexes.push(sampleIndex);
            previousCutTime = samples[sampleIndex].time;
        }
    }

    const cuts: AnalyzedCut[] = cutStartIndexes.map((startIndex, cutIndex) => {
        const endIndex = cutStartIndexes[cutIndex + 1] ?? samples.length;
        const cutSamples = samples.slice(startIndex, endIndex);
        const cutDuration = cutSamples.at(-1)!.time - cutSamples[0].time;
        const averageMotion = cutSamples.reduce((total, sample) => total + sample.motion, 0) / cutSamples.length;
        return {
            averageMotion,
            duration: cutDuration,
            endIndex,
            isStatic: averageMotion < 0.018 && cutDuration >= 0.8,
            startIndex,
        };
    });

    return {
        cuts,
        cutCount: cuts.length,
        duration,
        samples,
        sourceHeight,
        sourceWidth,
    };
}

/**
 * RGB 画素を PySceneDetect と同じ比較軸になる HSV 成分へ変換する。
 * @param imageData 縮小済みフレームの画素
 * @returns 各画素の HSV 成分
 */
export function convertToHSV(imageData: { width: number; height: number; data: Uint8ClampedArray }): HSVFrame {
    const pixelCount = imageData.width * imageData.height;
    const hue = new Uint8Array(pixelCount);
    const saturation = new Uint8Array(pixelCount);
    const luminance = new Uint8Array(pixelCount);

    // 浮動小数の HSV 変換は解析解像度だけに限定し、出力用フレームの画質と処理時間を分離する
    for (let pixelIndex = 0; pixelIndex < pixelCount; pixelIndex += 1) {
        const sourceIndex = pixelIndex * 4;
        const red = imageData.data[sourceIndex] / 255;
        const green = imageData.data[sourceIndex + 1] / 255;
        const blue = imageData.data[sourceIndex + 2] / 255;
        const maximum = Math.max(red, green, blue);
        const minimum = Math.min(red, green, blue);
        const delta = maximum - minimum;
        let hueValue = 0;

        if (delta > 0) {
            if (maximum === red) {
                hueValue = ((green - blue) / delta) % 6;
            } else if (maximum === green) {
                hueValue = (blue - red) / delta + 2;
            } else {
                hueValue = (red - green) / delta + 4;
            }
            hueValue = (hueValue * 60 + 360) % 360;
        }

        hue[pixelIndex] = Math.round(hueValue / 360 * 255);
        saturation[pixelIndex] = maximum === 0 ? 0 : Math.round(delta / maximum * 255);
        luminance[pixelIndex] = Math.round(maximum * 255);
    }

    return { hue, saturation, luminance };
}

/**
 * 隣接フレーム間の HSV 変化量と、同一カット内の動きに使う輝度変化量を求める。
 * @param current 現在の縮小フレーム
 * @param previous 直前の縮小フレーム
 * @returns 正規化済みの内容変化量と動き量
 */
export function compareFrames(current: HSVFrame, previous: HSVFrame): { change: number; motion: number } {
    let hueDifference = 0;
    let saturationDifference = 0;
    let luminanceDifference = 0;
    let changedPixelCount = 0;

    // 色相は環状値なので 0 と 255 が近接色として扱われる短い側の距離を使う
    for (let pixelIndex = 0; pixelIndex < current.hue.length; pixelIndex += 1) {
        const directHueDifference = Math.abs(current.hue[pixelIndex] - previous.hue[pixelIndex]);
        hueDifference += Math.min(directHueDifference, 256 - directHueDifference);
        saturationDifference += Math.abs(current.saturation[pixelIndex] - previous.saturation[pixelIndex]);
        const pixelLuminanceDifference = Math.abs(current.luminance[pixelIndex] - previous.luminance[pixelIndex]);
        luminanceDifference += pixelLuminanceDifference;

        // 小さな圧縮ノイズを動きとして数えず、視覚的に変化した画素の割合を残す
        if (pixelLuminanceDifference >= 18) {
            changedPixelCount += 1;
        }
    }

    const pixelCount = current.hue.length;
    const componentAverage = (hueDifference + saturationDifference + luminanceDifference) / (pixelCount * 3 * 255);
    return {
        change: componentAverage,
        motion: changedPixelCount / pixelCount * 0.65 + luminanceDifference / (pixelCount * 255) * 0.35,
    };
}

