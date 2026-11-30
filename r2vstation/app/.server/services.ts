import path from 'node:path';

import { readConfig } from '~/.server/config';
import { RunwayAdapter, RunwayBrowser } from '~/.server/engines/runway';
import { GenerationRunner } from '~/.server/generation';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

export type BackgroundServices = Awaited<ReturnType<typeof startServices>>;

/** サーバーの起動口から1回だけ、追随と操作層を起動する。
 * @param appRoot アプリのルート
 * @returns loader・action と共有する処理
 */
export async function startServices(appRoot: string) {
    const dataDirectory = path.resolve(process.env.R2VSTATION_DATA_DIR ?? path.join(appRoot, 'data'));
    const config = await readConfig(appRoot, dataDirectory);
    const sync = new FileSync(config.projectsRoot);
    try { await sync.start(); }
    catch (error) { await sync.close(); throw error; }
    const operations = new Operations(config, sync, dataDirectory, appRoot);
    const runway = new RunwayBrowser(config, dataDirectory, operations);
    operations.adapters.push(new RunwayAdapter('runway-unlimited', runway), new RunwayAdapter('runway-credits', runway));
    const generation = new GenerationRunner(operations, dataDirectory);
    try { await generation.start(); }
    catch (error) {
        // 起動途中の終了でも、ブラウザを閉じる前に生成処理へ中断を通知する
        const generationClosing = generation.close();
        await runway.close();
        await generationClosing;
        await sync.close();
        throw error;
    }
    return { config, sync, operations, generation, runway, cacheDirectory: path.join(dataDirectory, 'cache/thumbnails') };
}
