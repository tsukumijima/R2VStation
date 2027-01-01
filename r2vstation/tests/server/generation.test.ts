import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { identify } from '~/.server/fs';

import { gotoApp, launchBrowser, openIsolatedPage } from '../helpers/browser';
import { createTestAudio, createTestVideo, probeDuration } from '../helpers/media';
import { RouteClient } from '../helpers/route-client';
import { TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';
import { waitFor } from '../helpers/wait';
import { startModelArkMock, type ModelArkMock, type ModelArkRequest } from '../mocks/modelark';

import type { ApprovalsLoaderData, SessionLoaderData } from '~/.server/route-handlers';
import type { Composition, Reference, Take } from '~/.server/schema';


const directory = await createTempDirectory('generation');
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const configPath = path.join(dataDirectory, 'config.json');
const tunnelPath = path.join(directory, 'reference-tunnel.txt');
const eventAbort = new AbortController();
let modelark: ModelArkMock;
let server: TestServer;
let client: RouteClient;
let events = 0;

/** モックへだけ接続する開発サーバーを起動する。
 * @param name ログの名前
 */
async function startServer(name: string): Promise<void> {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    expect(config.modelark.baseUrl).toBe(`${modelark.url}/api/v3`);
    server = await TestServer.start({ name, dataDirectory, logDirectory: directory, env: { R2V_TEST_TUNNEL_FILE: tunnelPath } });
    client = new RouteClient(server.base);
    await waitFor('root loader', async () => (await client.loader('/')).projects, { diagnostics: () => server.tail() });
}

/** 正本のテイクを待ち、失敗した場合はその場で理由を報告する。
 * @param sessionPath セッションのパス
 * @param takeID テイク ID
 * @param status 期待する状態
 * @returns 正本のテイク
 */
async function waitTake(sessionPath: string, takeID: string, status: Take['status']): Promise<Take> {
    return waitFor(`take ${status}`, async () => {
        const take: Take | undefined = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item: Take) => item.id === takeID);
        if (take?.status === 'failed' && status !== 'failed') throw new Error(JSON.stringify(take.job));
        return take?.status === status && (status !== 'completed' || take.tile !== undefined) && take;
    }, { timeout: 90000, interval: 200, diagnostics: () => server.tail() });
}

/** 完了したテイクの動画とタイルを、ファイルの実体から確認する。
 * @param sessionPath セッションのパス
 * @param take 完了したテイク
 */
async function inspectOutput(sessionPath: string, take: Take): Promise<void> {
    expect(await probeDuration(path.join(sessionPath, take.file!.name))).toBeGreaterThan(0);
    const tile = await sharp(path.join(sessionPath, take.tile!.name)).metadata();
    expect(tile.width! > 0 && tile.height! > 0).toBe(true);
}

/** モックが受け付けた生成の要求を、受付 ID から探す。
 * @param taskID 受付 ID
 * @returns 受け付けた要求
 */
function createdRequest(taskID: string | undefined): ModelArkRequest {
    const event = modelark.events.find((item) => item.type === 'created' && item.taskID === taskID);
    if (event?.type !== 'created') throw new Error(`No ModelArk submission for ${taskID}`);
    return event.request;
}

beforeAll(async () => {
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await mkdir(projectsRoot);
    // 参照動画の URL は偽の quick tunnel のホスト名なので、サーバーが書き出した配信口のローカル URL へ読み替えて取得する
    modelark = await startModelArkMock(directory, {
        taskDelay: 6000,
        resolveReferenceUrl: async (value) => {
            const url = new URL(value);
            return url.hostname === 'r2v-mock.trycloudflare.com' ? (await readFile(tunnelPath, 'utf8')) + url.pathname : value;
        },
    });
    const today = dayjs().format('YYYY-MM-DD');
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    await writeFile(configPath, JSON.stringify({ projectsRoot, worker: { url: 'http://127.0.0.1:9' }, modelark: { apiKey: 'mock-only', baseUrl: `${modelark.url}/api/v3` }, budget: { monthlyLimitJpy: 5000, defaultUsdJpy: 150 } }));
    await startServer('server');
});

afterAll(async () => {
    eventAbort.abort();
    await TestServer.stopAll();
    await modelark?.close();
});

describe('ModelArk のモックへの承認から取り込みまで', () => {
    let eventJob: Promise<void>;
    let project: { id: string; path: string };
    let session: { id: string; path: string; draft: Composition };
    let sessionPath: string;
    let route: string;
    let composition: Composition;
    let reservation: Take & { sentPrompt: string; version: number };
    let resumeEstimate: number;

    it('承認した生成を投入し、参照画像は元のファイルのまま送る', async () => {
        // /api/events を購読し、正本の変化が画面まで届く経路も確認する
        const eventResponse = await fetch(server.base + '/api/events', { signal: eventAbort.signal });
        const eventReader = eventResponse.body!.getReader();
        eventJob = (async () => {
            try {
                while (true) {
                    const result = await eventReader.read();
                    if (result.done) break;
                    events += (Buffer.from(result.value).toString().match(/event: changed/g) ?? []).length;
                }
            } catch (error) {
                if (!eventAbort.signal.aborted) throw error;
            }
        })();
        project = await client.action('/', { intent: 'createProject', name: 'Sample Project' });
        const projectRoute = `/projects/${project.id}`;
        session = await client.action(projectRoute, { intent: 'createSession', name: 'Generation' });
        sessionPath = path.join(projectsRoot, session.path);
        route = `${projectRoute}/sessions/${session.id}`;
        const imagePath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.png');
        await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#356ca1' } }).png().toFile(imagePath);
        const audioPath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.wav');
        await createTestAudio(audioPath, 2);
        const image: Reference = { refId: randomUUID(), path: path.relative(projectsRoot, imagePath).split(path.sep).join('/'), kind: 'image', identity: await identify(imagePath) };
        const audio: Reference = { refId: randomUUID(), path: path.relative(projectsRoot, audioPath).split(path.sep).join('/'), kind: 'audio', identity: await identify(audioPath) };
        const originalImage = await readFile(imagePath);
        composition = {
            engine: { ...session.draft.engine, draft: false }, references: [image, audio],
            prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Sample subject ' }, { type: 'ref', refId: image.refId }, { type: 'text', text: ' with ' }, { type: 'ref', refId: audio.refId }]] }] },
        } as Composition;
        await client.action(route, { intent: 'saveDraft', draft: composition });
        const quote = await client.action(route, { intent: 'estimateGeneration' });
        // 承認した見積もりがない投入は拒否する
        await client.rejectedAction(route, { intent: 'generate' });
        const generated = await client.action(route, { intent: 'generate', approvedEstimateJpy: quote.cost.estimatedJpy });
        const completed = await waitTake(sessionPath, generated.id, 'completed');
        const record = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8'));
        expect(record.versions).toHaveLength(1);
        expect(completed.approval).toBeTruthy();
        expect(completed.sentPrompt).toBe('Sample subject @Image1 with @Audio1');
        expect(completed.cost?.actualJpy).toBeGreaterThan(0);
        expect(await readFile(imagePath)).toEqual(originalImage);
        const request = createdRequest(completed.job?.engineJobId);
        expect(request.content.find((item) => item.image_url)?.image_url?.url).toBe(`data:image/png;base64,${originalImage.toString('base64')}`);
        expect(request.content.some((item) => item.audio_url?.url.startsWith('data:audio/wav;base64,'))).toBe(true);
        await inspectOutput(sessionPath, completed);
    });

    it('参照動画は参照の配信口と quick tunnel で渡し、終わったら tunnel のプロセスを残さない', async () => {
        const videoPath = path.join(projectsRoot, project.path, '02_Reference/Motion/reference.mp4');
        await createTestVideo(videoPath, { size: '960x540' });
        const video: Reference = { refId: randomUUID(), path: path.relative(projectsRoot, videoPath).split(path.sep).join('/'), kind: 'video', identity: await identify(videoPath) };
        const videoComposition = { ...composition, references: [...composition.references, video] };
        const quote = await client.action(route, { intent: 'estimateGeneration', composition: videoComposition });
        const take = await client.action(route, { intent: 'generate', composition: videoComposition, approvedEstimateJpy: quote.cost.estimatedJpy });
        const completed = await waitTake(sessionPath, take.id, 'completed');
        const fetched = modelark.events.find((item) => item.type === 'reference-fetched' && item.taskID === completed.job?.engineJobId);
        expect(fetched?.type === 'reference-fetched' && fetched.url).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/[a-f0-9]{64}\/0$/);
        expect(fetched?.type === 'reference-fetched' && fetched.bytes).toBe((await stat(videoPath)).size);
        const tunnelPIDs = [...server.output.matchAll(/Reference tunnel started: (\d+)/g)].map((match) => Number(match[1]));
        expect(tunnelPIDs).toHaveLength(1);
        for (const pid of tunnelPIDs) expect(() => process.kill(pid, 0)).toThrow();
    });

    it('予約は承認されるまで投入せず、承認時のプロンプトは予約したときのものを使う', async () => {
        reservation = await client.action(route, { intent: 'reserveGeneration', composition });
        const cancelled = await client.action(route, { intent: 'reserveGeneration', composition });
        const approvals = await client.loader<ApprovalsLoaderData>('/approvals');
        expect(approvals.reserved).toHaveLength(2);
        expect(reservation.status).toBe('reserved');
        expect(reservation.approval).toBeUndefined();
        await client.action('/approvals', { intent: 'cancelGeneration', projectID: project.id, sessionID: session.id, takeID: cancelled.id });
        await client.action('/approvals', { intent: 'approveReservation', projectID: project.id, sessionID: session.id, takeID: reservation.id, approvedEstimateJpy: reservation.cost!.estimatedJpy });
        const completed = await waitTake(sessionPath, reservation.id, 'completed');
        expect(completed.sentPrompt).toBe(reservation.sentPrompt);
        expect(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.find((item: Take) => item.id === cancelled.id).status).toBe('deleted');
    });

    it('Draft の本生成で 1080p と 4K の料金を比較し、選んだ解像度と下書き ID を送る', async () => {
        const draftComposition = { ...composition, engine: { ...composition.engine, draft: true } };
        const draftQuote = await client.action(route, { intent: 'estimateGeneration', composition: draftComposition });
        const draft = await client.action(route, { intent: 'generate', composition: draftComposition, approvedEstimateJpy: draftQuote.cost.estimatedJpy });
        const draftCompleted = await waitTake(sessionPath, draft.id, 'completed');
        const finalQuote = await client.action(route, { intent: 'estimateGeneration', draftTakeID: draft.id });
        const [fullHD, ultraHD] = await client.action(route, { intent: 'estimateFinalizations', draftTakeID: draft.id });
        expect(fullHD.resolution).toBe('1080p');
        expect(fullHD.estimateUsd).toBe(finalQuote.cost.usd);
        expect(ultraHD.resolution).toBe('4K');
        expect(ultraHD.estimateUsd).toBeGreaterThan(fullHD.estimateUsd);
        // 1080p の確認中に 4K に切り替えた場合は、新しい料金で改めて確認する
        const browser = await launchBrowser();
        try {
            const page = await openIsolatedPage(browser);
            await gotoApp(page, server.base + route + '/takes/' + draft.id);
            const finalize = page.getByRole('button', { name: 'このテイクを本生成' });
            await finalize.scrollIntoViewIfNeeded();
            await finalize.click({ timeout: 10000 });
            await page.getByRole('button', { name: '本生成の解像度: 1080p' }).click();
            await page.getByRole('menuitemradio', { name: /4K/ }).click({ timeout: 3000 });
            await page.getByRole('button', { name: '本生成の解像度: 4K' }).waitFor({ timeout: 1000 });
            expect(await finalize.isVisible()).toBe(true);
        } finally {
            await browser.close();
        }
        await client.rejectedAction(route, { intent: 'generate', draftTakeID: draft.id, finalResolution: '4K', approvedEstimateJpy: fullHD.estimateJpy });
        const finalTake = await client.action(route, { intent: 'generate', draftTakeID: draft.id, approvedEstimateJpy: finalQuote.cost.estimatedJpy });
        const finalCompleted = await waitTake(sessionPath, finalTake.id, 'completed');
        expect(finalCompleted.draftOf).toBe(draft.id);
        expect(finalCompleted.engine?.resolution).toBe('1080p');
        const finalRequest = createdRequest(finalCompleted.job?.engineJobId);
        expect(Object.keys(finalRequest).sort()).toEqual(['content', 'model', 'resolution']);
        expect(finalRequest.content[0].draft_task?.id).toBe(draftCompleted.job?.engineJobId);
        expect(finalRequest.resolution).toBe('1080p');
        await inspectOutput(sessionPath, finalCompleted);
        // 予約を承認する際にも、選択した 4K のまま再見積もりする
        const reserved = await client.action(route, { intent: 'reserveGeneration', draftTakeID: draft.id, finalResolution: '4K' });
        await client.action('/approvals', { intent: 'approveReservation', projectID: project.id, sessionID: session.id, takeID: reserved.id, approvedEstimateJpy: ultraHD.estimateJpy });
        const completed = await waitTake(sessionPath, reserved.id, 'completed');
        expect(completed.engine?.resolution).toBe('4K');
        expect(createdRequest(completed.job?.engineJobId)).toMatchObject({ resolution: '4k', content: [{ draft_task: { id: draftCompleted.job?.engineJobId } }] });
    });

    it('開発サーバーで loader を何度読み直しても、投入処理は1つだけ動く', async () => {
        const startCount = (server.output.match(/Generation runner started: 1/g) ?? []).length;
        for (let index = 0; index < 3; index++) {
            await delay(500);
            await client.loader(route);
        }
        expect((server.output.match(/Generation runner started: 1/g) ?? []).length).toBe(startCount);
        expect(startCount).toBe(1);
    });

    it('生成中にサーバーを再起動しても、同じタスクの完了確認を再開して二重に投入しない', async () => {
        resumeEstimate = (await client.action(route, { intent: 'estimateGeneration', composition })).cost.estimatedJpy;
        const take = await client.action(route, { intent: 'generate', composition, approvedEstimateJpy: resumeEstimate });
        const generating = await waitTake(sessionPath, take.id, 'generating');
        eventAbort.abort();
        await eventJob;
        await server.stop();
        await startServer('server-restarted');
        const resumed = await waitTake(sessionPath, take.id, 'completed');
        expect(resumed.job?.engineJobId).toBe(generating.job?.engineJobId);
        expect(modelark.events.filter((item) => item.type === 'created' && item.taskID === resumed.job?.engineJobId)).toHaveLength(1);
        await inspectOutput(sessionPath, resumed);
    });

    it('旧 Kling の投入先を選択肢から外し、明示した生成も別の提供元へ振り替えない', async () => {
        const before = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length;
        const abilities = (await client.loader<SessionLoaderData>(route)).generation.capabilities;
        expect(abilities.some((item) => item.engineId === 'kling')).toBe(false);
        const legacy = { ...composition, engine: { ...composition.engine, engineId: 'kling', model: 'kling-4.5-preview' } };
        await expect(client.action(route, { intent: 'generate', composition: legacy, approvedEstimateJpy: 100 })).rejects.toThrow(/モデル/);
        expect(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes).toHaveLength(before);
    });

    it('提供元が失敗を返したら理由を記録し、実績額を付けない', async () => {
        const failedComposition = { ...composition, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: '[mock-fail]' }]] }] } } as Composition;
        const quote = await client.action(route, { intent: 'estimateGeneration', composition: failedComposition });
        const failed = await client.action(route, { intent: 'generate', composition: failedComposition, approvedEstimateJpy: quote.cost.estimatedJpy });
        const result = await waitTake(sessionPath, failed.id, 'failed');
        expect(result.job?.error?.step).toBe('engine');
        expect(result.job?.error?.message).toMatch(/Mock generation failure/);
        expect(result.cost?.actualJpy).toBeUndefined();
    });

    // 実績は別の作品も含めて集計されることを、独立した生成の結果で確認する
    it('月の実績額は別の作品の生成も含めて集計する', async () => {
        const anotherProject = await client.action('/', { intent: 'createProject', name: 'Another Sample Project' });
        const anotherSession = await client.action(`/projects/${anotherProject.id}`, { intent: 'createSession', name: 'Generation' });
        const anotherRoute = `/projects/${anotherProject.id}/sessions/${anotherSession.id}`;
        const quote = await client.action(anotherRoute, { intent: 'estimateGeneration' });
        const take = await client.action(anotherRoute, { intent: 'generate', approvedEstimateJpy: quote.cost.estimatedJpy });
        const completed = await waitTake(path.join(projectsRoot, anotherSession.path), take.id, 'completed');
        const firstProjectActual = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.reduce((total: number, item: Take) => total + (item.cost?.actualJpy ?? 0), 0);
        const usage = (await client.loader<ApprovalsLoaderData>('/approvals')).monthlyUsage;
        expect(Math.abs(usage.actualJpy - firstProjectActual - completed.cost!.actualJpy!)).toBeLessThan(1e-7);
    });

    it('月の上限を超える投入は、テイクを増やさずに拒否する', async () => {
        await server.stop();
        const config = JSON.parse(await readFile(configPath, 'utf8'));
        config.budget.monthlyLimitJpy = 1;
        await writeFile(configPath, JSON.stringify(config));
        await startServer('server-budget');
        const before = JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes.length;
        const refused = await client.rejectedAction(route, { intent: 'generate', composition, approvedEstimateJpy: resumeEstimate });
        expect(JSON.stringify(refused)).toMatch(/上限/);
        expect(JSON.parse(await readFile(path.join(sessionPath, 'Session.json'), 'utf8')).takes).toHaveLength(before);
        expect((await client.loader<ApprovalsLoaderData>('/approvals')).monthlyUsage.actualJpy).toBeGreaterThan(1);
        expect(events).toBeGreaterThan(0);
    });
});
