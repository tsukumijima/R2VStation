import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { applyConfigInPlace, readConfig } from '~/.server/config';
import { RunwayAdapter, RunwayBrowser } from '~/.server/engines/runway';
import { tryFileLock } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { HeadlessBrowser } from '~/.server/headless-browser';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

export type BackgroundServices = Awaited<ReturnType<typeof startServices>>;

/** サーバーの起動口から1回だけ、追随と操作層を起動する。
 * @param appRoot アプリのルート
 * @param isDevelopment 開発サーバーとして起動したか
 * @returns loader・action と共有する処理
 */
export async function startServices(appRoot: string, isDevelopment = false) {
    const dataDirectory = path.resolve(process.env.R2VSTATION_DATA_DIR ?? path.join(appRoot, 'data'));
    const config = await readConfig(appRoot, dataDirectory);
    await mkdir(config.projectsRoot, { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
    const roots = await Promise.all([realpath(config.projectsRoot), realpath(dataDirectory)]);
    const identity = createHash('sha256').update(JSON.stringify(process.platform === 'win32' ? roots.map((root) => root.toLowerCase()) : roots)).digest('hex');
    const lockPath = path.join(roots[1], 'leaders', identity);
    const sync = new FileSync(config.projectsRoot, false);
    const operations = new Operations(config, sync, dataDirectory, appRoot);
    operations.hasRunwayAutomation = true;
    const shutdown = new AbortController();
    let releaseProduction: (() => Promise<void>) | undefined;
    let releaseLeader: (() => Promise<void>) | undefined;
    let generation: GenerationRunner | undefined;
    let browser: HeadlessBrowser | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tick: Promise<void> | undefined;
    shutdown.signal.addEventListener('abort', () => {
        if (timer) clearTimeout(timer);
        if (generation) generation.shouldYield = true;
    }, { once: true });

    /** 引き継ぎ前に、旧リーダーが所有する処理を終了する。 */
    const stopLeader = async () => {
        if (!releaseLeader) return;
        try {
            await sync.setReconciliation(false);
            // 受付の記録を確定する猶予の後に、保留中のブラウザ操作を解消する
            await generation?.close(async () => { await browser?.close(); });
        } finally {
            operations.isGenerationLeader = false;
            sync.notify();
            // リーダーのみが登録した Runway アダプタだけを安全に取り除く
            for (let index = operations.adapters.length - 1; index >= 0; index -= 1) {
                if (operations.adapters[index].id.startsWith('runway-')) operations.adapters.splice(index, 1);
            }
            generation = undefined;
            browser = undefined;
            await releaseLeader();
            releaseLeader = undefined;
        }
    };

    /** 本番優先で所有権を取得し、旧リーダーの処理が空いたときに引き継ぐ。 */
    const elect = async () => {
        applyConfigInPlace(config, await readConfig(appRoot, dataDirectory));
        if (shutdown.signal.aborted) return;
        if (!isDevelopment && !releaseProduction) releaseProduction = await tryFileLock(lockPath + '-production');
        if (isDevelopment) {
            const releaseProbe = await tryFileLock(lockPath + '-production');
            if (releaseProbe) {
                await releaseProbe();
                if (generation) generation.shouldYield = false;
            }
            else {
                if (generation) generation.shouldYield = true;
                if (releaseLeader && !generation?.isBusy) {
                    await stopLeader();
                    console.log('Generation role: follower');
                }
                return;
            }
        }
        if (releaseLeader || shutdown.signal.aborted) return;
        releaseLeader = await tryFileLock(lockPath);
        if (!releaseLeader) return;
        // 自動操作の Chrome はリーダーだけが起動し、Web サービスごとの操作クラスで共有する
        browser = new HeadlessBrowser(dataDirectory);
        const runway = new RunwayBrowser(config, dataDirectory, browser, operations);
        operations.adapters.push(new RunwayAdapter('runway-unlimited', runway), new RunwayAdapter('runway-credits', runway));
        generation = new GenerationRunner(operations, dataDirectory);
        try {
            await generation.start(() => sync.setReconciliation(true));
            operations.isGenerationLeader = true;
            sync.notify();
            console.log('Generation role: leader');
        } catch (error) {
            await stopLeader();
            throw error;
        }
    };

    /** PID を確認して、停止したリーダーから所有権を引き継ぐ。 */
    const schedule = () => {
        if (shutdown.signal.aborted) return;
        timer = setTimeout(() => {
            tick = elect().catch((error) => console.error('Generation leader election failed', error));
            void tick.finally(schedule);
        }, 1000);
    };

    /** HTTP 受付停止後に、処理と監視を終了してからロックを解放する。 */
    const close = async () => {
        shutdown.abort();
        await tick;
        operations.materials.close();
        await stopLeader();
        await sync.close();
        await releaseProduction?.();
    };

    try {
        await sync.start();
        await elect();
    } catch (error) {
        await close();
        throw error;
    }
    if (!releaseLeader) console.log('Generation role: follower');
    schedule();
    return { config, sync, operations, shutdown, close, cacheDirectory: path.join(dataDirectory, 'cache/thumbnails') };
}
