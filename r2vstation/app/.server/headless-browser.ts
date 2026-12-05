import path from 'node:path';

import { chromium, errors, type BrowserContext, type Page } from 'patchright';

/**
 * Web サービスの自動操作に使う、R2VStation 専用プロファイルの Chrome を1つだけ管理する。
 *
 * プロファイルは `<dataDirectory>/headless-chrome-profile` に固定し、普段使いの Chrome には接続しない。
 * 同じプロファイルを開ける Chrome は1プロセスだけなので、自動操作する Web サービスが増えても、このインスタンスを共有して操作を1本ずつ直列に実行する。
 * Chrome は既定で最小化して起動し、手動ログインが必要になったらタスクバーから開ける。
 */
export class HeadlessBrowser {
    /** Chrome のプロファイルの保存先 */
    readonly profileDirectory: string;
    private context?: BrowserContext;
    private page?: Page;
    private pending: Promise<unknown> = Promise.resolve();
    private isClosing = false;

    /**
     * @param dataDirectory 設定とキャッシュの保存先 (この中の headless-chrome-profile をプロファイルに使う)
     * @param options 起動時のウィンドウ設定。isMinimized が false なら最大化して起動する
     */
    constructor(dataDirectory: string, private readonly options: { isMinimized?: boolean } = {}) {
        this.profileDirectory = path.join(dataDirectory, 'headless-chrome-profile');
    }

    /** close() が呼ばれた後か (以降の操作は受け付けない)
     * @returns 終了を要求済みなら true
     */
    get isClosed(): boolean {
        return this.isClosing;
    }

    /** 前の操作が終わってから、Chrome を必要なときだけ起動して画面操作を実行する。
     * @param signal サーバー終了時の中断通知
     * @param operation 操作用のページを受け取る処理
     * @returns 操作の結果
     */
    async run<T>(signal: AbortSignal, operation: (page: Page) => Promise<T>): Promise<T> {
        const job = this.pending.catch(() => undefined).then(async () => {
            signal.throwIfAborted();
            if (this.isClosing) throw new Error('ブラウザの自動操作を終了しています。');
            // 初めて使うときだけ専用プロファイルを開く
            if (!this.context) {
                // シグナルは server.js の終了処理が受け持ち、Chrome は close() で順に閉じる
                const isMinimized = this.options.isMinimized ?? true;
                const context = await chromium.launchPersistentContext(this.profileDirectory, {
                    channel: 'chrome', headless: false, chromiumSandbox: true, colorScheme: 'dark',
                    // 最小化起動ではウィンドウの復元幅が小さくなりレスポンシブ折りたたみが起きるため、デスクトップ幅を固定する
                    viewport: isMinimized ? { width: 1440, height: 900 } : null,
                    // 最小化中もタイマー・描画・入力を処理できるよう、バックグラウンドの制限を無効化する
                    args: [
                        ...(isMinimized ? ['--start-minimized', '--window-size=1440,900'] : ['--start-maximized']),
                        '--disable-background-timer-throttling',
                        '--disable-backgrounding-occluded-windows',
                        '--disable-renderer-backgrounding',
                    ],
                    acceptDownloads: true,
                    handleSIGINT: false, handleSIGTERM: false,
                });
                try {
                    // 起動待ちの間に終了が要求された場合も、起動した Chrome を残さない
                    if (this.isClosing) throw new Error('ブラウザの自動操作を終了しています。');
                    context.setDefaultTimeout(15000);
                    const page = context.pages()[0] ?? await context.newPage();

                    // Chrome が起動引数を反映しなかった場合も、操作を始める前に最小化する
                    if (isMinimized) {
                        const session = await context.newCDPSession(page);
                        try {
                            const { windowId, bounds } = await session.send('Browser.getWindowForTarget');
                            // すでに最小化されていればウィンドウの状態を変えずに使う
                            if (bounds.windowState !== 'minimized') {
                                await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
                            }
                        } finally {
                            await session.detach();
                        }
                    }

                    // 最小化を待つ間に終了が要求されていたら、操作を始めず Chrome を閉じる
                    if (this.isClosing) throw new Error('ブラウザの自動操作を終了しています。');
                    this.context = context;
                    this.page = page;
                    context.on('close', () => { this.context = undefined; this.page = undefined; });
                } catch (error) {
                    // 初期化できなかった Chrome を閉じ、次の操作で専用プロファイルを開き直せるようにする
                    await context.close();
                    throw error;
                }
            }
            // 利用者がタブを閉じていたら、同じウィンドウに新しいタブを開いて続ける
            if (!this.page || this.page.isClosed()) this.page = await this.context.newPage();
            const page = this.page;
            try {
                return await operation(page);
            } catch (error) {
                // タイムアウトしたページ遷移は裏で続くため、止めないと次の操作中に別の画面へ移ってしまう
                // 呼び出し側が工程名を付けて包み直したエラーも、cause をたどって元のタイムアウトを探す
                let cause: unknown = error;
                while (cause instanceof Error && !(cause instanceof errors.TimeoutError && cause.message.startsWith('page.goto:'))) cause = cause.cause;
                if (cause instanceof Error && !page.isClosed()) {
                    try {
                        const browserSession = await page.context().newCDPSession(page);
                        try { await browserSession.send('Page.stopLoading'); }
                        finally { await browserSession.detach(); }
                    } catch (stopError) { console.error('Browser navigation stop failed', stopError); }
                }
                throw error;
            }
        });
        this.pending = job;
        return job;
    }

    /** 自分が起動した Chrome を閉じ、待機していた画面操作も終了させる。 */
    async close(): Promise<void> {
        this.isClosing = true;
        await this.context?.close();
        await this.pending.catch(() => undefined);
        // 待機中の操作が Chrome を起動し終えていた場合も閉じる
        await this.context?.close();
    }
}
