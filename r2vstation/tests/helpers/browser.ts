import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium, type Browser, type Page } from 'patchright';

import { seedChromeLocalState } from '~/.server/headless-browser';


const require = createRequire(import.meta.url);

/** 画面が使う Iconify のアイコンセット。外の API へ取りに行かず、導入済みのパッケージから返す */
const iconSets = new Map(['solar', 'material-symbols', 'svg-spinners'].map((prefix) => [`/${prefix}.json`, require(`@iconify-json/${prefix}/icons.json`) as unknown]));

/** テストと検証スクリプトが使う Chrome をヘッドレスで起動する。Chrome を起動するテストは必ずこの関数を通す。
 * chromium.launch() は起動のたびに空の一時プロファイルを作り、Windows では Chrome が空のパスワードでログオンを試みて失敗ログオンを記録する。
 * 繰り返すとアカウントがロックアウトされるため、Local State を事前に書いた一時プロファイルで起動する (seedChromeLocalState を参照)。
 * 返すブラウザでは、chromium.launch() と同じく newContext() と newPage() で独立したコンテキストを作れる。
 * @returns 起動したブラウザ。閉じると一時プロファイルも削除する
 */
export async function launchBrowser(): Promise<Browser> {
    const userDataDirectory = await mkdtemp(path.join(tmpdir(), 'r2vstation-chrome-profile-'));
    await seedChromeLocalState(userDataDirectory);
    const context = await chromium.launchPersistentContext(userDataDirectory, { channel: 'chrome', headless: true });
    const browser = context.browser();
    // 永続プロファイルで起動したブラウザを chromium.launch() と同じ Browser として扱えない場合は、テストを始めずに止める
    if (!browser) {
        await context.close();
        throw new Error('The persistent Chrome context has no Browser object.');
    }
    // テストのワーカーが終了する前に一時プロファイルを消せるよう、close() の中で削除まで待つ
    const closeBrowser = browser.close.bind(browser);
    browser.close = async (options) => {
        await closeBrowser(options);
        // Chrome の終了直後はプロファイルのファイルを開いたままのことがあるため、削除を少し待って再試行する
        await rm(userDataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
            .catch((error: unknown) => console.error('Chrome test profile cleanup failed', error));
    };
    return browser;
}

/** 開発サーバーの画面を開き、描画できるまで読み込み直す。
 * 初めて画面を開いたときに Vite が依存を追加で事前バンドルすると、古いチャンクと新しいチャンクが混ざって描画に失敗するため、そのときだけ開き直す。
 * @param page 操作するページ
 * @param url 開く画面
 */
export async function gotoApp(page: Page, url: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
        await page.goto(url, { waitUntil: 'networkidle' });
        if (await page.getByText('Application Error', { exact: true }).count() === 0) return;
    }
    throw new Error(`The app did not render: ${url}`);
}

/** テストのサーバーだけへ接続するページを開く。
 * ループバック以外への要求は、Iconify のアイコンセットだけをローカルから返し、残りは止める。
 * @param browser 起動したブラウザ
 * @param viewport 画面の大きさ
 * @returns 開いたページ
 */
export async function openIsolatedPage(browser: Browser, viewport = { width: 1680, height: 750 }): Promise<Page> {
    const page = await browser.newPage({ viewport });
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.hostname === '127.0.0.1') return route.continue();
        const icons = iconSets.get(url.pathname);
        if (icons) return route.fulfill({ json: icons, headers: { 'Access-Control-Allow-Origin': '*' } });
        return route.abort();
    });
    return page;
}
