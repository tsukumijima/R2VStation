import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { chromium, type BrowserContext } from 'patchright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser } from '~/.server/headless-browser';

import { runwayInternals } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('minimized-runway');

/** Chrome の起動とウィンドウ操作を記録する。
 * @param windowState Chrome 起動直後のウィンドウ状態
 * @returns 起動と CDP のモック
 */
function mockChrome(windowState: 'normal' | 'minimized' | 'maximized') {
    const page = { isClosed: () => false, bringToFront: vi.fn() };
    const session = {
        send: vi.fn().mockResolvedValueOnce({ windowId: 12, bounds: { windowState } }),
        detach: vi.fn(),
    };
    const context = {
        pages: () => [page],
        newPage: vi.fn().mockImplementation(async () => ({ isClosed: () => false })),
        setDefaultTimeout: vi.fn(),
        on: vi.fn(),
        close: vi.fn(),
        newCDPSession: vi.fn().mockResolvedValue(session),
    };
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(context as unknown as BrowserContext);
    return { context, launch, page, session };
}

afterEach(() => vi.restoreAllMocks());

describe('HeadlessBrowser', () => {
    it('既定で最小化して起動し、起動引数が反映されなければ操作前に最小化する', async () => {
        const { context, launch, page, session } = mockChrome('normal');
        const browser = new HeadlessBrowser('test-data');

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
            ],
        }));
    });

    it('起動時に最小化されている場合は同じウィンドウをそのまま使う', async () => {
        const { launch, session } = mockChrome('minimized');
        const browser = new HeadlessBrowser('test-data');

        await browser.run(AbortSignal.timeout(1000), async () => undefined);
        await browser.run(AbortSignal.timeout(1000), async () => undefined);

        expect(launch).toHaveBeenCalledOnce();
        expect(session.send.mock.calls).toEqual([['Browser.getWindowForTarget']]);
    });

    it('最小化を無効にすると最大化して起動する', async () => {
        const { context, launch } = mockChrome('maximized');
        const browser = new HeadlessBrowser('test-data', { isMinimized: false });

        await browser.run(AbortSignal.timeout(1000), async () => undefined);

        const args = launch.mock.calls[0][1]?.args;
        expect(args).toContain('--start-maximized');
        expect(args).not.toContain('--start-minimized');
        expect(context.newCDPSession).not.toHaveBeenCalled();
    });

    it('ウィンドウの最小化に失敗したら Chrome を閉じて次の操作で起動し直す', async () => {
        const { context, launch, session } = mockChrome('normal');
        const browser = new HeadlessBrowser('test-data');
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
