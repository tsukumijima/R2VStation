import { chromium, type BrowserContext } from 'patchright';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HeadlessBrowser } from '~/.server/headless-browser';

/** Chrome の起動とウィンドウ操作を記録する。
 * @param windowState Chrome 起動直後のウィンドウ状態
 * @returns 起動と CDP のモック
 */
function mockChrome(windowState: 'normal' | 'minimized' | 'maximized') {
    const page = { isClosed: () => false };
    const session = {
        send: vi.fn().mockResolvedValueOnce({ windowId: 12, bounds: { windowState } }),
        detach: vi.fn(),
    };
    const context = {
        pages: () => [page],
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
});
