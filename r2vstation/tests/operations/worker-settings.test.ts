import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { RouterContextProvider } from 'react-router';
import { expect, it, onTestFinished } from 'vitest';

import { saveConfigPatch } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { operationsAction, settingsLoader } from '~/.server/route-handlers';
import { FileSync } from '~/.server/sync';
import { backgroundServicesContext, type BackgroundServices } from '~/context';
import { DEFAULT_WORKER_URL } from '~/utils/workerURL';

import { createTempDirectory } from '../helpers/temp';
import { readBody, sendJson, startMockServer } from '../mocks/http';


const directory = await createTempDirectory('worker-settings');

/** 設定画面の操作と素材ツールを共有する操作層を一時設定で起動する。
 * @param name テストごとの設定フォルダ名
 * @param url 起動時の Worker URL
 * @returns 操作層と設定画面からリクエストを渡す関数
 */
async function createFixture(name: string, url: string) {
    const projectsRoot = path.join(directory, name, 'projects');
    await mkdir(projectsRoot, { recursive: true });
    const dataDirectory = path.join(directory, name, 'data');
    const { resolved: config } = await saveConfigPatch(directory, dataDirectory, { projectsRoot, worker: { url } });
    const operations = new Operations(config, new FileSync(projectsRoot), dataDirectory, directory);
    onTestFinished(() => operations.sync.close());
    const context = new RouterContextProvider();
    context.set(backgroundServicesContext, { operations } as BackgroundServices);
    const routeArgs = { context, params: {}, pattern: '/settings', url: new URL('http://localhost/settings') };

    /** 設定画面の action に JSON を送る。
     * @param body 操作名と引数
     * @returns 操作結果
     */
    function action(body: object) {
        const request = new Request(routeArgs.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return operationsAction({ ...routeArgs, request });
    }
    return { operations, routeArgs, action, dataDirectory };
}

it('設定画面から入力中の URL を確認でき、保存すると同じ素材ツールが新しい接続先を使う', async () => {
    const first = await startMockServer(async (_request, response) => {
        sendJson(response, 200, { status: 'ok', version: 'first', uptime_seconds: 1, has_gpu: false, loaded_models: [] });
    });
    onTestFinished(() => first.close());
    const second = await startMockServer(async (request, response) => {
        expect(request.url).toBe('/api/health');
        sendJson(response, 200, { status: 'ok', version: 'second', uptime_seconds: 2, has_gpu: true, loaded_models: ['sample-model'] });
    });
    onTestFinished(() => second.close());
    const { operations, routeArgs, action } = await createFixture('switch-url', first.url);

    // 素材ツールが以前の接続先の応答を保持した状態から切り替える
    expect(await operations.materials.health()).toMatchObject({ isOnline: true, version: 'first' });
    expect(await action({ intent: 'checkWorkerHealth', url: ` ${second.url}/// ` })).toEqual({
        ok: true, message: 'GPU Worker に接続できました。',
        result: { ok: true, url: second.url, latencyMs: expect.any(Number), version: 'second', hasGpu: true, loadedModels: ['sample-model'], uptimeSeconds: 2, error: null },
    });
    expect(operations.config.worker.url).toBe(first.url);

    expect(await action({ intent: 'updateSettings', patch: { worker: { url: ` ${second.url}/// ` } } })).toMatchObject({
        ok: true, message: '設定を保存し、すぐに反映しました。', result: { resolvedWorkerUrl: second.url, pendingRestartFields: [] },
    });
    const request = new Request(routeArgs.url);
    expect(await settingsLoader({ ...routeArgs, request })).toMatchObject({ resolvedWorkerUrl: second.url, pendingRestartFields: [] });
    expect(await operations.materials.health()).toMatchObject({ isOnline: true, version: 'second' });
    // 明示的な空欄は既定値、URL の省略は稼働中の接続先を表す
    expect(await action({ intent: 'checkWorkerHealth' })).toMatchObject({ ok: true, result: { ok: true, url: second.url, version: 'second' } });
    expect(await action({ intent: 'checkWorkerHealth', url: ' ' })).toMatchObject({ ok: true, result: { url: DEFAULT_WORKER_URL } });
    expect(operations.config.worker.url).toBe(second.url);
    expect(await action({ intent: 'updateSettings', patch: { worker: { url: ' ' } } })).toMatchObject({
        ok: true, result: { resolvedWorkerUrl: DEFAULT_WORKER_URL },
    });
});

it('接続できない場合も設定画面に応答時間と理由を返す', async () => {
    const server = await startMockServer(async (_request, response) => sendJson(response, 200, {}));
    await server.close();
    const { action } = await createFixture('offline', server.url);

    expect(await action({ intent: 'checkWorkerHealth' })).toEqual({
        ok: true, message: 'GPU Worker に接続できませんでした。',
        result: { ok: false, url: server.url, latencyMs: expect.any(Number), version: null, hasGpu: null, loadedModels: [], uptimeSeconds: null, error: expect.stringContaining('接続できません') },
    });
    for (const url of ['invalid', 'ftp://worker.example', 'https:worker.example', 'https://']) {
        expect(await action({ intent: 'checkWorkerHealth', url })).toMatchObject({
            ok: true, result: { ok: false, latencyMs: 0, error: expect.stringContaining('GPU Worker の URL') },
        });
        expect(await action({ intent: 'updateSettings', patch: { worker: { url } } })).toMatchObject({ ok: false });
    }
});

it('接続先を変更しても、投入先から進捗と結果を取得し、取り消しも同じ Worker に送る', async () => {
    const requests: string[] = [];
    const files = [{ name: 'result.png', url: '/api/jobs/result/files/result.png' }];
    let jobNumber = 0;
    const first = await startMockServer(async (request, response) => {
        requests.push(`${request.method} ${request.url}`);
        if (request.method === 'POST') {
            await readBody(request);
            jobNumber += 1;
            return sendJson(response, 202, { id: `job-${jobNumber}`, status: 'queued', progress: 0, message: '', error: null, files: [] });
        }
        if (request.method === 'DELETE') {
            return sendJson(response, 200, { id: 'job-2', status: 'cancelled', progress: 0, message: '', error: null, files: [] });
        }
        if (request.url?.endsWith('/files/result.png')) {
            response.end('result bytes');
            return;
        }
        sendJson(response, 200, { id: 'job-1', status: 'succeeded', progress: 1, message: '', error: null, files });
    });
    onTestFinished(() => first.close());
    const newRequests: string[] = [];
    const second = await startMockServer(async (request, response) => {
        newRequests.push(`${request.method} ${request.url}`);
        sendJson(response, 200, { id: 'job-3', status: 'running', progress: 0.5, message: '', error: null, files: [] });
    });
    onTestFinished(() => second.close());
    const { operations, action, dataDirectory } = await createFixture('active-jobs', first.url);
    const project = await operations.createProject('Sample Project');
    const input = `${project.path}/02_Reference/Other/input.png`;
    await writeFile(path.join(operations.config.projectsRoot, input), 'fixture image');
    const resultJob = await operations.materials.execute(project.id, input, { tool: 'image-rmbg' });
    const cancelledJob = await operations.materials.execute(project.id, input, { tool: 'image-rmbg' });
    const legacyJob = await operations.materials.execute(project.id, input, { tool: 'image-rmbg' });
    const legacyPath = path.join(dataDirectory, 'cache/materials', legacyJob.id, 'job.json');
    const legacyRecord = JSON.parse(await readFile(legacyPath, 'utf8'));
    delete legacyRecord.workerUrl;
    await writeFile(legacyPath, JSON.stringify(legacyRecord));
    expect(await operations.materials.list(project.id)).toContainEqual(expect.objectContaining({ id: resultJob.id, workerUrl: first.url }));

    expect(await action({ intent: 'updateSettings', patch: { worker: { url: second.url } } })).toMatchObject({ ok: true });
    expect(await operations.materials.cancel(project.id, cancelledJob.id)).toMatchObject({ worker: { status: 'cancelled' } });
    await operations.materials.refresh();

    expect(await operations.materials.list(project.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: resultJob.id, worker: expect.objectContaining({ status: 'succeeded' }), files: [expect.objectContaining({ name: 'result.png' })] }),
        expect.objectContaining({ id: legacyJob.id, worker: expect.objectContaining({ status: 'running' }) }),
    ]));
    expect(requests).toEqual([
        'POST /api/jobs', 'POST /api/jobs', 'POST /api/jobs', 'DELETE /api/jobs/job-2',
        'GET /api/jobs/job-1', 'GET /api/jobs/job-1/files/result.png',
    ]);
    expect(newRequests).toEqual(['GET /api/jobs/job-3']);
});
