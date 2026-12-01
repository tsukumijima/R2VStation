import { chromium, type Browser } from 'patchright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configSchema } from '~/.server/config';
import { RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser } from '~/.server/headless-browser';

import { runwayInternals } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('runway-video-settings');
const runway = runwayInternals(new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, new HeadlessBrowser(directory)));
let browser: Browser;

beforeAll(async () => {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
    await browser?.close();
});

describe('Runway の動画の出力形式', () => {
    it.each([
        { name: 'MOV を MP4 に切り替える', model: 'seedance-2.5', initial: 'MOV', expected: 'MP4', clicks: 1, shouldApply: true },
        { name: 'MP4 を選択済みならメニューを開かない', model: 'seedance-2.5-flash', initial: 'MP4', expected: 'MP4', clicks: 0, shouldApply: true },
        { name: '形式を選べない Seedance 2.0 では音声だけを設定する', model: 'seedance-2.0', initial: '', expected: '', clicks: 0, shouldApply: true },
        { name: 'MP4 の選択が反映されなければエラーを返す', model: 'seedance-2.5-flash', initial: 'MOV', expected: 'MOV', clicks: 1, shouldApply: false },
        { name: 'Seedance 2.5 で出力形式が見つからなければエラーを返す', model: 'seedance-2.5', initial: '', expected: '', clicks: 0, shouldApply: false },
    ])('$name', async ({ model, initial, expected, clicks, shouldApply }) => {
        const page = await browser.newPage();
        try {
            // 実画面と同じロールとラベルを持つ設定を開き、選択肢が閉じても表示が変わらない場合も再現する
            await page.setContent(`
                <button aria-label="More settings">Settings</button>
                <dialog aria-label="Generation settings" data-format-clicks="0">
                    <button role="radio" aria-label="Audio off" aria-checked="false">Off</button>
                    ${initial ? `<button aria-label="Output format">${initial}</button>` : ''}
                    <div role="listbox" aria-label="Output format" hidden>
                        <div role="option">MP4</div>
                        <div role="option">MOV</div>
                    </div>
                </dialog>
                <script>
                    const settings = document.querySelector('dialog');
                    const format = document.querySelector('button[aria-label="Output format"]');
                    const options = document.querySelector('[role="listbox"]');
                    document.querySelector('[aria-label="More settings"]').onclick = () => settings.showModal();
                    document.querySelector('[role="radio"]').onclick = (event) => event.target.setAttribute('aria-checked', 'true');
                    if (format) {
                        format.onclick = () => {
                            settings.dataset.formatClicks = Number(settings.dataset.formatClicks) + 1;
                            options.hidden = false;
                        };
                        options.querySelector('[role="option"]').onclick = () => {
                            if (${shouldApply}) format.textContent = 'MP4';
                            options.hidden = true;
                        };
                    }
                </script>`);
            const apply = runway.applyVideoSettings(page, model, false);
            // MP4 を確認できる場合は設定を閉じ、確認できない Seedance 2.5 系は投入前にエラーを返す
            if (shouldApply) await apply;
            else await expect(apply).rejects.toThrow(/出力形式/);
            const settings = page.locator('dialog');
            expect(await settings.isVisible()).toBe(!shouldApply);
            expect(await settings.getAttribute('data-format-clicks')).toBe(String(clicks));
            expect((await settings.locator('button[aria-label="Output format"]').allTextContents()).join('')).toBe(expected);
            expect(await settings.locator('[role="radio"]').getAttribute('aria-checked')).toBe('true');
        } finally {
            await page.close();
        }
    });
});
