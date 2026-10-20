import { resolve } from 'node:path';

import { serialize, writeJSON } from '~/.server/fs';
import { findFrameIndex, probeVideo, readFrames } from '~/.server/tiles/ffmpeg';
import { createFramePlan } from '~/.server/tiles/frame-selector';
import { tileMetadataPath, tileMetadataSchema, type TileMetadata } from '~/.server/tiles/metadata';
import { renderTileImage } from '~/.server/tiles/tile-renderer';
import {
    ANALYSIS_HEIGHT, ANALYSIS_WIDTH, buildAnalysisResult, compareFrames, convertToHSV,
    MAX_ANALYSIS_SAMPLES, MIN_SAMPLE_INTERVAL,
} from '~/.server/tiles/video-analyzer';

import type { AnalysisResult, AnalysisSample, FramePlan } from '~/.server/tiles/types';

export type GeneratedTile = {
    outputPath: string;
    width: number;
    height: number;
    metadata: TileMetadata;
    analysis: AnalysisResult;
    plan: FramePlan;
};

/** 動画の解析から JPEG の保存までを、プロセス内で1本ずつ実行する。 */
export class TileGenerator {
    private static pending: Promise<unknown> = Promise.resolve();

    /**
     * 動画からカットごとの代表フレームを選び、タイル画像を保存する。
     * @param videoPath 元動画のパス
     * @param outputPath JPEG の保存先 (親フォルダは呼び出し側で用意する)
     * @returns 保存先、画像寸法、解析結果と選択時刻
     */
    static generate(videoPath: string, outputPath: string): Promise<GeneratedTile> {
        const source = resolve(videoPath);
        const destination = resolve(outputPath);
        // 出力先を誤って元動画と同じにした場合は、読み込み前に止める
        if (source.toLowerCase() === destination.toLowerCase()) {
            return Promise.reject(new Error('タイル画像は元動画と別のパスに保存してください。'));
        }
        const job = this.pending.then(() => this.generateTile(source, destination));
        // 失敗した1本が、後続の動画の生成を止めないようにする
        this.pending = job.catch(() => {});
        return job;
    }

    /**
     * MovieCutTileGenerator の選択規則で動画を解析し、自動配置した JPEG を保存する。
     * @param videoPath 元動画の絶対パス
     * @param outputPath JPEG の保存先
     * @returns 保存したタイルと、その選択根拠
     */
    private static async generateTile(videoPath: string, outputPath: string): Promise<GeneratedTile> {
        const info = await probeVideo(videoPath);
        const interval = Math.max(MIN_SAMPLE_INTERVAL, info.duration / MAX_ANALYSIS_SAMPLES);
        const count = Math.max(2, Math.ceil(info.duration / interval));
        const indexes = Array.from({ length: count }, (_, index) =>
            findFrameIndex(info.timestamps, Math.min(index * interval, info.duration - 0.001)));
        const uniqueIndexes = [...new Set(indexes)];
        const samples: AnalysisSample[] = [];
        let previous: ReturnType<typeof convertToHSV> | null = null;
        let sampleIndex = 0;
        await readFrames(videoPath, uniqueIndexes, ANALYSIS_WIDTH, ANALYSIS_HEIGHT, (pixels, decodedIndex) => {
            const current = convertToHSV({ width: ANALYSIS_WIDTH, height: ANALYSIS_HEIGHT, data: pixels });
            // 同じ表示フレームが連続して選ばれた場合も、各サンプルの記録を残す
            while (sampleIndex < indexes.length && indexes[sampleIndex] === uniqueIndexes[decodedIndex]) {
                const comparison = previous === null ? { change: 0, motion: 0 } : compareFrames(current, previous);
                samples.push({ time: info.timestamps[indexes[sampleIndex]], ...comparison });
                previous = current;
                sampleIndex += 1;
            }
        });
        const analysis = buildAnalysisResult(samples, info.duration, info.width, info.height);
        const plan = createFramePlan(analysis, { mode: 'auto' });
        const metadata = await renderTileImage(videoPath, outputPath, info, analysis, plan);
        const metadataPath = tileMetadataPath(outputPath);
        await serialize(metadataPath, () => writeJSON(metadataPath, tileMetadataSchema, metadata));
        return { outputPath, width: metadata.width, height: metadata.height, metadata, analysis, plan };
    }
}
