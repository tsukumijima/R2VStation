import { resolve } from 'node:path';

import { serialize, writeJSON } from '~/.server/fs';
import { createFramePlan } from '~/.server/tiles/frame-selector';
import { tileMetadataPath, tileMetadataSchema, type TileMetadata } from '~/.server/tiles/metadata';
import { renderTileImage } from '~/.server/tiles/tile-renderer';

import type { CutAnalysis } from '~/.server/cuts/detector';
import type { FramePlan } from '~/.server/tiles/types';

export type GeneratedTile = {
    outputPath: string;
    width: number;
    height: number;
    metadata: TileMetadata;
    plan: FramePlan;
};

/** カット解析の結果から代表フレームを選び、JPEG のタイル画像を保存する。 */
export class TileGenerator {
    /**
     * カットごとの代表フレームを選び、タイル画像とフレーム情報を保存する。
     * @param videoPath 元動画のパス
     * @param outputPath JPEG の保存先 (親フォルダは呼び出し側で用意する)
     * @param analysis 同じ動画のカット解析の結果
     * @param signal 中断の合図
     * @returns 保存先、画像寸法、フレーム情報と選択したフレーム
     */
    static async generate(videoPath: string, outputPath: string, analysis: CutAnalysis, signal?: AbortSignal): Promise<GeneratedTile> {
        const source = resolve(videoPath);
        const destination = resolve(outputPath);
        // 出力先を誤って元動画と同じにした場合は、読み込み前に止める
        if (source.toLowerCase() === destination.toLowerCase()) {
            throw new Error('タイル画像は元動画と別のパスに保存してください。');
        }
        const plan = createFramePlan(analysis, { mode: 'auto' });
        const metadata = await renderTileImage(source, destination, analysis, plan, signal);
        const metadataPath = tileMetadataPath(destination);
        await serialize(metadataPath, () => writeJSON(metadataPath, tileMetadataSchema, metadata));
        return { outputPath: destination, width: metadata.width, height: metadata.height, metadata, plan };
    }
}
