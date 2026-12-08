import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Browser, type BrowserContext, type Page } from 'patchright';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { configSchema } from '~/.server/config';
import { imageModelSpecs } from '~/.server/engines/providers/shared';
import { RunwayAdapter, RunwayBrowser } from '~/.server/engines/runway';
import { HeadlessBrowser } from '~/.server/headless-browser';

import { launchBrowser } from '../helpers/browser';
import { solidPng } from '../helpers/media';
import { headlessInternals, runwayInternals, type RunwayJobRecord } from '../helpers/runway';
import { createTempDirectory } from '../helpers/temp';

import type { EngineSettings } from '~/.server/engines/capabilities';
import type { Take } from '~/.server/schema';


const directory = await createTempDirectory('runway-image');
const imageModels = Object.fromEntries(Object.entries(imageModelSpecs).map(([model, spec]) => [model, spec.label])) as Record<string, string>;
const signal = new AbortController().signal;
let browser: Browser;
let context: BrowserContext;
let page: Page;
let runway: RunwayBrowser;
let image: Buffer;

/** 投入の記録を読む。
 * @param takeID テイク ID
 * @returns 投入の記録
 */
async function readJob(takeID: string): Promise<RunwayJobRecord & { resultIndex?: number; resultGenerationKey?: string; resultAssetIDs?: string[] }> {
    return JSON.parse(await readFile(path.join(directory, 'runway/jobs', takeID + '.json'), 'utf8'));
}

beforeAll(async () => {
    image = await solidPng(320, 240);
    browser = await launchBrowser();
    context = await browser.newContext({ acceptDownloads: true });
    // 実際の Runway には接続せず、生成画面と結果の画像を偽のページで返す
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/download/')) return route.fulfill({ contentType: 'image/png', headers: { 'Content-Disposition': 'attachment; filename="output.png"' }, body: image });
        if (url.hostname === 'img.runwayml.com' || url.pathname.startsWith('/images/')) return route.fulfill({ contentType: 'image/png', body: image });
        await route.fulfill({ contentType: 'text/html', body: '<div contenteditable="true" role="textbox" aria-label="Text Prompt Input"></div><button id="generate">Generate</button><button aria-label="Feed view" aria-pressed="true"></button><div data-testid="virtuoso-scroller"></div><main id="results"></main>' });
    });
    page = await context.newPage();
    await page.goto('https://example.test/?sessionId=images');
    // 一時フォルダをデータの保存先にして、本番のプロファイルとは別の場所を使う
    const headless = new HeadlessBrowser(directory);
    expect(headless.profileDirectory).toBe(path.join(directory, 'headless-chrome-profile'));
    headlessInternals(headless).context = context;
    headlessInternals(headless).page = page;
    headlessInternals(headless).resultPages.set('status', page);
    headlessInternals(headless).resultPages.set('download', page);
    runway = new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, headless);
    const internals = runwayInternals(runway);
    // 生成直前までの準備は実 Runway で別途検証し、ここでは受付と結果の行の対応を検証する
    internals.prepareOnPage = async (_page, { engine, sentPrompt }) => {
        const take = { engine: engine!, sentPrompt };
        await page.getByRole('textbox').fill(take.sentPrompt!);
        await page.evaluate(({ count, label, prompt, png }) => {
            const generate = document.getElementById('generate')!;
            generate.onclick = () => {
                const index = document.querySelectorAll('#results > [data-item-index]').length;
                const row = document.createElement('div');
                row.dataset.itemIndex = String(index);
                const output = document.createElement('div');
                output.dataset.outputMode = 'image';
                const toolbar = document.createElement('div');
                toolbar.setAttribute('role', 'toolbar');
                const name = document.createElement('span');
                name.textContent = label;
                toolbar.append(name);
                const reuse = document.createElement('button');
                reuse.innerHTML = '<svg class="lucide-refresh-cw"></svg>';
                // Lite の実画面にはラベルがなく、ほかのモデルには名前が付いている
                if (label !== 'Nano Banana 2 Lite') reuse.setAttribute('aria-label', 'Reuse settings');
                reuse.onclick = () => { document.querySelector('[role="textbox"]')!.textContent = prompt; };
                // モデルによって再利用ボタンは最初のツールバーの外に置かれる
                if (label === 'Nano Banana 2 Lite') toolbar.append(reuse);
                else output.append(reuse);
                output.append(toolbar);
                for (let number = 0; number < count; number++) {
                    const card = document.createElement('div');
                    // 実画面と同じ Base64 URL 形式のプロキシを使い、署名の変更に影響されず元の画像を照合する
                    const source = btoa(`https://example.test/images/${index}-${number}.png?token=???`).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
                    const img = document.createElement('img');
                    img.src = `https://img.runwayml.com/unsafe/xl/${source}.jpg`;
                    img.setAttribute('role', 'button');
                    img.setAttribute('aria-roledescription', 'draggable');
                    card.append(img);
                    const download = document.createElement('button');
                    download.innerHTML = '<svg class="lucide-download"></svg>';
                    download.onclick = () => {
                        const link = document.createElement('a');
                        link.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(png), (character) => character.charCodeAt(0))], { type: 'image/png' }));
                        link.download = 'output.png';
                        link.click();
                    };
                    card.append(download);
                    output.append(card);
                }
                row.append(output);
                document.getElementById('results')!.append(row);
                const thumbnail = document.createElement('div');
                thumbnail.dataset.itemIndex = String(index);
                thumbnail.innerHTML = '<button>Result</button>';
                document.querySelector('[data-testid="virtuoso-scroller"]')!.append(thumbnail);
            };
        }, { count: take.engine.imageCount!, label: imageModels[take.engine.model], prompt: take.sentPrompt!, png: image.toString('base64') });
        return { sessionUrl: page.url(), state: 'prepared', previousIndexes: [], expectedModel: imageModels[take.engine.model], inputPrompt: take.sentPrompt, inputReferences: [], outputKind: 'image', imageCount: take.engine.imageCount };
    };
});

afterAll(async () => {
    await browser?.close();
});

describe('Runway の画像の受付と結果の照合', () => {
    const groups: { resultIndex: number }[] = [];

    it.each(['runway-unlimited', 'runway-credits'] as const)('%s の全モデル・1枚と4枚で、受付・完了・ダウンロードし、同じテイクは再投入しない', async (engineId) => {
        for (const model of Object.keys(imageModels)) {
            for (const imageCount of [1, 4]) {
                const take = { id: randomUUID(), sentPrompt: `Landscape study ${model} ${imageCount}`, engine: { engineId, model, imageCount } as EngineSettings } as Take;
                const submitted = await runway.submit(take, signal);
                const result = await runway.poll(submitted.engineJobId, signal);
                expect(result.status).toBe('succeeded');
                expect(result.imageUrls).toHaveLength(imageCount);
                expect(new Set(result.imageUrls).size).toBe(imageCount);
                for (const [index, url] of result.imageUrls!.entries()) {
                    const destination = path.join(directory, `${take.id}-${index}.png`);
                    await runway.download(url!, destination, signal);
                    expect((await sharp(destination).metadata()).width).toBe(320);
                }
                const count = await page.locator('#results > [data-item-index]').count();
                expect((await runway.submit(take, signal)).engineJobId).toBe(take.id);
                expect(await page.locator('#results > [data-item-index]').count()).toBe(count);
                const job = await readJob(take.id);
                expect(job.resultImagePaths).toHaveLength(imageCount);
                groups.push({ resultIndex: job.resultIndex! });
            }
        }
    });

    it('結果の行の再描画・待機表示・画像の差し替え・確定した失敗を区別する', async () => {
        const last = groups.at(-1)!;
        const row = page.locator(`#results > [data-item-index="${last.resultIndex}"]`);
        // 結果行の再描画中はモデル名だけ先に現れるため、画像が戻るまで照合を待つ
        await row.evaluate((element) => {
            const images = Array.from(element.querySelectorAll('img')).map((item) => ({ item, parent: item.parentElement! }));
            for (const { item } of images) item.remove();
            setTimeout(() => { for (const { item, parent } of images) parent.append(item); }, 1500);
        });
        const jobs = await Promise.all((await readdir(path.join(directory, 'runway/jobs'))).map(async (name) => ({ name, data: await readJob(name.replace('.json', '')) })));
        const target = jobs.find((entry) => entry.data.resultIndex === last.resultIndex)!;
        const takeID = target.name.replace('.json', '');
        expect((await runway.poll(takeID, signal)).status).toBe('succeeded');
        // 開き直した直後の待機表示が完成結果に置き換わったら、同じ確認で受付を照合する
        await row.evaluate((element) => {
            const original = element.firstElementChild!;
            const pending = document.createElement('div');
            pending.dataset.outputMode = 'image';
            pending.innerHTML = '<div data-image-placeholder>In queue</div>';
            element.replaceChildren(pending);
            setTimeout(() => { element.replaceChildren(original); }, 1500);
        });
        expect(await runwayInternals(runway).resultOnPage(page, { ...target.data, state: 'attempted' })).toBeTruthy();
        // 別の画像に差し替わった行は、保存した出力パスとの不一致として停止する
        await row.locator('img').first().evaluate((node) => { (node as HTMLImageElement).src = '/images/different.png'; });
        await expect(runway.poll(takeID, signal)).rejects.toThrow(/画像の ID が一致/);
        delete target.data.resultImagePaths;
        await writeFile(path.join(directory, 'runway/jobs', target.name), JSON.stringify(target.data));
        // 確定した失敗は画像が0枚でも終了し、Cancel がある再試行中だけは待つ
        await row.locator('[data-output-mode="image"]').evaluate((output) => {
            output.querySelectorAll('img').forEach((item) => item.remove());
            const failure = document.createElement('p');
            failure.textContent = 'Generation failed';
            output.append(failure);
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            output.append(cancel);
        });
        expect((await runway.poll(takeID, signal)).status).toBe('running');
        await page.getByRole('button', { name: 'Cancel', exact: true }).evaluate((button) => button.remove());
        const failure = await runway.poll(takeID, signal);
        expect(failure.status).toBe('failed');
        expect(failure.error).toMatch(/Generation failed/);
    });

    // 同じプロンプトの生成が複数あるときも、人が指定した ID の行にだけ紐付く
    it('同じプロンプトの生成が複数あっても、人が指定した ID の行にだけ紐付く', async () => {
        const recoveryTakeID = randomUUID();
        const matchedAssetID = randomUUID();
        const matchedGenerationID = randomUUID();
        const recoveryPrompt = 'Sample recovery';
        const recoveryModel = imageModels[Object.keys(imageModels)[0]];
        await page.evaluate(({ recoveryPrompt, recoveryModel, matchedAssetID, matchedGenerationID, otherAssetID, otherGenerationID }) => {
            document.getElementById('generate')!.onclick = () => { throw new Error('Recovery triggered a new generation'); };
            const layout = document.createElement('div');
            layout.setAttribute('role', 'radiogroup');
            layout.setAttribute('aria-label', 'Layout');
            layout.innerHTML = '<input type="radio" aria-label="Column view" checked>';
            document.body.append(layout);
            for (const [generationId, assetId] of [[otherGenerationID, otherAssetID], [matchedGenerationID, matchedAssetID]]) {
                const row = document.createElement('section');
                row.dataset.generationKey = generationId;
                row.innerHTML = '<header><span></span><span></span></header><div role="button"><img src="/images/recovery.png"></div>';
                row.querySelector('span')!.setAttribute('aria-label', recoveryModel);
                row.querySelector('span + span')!.setAttribute('title', recoveryPrompt);
                (row.querySelector('[role="button"]') as HTMLElement).dataset.assetId = assetId;
                document.body.append(row);
            }
        }, { recoveryPrompt, recoveryModel, matchedAssetID, matchedGenerationID, otherAssetID: randomUUID(), otherGenerationID: randomUUID() });
        await writeFile(path.join(directory, 'runway/jobs', recoveryTakeID + '.json'), JSON.stringify({
            state: 'attempted', sessionUrl: page.url(), previousIndexes: [], previousGenerationKeys: [], expectedModel: recoveryModel,
            inputPrompt: recoveryPrompt, outputKind: 'image', imageCount: 1,
        }));
        // 更新しても照合候補が同じ履歴を返し、指定された ID でのみ回収できる
        const historyURL = page.url();
        const history = await page.content();
        await page.route(historyURL, (route) => route.fulfill({ contentType: 'text/html', body: history }));
        try {
            expect(await runway.recoverSubmission(recoveryTakeID, signal)).toBeUndefined();
            const adapter = new RunwayAdapter('runway-credits', runway);
            expect((await adapter.poll(recoveryTakeID + ':' + matchedAssetID, signal)).status).toBe('succeeded');
        } finally {
            await page.unroute(historyURL);
        }
        const recovered = await readJob(recoveryTakeID);
        expect(recovered.resultGenerationKey).toBe(matchedGenerationID);
        expect(recovered.resultAssetIDs).toEqual([matchedAssetID]);
    });

    it.each(['runway-unlimited', 'runway-credits'] as const)('%s の Column view で、対象の行の進捗と待ち状態を表示から読む', async (engineID) => {
        const takeID = randomUUID();
        const generationID = randomUUID();
        await page.setContent('<textarea aria-label="Prompt"></textarea><div role="radiogroup" aria-label="Layout"><input type="radio" aria-label="Column view" checked></div>');
        await page.evaluate((id) => {
            const row = document.createElement('section');
            row.dataset.generationKey = id;
            row.innerHTML = '<header>Unrelated 80%</header><div data-progress>49%</div><div>Generating</div>';
            document.body.append(row);
        }, generationID);
        await writeFile(path.join(directory, 'runway/jobs', takeID + '.json'), JSON.stringify({
            state: 'accepted', sessionUrl: page.url(), previousIndexes: [], resultGenerationKey: generationID, outputKind: 'video',
        }));
        const adapter = new RunwayAdapter(engineID, runway);
        expect(await adapter.poll(takeID, signal)).toEqual({ status: 'running', progress: 0.49 });

        const output = page.locator(`[data-generation-key="${generationID}"] [data-progress]`);
        await output.evaluate((node) => { node.textContent = 'Queued'; });
        expect(await adapter.poll(takeID, signal)).toEqual({ status: 'queued' });
    });
});
