import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { applyConfigInPlace, readConfig, type Config } from '~/.server/config';
import { MediaAnalysisQueue } from '~/.server/cuts/queue';
import { RunwayAdapter, RunwayBrowser } from '~/.server/engines/runway';
import { tryFileLock } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { HeadlessBrowser } from '~/.server/headless-browser';
import { Operations } from '~/.server/operations';
import { createPrevisLeaderService } from '~/.server/previs-renderer';
import { FileSync } from '~/.server/sync';

export type BackgroundServices = Awaited<ReturnType<typeof startServices>>;

/** リーダーのプロセスだけが動かす常駐処理 (生成の待ち行列以外)。リーダーになったときに開始し、リーダーを降りるときに停止する */
export type LeaderService = {
    /** リーダーになったときに処理を開始する。失敗するとリーダーを降りる */
    start: (context: LeaderServiceContext) => Promise<void> | void;
    /** リーダーを降りるときに処理を停止する。自動操作の Chrome はこの後に閉じる */
    stop: () => Promise<void> | void;
    /** 進行中の処理があり、開発サーバーから本番サーバーへリーダーを譲るのを待つべきか */
    isBusy?: () => boolean;
};

/** リーダーの常駐処理が開始時に受け取る共有の処理 */
export type LeaderServiceContext = {
    config: Config;
    operations: Operations;
    sync: FileSync;
    browser: HeadlessBrowser;
    dataDirectory: string;
    /** HTTP の待ち受けポート (テストなどで HTTP を待ち受けずに起動したときは undefined) */
    port?: number;
};

/** サーバーの起動口から1回だけ、追随と操作層を起動する。
 * @param appRoot アプリのルート
 * @param isDevelopment 開発サーバーとして起動したか
 * @param port HTTP の待ち受けポート
 * @returns loader・action と共有する処理
 */
export async function startServices(appRoot: string, isDevelopment = false, port?: number) {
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
    // リーダーの間だけ動かす常駐処理。新しい処理はこの配列へ1行ずつ追加する
    const leaderServices: LeaderService[] = [
        new MediaAnalysisQueue(),
        createPrevisLeaderService(),
    ];
    // 開始に成功し、リーダーを降りるときに停止する常駐処理
    let runningLeaderServices: LeaderService[] = [];
    shutdown.signal.addEventListener('abort', () => {
        if (timer) clearTimeout(timer);
        if (generation) generation.shouldYield = true;
    }, { once: true });

    /** 引き継ぎ前に、旧リーダーが所有する処理を終了する。 */
    const stopLeader = async () => {
        if (!releaseLeader) return;
        try {
            await sync.setReconciliation(false);
            // Chrome を使う常駐処理を先に止める。1つの停止に失敗しても残りの停止と Chrome の終了は続け、最初の失敗を後で投げる
            const stopResults = await Promise.allSettled(runningLeaderServices.map(async (service) => { await service.stop(); }));
            runningLeaderServices = [];
            // 受付の記録を確定する猶予の後に、保留中のブラウザ操作を解消する
            await generation?.close(async () => { await browser?.close(); });
            const stopFailure = stopResults.find((result) => result.status === 'rejected');
            if (stopFailure) throw stopFailure.reason;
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
                // 生成の投入やリーダーの常駐処理が進行中の間は、終わるまでリーダーを譲らない
                if (releaseLeader && !generation?.isBusy && !runningLeaderServices.some((service) => service.isBusy?.() === true)) {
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
            for (const service of leaderServices) {
                runningLeaderServices.push(service);
                await service.start({ config, operations, sync, browser, dataDirectory, port });
            }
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
        try {
            await stopLeader();
        } finally {
            await sync.close();
            await releaseProduction?.();
        }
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
