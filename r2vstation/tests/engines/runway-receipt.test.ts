import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Browser } from 'patchright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configSchema } from '~/.server/config';
import { TransientPollError } from '~/.server/engines/adapter';
import { RunwayAdapter, RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser } from '~/.server/headless-browser';

import { launchBrowser } from '../helpers/browser';
import { headlessInternals, runwayInternals, type RunwayJobRecord } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';

import type { Take } from '~/.server/schema';


const directory = await createTempDirectory('runway-receipt');
let chrome: Browser;

beforeAll(async () => { chrome = await launchBrowser(); });
afterAll(async () => { await chrome?.close(); });

describe('Runway の Column view での受付と完了確認', () => {
    it.each([
        { engineID: 'runway-unlimited', isConfirmedOnSubmit: true },
        { engineID: 'runway-credits', isConfirmedOnSubmit: true },
        { engineID: 'runway-unlimited', isConfirmedOnSubmit: false },
        { engineID: 'runway-credits', isConfirmedOnSubmit: false },
    ] as const)('$engineID で本キーの反映を待つ (投入タブでの確定: $isConfirmedOnSubmit)', async ({ engineID, isConfirmedOnSubmit }) => {
        const context = await chrome.newContext({ serviceWorkers: 'block' });
        try {
            const submission = await context.newPage();
            const status = await context.newPage();
            const sessionURL = 'https://example.test/?sessionId=sample';
            const inputPrompt = 'Sample prompt';
            const expectedModel = 'Seedance 2.0';
            const olderKey = randomUUID();
            const clientKey = `client-${randomUUID()}`;
            const confirmedKey = randomUUID();
            const assetID = randomUUID();
            const takeID = randomUUID();
            const signal = AbortSignal.timeout(35000);
            const initial = `
                <textarea aria-label="Prompt"></textarea>
                <button>Generate</button>
                <div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>
                <section data-generation-key="${olderKey}">
                    <header><span aria-label="${expectedModel}"></span><span title="${inputPrompt}"></span></header>
                    <div data-progress>12%</div>
                </section>
            `;
            // 履歴や配信元に対する通信は、テストが用意した応答だけに限定する
            await context.route('**/*', (route) => route.abort());
            await submission.route(sessionURL, (route) => route.fulfill({ contentType: 'text/html', body: initial }));
            await submission.goto(sessionURL);
            await submission.evaluate(({ clientKey, confirmedKey, isConfirmedOnSubmit }) => {
                document.querySelector('button')!.onclick = () => {
                    const row = document.querySelector('section')!.cloneNode(true) as HTMLElement;
                    row.dataset.generationKey = clientKey;
                    document.body.append(row);
                    if (isConfirmedOnSubmit) setTimeout(() => { row.dataset.generationKey = confirmedKey; }, 700);
                };
            }, { clientKey, confirmedKey, isConfirmedOnSubmit });

            const browser = new HeadlessBrowser(directory);
            headlessInternals(browser).context = context;
            headlessInternals(browser).page = submission;
            headlessInternals(browser).resultPages.set('status', status);
            const runway = new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, browser);
            runwayInternals(runway).prepareOnPage = async () => ({
                sessionUrl: sessionURL, state: 'prepared', previousIndexes: [], inputPrompt, expectedModel, outputKind: 'video',
            });
            const adapter = new RunwayAdapter(engineID, runway);
            const take = { id: takeID, engine: { engineId: engineID, model: 'seedance-2.0' } } as Take;
            const jobPath = path.join(directory, 'runway/jobs', takeID + '.json');
            const readJob = async (): Promise<RunwayJobRecord> => JSON.parse(await readFile(jobPath, 'utf8'));
            const receipt = await adapter.submit(take, [], undefined, signal);
            expect(receipt.engineJobId).toBe(takeID);
            expect(await readJob()).toMatchObject({
                state: 'accepted', previousGenerationKeys: [olderKey], resultGenerationKey: isConfirmedOnSubmit ? confirmedKey : clientKey,
            });
            if (isConfirmedOnSubmit) return;

            // 確認タブの初回読み込みでは古い履歴だけが表示され、再読み込みしてしばらく経ってから本キーが現れる
            let visits = 0;
            await status.route(sessionURL, (route) => {
                visits++;
                const update = `<script>
                    setTimeout(() => {
                        const row = document.querySelector('section').cloneNode(true);
                        row.dataset.generationKey = "${confirmedKey}";
                        row.querySelector('[data-progress]').textContent = '49%';
                        document.body.append(row);
                    }, 700);
                </script>`;
                return route.fulfill({ contentType: 'text/html', body: initial + (visits === 1 ? '' : update) });
            });
            expect(await adapter.poll(takeID, signal)).toEqual({ status: 'running', progress: 0.49 });
            expect(visits).toBe(2);
            expect(await readJob()).toMatchObject({ resultGenerationKey: confirmedKey });
            expect((await readJob()).resultAssetIDs).toBeUndefined();

            // 本キーを確定した後は、同じ入力の別の生成が現れても確定した行の完成結果を取得する
            await status.evaluate(({ confirmedKey, assetID }) => {
                const row = document.querySelector<HTMLElement>(`[data-generation-key="${confirmedKey}"]`)!;
                const other = row.cloneNode(true) as HTMLElement;
                other.dataset.generationKey = 'later-generation';
                row.after(other);
                row.insertAdjacentHTML('beforeend', `<div role="button" data-asset-id="${assetID}"><video src="/fixture.mp4"></video></div>`);
            }, { confirmedKey, assetID });
            expect(await adapter.poll(takeID, signal)).toEqual({ status: 'succeeded', videoUrl: `runway:${takeID}` });
            expect(await readJob()).toMatchObject({ resultGenerationKey: confirmedKey, resultAssetIDs: [assetID] });

            if (engineID === 'runway-unlimited') {
                // 本キーの行が一時的に見えなくなっても、同じ入力の行へ紐付けず再試行する
                const onlyOther = await status.evaluate((key) => {
                    document.querySelector(`[data-generation-key="${key}"]`)!.remove();
                    document.querySelectorAll('script').forEach((script) => script.remove());
                    return document.documentElement.outerHTML;
                }, confirmedKey);
                await status.unroute(sessionURL);
                await status.route(sessionURL, (route) => route.fulfill({ contentType: 'text/html', body: onlyOther }));
                await expect(adapter.poll(takeID, signal)).rejects.toBeInstanceOf(TransientPollError);
                expect((await readJob()).resultGenerationKey).toBe(confirmedKey);
            }
        } finally {
            await context.close();
        }
    });

    it.each([
        {
            name: 'Column view のポリシー違反は短縮見出しがあっても理由の全文を返す',
            tag: 'Content Policy', tone: 'policy',
            heading: '<span data-heading="full">Input may violate our <a href="https://runwayml.com/safety/usage-policy">usage policy</a> around sexually explicit content and nudity.&nbsp;<button type="button"></button></span>' +
                '<span data-heading="compact">Input may violate our usage policy. <a href="https://runwayml.com/safety/usage-policy">Learn more</a>.</span>',
            reasons: ['Input may violate our usage policy around sexually explicit content and nudity.'],
        },
        {
            name: 'Column view の Seedance 参照サイズ超過は通常の見出しから理由を返す',
            tag: 'Seedance Error', tone: 'neutral',
            heading: 'Image reference exceeds 30 MB. Please use a smaller image.',
            reasons: ['Image reference exceeds 30 MB. Please use a smaller image.'],
        },
        {
            name: 'Feed view の入力エラーは一般的な見出しに続く具体的な理由も返す',
            tag: 'Kling Error', tone: 'neutral', isFeed: true,
            heading: 'Unsupported framerate', detail: '<p>The selected video uses an unsupported frame rate. Please try a different video.</p>',
            reasons: ['Unsupported framerate', 'The selected video uses an unsupported frame rate. Please try a different video.'],
        },
        {
            name: 'Column view は未知の失敗文言もカード構造で判定し、再試行の表示中は待つ',
            tag: 'Future model', tone: 'neutral', hasActiveState: true,
            heading: 'A reference could not be decoded.',
            reasons: ['A reference could not be decoded.'],
        },
    ])('$name', async ({ tag, tone, heading, detail = '', isFeed, hasActiveState, reasons }) => {
        const context = await chrome.newContext({ serviceWorkers: 'block' });
        try {
            const status = await context.newPage();
            const sessionURL = 'https://example.test/?sessionId=failed';
            const confirmedKey = randomUUID();
            const takeID = randomUUID();
            const signal = AbortSignal.timeout(20000);
            const help = '<a href="https://help.runwayml.com/hc/en-us/articles/32880432736659-Why-am-I-receiving-errors-when-trying-to-generate">Learn more</a> about generation errors.';
            const credits = '<p>Any used credits have been refunded (they may take a few moments to appear).</p>';
            const card = `<div><div>
                <span data-tone="${tone}">${tag}</span>
                <div><h3>${heading}</h3>
                    ${isFeed ? `<div>${detail}${credits}</div>` : `<div data-inline-help="true"><div>${credits}<span>${help}</span></div></div>`}
                </div>
            </div>${isFeed ? `<footer>${help}</footer>` : ''}</div>`;
            const html = `
                <textarea aria-label="Prompt"></textarea>
                ${isFeed ? `<button aria-label="Feed view" aria-pressed="true"></button>
                    <div data-testid="virtuoso-scroller"><div data-item-index="0">
                        <div data-output-mode="video"><span>Seedance 2.0</span><main>${card}</main></div>
                    </div></div>` :
        `<div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>
                    <section data-generation-key="${confirmedKey}">
                        <header><span aria-label="Seedance 2.0"></span><span title="Sample prompt"></span></header>
                        <div data-box-select-ignore="true">${card}<button aria-label="Retry"></button></div>
                        ${hasActiveState ? '<div role="status" aria-label="Generating video, 26%">26%</div>' : ''}
                    </section>`}
            `;
            await context.route('**/*', (route) => route.abort());
            await status.route(sessionURL, (route) => route.fulfill({ contentType: 'text/html', body: html }));
            await status.goto(sessionURL);

            const browser = new HeadlessBrowser(directory);
            headlessInternals(browser).context = context;
            headlessInternals(browser).resultPages.set('status', status);
            const runway = new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, browser);
            const jobsDir = path.join(directory, 'runway/jobs');
            await mkdir(jobsDir, { recursive: true });
            await writeFile(path.join(jobsDir, `${takeID}.json`), JSON.stringify({
                sessionUrl: sessionURL,
                state: 'accepted',
                previousIndexes: [],
                ...(isFeed ? { resultIndex: 0 } : { resultGenerationKey: confirmedKey }),
                expectedModel: 'Seedance 2.0',
                inputPrompt: 'Sample prompt',
                outputKind: 'video',
            }));
            const adapter = new RunwayAdapter('runway-unlimited', runway);
            // ポーリングは失敗カードの Retry を操作せず、確定した理由だけを返す
            await status.evaluate(() => {
                document.querySelector('button[aria-label="Retry"]')?.addEventListener('click', () => document.querySelector('h3')?.remove());
            });
            if (hasActiveState) {
                expect(await adapter.poll(takeID, signal)).toEqual({ status: 'running', progress: 0.26 });
                await status.getByRole('status').evaluate((element) => element.remove());
            }
            const result = await adapter.poll(takeID, signal);
            expect(result.status).toBe('failed');
            expect(result.error).toContain(tag);
            for (const reason of reasons) expect(result.error).toContain(reason);
            if (hasActiveState) {
                // 画面更新で状態を示す要素が全部変わっても、別の行のエラーと結び付けず同じ受付の再確認に回す
                await status.unroute(sessionURL);
                let reloads = 0;
                await status.route(sessionURL, (route) => {
                    reloads++;
                    const unknown = html.replace(card, '<div>Unrecognized status</div>').replace('<div role="status" aria-label="Generating video, 26%">26%</div>', '');
                    return route.fulfill({ contentType: 'text/html', body: unknown + html.slice(html.indexOf('<section')).replace(confirmedKey, 'another-generation') });
                });
                await status.reload();
                const initialLoads = reloads;
                await expect(adapter.poll(takeID, signal)).rejects.toBeInstanceOf(TransientPollError);
                expect(reloads).toBeGreaterThan(initialLoads);
                expect(JSON.parse(await readFile(path.join(jobsDir, `${takeID}.json`), 'utf8'))).toMatchObject({ state: 'accepted', resultGenerationKey: confirmedKey });
            }
        } finally {
            await context.close();
        }
    });
});
