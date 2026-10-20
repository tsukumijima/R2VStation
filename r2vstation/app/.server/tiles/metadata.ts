import path from 'node:path';

import { z } from 'zod';

import { readJSON } from '~/.server/fs';

export const tileMetadataSchema = z.object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frames: z.array(z.object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        time: z.number().nonnegative(),
    })),
});
export type TileMetadata = z.infer<typeof tileMetadataSchema>;

/** タイル画像と同じフォルダに置くコマ情報の保存先を求める。
 * @param tilePath タイル画像のパス
 * @returns タイル画像の拡張子を .json に変更したパス
 */
export function tileMetadataPath(tilePath: string): string {
    return path.join(path.dirname(tilePath), path.parse(tilePath).name + '.json');
}

/** タイルのコマ情報を読み出す。JSON がないか読めなければ undefined を返す。
 * @param tilePath タイル画像のパス
 * @returns コマ情報 (JSON がないか読めなければ undefined)
 */
export async function readTileMetadata(tilePath: string): Promise<TileMetadata | undefined> {
    try { return await readJSON(tileMetadataPath(tilePath), tileMetadataSchema); }
    catch (error) {
        // コマ情報は無くても近似で動くので、手で書き換えられて壊れていても作品の表示を止めない
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Tile metadata could not be read', { tilePath, error });
        return undefined;
    }
}
