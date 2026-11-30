import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, type RunnerTask } from 'vitest';


/** テストと子プロセスが書き込む一時フォルダの名前の接頭辞 */
const prefix = 'r2vstation-';

/** タスクの木に失敗したテストがあるかを調べる。
 * @param task ファイルまたはスイート
 * @returns 失敗したテストがあれば true
 */
function hasFailure(task: RunnerTask): boolean {
    if (task.result?.state === 'fail') return true;
    return 'tasks' in task && task.tasks.some(hasFailure);
}

/** テストファイル専用の一時フォルダを作り、ファイルのテストがすべて通ったら削除する。
 * 失敗したテストがあるときは、ログや正本を調べられるようにフォルダを残して場所を出力する。
 * ファイルの最上位 (テストの収集中) で呼ぶ。先に登録した後始末ほど後に動くため、子プロセスの停止より後に削除される。
 * @param name フォルダ名に含める検証の名前
 * @returns 作った一時フォルダの絶対パス
 */
export async function createTempDirectory(name: string): Promise<string> {
    const directory = await mkdtemp(path.join(tmpdir(), `${prefix}${name}-`));
    // Vitest はフックの第1引数をフィクスチャの分割代入として解析するため、使わない場合も空のパターンを書く
    // eslint-disable-next-line no-empty-pattern
    afterAll(async ({}, suite) => {
        if (hasFailure(suite)) {
            console.warn(`Test artifacts kept: ${directory}`);
            return;
        }
        await removeTempDirectory(directory);
    });
    return directory;
}

/** createTempDirectory で作った一時フォルダだけを削除する。
 * @param directory 削除する一時フォルダ
 */
export async function removeTempDirectory(directory: string): Promise<void> {
    const resolved = path.resolve(directory);
    // 一時フォルダの直下にある、このテストが作った名前のフォルダ以外は消さない
    if (path.dirname(resolved) !== path.resolve(tmpdir()) || !path.basename(resolved).startsWith(prefix)) {
        throw new Error(`Refusing to remove a directory outside the test temporary folder: ${resolved}`);
    }
    // Windows では終了直後の子プロセスがファイルを掴んでいることがあるため、少し待って再試行する
    await rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
