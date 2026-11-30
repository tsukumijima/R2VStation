import { createRequire } from 'node:module';

import { chromium, type Browser, type Page } from 'patchright';


const require = createRequire(import.meta.url);

/** 画面が使う Iconify のアイコンセット。外の API へ取りに行かず、導入済みのパッケージから返す */
const iconSets = new Map(['solar', 'material-symbols', 'svg-spinners'].map((prefix) => [`/${prefix}.json`, require(`@iconify-json/${prefix}/icons.json`) as unknown]));

/** 画面の検証に使う Chrome をヘッドレスで起動する。
 * @returns 起動したブラウザ
 */
export async function launchBrowser(): Promise<Browser> {
    return chromium.launch({ channel: 'chrome', headless: true });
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
