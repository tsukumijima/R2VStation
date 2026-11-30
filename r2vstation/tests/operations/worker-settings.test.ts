import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { RouterContextProvider } from 'react-router';
import { expect, it, onTestFinished } from 'vitest';

import { saveConfigPatch } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { operationsAction, settingsLoader } from '~/.server/route-handlers';
import { FileSync } from '~/.server/sync';
import { backgroundServicesContext, type BackgroundServices } from '~/context';

import { createTempDirectory } from '../helpers/temp';
import { sendJson, startMockServer } from '../mocks/http';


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
    return { operations, routeArgs, action };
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
    expect(await action({ intent: 'checkWorkerHealth', url: second.url })).toEqual({
        ok: true, message: 'GPU Worker に接続できました。',
        result: { ok: true, url: second.url, latencyMs: expect.any(Number), version: 'second', hasGpu: true, loadedModels: ['sample-model'], uptimeSeconds: 2, error: null },
    });
    expect(operations.config.worker.url).toBe(first.url);

    expect(await action({ intent: 'updateSettings', patch: { worker: { url: second.url } } })).toMatchObject({
        ok: true, message: '設定を保存し、すぐに反映しました。', result: { resolvedWorkerUrl: second.url, pendingRestartFields: [] },
    });
    const request = new Request(routeArgs.url);
    expect(await settingsLoader({ ...routeArgs, request })).toMatchObject({ resolvedWorkerUrl: second.url, pendingRestartFields: [] });
    expect(await operations.materials.health()).toMatchObject({ isOnline: true, version: 'second' });
    expect(await action({ intent: 'checkWorkerHealth', url: ' ' })).toMatchObject({ ok: true, result: { ok: true, url: second.url, version: 'second' } });
});

it('接続できない場合も設定画面に応答時間と理由を返す', async () => {
    const server = await startMockServer(async (_request, response) => sendJson(response, 200, {}));
    await server.close();
    const { action } = await createFixture('offline', server.url);

    expect(await action({ intent: 'checkWorkerHealth' })).toEqual({
        ok: true, message: 'GPU Worker に接続できませんでした。',
        result: { ok: false, url: server.url, latencyMs: expect.any(Number), version: null, hasGpu: null, loadedModels: [], uptimeSeconds: null, error: expect.stringContaining('接続できません') },
    });
    expect(await action({ intent: 'checkWorkerHealth', url: 'invalid' })).toMatchObject({
        ok: true, result: { ok: false, latencyMs: 0, error: expect.stringContaining('http://') },
    });
});
