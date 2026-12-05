import { errors, type Locator, type Page } from 'patchright';
import { describe, expect, it, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser } from '~/.server/headless-browser';

import { runwayInternals } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('runway-video-settings');
const runway = runwayInternals(new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, new HeadlessBrowser(directory)));

describe('Runway の動画の出力形式', () => {
    it.each([
        { name: 'MOV を MP4 に切り替える', model: 'seedance-2.5', initial: 'MOV', expected: 'MP4', clicks: 1 },
        { name: 'MP4 を選択済みならメニューを開かない', model: 'seedance-2.5-flash', initial: 'MP4', expected: 'MP4', clicks: 0 },
        { name: '形式を選べない Seedance 2.0 では音声だけを設定する', model: 'seedance-2.0', initial: '', expected: '', clicks: 0 },
        { name: '遅れて表示される出力形式欄を待つ', model: 'seedance-2.5', initial: 'MOV', expected: 'MP4', clicks: 1, visibilityDelay: 80 },
        { name: 'メニューを閉じた後に遅れて反映される MP4 を待つ', model: 'seedance-2.5-flash', initial: 'MOV', expected: 'MP4', clicks: 1, labelDelay: 80 },
        { name: 'MP4 の選択が反映されなければエラーを返す', model: 'seedance-2.5-flash', initial: 'MOV', expected: 'MOV', clicks: 1, errorMessage: '出力形式を MP4 に設定できませんでした' },
        { name: 'Seedance 2.5 で出力形式が見つからなければエラーを返す', model: 'seedance-2.5', initial: '', expected: '', clicks: 0, errorMessage: '出力形式を確認できません' },
    ])('$name', async ({ model, initial, expected, clicks, visibilityDelay = 0, labelDelay = 0, errorMessage }) => {
        let isSettingsOpen = false;
        let isAudioOff = false;
        let isFormatVisible = false;
        let isOptionsOpen = false;
        let formatLabel = initial;
        let visibilityTimer: ReturnType<typeof setTimeout> | undefined;
        let labelTimer: ReturnType<typeof setTimeout> | undefined;

        // Chrome を起動せず、各ロケーターの可視状態が変わるまでの待機を再現する
        const waitFor = (isVisible: () => boolean) => vi.fn<Locator['waitFor']>(async ({ state = 'visible', timeout = 250 } = {}) => {
            const shouldBeVisible = state === 'visible';
            try {
                await vi.waitFor(() => expect(isVisible()).toBe(shouldBeVisible), { timeout, interval: 10 });
            } catch (error) {
                throw new errors.TimeoutError('Locator did not reach the expected visibility', { cause: error });
            }
        });

        const clickFormat = vi.fn(async () => { isOptionsOpen = true; });
        const format = {
            click: clickFormat,
            isVisible: async () => isFormatVisible,
            innerText: async () => formatLabel,
            waitFor: waitFor(() => isFormatVisible),
            filter: ({ hasText }: { hasText: RegExp }) => ({
                waitFor: waitFor(() => isFormatVisible && hasText.test(formatLabel)),
            }),
        };
        const audio = {
            click: async () => { isAudioOff = true; },
            and: () => ({ waitFor: waitFor(() => isAudioOff) }),
        };
        const settings = {
            isVisible: async () => isSettingsOpen,
            waitFor: waitFor(() => isSettingsOpen),
            getByRole: (role: string, { name }: { name?: string }) => {
                if (role === 'button' && name === 'Dismiss') return { last: () => ({ evaluateAll: async () => false }) };
                if (role === 'button' && name === 'Output format') return format;
                if (role === 'radio') return audio;
                throw new Error(`Unexpected settings locator: ${role} ${name}`);
            },
        };
        const page = {
            getByRole: (role: string, { name }: { name: string }) => {
                if (role === 'dialog' && name === 'Generation settings') return settings;
                if (role === 'button' && name === 'More settings') {
                    return {
                        click: async () => {
                            isSettingsOpen = true;
                            // ダイアログの表示直後にも出力形式欄が未表示の状態を作る
                            if (visibilityDelay > 0) {
                                visibilityTimer = setTimeout(() => { isFormatVisible = true; }, visibilityDelay);
                            } else {
                                isFormatVisible = initial !== '';
                            }
                        },
                    };
                }
                if (role === 'listbox' && name === 'Output format') {
                    return {
                        waitFor: waitFor(() => isOptionsOpen),
                        getByRole: (optionRole: string, { name: optionName }: { name: string }) => {
                            expect([optionRole, optionName]).toEqual(['option', 'MP4']);
                            return {
                                click: async () => {
                                    isOptionsOpen = false;
                                    // メニューが閉じた後にボタンのラベルが更新される場合を再現する
                                    if (labelDelay > 0) {
                                        labelTimer = setTimeout(() => { formatLabel = 'MP4'; }, labelDelay);
                                    } else if (errorMessage === undefined) {
                                        formatLabel = 'MP4';
                                    }
                                },
                            };
                        },
                    };
                }
                throw new Error(`Unexpected page locator: ${role} ${name}`);
            },
            keyboard: {
                press: async (key: string) => {
                    expect(key).toBe('Escape');
                    isSettingsOpen = false;
                },
            },
        };
        try {
            const apply = runway.applyVideoSettings(page as unknown as Page, model, false);
            // Seedance 2.5 系で MP4 を確認できない場合は、設定ダイアログを開いた状態でエラーを返す
            if (errorMessage === undefined) await apply;
            else await expect(apply).rejects.toThrow(errorMessage);
            expect(isSettingsOpen).toBe(errorMessage !== undefined);
            expect(clickFormat).toHaveBeenCalledTimes(clicks);
            expect(formatLabel).toBe(expected);
            expect(isAudioOff).toBe(true);
            if (model === 'seedance-2.0') expect(format.waitFor).not.toHaveBeenCalled();
        } finally {
            clearTimeout(visibilityTimer);
            clearTimeout(labelTimer);
        }
    });
});
