import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'runway-image-verification' });
const { RunwayAdapter, RunwayBrowser } = await loader.import('../app/.server/engines/runway.ts', import.meta.url);
const { HeadlessBrowser } = await loader.import('../app/.server/headless-browser.ts', import.meta.url);
const { imageModelSpecs } = await loader.import('../app/.server/engines/providers/shared.ts', import.meta.url);
const imageModels = Object.fromEntries(Object.entries(imageModelSpecs).map(([model, spec]) => [model, spec.label]));
const { configSchema } = await loader.import('../app/.server/config.ts', import.meta.url);
// Chrome は Windows の失敗ログオンを記録させないテスト共通の起動口から起動する
const { launchBrowser } = await loader.import('../tests/helpers/browser.ts', import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-runway-image-mock-'));
const browser = await launchBrowser();
const context = await browser.newContext({ acceptDownloads: true });
const results = [];
try {
    const image = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#357087' } }).png().toBuffer();
    await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith('/download/')) { await route.fulfill({ contentType: 'image/png', headers: { 'Content-Disposition': 'attachment; filename="output.png"' }, body: image }); return; }
        if (url.hostname === 'img.runwayml.com' || url.pathname.startsWith('/images/')) { await route.fulfill({ contentType: 'image/png', body: image }); return; }
        await route.fulfill({ contentType: 'text/html', body: '<div contenteditable="true" role="textbox" aria-label="Text Prompt Input"></div><button id="generate">Generate</button><button aria-label="Feed view" aria-pressed="true"></button><div data-testid="virtuoso-scroller"></div><main id="results"></main>' });
    });
    const page = await context.newPage();
    await page.goto('https://example.test/?sessionId=images');
    // 一時フォルダをデータの保存先にして、本番のプロファイルとは別の場所を使う
    const headless = new HeadlessBrowser(directory);
    assert.equal(headless.profileDirectory, path.join(directory, 'headless-chrome-profile'));
    headless.context = context; headless.page = page;
    const runway = new RunwayBrowser(configSchema.parse({ projectsRoot: directory }), directory, headless);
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
                // Lite の実画面にはラベルがなく、ほかのモデルには名前が付いている
                if (label !== 'Nano Banana 2 Lite') reuse.setAttribute('aria-label', 'Reuse settings');
                reuse.onclick = () => { document.querySelector('[role="textbox"]').textContent = prompt; };
                // モデルによって再利用ボタンは最初のツールバーの外に置かれる
                if (label === 'Nano Banana 2 Lite') toolbar.append(reuse);
                else output.append(reuse);
                output.append(toolbar);
                for (let number = 0; number < count; number++) {
                    const card = document.createElement('div');
                    // 実画面と同じ Base64 URL 形式のプロキシを使い、署名の変更に影響されず元の画像を照合する
                    const source = btoa(`https://example.test/images/${index}-${number}.png?token=???`).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
                    const img = document.createElement('img'); img.src = `https://img.runwayml.com/unsafe/xl/${source}.jpg`; img.setAttribute('role', 'button'); img.setAttribute('aria-roledescription', 'draggable'); card.append(img);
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
    const last = results.at(-1);
    // 結果行の再描画中はモデル名だけ先に現れるため、画像が戻るまで照合を待つ
    await page.locator(`#results > [data-item-index="${last.resultIndex}"]`).evaluate((row) => {
        const images = Array.from(row.querySelectorAll('img')).map((image) => ({ image, parent: image.parentElement }));
        for (const { image } of images) image.remove();
        setTimeout(() => { for (const { image, parent } of images) parent.append(image); }, 1500);
    });
    const records = await import('node:fs/promises');
    const jobs = await records.readdir(path.join(directory, 'runway/jobs'));
    const target = (await Promise.all(jobs.map(async (name) => ({ name, data: JSON.parse(await readFile(path.join(directory, 'runway/jobs', name), 'utf8')) })))).find((entry) => entry.data.resultIndex === last.resultIndex);
    assert.equal((await runway.poll(target.name.replace('.json', ''), signal)).status, 'succeeded');
    // 開き直した直後の待機表示が完成結果に置き換わったら、同じ確認で受付を照合する
    await page.locator(`#results > [data-item-index="${last.resultIndex}"]`).evaluate((row) => {
        const original = row.firstElementChild;
        const pending = document.createElement('div'); pending.dataset.outputMode = 'image';
        pending.innerHTML = '<div data-image-placeholder>In queue</div>';
        row.replaceChildren(pending);
        setTimeout(() => { row.replaceChildren(original); }, 1500);
    });
    assert.ok(await runway.resultOnPage(page, { ...target.data, state: 'attempted' }));
    // 別の画像に差し替わった行は、保存した出力パスとの不一致として停止する
    await page.locator(`#results > [data-item-index="${last.resultIndex}"] img`).first().evaluate((node) => { node.src = '/images/different.png'; });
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

    // 同じプロンプトの生成が複数あるときも、人が指定した ID の行にだけ紐付く
    const recoveryTakeID = randomUUID();
    const matchedAssetID = randomUUID();
    const matchedGenerationID = randomUUID();
    const recoveryPrompt = 'Sample recovery';
    const recoveryModel = imageModels[Object.keys(imageModels)[0]];
    await page.evaluate(({ recoveryPrompt, recoveryModel, matchedAssetID, matchedGenerationID, otherAssetID, otherGenerationID }) => {
        document.getElementById('generate').onclick = () => { throw new Error('Recovery triggered a new generation'); };
        const layout = document.createElement('div');
        layout.setAttribute('role', 'radiogroup');
        layout.setAttribute('aria-label', 'Layout');
        layout.innerHTML = '<input type="radio" aria-label="Column view" checked>';
        document.body.append(layout);
        for (const [generationId, assetId] of [[otherGenerationID, otherAssetID], [matchedGenerationID, matchedAssetID]]) {
            const row = document.createElement('section');
            row.dataset.generationKey = generationId;
            row.innerHTML = '<header><span></span><span></span></header><div role="button"><img src="/images/recovery.png"></div>';
            row.querySelector('span').setAttribute('aria-label', recoveryModel);
            row.querySelector('span + span').setAttribute('title', recoveryPrompt);
            row.querySelector('[role="button"]').dataset.assetId = assetId;
            document.body.append(row);
        }
    }, { recoveryPrompt, recoveryModel, matchedAssetID, matchedGenerationID, otherAssetID: randomUUID(), otherGenerationID: randomUUID() });
    const recoveryPath = path.join(directory, 'runway/jobs', recoveryTakeID + '.json');
    await writeFile(recoveryPath, JSON.stringify({
        state: 'attempted', sessionUrl: page.url(), previousIndexes: [], previousGenerationKeys: [], expectedModel: recoveryModel,
        inputPrompt: recoveryPrompt, outputKind: 'image', imageCount: 1,
    }));
    assert.equal(await runway.recoverSubmission(recoveryTakeID, signal), undefined);
    const adapter = new RunwayAdapter('runway-credits', runway);
    assert.equal((await adapter.poll(recoveryTakeID + ':' + matchedAssetID, signal)).status, 'succeeded');
    const recovered = JSON.parse(await readFile(recoveryPath, 'utf8'));
    assert.equal(recovered.resultGenerationKey, matchedGenerationID);
    assert.deepEqual(recovered.resultAssetIDs, [matchedAssetID]);

    await writeFile(path.join(directory, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`Runway image mock passed: ${results.length} groups; evidence: ${directory}`);
} finally { await browser.close(); loader.unregister(); }
