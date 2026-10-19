import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { chromium } from 'patchright';
import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'runway-image-verification' });
const { RunwayBrowser } = await loader.import('../app/.server/engines/runway.ts', import.meta.url);
const { imageModels } = await loader.import('../app/.server/engines/capabilities.ts', import.meta.url);
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-runway-image-mock-'));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ acceptDownloads: true });
const results = [];
try {
    const image = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#357087' } }).png().toBuffer();
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/download/')) { await route.fulfill({ contentType: 'image/png', headers: { 'Content-Disposition': 'attachment; filename="output.png"' }, body: image }); return; }
        if (url.pathname.startsWith('/images/')) { await route.fulfill({ contentType: 'image/png', body: image }); return; }
        await route.fulfill({ contentType: 'text/html', body: '<div contenteditable="true" role="textbox" aria-label="Text Prompt Input"></div><button id="generate">Generate</button><div data-testid="virtuoso-scroller"></div><main id="results"></main>' });
    });
    const page = await context.newPage();
    await page.goto('https://example.test/?sessionId=images');
    const runway = new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory);
    runway.context = context; runway.page = page;
    // 生成直前までの準備は実 Runway で別途検証し、ここでは受付と結果の行の対応を検証する
    runway.prepareOnPage = async (_page, take) => {
        await page.getByRole('textbox').fill(take.sentPrompt);
        await page.evaluate(({ count, label, prompt, png }) => {
            const generate = document.getElementById('generate');
            generate.onclick = () => {
                const index = document.querySelectorAll('#results > [data-item-index]').length;
                const row = document.createElement('div'); row.dataset.itemIndex = String(index);
                const output = document.createElement('div'); output.dataset.outputMode = 'image';
                const toolbar = document.createElement('div'); toolbar.setAttribute('role', 'toolbar');
                const name = document.createElement('span'); name.textContent = label; toolbar.append(name);
                const reuse = document.createElement('button'); reuse.innerHTML = '<svg class="lucide-refresh-cw"></svg>';
                reuse.onclick = () => { document.querySelector('[role="textbox"]').textContent = prompt; };
                toolbar.append(reuse); output.append(toolbar);
                for (let number = 0; number < count; number++) {
                    const card = document.createElement('div');
                    const img = document.createElement('img'); img.src = `/images/${index}-${number}.png`; img.setAttribute('role', 'button'); img.setAttribute('aria-roledescription', 'draggable'); card.append(img);
                    const download = document.createElement('button'); download.innerHTML = '<svg class="lucide-download"></svg>';
                    download.onclick = () => { const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(png), (character) => character.charCodeAt(0))], { type: 'image/png' })); link.download = 'output.png'; link.click(); };
                    card.append(download); output.append(card);
                }
                row.append(output); document.getElementById('results').append(row);
                const thumbnail = document.createElement('div'); thumbnail.dataset.itemIndex = String(index); thumbnail.innerHTML = '<button>Result</button>'; document.querySelector('[data-testid="virtuoso-scroller"]').append(thumbnail);
            };
        }, { count: take.engine.imageCount, label: imageModels[take.engine.model], prompt: take.sentPrompt, png: image.toString('base64') });
        return { sessionUrl: page.url(), state: 'prepared', previousIndexes: [], expectedModel: imageModels[take.engine.model], inputPrompt: take.sentPrompt, inputReferences: [], outputKind: 'image', imageCount: take.engine.imageCount };
    };
    const signal = new AbortController().signal;
    for (const engineId of ['runway-unlimited', 'runway-credits']) {
        for (const model of Object.keys(imageModels)) {
            for (const imageCount of [1, 4]) {
                const take = { id: randomUUID(), sentPrompt: `Landscape study ${model} ${imageCount}`, engine: { engineId, model, imageCount } };
                const submitted = await runway.submit(take, signal);
                const result = await runway.poll(submitted.engineJobId, signal);
                assert.equal(result.status, 'succeeded'); assert.equal(result.imageUrls.length, imageCount);
                assert.equal(new Set(result.imageUrls).size, imageCount);
                for (const [index, url] of result.imageUrls.entries()) {
                    const destination = path.join(directory, `${take.id}-${index}.png`);
                    await runway.download(url, destination, signal);
                    assert.equal((await sharp(destination).metadata()).width, 320);
                }
                const count = await page.locator('#results > [data-item-index]').count();
                assert.equal((await runway.submit(take, signal)).engineJobId, take.id);
                assert.equal(await page.locator('#results > [data-item-index]').count(), count);
                const job = JSON.parse(await readFile(path.join(directory, 'runway/jobs', take.id + '.json'), 'utf8'));
                assert.equal(job.resultImagePaths.length, imageCount);
                results.push({ engineId, model, imageCount, resultIndex: job.resultIndex, paths: job.resultImagePaths });
            }
        }
    }
    // 別の画像に差し替わった行は、保存した出力パスとの不一致として停止する
    const last = results.at(-1);
    await page.locator(`#results > [data-item-index="${last.resultIndex}"] img`).first().evaluate((node) => { node.src = '/images/different.png'; });
    const records = await import('node:fs/promises');
    const jobs = await records.readdir(path.join(directory, 'runway/jobs'));
    const target = (await Promise.all(jobs.map(async (name) => ({ name, data: JSON.parse(await readFile(path.join(directory, 'runway/jobs', name), 'utf8')) })))).find((entry) => entry.data.resultIndex === last.resultIndex);
    await assert.rejects(runway.poll(target.name.replace('.json', ''), signal), /画像の ID が一致/);
    delete target.data.resultImagePaths;
    await writeFile(path.join(directory, 'runway/jobs', target.name), JSON.stringify(target.data));
    // 確定した失敗は画像が0枚でも終了し、Cancel がある再試行中だけは待つ
    await page.locator(`#results > [data-item-index="${last.resultIndex}"] [data-output-mode="image"]`).evaluate((output) => {
        output.querySelectorAll('img').forEach((image) => image.remove());
        const failure = document.createElement('p'); failure.textContent = 'Generation failed'; output.append(failure);
        const cancel = document.createElement('button'); cancel.textContent = 'Cancel'; output.append(cancel);
    });
    const failedTakeID = target.name.replace('.json', '');
    assert.equal((await runway.poll(failedTakeID, signal)).status, 'running');
    await page.getByRole('button', { name: 'Cancel', exact: true }).evaluate((button) => button.remove());
    const failure = await runway.poll(failedTakeID, signal);
    assert.equal(failure.status, 'failed'); assert.match(failure.error, /Generation failed/);
    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`Runway image mock passed: ${results.length} groups; evidence: ${directory}`);
} finally { await browser.close(); loader.unregister(); }
