import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { waitFor } from './wait';


/** アプリのルート (server.js のあるフォルダ) */
export const appRoot = fileURLToPath(new URL('../..', import.meta.url));

/** 子プロセスへ読み込ませる準備処理 */
export const preloads = {
    /** 停止の依頼・HMR のポート・外への通信の拒否・cloudflared の代わり */
    server: fileURLToPath(new URL('./server-preload.ts', import.meta.url)),
    /** 耐障害性のテストで指定の地点で強制終了する */
    crash: fileURLToPath(new URL('./crash-preload.ts', import.meta.url)),
};

export type TestServerOptions = {
    /** ログのファイル名 */
    name: string;
    /** 設定と台帳を置くデータフォルダ (R2VSTATION_DATA_DIR) */
    dataDirectory: string;
    /** ログを書き出すフォルダ */
    logDirectory: string;
    /** 開発サーバー (Vite) として起動するか。false なら buildDirectory のビルドを本番サーバーで配信する */
    isDevelopment?: boolean;
    /** 本番サーバーで配信するビルドのフォルダ (R2VSTATION_BUILD_DIRECTORY) */
    buildDirectory?: string;
    /** 追加の準備処理 */
    extraPreloads?: string[];
    /** 追加の環境変数 */
    env?: Record<string, string>;
};

/** テストが起動した server.js の子プロセス。
 * ポートは OS に選ばせ (PORT=0)、起動のログから実際のポートを読むので、開発 (10600)・本番 (10601) や同時に動くテストと衝突しない。
 */
export class TestServer {
    /** 起動中のサーバー。テストファイルの後始末で残らず止める */
    static readonly running = new Set<TestServer>();
    /** 標準出力と標準エラーをつないだログ */
    output = '';
    /** `http://127.0.0.1:<port>` の形の接続先 */
    base = '';
    /** 終了したときの終了コードとシグナル */
    readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    private readonly log: WriteStream;

    /**
     * @param child 起動した子プロセス
     * @param logPath ログの書き出し先
     */
    private constructor(readonly child: ChildProcess, logPath: string) {
        this.log = createWriteStream(logPath);
        for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', (chunk: Buffer) => {
                this.output += chunk.toString();
                this.log.write(chunk);
            });
        }
        this.exited = new Promise((resolve) => child.once('exit', (code, signal) => {
            TestServer.running.delete(this);
            this.log.end();
            resolve({ code, signal });
        }));
        TestServer.running.add(this);
    }

    /** server.js を起動し、待ち受けを始めるまで待つ。
     * @param options 起動の設定
     * @returns 起動したサーバー
     */
    static async start(options: TestServerOptions): Promise<TestServer> {
        const { name, dataDirectory, logDirectory, isDevelopment = true, buildDirectory, extraPreloads = [], env = {} } = options;
        // Vitest の実行中を示す環境変数は、子プロセスの Vite と React Router の動作を変えないよう渡さない
        const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
        // fork は spawn と同じく windowsHide を受け付けるが、型定義にないため型を広げて渡す
        const forkOptions: ForkOptions & { windowsHide: boolean } = {
            cwd: appRoot,
            execArgv: [...(isDevelopment ? ['--conditions', 'development'] : []), ...[preloads.server, ...extraPreloads].flatMap((file) => ['--import', pathToFileURL(file).href])],
            env: {
                ...inherited, NODE_ENV: isDevelopment ? 'development' : 'production', PORT: '0', R2VSTATION_DATA_DIR: dataDirectory,
                ...(buildDirectory ? { R2VSTATION_BUILD_DIRECTORY: buildDirectory } : {}), ...env,
            },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        };
        const child = fork(path.join(appRoot, 'server.js'), [], forkOptions);
        const server = new TestServer(child, path.join(logDirectory, `${name}.log`));
        const port = await waitFor(`${name} ready`, () => {
            if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} exited before listening\n${server.output}`);
            return server.output.match(/Server is running on http:\/\/0\.0\.0\.0:(\d+)/)?.[1];
        }, { timeout: 120000, diagnostics: () => server.output.slice(-4000) });
        server.base = `http://127.0.0.1:${port}`;
        return server;
    }

    /** 自分が起動したサーバーを止め、終了まで待つ。
     * @param isForced 正常終了の処理を通さずに強制終了するか
     * @returns 終了コードとシグナル
     */
    async stop(isForced = false): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
        if (this.child.exitCode === null && this.child.signalCode === null) {
            if (isForced) this.child.kill('SIGKILL');
            else if (this.child.connected) this.child.send('stop');
        }
        // 正常終了の処理が止まった場合だけ、時間を置いて強制終了する
        const timer = setTimeout(() => this.child.kill('SIGKILL'), 20000);
        try {
            return await this.exited;
        } finally {
            clearTimeout(timer);
        }
    }

    /** 起動中のサーバーをすべて止める。
     * @param isForced 強制終了するか
     */
    static async stopAll(isForced = false): Promise<void> {
        for (const server of [...TestServer.running]) await server.stop(isForced);
    }

    /** 最後のログを返す (時間切れの診断に使う)。
     * @returns ログの末尾
     */
    tail(): string {
        return this.output.slice(-4000);
    }
}
