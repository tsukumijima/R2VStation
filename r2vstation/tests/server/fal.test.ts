import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { configSchema } from '~/.server/config';
import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { FalAdapter } from '~/.server/engines/providers/fal/adapter';
import { identify } from '~/.server/fs';
import { formatEstimate, formatPrice } from '~/utils/PromptDoc';

import { gotoApp, launchBrowser, openIsolatedPage } from '../helpers/browser';
import { createTestAudio, createTestVideo, probeDuration } from '../helpers/media';
import { RouteClient } from '../helpers/route-client';
import { TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';
import { waitFor } from '../helpers/wait';
import { startFalMock, type FalMock } from '../mocks/fal';


import type { Browser, Page } from 'patchright';
import type { EngineCapability } from '~/.server/engines/capabilities';
import type { ApprovalsLoaderData, SessionLoaderData } from '~/.server/route-handlers';
import type { Composition, Reference, Take } from '~/.server/schema';




const directory = await createTempDirectory('fal');
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const models = ['minimax/h3/reference-to-video', 'minimax/h3-max/reference-to-video', 'minimax/h3-max-turbo/reference-to-video'] as const;
let fal: FalMock;
let server: TestServer;
let client: RouteClient;
let config: Record<string, any>;
let browser: Browser | undefined;
let page: Page | undefined;

/** モックの fal へだけ接続する開発サーバーを起動する。
 * @param name ログの名前
 */
async function startServer(name: string): Promise<void> {
    server = await TestServer.start({ name, dataDirectory, logDirectory: directory });
    client = new RouteClient(server.base);
    await waitFor('root loader', async () => (await client.loader('/')).projects, { diagnostics: () => server.tail() });
}

/** 正本のテイクが指定の状態になるまで待ち、失敗した場合はその場で理由を報告する。
 * @param sessionPath セッションのパス
 * @param takeID 対象のテイク
 * @param status 待つ状態
 * @returns 正本のテイク
 */
async function waitTake(sessionPath: string, takeID: string, status: Take['status'] = 'completed'): Promise<Take> {
    return waitFor(`take ${status}`, async () => {
        const take: Take | undefined = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item: Take) => item.id === takeID);
        if (take?.status === 'failed' && status !== 'failed') throw new Error(JSON.stringify(take.job));
        return take?.status === status && (status !== 'completed' || take.tile !== undefined) && take;
    }, { timeout: 90000, interval: 200, diagnostics: () => server.tail() });
}

/** 設定のメニューで値を選び、自動保存が終わってから次の操作へ進む。
 * @param target 操作する画面
 * @param label 設定の種類
 * @param value 選ぶ表示名
 */
async function chooseSetting(target: Page, label: string, value: string): Promise<void> {
    const button = target.getByRole('button', { name: new RegExp(`^${label}:`) });
    const isSelected = await button.getAttribute('aria-label') === `${label}: ${value}`;
    await button.click();
    if (isSelected) {
        expect(await target.getByRole('menuitemradio', { name: value, exact: true }).count()).toBe(1);
        await target.keyboard.press('Escape');
    } else {
        // 保存の要求を観測し、前の保存と重ねて次の設定を変えない
        const saved = target.waitForResponse((response) => response.request().method() === 'POST' && (response.request().postData()?.includes('"intent":"saveDraft"') ?? false));
        await target.getByRole('menuitemradio', { name: value, exact: true }).click();
        await (await saved).finished();
        await target.waitForLoadState('networkidle');
    }
    await target.getByRole('menu').waitFor({ state: 'hidden' });
    await target.getByRole('button', { name: `${label}: ${value}`, exact: true }).waitFor({ state: 'visible' });
}

beforeAll(async () => {
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await mkdir(projectsRoot);
    fal = await startFalMock(directory);
    config = { projectsRoot, worker: { url: 'http://127.0.0.1:9' }, modelark: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:9/api/v3' }, fal: { apiKey: 'mock-only', baseUrl: fal.url }, wavespeed: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:9' }, budget: { monthlyLimitJpy: 1000, defaultUsdJpy: 150 } };
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify(config));
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: dayjs().format('YYYY-MM-DD'), checkedOn: dayjs().format('YYYY-MM-DD') }));
    await startServer('server');
});

afterAll(async () => {
    await browser?.close();
    await TestServer.stopAll();
    await fal?.close();
});

beforeEach(({ onTestFailed }) => {
    // 画面の操作で失敗したときは、そのときの画面とアクセシビリティツリーを残す
    onTestFailed(async () => {
        if (!page || page.isClosed()) return;
        await page.screenshot({ path: path.join(directory, 'failure.png'), fullPage: true });
        await writeFile(path.join(directory, 'failure.txt'), await page.locator('body').ariaSnapshot());
    });
});

describe('fal の H3 R2V', () => {
    const results: { estimateJpy: number; usd: number }[] = [];
    const compositions: Composition[] = [];
    let abilities: SessionLoaderData['generation']['capabilities'];
    let project: { id: string; path: string };
    let session: { id: string; path: string };
    let sessionPath: string;
    let route: string;
    let references: Reference[];

    it('3つのモデルを能力に出し、承認した生成を参照の取得から取り込みまで通す', async () => {
        project = await client.action('/', { intent: 'createProject', name: 'Sample Project' });
        session = await client.action(`/projects/${project.id}`, { intent: 'createSession', name: 'Fal Generation' });
        sessionPath = path.join(projectsRoot, session.path);
        route = `/projects/${project.id}/sessions/${session.id}`;
        const referenceDirectory = path.join(projectsRoot, project.path, '02_Reference/Other');
        const imagePath = path.join(referenceDirectory, 'reference.png');
        const videoPath = path.join(referenceDirectory, 'reference.mp4');
        const audioPath = path.join(referenceDirectory, 'reference.wav');
        await sharp({ create: { width: 960, height: 540, channels: 3, background: '#356ca1' } }).png().toFile(imagePath);
        await createTestVideo(videoPath);
        await createTestAudio(audioPath, 2);
        references = [];
        for (const [kind, file] of [['image', imagePath], ['video', videoPath], ['audio', audioPath]] as const) {
            references.push({ kind, refId: randomUUID(), path: path.relative(projectsRoot, file).split(path.sep).join('/'), identity: await identify(file) });
        }
        abilities = (await client.loader<SessionLoaderData>(route)).generation.capabilities.filter((entry) => entry.engineId === 'fal' && entry.model.startsWith('minimax/'));
        expect(abilities.map((entry) => entry.model)).toEqual(models);
        for (const ability of abilities) {
            expect(ability.engineLabel).toBe('fal.ai');
            expect(ability.modelLabel.startsWith('H3')).toBe(true);
            expect(ability.isAudioAlwaysOn).toBe(true);
            expect(ability.isBillable).toBe(true);
        }
        for (const model of models) {
            const composition = {
                engine: { engineId: 'fal', model, resolution: '768p', ratio: '16:9', duration: 5, generateAudio: true, draft: false },
                references,
                prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A quiet landscape. ' }, ...references.flatMap((reference) => [{ type: 'ref', refId: reference.refId }, { type: 'text', text: ' ' }])]] }] },
            } as Composition;
            compositions.push(composition);
            const quote = await client.action(route, { intent: 'estimateGeneration', composition });
            expect(quote.cost.estimatedJpy).toBeGreaterThan(0);
            expect(quote.cost.fxRate).toBe(150);
            await client.rejectedAction(route, { intent: 'generate', composition });
            const generated = await client.action(route, { intent: 'generate', composition, approvedEstimateJpy: quote.cost.estimatedJpy });
            const completed = await waitTake(sessionPath, generated.id);
            expect(completed.approval).toBeTruthy();
            expect(completed.job?.engineJobId?.startsWith(model.split('/').slice(0, 2).join('/') + '/requests/')).toBe(true);
            expect(await probeDuration(path.join(sessionPath, completed.file!.name))).toBeGreaterThan(0);
            const tile = await sharp(path.join(sessionPath, completed.tile!.name)).metadata();
            expect(tile.width! > 0 && tile.height! > 0).toBe(true);
            const accepted = fal.events.filter((event) => event.type === 'created' && event.model === model);
            expect(accepted).toHaveLength(1);
            const fetched = fal.events.filter((event) => event.type === 'reference-fetched' && event.taskID === accepted[0].taskID);
            expect(fetched.map((event) => event.type === 'reference-fetched' && event.kind)).toEqual(references.map((reference) => reference.kind));
            expect(fetched.every((event) => event.type === 'reference-fetched' && event.delivery === 'data-uri' && event.bytes > 0)).toBe(true);
            expect(accepted[0].type === 'created' && accepted[0].request.resolution).toBe('768P');
            results.push({ estimateJpy: quote.cost.estimatedJpy, usd: quote.cost.usd });
        }
    });

    // 予約は承認されるまで投入せず、完了分の見積もりも月の予算へ残す
    it('予約は承認されるまで投入せず、実績額のない完了分の見積もりを月の予算に残す', async () => {
        const reserved = await client.action(route, { intent: 'reserveGeneration', composition: compositions[2] });
        expect(reserved.status).toBe('reserved');
        expect(reserved.approval).toBeUndefined();
        await delay(1500);
        expect(fal.taskCount).toBe(models.length);
        const usage = (await client.loader<ApprovalsLoaderData>('/approvals')).monthlyUsage;
        expect(usage.committedJpy).toBe(results.reduce((sum, result) => sum + result.estimateJpy, 0));
        expect(usage.actualJpy).toBe(0);
        await client.action(route, { intent: 'approveReservation', takeID: reserved.id, approvedEstimateJpy: reserved.cost.estimatedJpy });
        await waitTake(sessionPath, reserved.id);
    });

    // 入力の種類・件数・合計数・尺を、画面と同じ action の経路で拒否する
    it('モデルの制約を外れる入力は、画面と同じ action の経路で拒否する', async () => {
        const [first, , last] = compositions;
        const duplicateReferences = (kinds: [Reference['kind'], number][]) => kinds.flatMap(([kind, count]) => Array.from({ length: count }, () => ({ ...references.find((reference) => reference.kind === kind)!, refId: randomUUID() })));
        const invalid = [
            { ...last, prompt: { segments: [] } },
            { ...last, engine: { ...last.engine, ratio: '2:1' } },
            { ...last, references: duplicateReferences([['image', 10]]) },
            { ...last, engine: { ...last.engine, resolution: '2K' } },
            { ...first, references: duplicateReferences([['image', 10]]) },
            { ...first, references: duplicateReferences([['image', 9], ['video', 2], ['audio', 2]]) },
            { ...first, engine: { ...first.engine, duration: 16 } },
            { ...last, engine: { ...last.engine, duration: 16 } },
            { ...last, engine: { ...last.engine, generateAudio: false } },
            { ...first, engine: { ...first.engine, duration: 4 } },
            { ...first, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'A'.repeat(50001) }]] }] } },
        ];
        for (const composition of invalid) await client.rejectedAction(route, { intent: 'estimateGeneration', composition });
    });

    // 受付不明は再投入せず、状態確認の429/5xxは同じタスクで再試行できる
    it('状態確認の 429・5xx は同じタスクで再試行し、受付不明は区別し、失敗の理由を残す', async () => {
        const adapter = new FalAdapter({ config: configSchema.parse(config), dataDirectory });
        const signal = new AbortController().signal;
        const transportTake = { engine: compositions[2].engine, sentPrompt: '[mock-poll-retry]' } as Take;
        const submitted = await adapter.submit(transportTake, [], undefined, signal);
        for (let attempt = 0; attempt < 2; attempt++) await expect(adapter.poll(submitted.engineJobId, signal)).rejects.toBeInstanceOf(TransientPollError);
        await waitFor('transport result', async () => (await adapter.poll(submitted.engineJobId, signal)).status === 'succeeded');
        await expect(adapter.submit({ ...transportTake, sentPrompt: '[mock-submit-drop]' }, [], undefined, signal)).rejects.toBeInstanceOf(SubmissionUnknownError);
        const failed = await adapter.submit({ ...transportTake, sentPrompt: '[mock-fail]' }, [], undefined, signal);
        const result = await waitFor('failed result', async () => {
            const polled = await adapter.poll(failed.engineJobId, signal);
            return polled.status === 'failed' && polled;
        });
        expect(result.error).toMatch(/Revise the prompt/);
    });

    // 既存の画面をそのまま開き、fal が選択肢に現れるかと見た目を記録する
    it('生成の画面のエンジンの選択肢に fal.ai が出る', async () => {
        await client.action(route, { intent: 'saveDraft', draft: compositions[0] });
        browser = await launchBrowser();
        page = await openIsolatedPage(browser);
        await gotoApp(page, server.base + route);
        await page.screenshot({ path: path.join(directory, 'generation-desktop.png'), fullPage: true });
        await page.getByRole('button', { name: /^エンジン:/ }).click();
        await page.screenshot({ path: path.join(directory, 'engine-options.png'), fullPage: true });
        expect(await page.getByRole('menu').getByText('fal.ai', { exact: true }).count()).toBe(1);
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
    });

    it('旧 Runway の下書きを開き、ModelArk の 4K と Kling の下書き・本生成を選択できる', async () => {
        const target = page!;
        const legacy = {
            ...compositions[0], references: [references[0]], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Landscape' }]] }] },
            engine: { ...compositions[0].engine, engineId: 'runway-unlimited', model: 'seedance-2.0', resolution: '720p' },
        };
        // 廃止前に保存された旧 Runway の下書きを Session.json へ直接再現し、画面からの読み込み互換を確認する
        const sessionFile = path.join(sessionPath, 'Session.json');
        const current = JSON.parse(await readFile(sessionFile, 'utf8'));
        await writeFile(sessionFile, JSON.stringify({ ...current, draft: legacy }, null, 2));
        await gotoApp(target, server.base + route);
        await target.getByRole('button', { name: 'エンジン: ModelArk', exact: true }).waitFor();
        await target.getByRole('button', { name: 'モデル: Seedance 2.0', exact: true }).waitFor();
        // 4K を選べるのは Seedance 2.6 なので、復元先を確認してから切り替える
        await chooseSetting(target, 'モデル', 'Seedance 2.6');
        await chooseSetting(target, '解像度', '4K');
        await chooseSetting(target, 'エンジン', 'fal.ai');
        await chooseSetting(target, 'モデル', 'Kling 4.5 Preview');
        await target.getByText(formatEstimate(185, 1.23), { exact: true }).waitFor();
        await target.getByRole('button', { name: '解像度: 1080p', exact: true }).waitFor();
        const draftButton = target.getByRole('button', { name: 'Draft', exact: true });
        await draftButton.click();
        await waitFor('Kling Draft', async () => {
            const saved = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).draft.engine;
            return saved.engineId === 'fal' && saved.draft && saved.resolution === '480p';
        });
        await target.getByText(formatEstimate(50, 0.33), { exact: true }).waitFor();
        await target.screenshot({ path: path.join(directory, 'kling-fal.png') });
        await draftButton.click();
        await waitFor('Kling 1080p', async () => {
            const saved = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).draft.engine;
            return saved.engineId === 'fal' && !saved.draft && saved.resolution === '1080p';
        });
        await chooseSetting(target, 'エンジン', 'WaveSpeedAI');
        await chooseSetting(target, 'モデル', 'Kling 4.5 Preview');
        await target.getByText(formatEstimate(176, 1.1685), { exact: true }).waitFor();
        await chooseSetting(target, '解像度', '480p');
        await target.getByText(formatEstimate(48, 0.3135), { exact: true }).waitFor();
        expect(await draftButton.count()).toBe(0);
        await target.screenshot({ path: path.join(directory, 'kling-wavespeed.png') });
        await gotoApp(target, server.base + '/settings');
        await target.getByText('WaveSpeedAI', { exact: true }).first().scrollIntoViewIfNeeded();
        expect(await target.getByText('Kling', { exact: true }).count()).toBe(0);
        await target.screenshot({ path: path.join(directory, 'kling-settings.png') });
    });

    // 3モデルの選択を実際のドロップダウンで行い、能力の選択肢と見積もりを確認する
    it.each([0, 1, 2])('モデル %i をメニューで選ぶと、能力どおりの選択肢と見積もりを出す', async (index) => {
        const target = page!;
        const ability: EngineCapability = abilities[index];
        await client.action(route, { intent: 'saveDraft', draft: { ...compositions[index], engine: compositions[0].engine } });
        await gotoApp(target, server.base + route);
        await chooseSetting(target, 'モデル', ['H3', 'H3 Max', 'H3 Max Turbo'][index]);
        expect(await target.getByRole('button', { name: /^作り方:/ }).count()).toBe(0);
        await waitFor('UI model saved', async () => JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).draft.engine.model === models[index]);
        for (const [label, options] of [['解像度', ability.resolutions], ['縦横比', ability.ratios], ['尺', [`${ability.durations.min} 秒`, '15 秒']]] as const) {
            await target.getByRole('button', { name: new RegExp(`^${label}:`) }).click();
            await target.getByRole('menu').waitFor({ state: 'visible' });
            for (const option of options) expect(await target.getByRole('menu').getByText(option, { exact: true }).count()).toBe(1);
            await target.keyboard.press('Escape');
            await target.getByRole('menu').waitFor({ state: 'hidden' });
        }
        await target.getByText(formatEstimate(results[index].estimateJpy, results[index].usd), { exact: true }).waitFor({ state: 'visible' });
        const ui = await target.locator('body').ariaSnapshot();
        expect(ui).toMatch(/約 ¥\d+ \(\$[\d.]+\)/);
        expect(ui).not.toMatch(/編集内容を保存できませんでした/);
        await target.screenshot({ path: path.join(directory, `model-${index + 1}.png`), fullPage: true });
    });

    // 予約時の料金が古い場合でも、承認画面で更新後の金額を確認して再承認できる
    it('予約時の見積もりが古いと承認を拒否し、更新後の金額のボタンで再承認できる', async () => {
        const target = page!;
        const requoted = await client.action(route, { intent: 'reserveGeneration', composition: compositions[2] });
        const sessionFile = path.join(sessionPath, 'Session.json');
        const staleSession = JSON.parse(await readFile(sessionFile, 'utf8'));
        const oldEstimateJpy = requoted.cost.estimatedJpy - 1;
        staleSession.takes.find((take: Take) => take.id === requoted.id).cost.estimatedJpy = oldEstimateJpy;
        await writeFile(sessionFile, JSON.stringify(staleSession));
        await gotoApp(target, server.base + '/approvals');
        const rejectedApproval = target.waitForResponse((response) => (response.request().postData()?.includes(requoted.id) && response.request().postData()?.includes('approveReservation')) ?? false);
        await target.getByRole('button', { name: `${formatEstimate(oldEstimateJpy, requoted.cost.usd)} で投入`, exact: true }).click();
        await target.getByRole('button', { name: `もう一度押して ${formatPrice(oldEstimateJpy, requoted.cost.usd)} で投入`, exact: true }).click();
        expect((await rejectedApproval).status()).toBe(400);
        await target.getByText(`見積もりが約${requoted.cost.estimatedJpy}円に変わりました。更新した金額を確認して、もう一度承認してください。`, { exact: true }).waitFor();
        const newApproval = target.getByRole('button', { name: `${formatEstimate(requoted.cost.estimatedJpy, requoted.cost.usd)} で投入`, exact: true });
        await newApproval.waitFor();
        await target.screenshot({ path: path.join(directory, 'approval-requote.png'), fullPage: true });
        await newApproval.click();
        await target.getByRole('button', { name: `もう一度押して ${formatPrice(requoted.cost.estimatedJpy, requoted.cost.usd)} で投入`, exact: true }).click();
        const approved = await waitTake(sessionPath, requoted.id);
        expect(approved.approval?.estimateJpy).toBe(requoted.cost.estimatedJpy);
        await gotoApp(target, server.base + route);
        for (const [width, height] of [[1200, 750], [390, 844], [360, 844]]) {
            await target.setViewportSize({ width, height });
            await target.screenshot({ path: path.join(directory, `generation-${width}.png`), fullPage: true });
        }
        await browser!.close();
        browser = undefined;
        page = undefined;
    });

    it('月の上限を超える投入は拒否する', async () => {
        await server.stop();
        config.budget.monthlyLimitJpy = 1;
        await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify(config));
        await startServer('server-budget');
        const quote = await client.action(route, { intent: 'estimateGeneration', composition: compositions[2] });
        const refused = await client.rejectedAction(route, { intent: 'generate', composition: compositions[2], approvedEstimateJpy: quote.cost.estimatedJpy });
        expect(JSON.stringify(refused)).toMatch(/上限/);
    });
});
