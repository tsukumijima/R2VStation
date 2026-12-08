import { stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { readJSON } from '~/.server/fs';

/** フレーム情報 JSON の mtime・サイズ別キャッシュ (同一ファイルへの重複読み込みを抑える) */
const tileMetadataCache = new Map<string, { mtimeMs: number; size: number; data: TileMetadata }>();
const TILE_METADATA_CACHE_LIMIT = 2048;

export const tileMetadataSchema = z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frames: z.array(z.object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        time: z.number().nonnegative(),
        // カット解析から作ったタイルだけが持つ、表示順の0始まりのフレーム番号とカット ID (既存のタイルは作り直さない)
        frameIndex: z.number().int().nonnegative().optional(),
        cutId: z.string().min(1).optional(),
    })),
});
export type TileMetadata = z.infer<typeof tileMetadataSchema>;

/** タイル画像と同じフォルダに置くフレーム情報の保存先を求める。
 * @param tilePath タイル画像のパス
 * @returns タイル画像の拡張子を .json に変更したパス
 */
export function tileMetadataPath(tilePath: string): string {
    return path.join(path.dirname(tilePath), path.parse(tilePath).name + '.json');
}

/** タイルのフレーム情報を読み出す。JSON がないか読めなければ undefined を返す。
 * @param tilePath タイル画像のパス
 * @returns フレーム情報 (JSON がないか読めなければ undefined)
 */
export async function readTileMetadata(tilePath: string): Promise<TileMetadata | undefined> {
    const metadataPath = tileMetadataPath(tilePath);
    try {
        const info = await stat(metadataPath);
        const cached = tileMetadataCache.get(metadataPath);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.data;
        const data = await readJSON(metadataPath, tileMetadataSchema);
        if (tileMetadataCache.size >= TILE_METADATA_CACHE_LIMIT) tileMetadataCache.clear();
        tileMetadataCache.set(metadataPath, { mtimeMs: info.mtimeMs, size: info.size, data });
        return data;
    } catch (error) {
        // フレーム情報は無くても近似で動くので、手で書き換えられて壊れていても作品の表示を止めない
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Tile metadata could not be read', { tilePath, error });
        return undefined;
    }
}
