import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { chromium, errors, type BrowserContext, type Page } from 'patchright';
import { z } from 'zod';

import { replaceFile } from '~/.server/fs';

// previs は 3D プリビズの描画専用のタブで、Runway の投入とは別の待ち行列で直列に処理する
type PageRole = 'submission' | 'status' | 'download' | 'previs';

// 補助タブを最後に使ってから閉じるまでの時間
// Runway の完了確認は2秒ごと (一時的なエラーの後は最大30秒後) に同じタブで続くため、その間はタブと読み込み済みの画面を使い回す
const AUXILIARY_PAGE_IDLE_MS = 60000;

// Chrome のユーザーデータディレクトリ直下の Local State のうち、ここで読み書きする部分だけを検証する
const localStateSchema = z.looseObject({
    password_manager: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Windows の Chrome が新しいプロファイルで起動したときに、空のパスワードで Windows へのログオンを試みないようにする。
 *
 * Chrome は Local State の password_manager.os_password_last_changed が無いか、OS のパスワードの最終変更時刻より古いと、空のパスワードで LogonUser を呼んでパスワードが空かを調べる (chrome/browser/password_manager/password_manager_util_win.cc の CheckBlankPasswordWithPrefs)。
 * パスワードを設定したアカウントではこれが失敗ログオン (イベント ID 4625) として記録され、使い捨てのプロファイルで Chrome を繰り返し起動するとアカウントがロックアウトされる。
 * 値が最終変更時刻以上であれば Chrome は LogonUser を呼ばないため、未設定のときだけ現在時刻を書いておく。
 * 値は base::Time の内部値 (1601-01-01 UTC からのマイクロ秒) の10進文字列で、Chrome は起動ごとに実際の最終変更時刻へ書き直す。
 * 以降にパスワードを変更した場合は、Chrome の本来の動作どおり変更後の初回起動で1度だけ調べ直す。
 *
 * @param userDataDirectory Chrome のユーザーデータディレクトリ (起動前に呼ぶ)
 */
export async function seedChromeLocalState(userDataDirectory: string): Promise<void> {
    if (process.platform !== 'win32') return;
    const localStatePath = path.join(userDataDirectory, 'Local State');
    let localState: z.infer<typeof localStateSchema> = {};
    try {
        localState = localStateSchema.parse(JSON.parse(await readFile(localStatePath, 'utf8')));
    } catch (error) {
        // 新しいプロファイルでは Local State がまだ無い。壊れた Local State は Chrome も破棄して作り直すため、同じく空から書く
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError) && !(error instanceof z.ZodError)) throw error;
    }
    const passwordManager = localState.password_manager ?? {};
    // Chrome が調べた結果が既にあれば、その値を使わせる
    if (typeof passwordManager.os_password_last_changed === 'string' && /^[1-9]\d*$/.test(passwordManager.os_password_last_changed)) return;
    const windowsEpochOffsetMs = 11644473600000n;
    passwordManager.os_password_last_changed = ((BigInt(Date.now()) + windowsEpochOffsetMs) * 1000n).toString();
    // パスワードが空かどうかは、自動操作の Chrome が保存済みパスワードを表示するときの OS 認証にだけ使われる
    if (typeof passwordManager.os_password_blank !== 'boolean') passwordManager.os_password_blank = false;
    localState.password_manager = passwordManager;
    await mkdir(userDataDirectory, { recursive: true });
    await replaceFile(localStatePath, JSON.stringify(localState));
}

/**
 * Web サービスの自動操作に使う、R2VStation 専用プロファイルの Chrome を1つだけ管理する。
 *
 * プロファイルは `<dataDirectory>/headless-chrome-profile` に固定し、普段使いの Chrome には接続しない。
 * プロファイルは1プロセスで共有し、投入・状態の確認・ダウンロード・3D プリビズの描画を別のタブで進める。
 * 起動時は投入用の1タブだけを開き、補助タブは必要になったときに開いて、しばらく使われなければ閉じる。
 * Chrome は既定で最小化して起動し、手動ログインが必要になったらタスクバーから開ける。
 */
export class HeadlessBrowser {
    /** Chrome のプロファイルの保存先 */
    readonly profileDirectory: string;
    private context?: BrowserContext;
    private page?: Page;
    private readonly resultPages = new Map<PageRole, Page>();
    private readonly pending = new Map<PageRole, Promise<unknown>>();
    private readonly idleTimers = new Map<PageRole, ReturnType<typeof setTimeout>>();
    private launching?: Promise<void>;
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

    /** 同じタブの前の操作が終わってから、Chrome を必要なときだけ起動して画面操作を実行する。
     * @param signal サーバー終了時の中断通知
     * @param operation 操作用のページを受け取る処理
     * @param pageRole 操作に使うタブ
     * @returns 操作の結果
     */
    async run<T>(signal: AbortSignal, operation: (page: Page) => Promise<T>, pageRole: PageRole = 'submission'): Promise<T> {
        // 使い終わった補助タブを閉じる予約は、同じタブの次の操作が来た時点で取り消す
        clearTimeout(this.idleTimers.get(pageRole));
        this.idleTimers.delete(pageRole);
        const previous = this.pending.get(pageRole) ?? Promise.resolve();
        const job = previous.catch(() => undefined).then(async () => {
            signal.throwIfAborted();
            if (this.isClosing) throw new Error('ブラウザの自動操作を終了しています。');
            // 初めて使うときだけ専用プロファイルを開く
            if (!this.context) {
                this.launching ??= this.launch().finally(() => { this.launching = undefined; });
                await this.launching;
            }
            signal.throwIfAborted();
            if (this.isClosing || !this.context) throw new Error('ブラウザの自動操作を終了しています。');

            let page = pageRole === 'submission' ? this.page : this.resultPages.get(pageRole);
            // 利用者がタブを閉じていたら、同じウィンドウに新しいタブを開いて続ける
            if (!page || page.isClosed()) {
                const windowPage = this.context.pages()[0];
                const session = windowPage && await this.context.newCDPSession(windowPage);
                try {
                    const window = await session?.send('Browser.getWindowForTarget');
                    page = await this.context.newPage();
                    if (session && window?.bounds.windowState === 'minimized') {
                        await session.send('Browser.setWindowBounds', { windowId: window.windowId, bounds: { windowState: 'minimized' } });
                    }
                } finally {
                    await session?.detach();
                }
                if (pageRole === 'submission') this.page = page;
                else this.resultPages.set(pageRole, page);
            }
            try {
                return await operation(page);
            } catch (error) {
                // タイムアウトしたページ遷移は裏で続くため、止めないと次の操作中に別の画面へ移ってしまう
                // 呼び出し側が工程名を付けて包み直したエラーも、cause をたどって元のタイムアウトを探す
                let cause: unknown = error;
                while (cause instanceof Error && !(cause instanceof errors.TimeoutError && /^page\.(goto|reload):/.test(cause.message))) cause = cause.cause;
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
        this.pending.set(pageRole, job);
        try { return await job; }
        finally {
            if (this.pending.get(pageRole) === job) {
                this.pending.delete(pageRole);
                // 補助タブ (status・download・previs) は、続けて使われなければ閉じてメモリを解放する (通常時は1タブ最小構成を保つ)
                if (pageRole !== 'submission' && !this.isClosing) this.scheduleAuxiliaryPageClose(pageRole);
            }
        }
    }

    /** 補助タブが一定時間使われなかったら閉じるよう予約する。
     * @param pageRole 閉じる補助タブ
     */
    private scheduleAuxiliaryPageClose(pageRole: Exclude<PageRole, 'submission'>): void {
        const timer = setTimeout(() => {
            this.idleTimers.delete(pageRole);
            // 予約の後に同じタブの操作が始まっていたら、その操作が終わってから改めて予約する
            if (this.pending.has(pageRole)) return;
            const page = this.resultPages.get(pageRole);
            // 次の操作が新しいタブを開けるよう、閉じ終わるのを待たずに対応を外す
            this.resultPages.delete(pageRole);
            // 投入用のタブを兼ねている場合は閉じない
            if (page && page !== this.page && !page.isClosed()) {
                page.close().catch((error: unknown) => console.error('Browser auxiliary page close failed', error));
            }
        }, AUXILIARY_PAGE_IDLE_MS);
        // 閉じる予約だけが残っていても、プロセスの終了を妨げない
        timer.unref();
        this.idleTimers.set(pageRole, timer);
    }

    /** 補助タブを閉じる予約をすべて取り消す。 */
    private clearIdleTimers(): void {
        for (const timer of this.idleTimers.values()) clearTimeout(timer);
        this.idleTimers.clear();
    }

    /** 起動前にプロファイルの異常終了フラグと前回のセッション復元ファイルを清掃し、不要なタブ復元と復元バブルを防ぐ。 */
    private async sanitizeProfileBeforeLaunch(): Promise<void> {
        await seedChromeLocalState(this.profileDirectory);
        const defaultDirectory = path.join(this.profileDirectory, 'Default');
        // 前回開いていたタブの復元ファイルだけを消し、ログイン情報 (Cookie・Local Storage) は維持する
        await rm(path.join(defaultDirectory, 'Sessions'), { recursive: true, force: true }).catch(() => undefined);
        const preferencesPath = path.join(defaultDirectory, 'Preferences');
        try {
            const raw = await readFile(preferencesPath, 'utf8');
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const profile = (typeof parsed.profile === 'object' && parsed.profile !== null ? parsed.profile : {}) as Record<string, unknown>;
            if (profile.exit_type !== 'Normal' || profile.exited_cleanly !== true) {
                profile.exit_type = 'Normal';
                profile.exited_cleanly = true;
                parsed.profile = profile;
                await writeFile(preferencesPath, JSON.stringify(parsed), 'utf8');
            }
        } catch {
            // 初回起動で Preferences がまだ無い場合や破損時はそのまま Chrome 側で初期化させる
        }
    }

    /** 最小1タブ構成で Chrome を起動し、余計な復元タブを閉じてから最小化する。 */
    private async launch(): Promise<void> {
        await this.sanitizeProfileBeforeLaunch();
        // シグナルは server.js の終了処理が受け持ち、Chrome は close() で順に閉じる
        const isMinimized = this.options.isMinimized ?? true;
        const context = await chromium.launchPersistentContext(this.profileDirectory, {
            channel: 'chrome', headless: false, chromiumSandbox: true, colorScheme: 'dark',
            // 最小化起動ではウィンドウの復元幅が小さくなりレスポンシブ折りたたみが起きるため、デスクトップ幅を固定する
            viewport: isMinimized ? { width: 1440, height: 900 } : null,
            // 最小化中もタイマー・描画・入力を処理できるよう、バックグラウンドの制限を無効化し、クラッシュ復元バブルを抑止する
            args: [
                ...(isMinimized ? ['--start-minimized', '--window-size=1440,900'] : ['--start-maximized']),
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding',
                '--hide-crash-restore-bubble',
                '--disable-session-crashed-bubble',
                '--no-first-run',
            ],
            acceptDownloads: true,
            handleSIGINT: false, handleSIGTERM: false,
        });
        try {
            // 起動待ちの間に終了が要求された場合も、起動した Chrome を残さない
            if (this.isClosing) throw new Error('ブラウザの自動操作を終了しています。');
            context.setDefaultTimeout(15000);
            const existingPages = context.pages();
            const page = existingPages[0] ?? await context.newPage();
            // 前回の名残などで2枚以上のタブが開いていればすべて閉じ、1タブ最小構成で始める
            for (const extra of existingPages.slice(1)) {
                if (!extra.isClosed()) await extra.close().catch(() => undefined);
            }
            await page.bringToFront();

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
            context.on('close', () => {
                this.context = undefined;
                this.page = undefined;
                this.resultPages.clear();
                this.clearIdleTimers();
            });
        } catch (error) {
            // 初期化できなかった Chrome を閉じ、次の操作で専用プロファイルを開き直せるようにする
            await context.close();
            throw error;
        }
    }

    /** 自分が起動した Chrome を閉じ、待機していた画面操作も終了させる。 */
    async close(): Promise<void> {
        this.isClosing = true;
        this.clearIdleTimers();
        await this.context?.close();
        await Promise.allSettled(this.pending.values());
        // 待機中の操作が Chrome を起動し終えていた場合も閉じる
        await this.context?.close();
    }
}
