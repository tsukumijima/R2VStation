import path from 'node:path';

import { z } from 'zod';

import { readJSON, serialize, writeJSON } from '~/.server/fs';

export const uploadDestinationSchema = z.union([
    z.object({ projectID: z.string().uuid(), kind: z.enum(['Location', 'Look', 'Motion', 'Other']) }),
    z.object({ character: z.string().min(1), kind: z.enum(['Capture', 'Face', 'Outfit', 'Sheet', 'Look']) }),
]);
export const uiStateSchema = z.object({
    columnWidths: z.record(z.string(), z.number().positive()).default({}),
    lastUploadDestination: uploadDestinationSchema.nullable().default(null),
    lastProjectID: z.string().uuid().nullable().default(null),
    lastSessionID: z.string().uuid().nullable().default(null),
});
// 既定値は保存スキーマに限り、部分更新では省略した項目をそのまま保持する
export const uiStateChangeSchema = z.object({
    columnWidths: z.record(z.string(), z.number().positive()),
    lastUploadDestination: uploadDestinationSchema.nullable(),
    lastProjectID: z.string().uuid().nullable(),
    lastSessionID: z.string().uuid().nullable(),
}).partial();

/** UI ステートを読み出す。初回は各画面の既定幅を使う。
 * @param dataDirectory アプリのデータ保存先
 * @returns UI ステート
 */
export async function readUIState(dataDirectory: string) {
    try { return await readJSON(path.join(dataDirectory, 'ui-state.json'), uiStateSchema); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return uiStateSchema.parse({});
    }
}

/** 指定された項目だけを既存の UI ステートへ統合する。
 * @param dataDirectory アプリのデータ保存先
 * @param change 保存する項目。列幅は列のキーごとに統合する
 * @returns 更新後の UI ステート
 */
export async function saveUIState(dataDirectory: string, change: z.infer<typeof uiStateChangeSchema>) {
    const valid = uiStateChangeSchema.parse(change);
    const filePath = path.join(dataDirectory, 'ui-state.json');
    // すでに同じ値が保存されていれば、ファイルロックの取得と書き込みを省く
    const before = await readUIState(dataDirectory);
    const preview = { ...before, ...valid, columnWidths: { ...before.columnWidths, ...valid.columnWidths } };
    if (JSON.stringify(before) === JSON.stringify(preview)) return before;
    return serialize(filePath, async () => {
        const current = await readUIState(dataDirectory);
        const next = { ...current, ...valid, columnWidths: { ...current.columnWidths, ...valid.columnWidths } };
        if (JSON.stringify(current) !== JSON.stringify(next)) await writeJSON(filePath, uiStateSchema, next);
        return next;
    });
}
