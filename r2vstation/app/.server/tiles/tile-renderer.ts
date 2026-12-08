import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createCanvas, GlobalFonts, ImageData } from '@napi-rs/canvas';

import { readFrames } from '~/.server/tiles/ffmpeg';

import type { CutAnalysis } from '~/.server/cuts/detector';
import type { TileMetadata } from '~/.server/tiles/metadata';
import type { FramePlan } from '~/.server/tiles/types';

const CUT_COLORS = ['#65E68A', '#FFE176', '#FFAC72', '#FF8FB8', '#CF9CFF', '#86B7FF', '#6FE0E6', '#76E6A2'];
/**
 * 秒数を常にミリ秒まで揃えたタイムスタンプへ変換する。
 * @param seconds 動画先頭からの秒数
 * @returns 01:23:45.569 形式の時刻
 */
function formatTimestamp(seconds: number): string {
    const milliseconds = Math.round(seconds * 1000);
    const hours = Math.floor(milliseconds / 3600000);
    const minutes = Math.floor(milliseconds % 3600000 / 60000);
    const remainingSeconds = Math.floor(milliseconds % 60000 / 1000);
    const remainingMilliseconds = milliseconds % 1000;
    return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}.${remainingMilliseconds.toString().padStart(3, '0')}`;
}

/**
 * 代表フレームを JPEG のタイル画像へ描画する。
 * @param videoPath 元動画の絶対パス
 * @param outputPath JPEG の保存先
 * @param analysis 動画の表示寸法・フレーム時刻とカット
 * @param plan 描画する代表フレームとグリッド
 * @param signal 中断の合図
 * @returns 保存した画像の寸法と、各フレームの矩形・フレーム番号・時刻・カット
 */
export async function renderTileImage(videoPath: string, outputPath: string, analysis: CutAnalysis, plan: FramePlan, signal?: AbortSignal): Promise<TileMetadata> {
    const { displayWidth, displayHeight, frames: videoFrames } = analysis.probe;
    const frameAspectRatio = displayWidth / displayHeight;
    const columns = plan.columns;
    const rows = plan.rows;
    const captionRatio = 0.15;
    const canvasLimits = { width: 7680, height: 4320, pixels: 7680 * 4320 };
    const maximumCellWidth = Math.min(displayWidth, Math.floor(canvasLimits.width / columns));
    const maximumCellWidthFromHeight = Math.floor(canvasLimits.height / rows / (1 / frameAspectRatio + captionRatio));
    const maximumCellWidthFromPixels = Math.floor(Math.sqrt(canvasLimits.pixels / (columns * rows * (1 / frameAspectRatio + captionRatio))));
    const cellWidth = Math.max(80, Math.min(maximumCellWidth, maximumCellWidthFromHeight, maximumCellWidthFromPixels));
    const frameHeight = Math.round(cellWidth / frameAspectRatio);
    const captionHeight = Math.max(20, Math.round(cellWidth * captionRatio));
    const cellHeight = frameHeight + captionHeight;
    const contentWidth = cellWidth * columns;
    const contentHeight = cellHeight * rows;
    // 同梱フォントだけを登録し、ホストのインストール済みフォントに依存させない
    const fontPath = fileURLToPath(new URL('./fonts/OpenSans.ttf', import.meta.url));
    if (!GlobalFonts.has('Tile Caption') && !GlobalFonts.registerFromPath(fontPath, 'Tile Caption')) {
        throw new Error('タイル画像のフォントを読み込めませんでした。');
    }
    const canvas = createCanvas(contentWidth, contentHeight);
    const context = canvas.getContext('2d');
    context.fillStyle = '#000000';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const frameCanvas = createCanvas(cellWidth, frameHeight);
    const frameContext = frameCanvas.getContext('2d');
    const indexes = plan.frames.map((frame) => frame.frameIndex);
    const uniqueIndexes = [...new Set(indexes)];
    await readFrames(videoPath, uniqueIndexes, cellWidth, frameHeight, (pixels, decodedIndex) => {
        frameContext.putImageData(new ImageData(pixels, cellWidth, frameHeight), 0, 0);
        // 短い動画で同じフレームを複数回選んだ場合も、選択した配置順を維持する
        for (let frameIndex = 0; frameIndex < plan.frames.length; frameIndex += 1) {
            if (indexes[frameIndex] !== uniqueIndexes[decodedIndex]) continue;
            const left = frameIndex % columns * cellWidth;
            const top = Math.floor(frameIndex / columns) * cellHeight;
            context.drawImage(frameCanvas, left, top, cellWidth, frameHeight);
            // 黒背景と一体になるキャプション領域へ一定幅のタイムスタンプを配置する
            const timestampFontSize = Math.max(13, Math.round(captionHeight * 0.32));
            context.fillStyle = '#FFFFFF';
            context.font = `600 ${timestampFontSize}px "Tile Caption"`;
            context.textAlign = 'right';
            context.textBaseline = 'middle';
            context.fillText(formatTimestamp(videoFrames[indexes[frameIndex]].startSec), left + cellWidth - captionHeight * 0.28, top + frameHeight + captionHeight / 2);

        }
    }, signal);

    // 同じカットが折り返す場合は行ごとに枠を分割し、左右端の開放で連続性を示す
    for (let cutIndex = 0; cutIndex < analysis.cuts.length; cutIndex += 1) {
        const frameIndexes = plan.frames
            .map((frame, frameIndex) => frame.cutIndex === cutIndex ? frameIndex : -1)
            .filter((frameIndex) => frameIndex >= 0);
        if (frameIndexes.length === 0) {
            continue;
        }

        const firstRow = Math.floor(frameIndexes[0] / columns);
        const lastRow = Math.floor(frameIndexes.at(-1)! / columns);
        const color = CUT_COLORS[cutIndex % CUT_COLORS.length];
        const borderWidth = Math.max(3, Math.round(cellWidth * 0.012));
        const inset = borderWidth / 2 + 1;
        context.strokeStyle = color;
        context.lineWidth = borderWidth;
        context.lineJoin = 'round';

        for (let row = firstRow; row <= lastRow; row += 1) {
            const rowStartIndex = Math.max(frameIndexes[0], row * columns);
            const rowEndIndex = Math.min(frameIndexes.at(-1)!, (row + 1) * columns - 1);
            const startColumn = rowStartIndex % columns;
            const endColumn = rowEndIndex % columns;
            const left = startColumn * cellWidth + inset;
            const top = row * cellHeight + inset;
            const right = (endColumn + 1) * cellWidth - inset;
            const bottom = (row + 1) * cellHeight - inset;
            const isOpenLeft = row > firstRow;
            const isOpenRight = row < lastRow;

            context.beginPath();
            context.moveTo(isOpenLeft ? left - inset : left + borderWidth, top);
            context.lineTo(isOpenRight ? right + inset : right - borderWidth, top);
            if (isOpenRight === false) {
                context.quadraticCurveTo(right, top, right, top + borderWidth);
                context.lineTo(right, bottom - borderWidth);
                context.quadraticCurveTo(right, bottom, right - borderWidth, bottom);
            } else {
                // 右端が次の行へ続く区間では、下辺を別の部分パスとして始めて折り返し境界を水平線だけで描く
                context.moveTo(right + inset, bottom);
            }
            context.lineTo(isOpenLeft ? left - inset : left + borderWidth, bottom);
            if (isOpenLeft === false) {
                context.quadraticCurveTo(left, bottom, left, bottom - borderWidth);
                context.lineTo(left, top + borderWidth);
                context.quadraticCurveTo(left, top, left + borderWidth, top);
            }
            context.stroke();

            // カット名は各連続範囲の先頭だけに置き、タイムスタンプとの役割を分離する
            if (row === firstRow) {
                const labelFontSize = Math.max(14, Math.round(captionHeight * 0.38));
                const label = `Cut ${(cutIndex + 1).toString().padStart(2, '0')}`;
                context.font = `700 ${labelFontSize}px "Tile Caption"`;
                context.textAlign = 'left';
                context.textBaseline = 'middle';
                const labelWidth = context.measureText(label).width;
                context.fillStyle = '#000000';
                context.fillRect(left + borderWidth, top + frameHeight + captionHeight * 0.17, labelWidth + captionHeight * 0.45, captionHeight * 0.66);
                context.fillStyle = color;
                context.fillText(label, left + borderWidth + captionHeight * 0.18, top + frameHeight + captionHeight / 2);
            }
        }
    }

    await writeFile(outputPath, await canvas.encode('jpeg', 92));
    return {
        width: canvas.width, height: canvas.height,
        frames: plan.frames.map((frame, order) => ({
            x: order % columns * cellWidth, y: Math.floor(order / columns) * cellHeight,
            width: cellWidth, height: cellHeight, time: videoFrames[frame.frameIndex].startSec,
            frameIndex: frame.frameIndex, cutId: frame.cutId,
        })),
    };
}
