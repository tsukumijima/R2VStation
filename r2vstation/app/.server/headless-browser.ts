import path from 'node:path';

import { chromium, errors, type BrowserContext, type Page } from 'patchright';

/**
 * Web サービスの自動操作に使う、R2VStation 専用プロファイルの Chrome を1つだけ管理する。
 *
 * プロファイルは `<dataDirectory>/headless-chrome-profile` に固定し、普段使いの Chrome には接続しない。
 * 同じプロファイルを開ける Chrome は1プロセスだけなので、自動操作する Web サービスが増えても、このインスタンスを共有して操作を1本ずつ直列に実行する。
 * ログインは利用者が開いたウィンドウで手で行うため、Chrome はヘッドレスにせず画面に表示する。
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
     */
    constructor(dataDirectory: string) {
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
                this.context = await chromium.launchPersistentContext(this.profileDirectory, {
                    channel: 'chrome', headless: false, chromiumSandbox: true, colorScheme: 'dark', viewport: null,
                    args: ['--start-maximized'], acceptDownloads: true,
                    handleSIGINT: false, handleSIGTERM: false,
                });
                this.context.setDefaultTimeout(15000);
                this.page = this.context.pages()[0] ?? await this.context.newPage();
                this.context.on('close', () => { this.context = undefined; this.page = undefined; });
                // 起動待ちの間に終了が要求された場合も、起動した Chrome を残さない
                if (this.isClosing) { await this.context.close(); throw new Error('ブラウザの自動操作を終了しています。'); }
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
