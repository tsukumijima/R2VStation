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

    it('Column view の Content Policy 失敗カードを失敗として検知し、理由を返す', async () => {
        const context = await chrome.newContext({ serviceWorkers: 'block' });
        try {
            const status = await context.newPage();
            const sessionURL = 'https://example.test/?sessionId=policy';
            const confirmedKey = randomUUID();
            const takeID = randomUUID();
            const signal = AbortSignal.timeout(20000);
            const html = `
                <textarea aria-label="Prompt"></textarea>
                <div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>
                <section data-generation-key="${confirmedKey}">
                    <header><span aria-label="Seedance 2.5"></span><span title="Sample prompt"></span></header>
                    <div>
                        <div data-dismissible="true">
                            <div>
                                <span data-tone="policy">Content Policy</span>
                                <div>
                                    <h3>
                                        <span data-heading="full">Input may violate our <a href="https://runwayml.com/safety/usage-policy">usage policy</a> around sexually explicit content and nudity.&nbsp;<button type="button"></button></span>
                                        <span data-heading="compact">Input may violate our usage policy. <a href="https://runwayml.com/safety/usage-policy">Learn more</a>.</span>
                                    </h3>
                                    <div data-inline-help="true">
                                        <p>Any used credits have been refunded.</p>
                                    </div>
                                </div>
                            </div>
                            <button type="button" aria-label="Reuse"></button>
                            <button type="button" aria-label="Dismiss"></button>
                        </div>
                    </div>
                </section>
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
                resultGenerationKey: confirmedKey,
                expectedModel: 'Seedance 2.5',
                inputPrompt: 'Sample prompt',
                outputKind: 'video',
            }));
            const adapter = new RunwayAdapter('runway-unlimited', runway);
            expect(await adapter.poll(takeID, signal)).toEqual({
                status: 'failed',
                error: 'Content Policy: Input may violate our usage policy around sexually explicit content and nudity.',
            });
        } finally {
            await context.close();
        }
    });
});
