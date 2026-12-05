import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import dayjs from 'dayjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { gotoApp, launchBrowser, openIsolatedPage } from '../helpers/browser';
import { RouteClient } from '../helpers/route-client';
import { TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';

import type { Browser, CDPSession, Locator, Page } from 'patchright';


const directory = await createTempDirectory('mobile-sheet');
let browser: Browser;
let server: TestServer;
let sessionPath: string;

beforeAll(async () => {
    const projectsRoot = path.join(directory, 'projects');
    const dataDirectory = path.join(directory, 'data');
    await mkdir(projectsRoot);
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ projectsRoot }));
    const today = dayjs().format('YYYY-MM-DD');
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));

    server = await TestServer.start({ name: 'mobile-sheet', dataDirectory, logDirectory: directory });
    const client = new RouteClient(server.base);
    const project = await client.action<{ id: string }>('/', { intent: 'createProject', name: 'Sample Project' });
    const projectPath = `/projects/${project.id}`;
    const session = await client.action<{ id: string }>(projectPath, { intent: 'createSession', name: 'Session A' });
    sessionPath = `${projectPath}/sessions/${session.id}`;
    await client.action('/library', { intent: 'createBlock', name: 'Sample Block', content: { paragraphs: [[{ type: 'text', text: 'Sample text' }]] } });
    // スマホの作品一覧に、指でスクロールできるだけの項目を用意する
    for (let index = 1; index <= 12; index++) {
        await client.action('/', { intent: 'createProject', name: `Sample Project ${index}` });
    }
    browser = await launchBrowser();
});

afterAll(async () => {
    await browser?.close();
    await TestServer.stopAll();
});

/**
 * Chrome にタッチ操作を送り、実際につまみの位置から指を動かす。
 * @param cdp Chrome DevTools Protocol のセッション
 * @param target 指を置く要素
 * @returns 同じ指を移動、解放、中断する処理。時刻は触れ始めからの秒数
 */
async function touch(cdp: CDPSession, target: Locator) {
    const bounds = await target.boundingBox();
    expect(bounds).not.toBeNull();
    const x = Math.round(bounds!.x + bounds!.width / 2);
    const y = Math.round(bounds!.y + bounds!.height / 2);
    const timestamp = Date.now() / 1000;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], timestamp });
    return {
        move: (dy: number, elapsed: number) => cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove', touchPoints: [{ x, y: y + dy }], timestamp: timestamp + elapsed,
        }),
        end: (elapsed: number) => cdp.send('Input.dispatchTouchEvent', {
            type: 'touchEnd', touchPoints: [], timestamp: timestamp + elapsed,
        }),
        cancel: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }),
    };
}

/**
 * テスト用のタッチ入力を有効にする。
 * @param page 操作するページ
 * @returns タッチ入力を送る Chrome DevTools Protocol のセッション
 */
async function enableTouch(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    return cdp;
}

describe('ボトムシートのドラッグ', () => {
    it('作品一覧をスクロールでき、短いドラッグと中断では戻り、距離または速度を満たすと閉じる', async () => {
        const page = await openIsolatedPage(browser, { width: 390, height: 844 });
        try {
            await gotoApp(page, server.base + sessionPath);
            const switcher = page.getByRole('button', { name: /^作品: Sample Project。/ });
            const dialog = page.getByRole('dialog', { name: '作品', exact: true });
            const handle = dialog.locator(':scope > [aria-hidden="true"]').first();
            const cdp = await enableTouch(page);
            await switcher.click();
            await dialog.waitFor({ state: 'visible' });
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(48, 0);
            const originalY = (await dialog.boundingBox())!.y;

            // 見出しを短く素早く引いてから指を止めると、離したあとで元の位置まで戻る
            const shortDrag = await touch(cdp, dialog.locator('header'));
            await shortDrag.move(39, 0.018);
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(originalY + 39, 0);
            await shortDrag.end(0.32);
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(originalY, 0);

            // 十分に引いていてもブラウザがタッチ操作を中断した場合は閉じない
            const cancelledDrag = await touch(cdp, handle);
            await cancelledDrag.move(80, 0.16);
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(originalY + 80, 0);
            await cancelledDrag.cancel();
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(originalY, 0);

            const list = dialog.locator('.scrollbar-thin');
            const scroll = await touch(cdp, list);
            await scroll.move(-42, 0.05);
            await scroll.move(-170, 0.1);
            await scroll.end(0.15);
            await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
            expect((await dialog.boundingBox())?.y).toBeCloseTo(originalY, 0);

            const longDrag = await touch(cdp, handle);
            await longDrag.move(40, 0.16);
            await longDrag.end(0.32);
            await dialog.waitFor({ state: 'hidden' });

            // 同じシートを開き直し、距離のしきい値に届かない速いフリックでも閉じられる
            await switcher.click();
            await expect.poll(async () => (await dialog.boundingBox())?.y).toBeCloseTo(originalY, 0);
            const flick = await touch(cdp, handle);
            await flick.move(22, 0.018);
            await flick.end(0.026);
            await dialog.waitFor({ state: 'hidden' });
        } finally {
            await page.close();
        }
    });

    it('確認操作の実行中はつまみを動かしても閉じない', async () => {
        const page = await openIsolatedPage(browser, { width: 360, height: 844 });
        try {
            await gotoApp(page, `${server.base}/library`);
            // 実行中の表示を保つため、削除の POST はサーバーへ渡さずページを閉じるまで保留する
            await page.route('**/library.data*', (route) => {
                if (route.request().method() !== 'POST') return route.fallback();
            });
            await page.getByRole('button', { name: 'Sample Block をごみ箱に移す' }).click();
            const dialog = page.getByRole('dialog', { name: '定型文ブロックをごみ箱に移す' });
            await dialog.getByRole('button', { name: 'ごみ箱に移す', exact: true }).click();
            await expect.poll(() => dialog.getAttribute('data-sheet-draggable')).toBeNull();
            const cdp = await enableTouch(page);
            const originalY = (await dialog.boundingBox())!.y;
            const drag = await touch(cdp, dialog.locator(':scope > [aria-hidden="true"]').first());
            await drag.move(65, 0.16);
            await drag.end(0.32);
            expect((await dialog.boundingBox())?.y).toBeCloseTo(originalY, 0);
            expect(await dialog.getByRole('button', { name: 'Close' }).isVisible()).toBe(true);
        } finally {
            await page.close();
        }
    });

    it('生成フォームは上へ引いて開き、下へ引いて畳める。つまみはクリックとキーボードでも操作できる', async () => {
        const page = await openIsolatedPage(browser, { width: 360, height: 844 });
        try {
            await gotoApp(page, server.base + sessionPath);
            const cdp = await enableTouch(page);
            const closed = page.getByRole('button', { name: 'フォームを引き出す' });
            const open = page.getByRole('button', { name: 'フォームを畳む', expanded: true });

            const opening = await touch(cdp, closed);
            await opening.move(-65, 0.16);
            await opening.end(0.32);
            await open.waitFor({ state: 'visible' });
            await expect.poll(async () => (await open.boundingBox())!.y).toBeLessThan(100);

            const closing = await touch(cdp, open);
            await closing.move(65, 0.16);
            await closing.end(0.32);
            await closed.waitFor({ state: 'visible' });
            await expect.poll(async () => (await closed.boundingBox())!.y).toBeGreaterThan(650);

            await closed.click();
            await open.press('Enter');
            await closed.waitFor({ state: 'visible' });
        } finally {
            await page.close();
        }
    });

    it('1200px 幅ではシートのつまみがなく、従来の閉じるボタンでモーダルを閉じられる', async () => {
        const page = await openIsolatedPage(browser, { width: 1200, height: 750 });
        try {
            await gotoApp(page, server.base + sessionPath);
            await page.getByRole('button', { name: /^作品: Sample Project。/ }).click();
            const dialog = page.getByRole('dialog', { name: '作品', exact: true });
            await dialog.waitFor({ state: 'visible' });
            expect(await dialog.getAttribute('data-sheet-draggable')).toBeNull();
            expect(await page.getByRole('button', { name: 'フォームを引き出す' }).count()).toBe(0);
            await dialog.getByRole('button', { name: 'Close' }).click();
            await dialog.waitFor({ state: 'hidden' });
        } finally {
            await page.close();
        }
    });
});
