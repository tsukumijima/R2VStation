import path from 'node:path';

import { readConfig } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

export type BackgroundServices = Awaited<ReturnType<typeof startServices>>;

/** サーバーの起動口から1回だけ、追随と操作層を起動する。
 * @param appRoot アプリのルート
 * @returns loader・action と共有する処理
 */
export async function startServices(appRoot: string) {
    const config = await readConfig(appRoot);
    const sync = new FileSync(config.projectsRoot);
    try { await sync.start(); }
    catch (error) { await sync.close(); throw error; }
    return { config, sync, operations: new Operations(config, sync), cacheDirectory: path.join(appRoot, 'data/cache/thumbnails') };
}
