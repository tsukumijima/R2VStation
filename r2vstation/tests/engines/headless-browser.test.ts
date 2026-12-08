import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { chromium, type BrowserContext } from 'patchright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser, seedChromeLocalState } from '~/.server/headless-browser';

import { headlessInternals, runwayInternals } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('minimized-runway');

/** テストごとに別のデータディレクトリを作る。
 * @returns 作ったデータディレクトリの絶対パス
 */
async function createDataDirectory(): Promise<string> {
    return mkdtemp(path.join(directory, 'data-'));
}

/** 閉じたかどうかを記録するタブのモックを作る。
 * @returns タブのモック
 */
function mockPage() {
    let isClosed = false;
    return {
        isClosed: () => isClosed,
        close: vi.fn(async () => { isClosed = true; }),
        bringToFront: vi.fn(),
    };
}

/** Chrome の起動とウィンドウ操作を記録する。
 * @param windowState Chrome 起動直後のウィンドウ状態
 * @param restoredPageCount 起動時に最初のタブとは別に開いているタブの数
 * @returns 起動と CDP のモック
 */
function mockChrome(windowState: 'normal' | 'minimized' | 'maximized', restoredPageCount = 0) {
    const page = mockPage();
    const restoredPages = Array.from({ length: restoredPageCount }, mockPage);
    const openedPages: ReturnType<typeof mockPage>[] = [];
    const session = {
        send: vi.fn().mockResolvedValueOnce({ windowId: 12, bounds: { windowState } }),
        detach: vi.fn(),
    };
    const context = {
        pages: () => [page, ...restoredPages, ...openedPages].filter((item) => !item.isClosed()),
        newPage: vi.fn().mockImplementation(async () => {
            const opened = mockPage();
            openedPages.push(opened);
            return opened;
        }),
        setDefaultTimeout: vi.fn(),
        on: vi.fn(),
        close: vi.fn(),
        newCDPSession: vi.fn().mockResolvedValue(session),
    };
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(context as unknown as BrowserContext);
    return { context, launch, page, restoredPages, openedPages, session };
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('HeadlessBrowser', () => {
    it('既定で最小化して起動し、起動引数が反映されなければ操作前に最小化する', async () => {
        const { context, launch, page, session } = mockChrome('normal');
        const browser = new HeadlessBrowser(await createDataDirectory());

        await browser.run(AbortSignal.timeout(1000), async (operationPage) => {
            expect(operationPage).toBe(page);
            expect(context.newCDPSession).toHaveBeenCalledWith(page);
            expect(session.send.mock.calls).toEqual([
                ['Browser.getWindowForTarget'],
                ['Browser.setWindowBounds', { windowId: 12, bounds: { windowState: 'minimized' } }],
            ]);
            expect(session.detach).toHaveBeenCalledOnce();
        });

        expect(launch).toHaveBeenCalledWith(browser.profileDirectory, expect.objectContaining({
            headless: false,
            viewport: { width: 1440, height: 900 },
            args: [
                '--start-minimized',
                '--window-size=1440,900',
                '--disable-background-timer-throttling',
                '--disable-backgrounding-occluded-windows',
                '--disable-renderer-backgrounding',
                '--hide-crash-restore-bubble',
                '--disable-session-crashed-bubble',
                '--no-first-run',
            ],
        }));
    });

    it('起動時に前回のタブを開かせず、異常終了の記録を消して復元の案内を出させない', async () => {
        mockChrome('minimized');
        const dataDirectory = await createDataDirectory();
        const browser = new HeadlessBrowser(dataDirectory);
        const defaultDirectory = path.join(browser.profileDirectory, 'Default');
        await mkdir(path.join(defaultDirectory, 'Sessions'), { recursive: true });
        await writeFile(path.join(defaultDirectory, 'Sessions', 'Tabs_1'), 'previous tabs');
        await writeFile(path.join(defaultDirectory, 'Cookies'), 'signed in');
        await writeFile(path.join(defaultDirectory, 'Preferences'), JSON.stringify({ profile: { exit_type: 'Crashed', exited_cleanly: false, name: 'Person 1' }, homepage: 'about:blank' }));

        await browser.run(new AbortController().signal, async () => undefined);

        await expect(readFile(path.join(defaultDirectory, 'Sessions', 'Tabs_1'))).rejects.toMatchObject({ code: 'ENOENT' });
        // ログイン情報と他の設定は残す
        expect(await readFile(path.join(defaultDirectory, 'Cookies'), 'utf8')).toBe('signed in');
        expect(JSON.parse(await readFile(path.join(defaultDirectory, 'Preferences'), 'utf8'))).toEqual({
            profile: { exit_type: 'Normal', exited_cleanly: true, name: 'Person 1' },
            homepage: 'about:blank',
        });
    });

    it('前回の名残で複数のタブが開いていたら閉じ、最初のタブだけで投入を始める', async () => {
        const { context, page, restoredPages } = mockChrome('minimized', 2);
        const browser = new HeadlessBrowser(await createDataDirectory());

        await browser.run(new AbortController().signal, async (operationPage) => {
            expect(operationPage).toBe(page);
        });

        expect(restoredPages.map((restored) => restored.isClosed())).toEqual([true, true]);
        expect(page.isClosed()).toBe(false);
        expect(context.newPage).not.toHaveBeenCalled();
        expect(context.pages()).toEqual([page]);
    });

    it('補助タブは必要になったときに開き、続けて使う間は使い回して、使われなくなったら閉じる', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { context, page, openedPages } = mockChrome('minimized');
        const browser = new HeadlessBrowser(await createDataDirectory());
        const signal = new AbortController().signal;

        await browser.run(signal, async () => undefined);
        expect(context.newPage).not.toHaveBeenCalled();

        // 完了確認の間隔ごとに同じタブを使い、読み込み済みの画面を開き直さない
        const statusPages = [];
        for (let poll = 0; poll < 3; poll++) {
            statusPages.push(await browser.run(signal, async (operationPage) => operationPage, 'status'));
            await vi.advanceTimersByTimeAsync(30000);
        }
        expect(new Set(statusPages).size).toBe(1);
        expect(statusPages[0]).toBe(openedPages[0]);
        expect(openedPages[0].close).not.toHaveBeenCalled();

        // 最後に使ってからしばらく経つと閉じ、投入用のタブだけを残す
        await vi.advanceTimersByTimeAsync(30000);
        expect(openedPages[0].close).toHaveBeenCalledOnce();
        expect(context.pages()).toEqual([page]);

        // 次に必要になったら新しいタブを開く
        expect(await browser.run(signal, async (operationPage) => operationPage, 'status')).toBe(openedPages[1]);
        expect(context.newPage).toHaveBeenCalledTimes(2);
        await browser.close();
    });

    it('使用中の補助タブは閉じず、投入用のタブを兼ねる補助タブも閉じない', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { page, openedPages } = mockChrome('minimized');
        const browser = new HeadlessBrowser(await createDataDirectory());
        const signal = new AbortController().signal;
        await browser.run(signal, async () => undefined);

        await browser.run(signal, async () => undefined, 'download');
        let finishDownload!: () => void;
        const downloading = browser.run(signal, () => new Promise<void>((resolve) => { finishDownload = resolve; }), 'download');
        await vi.advanceTimersByTimeAsync(120000);
        expect(openedPages[0].close).not.toHaveBeenCalled();
        finishDownload();
        await downloading;
        await vi.advanceTimersByTimeAsync(60000);
        expect(openedPages[0].close).toHaveBeenCalledOnce();

        headlessInternals(browser).resultPages.set('status', page);
        await browser.run(signal, async () => undefined, 'status');
        await vi.advanceTimersByTimeAsync(60000);
        expect(page.close).not.toHaveBeenCalled();
        expect(page.isClosed()).toBe(false);
        await browser.close();
    });

    it.skipIf(process.platform !== 'win32')('Windows では新しいプロファイルの Local State に OS パスワードの確認結果を書き、Chrome に空のパスワードでログオンさせない', async () => {
        const dataDirectory = await createDataDirectory();
        const localStatePath = path.join(dataDirectory, 'Local State');
        const before = (BigInt(Date.now()) + 11644473600000n) * 1000n;

        await seedChromeLocalState(dataDirectory);
        const seeded = JSON.parse(await readFile(localStatePath, 'utf8'));
        // Chrome は保存値が OS のパスワードの最終変更時刻以上なら LogonUser を呼ばないため、現在時刻以上の値を書く
        expect(BigInt(seeded.password_manager.os_password_last_changed)).toBeGreaterThanOrEqual(before);
        expect(seeded.password_manager.os_password_blank).toBe(false);

        // Chrome が書いた確認結果と他の設定はそのまま使う
        const recorded = { browser: { enabled_labs_experiments: [] }, password_manager: { is_biometric_avaliable: false, os_password_blank: false, os_password_last_changed: '13373323250836744' } };
        await writeFile(localStatePath, JSON.stringify(recorded));
        await seedChromeLocalState(dataDirectory);
        expect(JSON.parse(await readFile(localStatePath, 'utf8'))).toEqual(recorded);

        // HeadlessBrowser も起動前に同じ値を書く
        mockChrome('minimized');
        const browser = new HeadlessBrowser(await createDataDirectory());
        await browser.run(new AbortController().signal, async () => undefined);
        const launched = JSON.parse(await readFile(path.join(browser.profileDirectory, 'Local State'), 'utf8'));
        expect(BigInt(launched.password_manager.os_password_last_changed)).toBeGreaterThanOrEqual(before);
    });

    it('起動時に最小化されている場合は同じウィンドウをそのまま使う', async () => {
        const { launch, session } = mockChrome('minimized');
        const browser = new HeadlessBrowser(await createDataDirectory());

        await browser.run(AbortSignal.timeout(1000), async () => undefined);
        await browser.run(AbortSignal.timeout(1000), async () => undefined);

        expect(launch).toHaveBeenCalledOnce();
        expect(session.send.mock.calls).toEqual([['Browser.getWindowForTarget']]);
    });

    it('最小化を無効にすると最大化して起動する', async () => {
        const { context, launch } = mockChrome('maximized');
        const browser = new HeadlessBrowser(await createDataDirectory(), { isMinimized: false });

        await browser.run(AbortSignal.timeout(1000), async () => undefined);

        const args = launch.mock.calls[0][1]?.args;
        expect(args).toContain('--start-maximized');
        expect(args).not.toContain('--start-minimized');
        expect(context.newCDPSession).not.toHaveBeenCalled();
    });

    it('ウィンドウの最小化に失敗したら Chrome を閉じて次の操作で起動し直す', async () => {
        const { context, launch, session } = mockChrome('normal');
        const browser = new HeadlessBrowser(await createDataDirectory());
        const operation = vi.fn();
        session.send.mockRejectedValueOnce(new Error('Window closed'))
            .mockResolvedValueOnce({ windowId: 13, bounds: { windowState: 'minimized' } });

        await expect(browser.run(AbortSignal.timeout(1000), operation)).rejects.toThrow('Window closed');
        expect(operation).not.toHaveBeenCalled();
        expect(session.detach).toHaveBeenCalledOnce();
        expect(context.close).toHaveBeenCalledOnce();

        await browser.run(AbortSignal.timeout(1000), operation);
        expect(launch).toHaveBeenCalledTimes(2);
        expect(operation).toHaveBeenCalledOnce();
    });

    it.skipIf(process.platform !== 'win32')('最小化した Windows の Chrome で、完了確認を待たずに別タブで操作とダウンロードを進める', async () => {
        const browser = new HeadlessBrowser(directory);
        const runway = runwayInternals(new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, browser));
        const signal = AbortSignal.timeout(30000);
        let startStatus!: () => void;
        let releaseStatus!: () => void;
        const statusStarted = new Promise<void>((resolve) => { startStatus = resolve; });
        const statusCanFinish = new Promise<void>((resolve) => { releaseStatus = resolve; });
        const inProgress = browser.run(signal, async (page) => {
            await page.setContent('<button>Check status</button>');
            await page.getByRole('button').click({ timeout: 5000 });
            startStatus();
            await statusCanFinish;
        }, 'status');
        try {
            await Promise.race([inProgress, statusStarted]);
            const saved = path.join(directory, 'sample.mp4');
            await Promise.all([
                browser.run(signal, async (page) => {
                    await page.setContent(`
                        <main style="position: fixed; inset: 20px"></main>
                        <button id="trigger" aria-expanded="true">More settings</button>
                        <div role="dialog" style="position: absolute; inset: 40px auto auto 10px; width: 200px; height: 150px">Generation settings</div>
                        <script>
                            // Escape は処理せず、アプリ内の要素に届いた枠外クリックで設定を閉じる
                            document.querySelector('main').addEventListener('click', () => document.querySelector('[role=dialog]').remove());
                        </script>
                    `);
                    const settings = page.getByRole('dialog');
                    await runway.dismissPopover(page, settings, page.getByRole('button', { name: 'More settings' }));
                    expect(await settings.isVisible()).toBe(false);
                    await page.setContent(`
                        <div role="dialog">
                            <button aria-label="Dismiss">Close</button>
                        </div>
                        <script>
                            document.body.dataset.closeActions = '';
                            document.addEventListener('keydown', () => document.body.dataset.closeActions += 'key');
                            document.addEventListener('pointerdown', () => document.body.dataset.closeActions += 'pointer');
                            document.querySelector('button').onclick = () => {
                                document.body.dataset.closeActions += 'dismiss';
                                setTimeout(() => document.querySelector('[role=dialog]').remove(), 900);
                            };
                        </script>
                    `);
                    await runway.dismissPopover(page, page.getByRole('dialog'));
                    expect(await page.locator('body').getAttribute('data-close-actions')).toBe('dismiss');
                    await page.setContent(`
                        <textarea aria-label="Prompt"></textarea>
                        <button aria-label="Feed view" aria-pressed="true"></button>
                        <div data-testid="virtuoso-scroller" style="height: 100px; overflow-y: auto; overflow-anchor: none" role="table">
                            <div data-testid="virtuoso-item-list"></div>
                        </div>
                        <script>
                            // 行の描画が150msより遅く、続けてスクロールすると中間の位置を表示しない仮想リスト
                            window.requestAnimationFrame = () => 0;
                            const scroller = document.querySelector('[role=table]');
                            const list = scroller.firstElementChild;
                            // 一列だけ全高の行が表示されていても、ほかの列の描画を待つ
                            const tallRow = document.createElement('div');
                            tallRow.setAttribute('role', 'row');
                            tallRow.dataset.key = 'tall-asset';
                            tallRow.style.cssText = 'position:absolute;left:400px;width:30px;height:100px;top:' + scroller.getBoundingClientRect().top + 'px';
                            scroller.append(tallRow);
                            let rowCount = 8;
                            let redraw;
                            function render() {
                                const start = Math.floor(scroller.scrollTop / 50);
                                const end = Math.min(rowCount, start + 2);
                                list.style.paddingTop = start * 50 + 'px';
                                list.style.paddingBottom = (rowCount - end) * 50 + 'px';
                                list.replaceChildren(...Array.from({ length: end - start }, (_, offset) => {
                                    const row = document.createElement('div');
                                    row.setAttribute('role', 'row');
                                    row.dataset.key = row.dataset.itemIndex = String(start + offset);
                                    row.style.height = '50px';
                                    row.textContent = 'Sample ' + (start + offset);
                                    return row;
                                }));
                            }
                            render();
                            scroller.scrollTop = 200;
                            render();
                            scroller.addEventListener('scroll', () => {
                                clearTimeout(redraw);
                                redraw = setTimeout(() => {
                                    render();
                                    // 一覧の末尾でさらに2件が読み込まれる
                                    if (rowCount === 8 && scroller.scrollTop === 300) {
                                        setTimeout(() => { rowCount = 10; render(); }, 400);
                                    }
                                }, 450);
                            });
                        </script>
                    `);
                    const rows = page.getByRole('row');
                    expect(await runway.findUpload(page, rows, rows.and(page.locator('[data-key="1"]')), signal)).toBe(true);
                    expect(await runway.findUpload(page, rows, rows.and(page.locator('[data-key="9"]')), signal)).toBe(true);
                    await page.getByRole('table').evaluate((node) => { node.scrollTop = 0; });
                    await page.locator('[data-key="0"]').waitFor();
                    expect(await runway.lastResultIndex(page)).toBe(9);
                    const session = await page.context().newCDPSession(page);
                    try {
                        expect((await session.send('Browser.getWindowForTarget')).bounds.windowState).toBe('minimized');
                    } finally {
                        await session.detach();
                    }
                }),
                browser.run(signal, async (page) => {
                    await page.setContent('<a download="sample.mp4" href="data:application/octet-stream;base64,dmlkZW8=">Download</a>');
                    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 5000 }), page.getByRole('link').click({ timeout: 5000 })]);
                    await download.saveAs(saved);
                }, 'download'),
            ]);
            expect(await readFile(saved, 'utf8')).toBe('video');
        } finally {
            releaseStatus();
            await browser.close();
            await Promise.allSettled([inProgress]);
        }
    });
});
