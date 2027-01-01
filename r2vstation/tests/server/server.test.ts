import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, truncate, writeFile } from 'node:fs/promises';
import { get, type ClientRequest, type IncomingMessage } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import dayjs from 'dayjs';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { gotoApp, launchBrowser, openIsolatedPage } from '../helpers/browser';
import { createTestAudio, ffmpeg, solidPng } from '../helpers/media';
import { RouteClient } from '../helpers/route-client';
import { TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';
import { waitFor } from '../helpers/wait';
import { startWorkerMock, type WorkerMock } from '../mocks/worker';

import type { MaterialsLoaderData, ProjectLoaderData, ProjectsLoaderData, RootLoaderData, SessionLoaderData, ApprovalsLoaderData } from '~/.server/route-handlers';


const directory = await createTempDirectory('server');
const projectsRoot = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
const eventsAbort = new AbortController();
let worker: WorkerMock;
let server: TestServer;
let client: RouteClient;

type MaterialJob = MaterialsLoaderData['jobs'][number];

/** 検証用の開発サーバーを起動し、loader が応答するまで待つ。
 * @param name ログの名前
 */
async function startServer(name: string): Promise<void> {
    server = await TestServer.start({ name, dataDirectory, logDirectory: directory });
    client = new RouteClient(server.base);
    await waitFor('root loader', async () => (await client.loader<ProjectsLoaderData>('/')).projects, { diagnostics: () => server.tail() });
}

/** 変更通知 (SSE) を購読し、受け取った changed の件数を数える。
 * @returns 件数を読む処理と、購読の終了を待つ Promise
 */
async function countChangeEvents() {
    const response = await fetch(server.base + '/api/events', { signal: eventsAbort.signal });
    const reader = response.body!.getReader();
    let count = 0;
    const finished = (async () => {
        try {
            while (true) {
                const part = await reader.read();
                if (part.done) break;
                count += (new TextDecoder().decode(part.value).match(/event: changed/g) ?? []).length;
            }
        } catch {
            // 購読の取り消しと、サーバーの再起動による切断で終わる
        }
    })();
    return { get count() { return count; }, finished };
}

beforeAll(async () => {
    worker = await startWorkerMock(directory);
    await mkdir(path.join(dataDirectory, 'cache'), { recursive: true });
    await mkdir(projectsRoot);
    const today = dayjs().format('YYYY-MM-DD');
    // ModelArk の接続先は待ち受けのないループバックにして、生成を投入しないこのテストでは使わない
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ projectsRoot, worker: { url: worker.url }, modelark: { apiKey: 'mock-only', baseUrl: 'http://127.0.0.1:9/api/v3' } }));
    await writeFile(path.join(dataDirectory, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
    await startServer('server');
});

afterAll(async () => {
    eventsAbort.abort();
    await TestServer.stopAll();
    await worker?.close();
});

describe('開発サーバーの loader・action と素材ツール', () => {
    let storageEvents: Awaited<ReturnType<typeof countChangeEvents>>;
    let project: { id: string; path: string };
    let projectRoute: string;
    let session: { id: string; path: string };
    let route: string;
    let takeID: string;
    let input: { path: string; identity: unknown };
    let png: Buffer;
    const sessionJSON = () => readFile(path.join(projectsRoot, session.path, 'Session.json'), 'utf8').then(JSON.parse);

    it('手で置いた動画を監視が取り込み、JPEG のタイルを作る', async () => {
        storageEvents = await countChangeEvents();
        project = await client.action('/', { intent: 'createProject', name: 'Sample Project' });
        projectRoute = `/projects/${project.id}`;
        session = await client.action(projectRoute, { intent: 'createSession', name: 'Session A' });
        route = `${projectRoute}/sessions/${session.id}`;
        // 再読み込みでは、セッション詳細の HTML を再検証してから画面用ファイルを読む
        const document = await fetch(server.base + route, { headers: { Accept: 'text/html' } });
        expect(document.status).toBe(200);
        expect(document.headers.get('Cache-Control')).toBe('no-cache');
        await document.arrayBuffer();
        await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', path.join(projectsRoot, session.path, 'source.mp4'));
        await waitFor('manual tile', async () => (await sessionJSON()).takes[0]?.tile, { diagnostics: () => server.tail() });
        const take = (await sessionJSON()).takes[0];
        takeID = take.id;
        expect(take.origin).toBe('manual');
        expect('engine' in take).toBe(false);
        expect((await sharp(path.join(projectsRoot, session.path, take.tile.name)).metadata()).format).toBe('jpeg');
    });

    it('監視と動画の配信の最中も改名でき、別のアプリが開いている間は次の一手を案内する', async () => {
        session = await client.action(route, { intent: 'renameSession', name: 'Watching' });
        expect((await stat(path.join(projectsRoot, session.path))).isDirectory()).toBe(true);
        const streamPath = path.join(projectsRoot, session.path, 'playing.mp4');
        await writeFile(streamPath, await readFile(path.join(projectsRoot, session.path, 'source.mp4')));
        await truncate(streamPath, 64 * 1024 * 1024);
        // 64MiB の動画の配信を途中で止めたまま改名する
        const connection = await new Promise<{ request: ClientRequest; response: IncomingMessage }>((resolve, reject) => {
            const request = get(server.base + '/api/files/' + session.path + '/playing.mp4', (response) => {
                response.pause();
                resolve({ request, response });
            });
            request.once('error', reject);
        });
        await delay(200);
        session = await client.action(route, { intent: 'renameSession', name: 'Streaming' });
        connection.request.destroy();
        connection.response.destroy();
        expect((await stat(path.join(projectsRoot, session.path, 'playing.mp4'))).size).toBe(64 * 1024 * 1024);
        // 別アプリの読み取りロックは解除できないため、操作の案内を返すことを確認する
        const external = createReadStream(path.join(projectsRoot, session.path, 'source.mp4'), { highWaterMark: 64 });
        await new Promise<void>((resolve) => external.once('readable', () => resolve()));
        try {
            const locked = JSON.stringify(await client.rejectedAction(route, { intent: 'renameSession', name: 'Locked' }));
            expect(locked).toMatch(/別のアプリ|使用中/);
            expect(locked).toMatch(/閉じ/);
        } finally {
            const closed = new Promise<void>((resolve) => external.once('close', () => resolve()));
            external.destroy();
            await closed;
        }
    });

    it('評価・不採用・メモ・採用の取り消しを順に戻し、メモは残す', async () => {
        await client.action(route, { intent: 'rateTakes', takeIDs: [takeID], ratings: { video: 5, audio: 3 } });
        await client.action(route, { intent: 'setRejected', takeIDs: [takeID], isRejected: true });
        await client.action(route, { intent: 'saveTakeMemo', takeID, memo: 'Keep this note' });
        await client.action(route, { intent: 'saveTakeMemo', takeID, memo: 'Agent note', field: 'agentMemo' });
        await client.action(route, { intent: 'setRejected', takeIDs: [takeID], isRejected: false });
        await client.action(route, { intent: 'undoTakeOperation' });
        expect((await sessionJSON()).takes.find((entry: { id: string }) => entry.id === takeID).file.name.startsWith('Rejected/')).toBe(true);
        await client.action(route, { intent: 'undoTakeOperation' });
        await client.action(route, { intent: 'undoTakeOperation' });
        const take = (await sessionJSON()).takes.find((entry: { id: string }) => entry.id === takeID);
        expect(take.ratings.video).toBeNull();
        expect(take.ratings.audio).toBeNull();
        expect(take.memo).toBe('Keep this note');
        expect(take.agentMemo).toBe('Agent note');
        expect(take.file.name).toBe('source.mp4');
    });

    it('感想欄と評価を4種類の画面幅で表示し、本命カットの絞り込みはカットの★4と★3を区別する', async () => {
        await client.action(route, { intent: 'rateTakes', takeIDs: [takeID], ratings: { video: 5, audio: null } });
        // 本命カットの絞り込みはカットの評価で判定するので、カット解析が済むのを待つ
        const cutID = await waitFor('cuts of the manual take', async () => (await sessionJSON()).takes.find((entry: { id: string }) => entry.id === takeID).cuts?.[0]?.id as string | undefined, { diagnostics: () => server.tail() });
        const browser = await launchBrowser();
        try {
            for (const [width, height] of [[1680, 750], [1200, 750], [390, 844], [360, 780]]) {
                const page = await openIsolatedPage(browser, { width, height });
                try {
                    await gotoApp(page, `${server.base}${route}/takes/${takeID}`);
                    const card = page.locator(`[data-card-id="${takeID}"]`);
                    const videoRating = card.getByRole('group', { name: '映像の評価', exact: true });
                    await videoRating.waitFor();
                    expect(await videoRating.getByRole('button').count()).toBe(5);
                    expect(await card.getByRole('group', { name: '音声の評価', exact: true }).getByRole('button').count()).toBe(3);
                    const human = card.getByRole('textbox', { name: '人間の感想', exact: true });
                    const agent = card.getByRole('textbox', { name: 'エージェントの感想', exact: true });
                    expect(await human.inputValue()).toBe('Keep this note');
                    expect(await agent.inputValue()).toBe('Agent note');
                    // 感想欄は1行から内容に合わせて伸び、中ではスクロールしない (1行の感想は1行の高さで出す)
                    for (const field of [human, agent]) {
                        expect(await field.evaluate((element) => {
                            const style = getComputedStyle(element);
                            const verticalPadding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
                            return {
                                lines: Math.round((element.clientHeight - verticalPadding) / parseFloat(style.lineHeight)),
                                isScrollable: element.scrollHeight > element.clientHeight,
                            };
                        })).toEqual({ lines: 1, isScrollable: false });
                        const bounds = await field.boundingBox();
                        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
                    }
                    const screenshotDirectory = process.env.R2VSTATION_TEST_SCREENSHOTS;
                    if (screenshotDirectory) {
                        await page.screenshot({ path: path.join(screenshotDirectory, `take-${width}.png`) });
                    }
                    if (width === 1680) {
                        // 全体評価を★5に固定していても、本命 (★4) のカットがなければ本命カットの絞り込みには出さない
                        await page.getByRole('button', { name: /^評価で絞り込む/ }).click();
                        await page.getByRole('menuitem', { name: /^本命カット/ }).click();
                        await human.waitFor({ state: 'hidden' });
                        await client.action(route, { intent: 'rateCuts', targets: [{ takeId: takeID, cutId: cutID }], rating: 4 });
                        await human.waitFor();
                        // カットを★3 (構成点はクリア) にすると、本命カットではなくなる
                        await card.getByRole('button', { name: 'C1: 構成点はクリア', exact: true }).first().click();
                        await human.waitFor({ state: 'hidden' });
                        await page.getByRole('button', { name: '評価の絞り込みを解除', exact: true }).click();
                        await client.action(route, { intent: 'rateCuts', targets: [{ takeId: takeID, cutId: cutID }], rating: null });
                    }
                } finally {
                    await page.close();
                }
            }
        } finally {
            await browser.close();
            await client.action(route, { intent: 'rateTakes', takeIDs: [takeID], ratings: { video: null } });
        }
    });

    it('承認待ちの一覧と各画面のナビゲーションに、作品名・セッション名と全作品の予約を出す', async () => {
        const otherProject = await client.action('/', { intent: 'createProject', name: 'Another Project' });
        const otherSession = await client.action(`/projects/${otherProject.id}`, { intent: 'createSession', name: 'Session B' });
        await client.action(route, { intent: 'reserveGeneration' });
        await client.action(`/projects/${otherProject.id}/sessions/${otherSession.id}`, { intent: 'reserveGeneration' });
        const approvals = await client.loader<ApprovalsLoaderData>('/approvals');
        expect(approvals.reserved).toHaveLength(2);
        const own = approvals.reserved.find((entry) => entry.projectID === project.id)!;
        expect([own.sessionName, own.projectName]).toEqual(['Streaming', 'Sample Project']);
        for (const target of [projectRoute, route]) {
            const rootData = await client.rootLoader<RootLoaderData>(target);
            expect(rootData.projects).toHaveLength(2);
            expect(rootData.pendingApprovalCount).toBe(2);
        }
    });

    it('セッションで選んだ参照の動画と音声だけ長さを読み、指紋のキャッシュを使い回し、差し替えた動画は読み直す', async () => {
        const refPath = path.join(projectsRoot, project.path, '02_Reference/Other/reference.mp4');
        await ffmpeg('-f', 'lavfi', '-i', 'color=s=320x180:d=3', '-c:v', 'libx264', '-threads', '1', refPath);
        await createTestAudio(path.join(projectsRoot, project.path, '02_Reference/Other/reference.wav'), 2);
        // 作品の素材の検索は、素材が多いと重いため尺を読まない (ピッカー用のオンデマンド API から取得する)
        const catalogRes = await fetch(`${server.base}/api/references?projectId=${encodeURIComponent(project.id)}`);
        expect(catalogRes.status).toBe(200);
        const catalog = ((await catalogRes.json()) as { references: SessionLoaderData['references'] }).references;
        const videoPath = catalog.find((entry) => entry.name === 'reference.mp4')!.path;
        const audioPath = catalog.find((entry) => entry.name === 'reference.wav')!.path;
        expect(catalog.find((entry) => entry.path === videoPath)?.duration).toBeUndefined();
        // セッションで選んだ参照は、尺の上限の警告に使うので尺を返す
        await client.action(route, { intent: 'appendReferences', paths: [videoPath, audioPath] });
        const references = (await client.loader<SessionLoaderData>(route)).references;
        const videoReference = references.find((entry) => entry.path === videoPath)!;
        expect(videoReference.duration).toBe(3);
        expect(references.find((entry) => entry.path === audioPath)?.duration).toBe(2);
        const durationCache = path.join(dataDirectory, 'cache/durations', videoReference.identity.fingerprint + '-media.json');
        const cacheTime = (await stat(durationCache)).mtimeMs;
        await client.loader(route);
        expect((await stat(durationCache)).mtimeMs).toBe(cacheTime);
        await ffmpeg('-f', 'lavfi', '-i', 'color=s=320x180:d=4', '-c:v', 'libx264', '-threads', '1', refPath);
        expect((await client.loader<SessionLoaderData>(route)).references.find((entry) => entry.path === videoPath)?.duration).toBe(4);
    });

    it('列幅は列ごとに合わせて保存し、アップロード先と前回の作品はサーバーの再起動後も残す', async () => {
        await client.action(projectRoute, { intent: 'saveUIState', state: { columnWidths: { takes: 321 } } });
        await client.action(projectRoute, { intent: 'saveUIState', state: { columnWidths: { references: 245 } } });
        png = await solidPng(64, 64, '#808080');
        const form = new FormData();
        form.set('intent', 'uploadReference');
        form.set('kind', 'Look');
        form.set('file', new File([png], 'input.png'));
        input = await client.formAction(projectRoute, form);
        let ui = (await client.loader<ProjectLoaderData>(projectRoute)).uiState;
        expect(ui.columnWidths).toEqual({ takes: 321, references: 245 });
        expect(ui.lastUploadDestination).toEqual({ projectID: project.id, kind: 'Look' });
        expect(ui.lastProjectID).toBe(project.id);
        await server.stop();
        await startServer('server-restarted');
        ui = (await client.loader<ProjectsLoaderData>('/')).uiState;
        expect(ui.columnWidths).toEqual({ takes: 321, references: 245 });
        expect(ui.lastProjectID).toBe(project.id);
    });

    describe('カット単位のレビュー', () => {
        let cutRoute: string;
        let cutSession: { id: string; path: string };
        const cutSessionJSON = () => readFile(path.join(projectsRoot, cutSession.path, 'Session.json'), 'utf8').then(JSON.parse);
        type CutTake = { id: string; file: { name: string }; ratings: { video: number | null }; cuts?: { id: string; rating: number | null; memo: string }[] };

        /** 内容の異なるテストパターンを1秒ずつ連結し、3カットの動画を作る。
         * @param filePath 出力先
         */
        async function createThreeCutVideo(filePath: string): Promise<void> {
            const patterns = ['testsrc2', 'mandelbrot', 'testsrc'];
            const inputs = patterns.flatMap((pattern) => ['-f', 'lavfi', '-i', `${pattern}=s=320x180:r=24,trim=end_frame=24`]);
            const filter = patterns.map((_, index) => `[${index}:v]setsar=1,format=yuv420p,setpts=PTS-STARTPTS[s${index}]`).join(';') + ';[s0][s1][s2]concat=n=3:v=1:a=0[v]';
            await ffmpeg(...inputs, '-filter_complex', filter, '-map', '[v]', '-c:v', 'libx264', '-threads', '1', filePath);
        }

        /** カット解析が済んだテイクを、ファイル名で読む。
         * @param name テイクのファイル名
         * @returns カットを持つテイク
         */
        async function analyzedTake(name: string): Promise<CutTake & { cuts: NonNullable<CutTake['cuts']> }> {
            return waitFor(`cuts of ${name}`, async () => {
                const take = ((await cutSessionJSON()).takes as CutTake[]).find((entry) => entry.file.name === name);
                return take?.cuts !== undefined && take.cuts.length === 3 ? take as CutTake & { cuts: NonNullable<CutTake['cuts']> } : undefined;
            }, { diagnostics: () => server.tail() });
        }

        it('カットの評価・メモ・検品要件・書き出しを画面と同じ action で保存し、通知の操作 ID でその操作だけを戻す', async () => {
            cutSession = await client.action(projectRoute, { intent: 'createSession', name: 'Cut Review' });
            cutRoute = `${projectRoute}/sessions/${cutSession.id}`;
            await createThreeCutVideo(path.join(projectsRoot, cutSession.path, 'three-cuts.mp4'));
            const take = await analyzedTake('three-cuts.mp4');
            const [first, second, third] = take.cuts;

            // 2回目の評価を残したまま、1回目の評価だけを通知の操作 ID で戻す
            const rated = await client.action<{ operationId: string }>(cutRoute, { intent: 'rateCuts', targets: [{ takeId: take.id, cutId: first.id }], rating: 4 });
            expect((await analyzedTake('three-cuts.mp4')).ratings.video).toBe(4);
            await client.action(cutRoute, { intent: 'rateCuts', targets: [{ takeId: take.id, cutId: second.id }], rating: 2 });
            await client.action(cutRoute, { intent: 'undoTakeOperation', operationId: rated.operationId });
            const undone = await analyzedTake('three-cuts.mp4');
            expect(undone.cuts.map((cut) => cut.rating)).toEqual([null, 2, null]);
            expect(undone.ratings.video).toBe(2);

            await client.action(cutRoute, { intent: 'saveCutMemo', target: { takeId: take.id, cutId: third.id }, memo: 'Hand drifts at the end' });
            expect((await analyzedTake('three-cuts.mp4')).cuts[2].memo).toBe('Hand drifts at the end');

            // カット別の参照が1件あっても、画面と同じパスの配列で保存できる
            await client.action(cutRoute, {
                intent: 'saveSessionQcCriteria',
                criteria: { mustHavePositive: ['Character A faces the camera'], mustAvoidNegative: [], niceToHavePositive: [], niceToHaveNegative: [], cutExpectations: [{ cutNumber: 1, summary: 'Wide shot', references: [input.path] }] },
            });
            const criteria = (await cutSessionJSON()).qcCriteria;
            expect(criteria.versions.at(-1).cutExpectations[0].references.map((reference: { path: string }) => reference.path)).toEqual([input.path]);

            // 同じカットを2回書き出すと、2回目は書き出し済みのファイルを返す
            const exported = await client.action<{ exports: { takeId: string; cutId: string; path: string; method: string; isExisting: boolean }[] }>(cutRoute, { intent: 'exportCuts', targets: [{ takeId: take.id, cutId: second.id }] });
            expect(exported.exports).toHaveLength(1);
            expect(exported.exports[0]).toMatchObject({ takeId: take.id, cutId: second.id, isExisting: false });
            expect(['lossless_copy', 'smart_cut', 'reencode_crf10']).toContain(exported.exports[0].method);
            expect((await stat(path.join(projectsRoot, exported.exports[0].path))).size).toBeGreaterThan(0);
            const again = await client.action<typeof exported>(cutRoute, { intent: 'exportCuts', targets: [{ takeId: take.id, cutId: second.id }] });
            expect(again.exports[0]).toMatchObject({ path: exported.exports[0].path, isExisting: true });
        });

        it('カット一覧では選択から外したカットや見えないテイクを数字キーで評価せず、メニューと行の書き出しは選んだカットのテイクとその行だけにかける', async () => {
            await writeFile(path.join(projectsRoot, cutSession.path, 'three-cuts-copy.mp4'), await readFile(path.join(projectsRoot, cutSession.path, 'three-cuts.mp4')));
            const take = await analyzedTake('three-cuts.mp4');
            const copy = await analyzedTake('three-cuts-copy.mp4');
            const sessionData = await client.loader<SessionLoaderData>(cutRoute);
            const numberOf = (id: string) => String(sessionData.session.takes.find((entry) => entry.id === id)!.number).padStart(2, '0');
            const browser = await launchBrowser();
            const page = await openIsolatedPage(browser);
            const sentIntents: string[] = [];
            page.on('request', (request) => {
                if (request.method() === 'POST') sentIntents.push(String((JSON.parse(request.postData() ?? '{}') as { intent?: string }).intent));
            });
            try {
                await gotoApp(page, `${server.base}${cutRoute}`);
                // グリッドで両方のテイクを選んでから、カット一覧へ切り替える
                await page.getByRole('button', { name: /^グリッド/ }).click();
                await page.locator(`[data-grid-take-id="${take.id}"]`).click();
                await page.locator(`[data-grid-take-id="${copy.id}"]`).click({ modifiers: ['Control'] });
                await page.getByRole('button', { name: /^カット一覧/ }).click();
                const row = (id: string, cutNumber: number) => page.getByRole('option', { name: new RegExp(`^Take${numberOf(id)} C${cutNumber} `) });
                await row(take.id, 1).waitFor();

                // 選んだ行を Ctrl+クリックで選択から外すと、リードの行のままでも数字キーは何も評価しない
                await row(take.id, 1).click();
                await row(take.id, 1).click({ modifiers: ['Control'] });
                sentIntents.length = 0;
                await page.keyboard.press('Digit4');
                await delay(500);
                expect(sentIntents).not.toContain('rateCuts');
                await page.keyboard.press('Digit0');
                await delay(300);
                expect(sentIntents).not.toContain('rateCuts');

                // 選んだ行だけを評価し、0 で外す
                await row(take.id, 3).click();
                await page.keyboard.press('Digit4');
                await waitFor('cut rated by key', async () => (await analyzedTake('three-cuts.mp4')).cuts[2].rating === 4 || undefined);
                await page.keyboard.press('Digit0');
                await waitFor('cut rating cleared by key', async () => (await analyzedTake('three-cuts.mp4')).cuts[2].rating === null || undefined);

                // カット一覧のメニューは、グリッドの選択ではなく選んだカットのテイクにだけかけ、項目にテイクの名前を出す
                await row(take.id, 2).click({ button: 'right' });
                const menu = page.getByRole('menu');
                await menu.getByRole('menuitem', { name: `Take${numberOf(take.id)} を不採用にする` }).click();
                await waitFor('take rejected from cut list', async () => {
                    const takes = (await cutSessionJSON()).takes as CutTake[];
                    return takes.find((entry) => entry.id === take.id)!.file.name.startsWith('Rejected/') || undefined;
                });
                expect(((await cutSessionJSON()).takes as CutTake[]).find((entry) => entry.id === copy.id)!.file.name.startsWith('Rejected/')).toBe(false);
                await client.action(cutRoute, { intent: 'undoTakeOperation' });

                // 2行を選んでいても、行の書き出しボタンはその行の1カットだけを書き出す
                await row(copy.id, 1).click();
                await row(copy.id, 3).click({ modifiers: ['Shift'] });
                sentIntents.length = 0;
                const exportResponse = page.waitForResponse((response) => response.request().method() === 'POST' && (response.request().postData() ?? '').includes('exportCuts'));
                await row(copy.id, 3).getByRole('button', { name: /を単体の MP4 として書き出す$/ }).click();
                const request = (await exportResponse).request();
                expect((JSON.parse(request.postData()!) as { targets: unknown[] }).targets).toEqual([{ takeId: copy.id, cutId: copy.cuts[2].id }]);
            } finally {
                await page.close();
                await browser.close();
            }
        });

        it('封印した Vコンテの URL を開くと、同じ作品のセッション一覧へ移る', async () => {
            const response = await fetch(`${server.base}${projectRoute}/vcon?cut=legacy`, { headers: { Accept: 'text/html' }, redirect: 'manual' });
            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(projectRoute);
        });
    });

    describe('素材ツール', () => {
        let materialEvents: Awaited<ReturnType<typeof countChangeEvents>>;
        const materialsRoute = () => projectRoute + '/materials';

        /** 実行からキャッシュへの結果の受け取りまで待つ。
         * @param source 入力の相対パス
         * @param options Worker の設定
         * @param initialCutoutPath 任意の初期マスク
         * @returns 完了ジョブ
         */
        async function runMaterial(source: string, options: Record<string, string | number | boolean>, initialCutoutPath?: string): Promise<MaterialJob> {
            const job = await client.action<{ id: string }>(materialsRoute(), { intent: 'executeMaterial', path: source, options, initialCutoutPath });
            const completed = await waitFor('material result', async () => {
                const entry = (await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.find((item) => item.id === job.id);
                if (entry?.worker.status === 'failed') throw new Error(entry.worker.error ?? 'Worker failed');
                return entry && entry.files.length > 0 && entry;
            });
            const fileResponse = await fetch(server.base + completed.files[0].url);
            expect(fileResponse.status).toBe(200);
            expect((await fileResponse.arrayBuffer()).byteLength).toBeGreaterThan(0);
            return completed;
        }

        it('画像の背景除去は保存するまで作品フォルダへ書かず、保存すると _rmbg・_rmbg-02 の順に名前を付けて元の身元を記録する', async () => {
            materialEvents = await countChangeEvents();
            const loaded = await client.loader<MaterialsLoaderData>(materialsRoute());
            expect(loaded.worker.isOnline).toBe(true);
            expect(loaded.materials.some((entry) => entry.path === input.path)).toBe(true);
            for (const suffix of ['', '-02']) {
                const job = await runMaterial(input.path, { tool: 'image-rmbg' });
                const folderPath = path.dirname(path.join(projectsRoot, input.path));
                expect((await readdir(folderPath)).includes(`input_rmbg${suffix}.png`)).toBe(false);
                const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: job.id });
                expect(saved.path).toBe(input.path.replace('.png', `_rmbg${suffix}.png`));
                const folder = JSON.parse(await readFile(path.join(folderPath, 'R2VStation.Folder.json'), 'utf8'));
                const record = folder.files.find((entry: { name: string }) => entry.name === path.basename(saved.path));
                expect(record.derivedFrom.identity).toEqual(input.identity);
                expect(record.derivedFrom.tool).toBe('rmbg-image');
                expect((await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.some((entry) => entry.id === job.id)).toBe(false);
            }
        });

        it('MCP から BEN3 の画像加工を実行して画面から保存し、RMBG 2.0 と区別して来歴を記録する', async () => {
            const mcp = new Client({ name: 'material-verification', version: '1' });
            await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.base)));
            try {
                const result = await mcp.callTool({
                    name: 'run_material_tool', arguments: { projectID: project.id, tool: 'image-ben3', path: input.path },
                });
                expect(result.isError, JSON.stringify(result)).toBeFalsy();
                const { jobID } = JSON.parse((result.content as { text: string }[])[0].text);
                const job = await waitFor('BEN3 PNG', async () => {
                    const entry = (await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.find(item => item.id === jobID);
                    return entry?.worker.status === 'succeeded' && entry.files.length > 0 && entry;
                });
                expect(job.files.map(file => file.name)).toEqual(['result.png']);
                expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'image-ben3' });
                const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID });
                expect(saved.path).toBe(input.path.replace('.png', '_ben3.png'));
                const folder = JSON.parse(await readFile(path.join(projectsRoot, path.dirname(saved.path), 'R2VStation.Folder.json'), 'utf8'));
                const record = folder.files.find((entry: { name: string }) => entry.name === path.basename(saved.path));
                expect(record.derivedFrom).toMatchObject({ identity: input.identity, tool: 'ben3-image', settings: { tool: 'image-ben3' } });
                const mismatched = await client.rejectedAction(materialsRoute(), {
                    intent: 'executeMaterial', path: input.path, options: { tool: 'video-ben3' },
                });
                expect(JSON.stringify(mismatched)).toContain('画像には画像のツールを');
            } finally {
                await mcp.close();
            }
        });

        it('アニメの主線保持は画像の結果を _anime として来歴付きで保存し、MatAnyone2 には主線の補正の指定を Worker まで渡す', async () => {
            const job = await runMaterial(input.path, { tool: 'image-anime-matte' });
            expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'image-anime-matte', should_decontaminate: true, is_white_background: false });
            const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: job.id });
            expect(saved.path).toBe(input.path.replace('.png', '_anime.png'));
            const folder = JSON.parse(await readFile(path.join(projectsRoot, path.dirname(saved.path), 'R2VStation.Folder.json'), 'utf8'));
            const record = folder.files.find((entry: { name: string }) => entry.name === path.basename(saved.path));
            expect(record.derivedFrom).toMatchObject({ identity: input.identity, tool: 'anime-matte-image', settings: { tool: 'image-anime-matte' } });
            const matte = await runMaterial(session.path + '/source.mp4', { tool: 'matanyone2', use_anime_line_refinement: true });
            expect(worker.jobs.at(-1)?.options).toMatchObject({ tool: 'matanyone2', use_anime_line_refinement: true });
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: matte.id });
        });

        it('色ムラ除去は既定の強さを Worker まで渡して画像の結果を _deburn として来歴付きで保存し、MCP からは強さと適用量を指定できる', async () => {
            const job = await runMaterial(input.path, { tool: 'image-color-deburn' });
            expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'image-color-deburn', preset: 'standard', strength: 1 });
            const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: job.id });
            expect(saved.path).toBe(input.path.replace('.png', '_deburn.png'));
            const folder = JSON.parse(await readFile(path.join(projectsRoot, path.dirname(saved.path), 'R2VStation.Folder.json'), 'utf8'));
            const record = folder.files.find((entry: { name: string }) => entry.name === path.basename(saved.path));
            expect(record.derivedFrom).toMatchObject({ identity: input.identity, tool: 'color-deburn-image', settings: { tool: 'image-color-deburn' } });

            const mcp = new Client({ name: 'material-verification', version: '1' });
            await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.base)));
            try {
                const result = await mcp.callTool({
                    name: 'run_material_tool',
                    arguments: { projectID: project.id, tool: 'image-color-deburn', path: input.path, options: { preset: 'gentle', strength: 0.5 } },
                });
                expect(result.isError, JSON.stringify(result)).toBeFalsy();
                const { jobID } = JSON.parse((result.content as { text: string }[])[0].text);
                expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'image-color-deburn', preset: 'gentle', strength: 0.5 });
                await waitFor('color deburn PNG', async () => {
                    const entry = (await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.find(item => item.id === jobID);
                    return entry?.worker.status === 'succeeded' && entry;
                });
                await client.action(materialsRoute(), { intent: 'discardMaterial', jobID });

                // 設定キーを書き間違えた指定は、既定値で処理せずに入力の誤りとして断り、Worker へジョブを送らない
                const jobCount = worker.jobs.length;
                const misspelled = await mcp.callTool({
                    name: 'run_material_tool',
                    arguments: { projectID: project.id, tool: 'image-color-deburn', path: input.path, options: { strenght: 0 } },
                });
                expect(misspelled.isError).toBe(true);
                expect(JSON.stringify(misspelled.content)).toContain('strenght');
                expect(worker.jobs.length).toBe(jobCount);
            } finally {
                await mcp.close();
            }
            const mismatched = await client.rejectedAction(materialsRoute(), {
                intent: 'executeMaterial', path: session.path + '/source.mp4', options: { tool: 'image-color-deburn' },
            });
            expect(JSON.stringify(mismatched)).toContain('画像には画像のツールを');
        });

        it('撮影馴染み補正は画像・動画とも _dehalo で保存でき、MCP からもプリセットと個別パラメータを指定できる', async () => {
            const imageJob = await runMaterial(input.path, { tool: 'image-anime-dehalo' });
            expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'image-anime-dehalo', preset: 'day', mask_mode: 'foreground' });
            const savedImage = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: imageJob.id });
            expect(savedImage.path).toBe(input.path.replace('.png', '_dehalo.png'));
            const folder = JSON.parse(await readFile(path.join(projectsRoot, path.dirname(savedImage.path), 'R2VStation.Folder.json'), 'utf8'));
            const record = folder.files.find((entry: { name: string }) => entry.name === path.basename(savedImage.path));
            expect(record.derivedFrom).toMatchObject({ identity: input.identity, tool: 'anime-dehalo-image', settings: { tool: 'image-anime-dehalo' } });

            const videoInput = session.path + '/source.mp4';
            const videoJob = await runMaterial(videoInput, { tool: 'video-anime-dehalo', preset: 'night', gamma: 0.95, should_keep_audio: true });
            expect(worker.jobs.at(-1)?.options).toEqual({ tool: 'video-anime-dehalo', preset: 'night', mask_mode: 'foreground', gamma: 0.95, should_keep_audio: true });
            const savedVideo = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: videoJob.id });
            expect(savedVideo.path.endsWith('_dehalo.mp4')).toBe(true);

            const mcp = new Client({ name: 'material-dehalo-verification', version: '1' });
            await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.base)));
            try {
                const result = await mcp.callTool({
                    name: 'run_material_tool',
                    arguments: {
                        projectID: project.id, tool: 'video-anime-dehalo', path: videoInput,
                        options: { preset: 'reference', mask_mode: 'foreground', dehalo_strength: 0.85, gamma: 0.9, saturation: 1.12, line_warmth: 0.15 },
                    },
                });
                expect(result.isError, JSON.stringify(result)).toBeFalsy();
                const { jobID } = JSON.parse((result.content as { text: string }[])[0].text);
                expect(worker.jobs.at(-1)?.options).toMatchObject({
                    tool: 'video-anime-dehalo', preset: 'reference', mask_mode: 'foreground',
                    dehalo_strength: 0.85, gamma: 0.9, saturation: 1.12, line_warmth: 0.15, should_keep_audio: true,
                });
                await waitFor('anime dehalo MP4', async () => {
                    const entry = (await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.find(item => item.id === jobID);
                    return entry?.worker.status === 'succeeded' && entry;
                });
                await client.action(materialsRoute(), { intent: 'discardMaterial', jobID });

                // 別ツール用のプリセット値は拒否される
                const wrongPreset = await mcp.callTool({
                    name: 'run_material_tool',
                    arguments: { projectID: project.id, tool: 'image-anime-dehalo', path: input.path, options: { preset: 'gentle' } },
                });
                expect(wrongPreset.isError).toBe(true);
            } finally {
                await mcp.close();
            }
        });

        it('素材画面で画像と動画の加工方法を選べる', async () => {
            const browser = await launchBrowser();
            const screenshotDirectory = process.env.R2VSTATION_TEST_SCREENSHOTS;
            try {
                for (const [width, height] of [[1680, 750], [1200, 750], [390, 844], [360, 780]]) {
                    const page = await openIsolatedPage(browser, { width, height });
                    try {
                        for (const [source, selectedModel, alternativeModel, kind] of [
                            [input.path, 'BEN3', 'RMBG 2.0', 'image'],
                            [session.path + '/source.mp4', 'RMBG 2.0', 'BEN3', 'video'],
                        ]) {
                            await gotoApp(page, `${server.base}${materialsRoute()}?path=${encodeURIComponent(source)}`);
                            if (width >= 1200) await page.getByRole('button', { name: '加工する', exact: true }).click();
                            const current = page.getByRole('button', { name: selectedModel, exact: true });
                            await current.waitFor();
                            expect(await current.getAttribute('aria-pressed')).toBe('true');
                            const alternative = page.getByRole('button', { name: alternativeModel, exact: true });
                            await alternative.click();
                            expect(await alternative.getAttribute('aria-pressed')).toBe('true');
                            expect(await page.getByRole('button', { name: '背景を除去', exact: true }).isEnabled()).toBe(true);
                            if (screenshotDirectory) {
                                await page.screenshot({ path: path.join(screenshotDirectory, `material-${kind}-${width}.png`) });
                            }
                            // 画像はアニメの主線保持と色ムラ除去、動画は MatAnyone2 の主線の補正も同じ一覧から選べる
                            if (kind === 'image') {
                                const anime = page.getByRole('button', { name: 'アニメ', exact: true });
                                await anime.click();
                                expect(await anime.getAttribute('aria-pressed')).toBe('true');
                                expect(await page.getByRole('button', { name: '背景を除去', exact: true }).isEnabled()).toBe(true);
                                const deburn = page.getByRole('button', { name: '色ムラ', exact: true });
                                await deburn.click();
                                expect(await deburn.getAttribute('aria-pressed')).toBe('true');
                                expect(await page.getByRole('button', { name: '色ムラを除去', exact: true }).isEnabled()).toBe(true);
                                await page.getByLabel('補正の強さ', { exact: true }).first().waitFor();
                            } else {
                                await page.getByRole('button', { name: 'MatAnyone2', exact: true }).click();
                                const refinement = page.getByRole('switch', { name: 'アニメの主線と髪の隙間を保つ' });
                                await refinement.waitFor();
                                expect(await refinement.isChecked()).toBe(false);
                            }
                            if (screenshotDirectory) {
                                await page.screenshot({ path: path.join(screenshotDirectory, `material-${kind}-anime-${width}.png`) });
                            }
                            // 撮影馴染みツールはプリセット・人物マスク切替・スライダーが全幅で崩れずに操作できる
                            const dehalo = page.getByRole('button', { name: '撮影馴染み', exact: true });
                            await dehalo.click();
                            expect(await dehalo.getAttribute('aria-pressed')).toBe('true');
                            expect(await page.getByRole('button', { name: '撮影馴染みを適用', exact: true }).isEnabled()).toBe(true);
                            const nightPreset = page.getByRole('button', { name: /夜・暗所/ });
                            await nightPreset.click();
                            expect(await nightPreset.getAttribute('aria-pressed')).toBe('true');
                            const maskSwitch = page.getByRole('switch', { name: '人物だけ補正 (背景を守る)' });
                            await maskSwitch.waitFor();
                            expect(await maskSwitch.isChecked()).toBe(true);
                            if (screenshotDirectory) {
                                await page.screenshot({ path: path.join(screenshotDirectory, `material-${kind}-dehalo-${width}.png`) });
                            }
                        }
                    } finally {
                        await page.close();
                    }
                }
            } finally {
                await browser.close();
            }
        });

        it('動画の背景除去・MatAnyone2・SAM の出力に名前を付け、テイクの一覧には加えない', async () => {
            const videoInput = session.path + '/source.mp4';
            for (const [tool, suffix] of [['video-ben3', '_ben3'], ['video-rmbg', '_rmbg'], ['matanyone2', '_matte'], ['sam3', '_cutout']]) {
                const job = await runMaterial(videoInput, tool === 'sam3' ? { tool } : { tool, output_format: 'H.264 MP4' }, tool === 'matanyone2' ? input.path : undefined);
                const count = (await sessionJSON()).takes.length;
                const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: job.id });
                expect(saved.path.endsWith(suffix + '.mp4')).toBe(true);
                await delay(500);
                expect((await client.loader<SessionLoaderData>(route)).session.takes).toHaveLength(count);
            }
            // 初期マスクのファイルが Worker まで届いている
            expect(worker.jobs.some((job) => job.initialCutoutBytes > 0)).toBe(true);
        });

        it('透過 WebP・APNG の拡張子を保ち、ライブラリの素材は元のファイルを改名した後でも保存できる', async () => {
            const videoInput = session.path + '/source.mp4';
            for (const [format, extension] of [['Transparent WebP', '.webp'], ['Transparent APNG', '.apng']]) {
                const job = await runMaterial(videoInput, { tool: 'video-rmbg', output_format: format });
                const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: job.id });
                expect(saved.path.endsWith(extension)).toBe(true);
            }
            const form = new FormData();
            form.set('intent', 'uploadReference');
            form.set('scope', 'library');
            form.set('kind', 'Capture');
            form.set('character', 'Character A');
            form.set('file', new File([png], 'library.png'));
            const libraryUpload = await client.formAction<{ path: string }>(materialsRoute(), form);
            expect(libraryUpload.path.startsWith('Library/Characters/Character A/Capture/')).toBe(true);
            const libraryJob = await runMaterial(libraryUpload.path, { tool: 'image-rmbg' });
            const renamed = libraryUpload.path.replace('library.png', 'renamed.png');
            await rename(path.join(projectsRoot, libraryUpload.path), path.join(projectsRoot, renamed));
            const saved = await client.action<{ path: string }>(materialsRoute(), { intent: 'saveMaterial', jobID: libraryJob.id });
            expect(saved.path).toBe(renamed.replace('.png', '_rmbg.png'));
        });

        it('プレビュー・取り消し・破棄・失敗を扱い、保存していない結果は25時間を過ぎても破棄するまで残す', async () => {
            const videoInput = session.path + '/source.mp4';
            const preview = await runMaterial(videoInput, { tool: 'sam3-preview' });
            expect(preview.files.map((file) => file.name)).toEqual(['mask.png', 'preview.png']);
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: preview.id });
            const cancelled = await client.action<{ id: string }>(materialsRoute(), { intent: 'executeMaterial', path: input.path, options: { tool: 'image-rmbg' } });
            await client.action(materialsRoute(), { intent: 'cancelMaterial', jobID: cancelled.id });
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: cancelled.id });
            const discarded = await runMaterial(input.path, { tool: 'image-rmbg' });
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: discarded.id });
            expect((await client.loader<MaterialsLoaderData>(materialsRoute())).jobs).toHaveLength(0);
            const failure = await client.action<{ id: string }>(materialsRoute(), { intent: 'executeMaterial', path: videoInput, options: { tool: 'sam3', prompt: 'mock-fail' } });
            const failed = await waitFor('Worker failure', async () => {
                const entry = (await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.find((item) => item.id === failure.id);
                return entry?.worker.status === 'failed' && entry;
            });
            expect(failed.worker.error).toBe('Mock processing failure');
            expect(failed.files).toHaveLength(0);
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: failed.id });
            const expired = await runMaterial(input.path, { tool: 'image-rmbg' });
            const expiredPath = path.join(dataDirectory, 'cache/materials', expired.id, 'job.json');
            const expiredJSON = JSON.parse(await readFile(expiredPath, 'utf8'));
            expiredJSON.updatedAt = new Date(Date.now() - 25 * 3600000).toISOString();
            await writeFile(expiredPath, JSON.stringify(expiredJSON));
            await delay(1500);
            expect((await client.loader<MaterialsLoaderData>(materialsRoute())).jobs.some((entry) => entry.id === expired.id)).toBe(true);
            expect((await stat(path.join(dataDirectory, 'cache/materials', expired.id, expired.files[0].name))).size).toBeGreaterThan(0);
            await client.action(materialsRoute(), { intent: 'discardMaterial', jobID: expired.id });
        });

        it('Worker を止めると loader と action が起動の手順を案内し、正本と素材の変更は SSE で通知される', async () => {
            await worker.close();
            // 稼働確認のキャッシュが期限を迎えるまで、停止前の値を返す
            await waitFor('Worker offline', async () => (await client.loader<MaterialsLoaderData>(materialsRoute())).worker.isOnline === false);
            const offline = await client.loader<MaterialsLoaderData>(materialsRoute());
            expect(offline.worker.isOnline).toBe(false);
            expect(offline.worker.error).toMatch(/uv run task serve/);
            const unavailable = JSON.stringify(await client.rejectedAction(materialsRoute(), { intent: 'executeMaterial', path: input.path, options: { tool: 'image-rmbg' } }));
            expect(unavailable).toMatch(/起動|接続/);
            expect(unavailable).toMatch(/uv run task serve/);
            eventsAbort.abort();
            await storageEvents.finished;
            await materialEvents.finished;
            // 再起動前に接続した購読でも、正本の変更が通知されていることを確認する
            expect(storageEvents.count).toBeGreaterThan(0);
            expect(materialEvents.count).toBeGreaterThan(0);
        });
    });
});

it('生成バーの設定が1段に収まり、詳細設定で続けてオフにした音声と余白カットが再読み込み後も残る', async () => {
    const project = await client.action('/', { intent: 'createProject', name: 'Generation Settings' });
    const projectPath = `/projects/${project.id}`;
    const session = await client.action(projectPath, { intent: 'createSession', name: 'Video' });
    const browser = await launchBrowser();
    try {
        const page = await openIsolatedPage(browser, { width: 1200, height: 750 });
        await gotoApp(page, `${server.base}${projectPath}/sessions/${session.id}`);
        const trigger = page.getByRole('button', { name: /^詳細設定/ });
        await trigger.waitFor();
        await page.evaluate(() => document.fonts.ready);
        // 下書きと本生成のどちらでも、設定欄の全項目が同じ高さに並ぶ
        for (const isDraft of [true, false]) {
            const draft = page.getByRole('button', { name: 'Draft', exact: true });
            if (await draft.getAttribute('aria-pressed') !== String(isDraft)) await draft.click();
            const centers = await trigger.evaluate(button => Array.from(button.parentElement!.children, item => {
                const bounds = item.getBoundingClientRect();
                return bounds.y + bounds.height / 2;
            }));
            expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
        }
        await trigger.click();
        const audio = page.getByRole('menuitemcheckbox', { name: /^音声を生成/ });
        const trim = page.getByRole('menuitemcheckbox', { name: /^参照画像の余白カット/ });
        await audio.click();
        expect(await trim.getAttribute('aria-checked')).toBe('true');
        await trim.click();
        await expect.poll(async () => {
            const saved = JSON.parse(await readFile(path.join(projectsRoot, session.path, 'Session.json'), 'utf8'));
            return saved.draft.engine;
        }).toMatchObject({ generateAudio: false, shouldTrimReferenceMargins: false });
        await page.reload();
        await trigger.click();
        expect(await audio.getAttribute('aria-checked')).toBe('false');
        expect(await trim.getAttribute('aria-checked')).toBe('false');
    } finally {
        await browser.close();
    }
});
