import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ffmpeg, solidPng } from '../helpers/media';
import { RouteClient } from '../helpers/route-client';
import { TestServer } from '../helpers/server';
import { createTempDirectory } from '../helpers/temp';
import { waitFor } from '../helpers/wait';

import type { LibraryLoaderData, ProjectLoaderData, SessionLoaderData } from '~/.server/route-handlers';


const directory = await createTempDirectory('storage');
const root = path.join(directory, 'projects');
const dataDirectory = path.join(directory, 'data');
let server: TestServer;
let client: RouteClient;

/** セッションの正本を直接読む。
 * @param folder セッションのフォルダ
 * @returns JSON の内容
 */
async function readSession(folder: string) {
    return JSON.parse(await readFile(path.join(folder, 'Session.json'), 'utf8'));
}

/** 正本が期待どおりになるまで、loader を呼ばずに待つ。
 * @param description 確認項目
 * @param predicate 正本に対する判定
 */
async function waitForSession(description: string, predicate: () => Promise<unknown>): Promise<void> {
    await waitFor(description, predicate, { timeout: 15000, interval: 100, diagnostics: () => server.tail() });
}

beforeAll(async () => {
    await mkdir(root, { recursive: true });
    await mkdir(dataDirectory, { recursive: true });
    // Worker は使わないので、既定の 10602 ではなく待ち受けのないループバックへ向ける
    await writeFile(path.join(dataDirectory, 'config.json'), JSON.stringify({ projectsRoot: root, worker: { url: 'http://127.0.0.1:9' } }));
    server = await TestServer.start({ name: 'storage', dataDirectory, logDirectory: directory });
    client = new RouteClient(server.base);
});

afterAll(async () => {
    await TestServer.stopAll();
});

describe('作品フォルダとファイルの手作業への追随', () => {
    let project: { id: string; path: string };
    let projectRoute: string;
    let first: { id: string; path: string };
    let second: { id: string; path: string; draft: any };
    let firstPath: string;
    let secondPath: string;
    let secondRoute: string;
    let originalID: string;

    it('新しい作品は6つのフォルダを作る', async () => {
        project = await client.action('/', { intent: 'createProject', name: 'Sample Project' });
        projectRoute = `/projects/${project.id}`;
        const topFolders = (await readdir(path.join(root, project.path), { withFileTypes: true })).filter((entry) => entry.isDirectory());
        expect(topFolders).toHaveLength(6);
    });

    // 型が異なる既存フォルダは、利用者のファイルと階層を保ったまま認定する
    it('型の違う既存のフォルダは移動も改名もせず、足りないフォルダは明示したときだけ作る', async () => {
        const candidatePath = path.join(root, '202601_Existing Project');
        await mkdir(path.join(candidatePath, '02_Media'), { recursive: true });
        await writeFile(path.join(candidatePath, '02_Media/source.txt'), 'original');
        const existing = await client.action('/', { intent: 'openProjectFolder', path: path.basename(candidatePath) });
        expect(await readdir(candidatePath)).toHaveLength(2);
        expect(await readFile(path.join(candidatePath, '02_Media/source.txt'), 'utf8')).toBe('original');
        expect(existing.missingFolders).toHaveLength(6);
        await client.action(`/projects/${existing.id}`, { intent: 'createMissingFolders' });
        expect(await readFile(path.join(candidatePath, '02_Media/source.txt'), 'utf8')).toBe('original');
    });

    it('手で置いた動画を来歴なしの手動のテイクとして取り込む', async () => {
        first = await client.action(projectRoute, { intent: 'createSession', name: 'Session A' });
        second = await client.action(projectRoute, { intent: 'createSession', name: 'Session B' });
        expect(path.basename(first.path)).toMatch(/^\d{8}-\d{4}_Session A$/);
        firstPath = path.join(root, first.path);
        secondPath = path.join(root, second.path);
        secondRoute = `${projectRoute}/sessions/${second.id}`;
        await ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(firstPath, 'source.mp4'));
        await waitForSession('manual addition', async () => (await readSession(firstPath)).takes.length === 1);
        const original = (await readSession(firstPath)).takes[0];
        originalID = original.id;
        expect(original.origin).toBe('manual');
        expect(original.sentPrompt).toBeUndefined();
        expect(original.sentReferences).toBeUndefined();
        await client.action(`${projectRoute}/sessions/${first.id}`, { intent: 'rateTakes', takeIDs: [original.id], ratings: { video: 3, audio: 2 } });
        await client.action(`${projectRoute}/sessions/${first.id}`, { intent: 'saveTakeMemo', takeID: original.id, memo: 'Keep this note' });
        // Windows で FFmpeg が動画を開いている間の共有違反を避け、タイルも含めて移動を検証する
        await waitForSession('first take tile', async () => (await readSession(firstPath)).takes[0].tile);
    });

    it('改名・セッション間の移動・Rejected への出し入れで ID・評価・メモを保つ', async () => {
        await rename(path.join(firstPath, 'source.mp4'), path.join(firstPath, 'renamed.mp4'));
        await waitForSession('rename', async () => (await readSession(firstPath)).takes[0].file.name === 'renamed.mp4');
        expect((await readSession(firstPath)).takes[0].id).toBe(originalID);
        await rename(path.join(firstPath, 'renamed.mp4'), path.join(secondPath, 'renamed.mp4'));
        await waitForSession('session move', async () => (await readSession(firstPath)).takes.length === 0 && (await readSession(secondPath)).takes.length === 1);
        const take = (await readSession(secondPath)).takes[0];
        expect(take.id).toBe(originalID);
        expect(take.ratings).toEqual({ video: 3, audio: 2 });
        expect(take.memo).toBe('Keep this note');
        await mkdir(path.join(secondPath, 'Rejected'));
        await rename(path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'Rejected/renamed.mp4'));
        await waitForSession('rejected', async () => (await readSession(secondPath)).takes[0].file.name === 'Rejected/renamed.mp4');
        expect((await client.loader<SessionLoaderData>(secondRoute)).session.takes[0].isRejected).toBe(true);
        await rename(path.join(secondPath, 'Rejected/renamed.mp4'), path.join(secondPath, 'renamed.mp4'));
        await waitForSession('accepted', async () => (await readSession(secondPath)).takes[0].file.name === 'renamed.mp4');
        expect((await client.loader<SessionLoaderData>(secondRoute)).session.takes[0].isRejected).toBe(false);
        // 不採用かどうかは置き場所から判定し、正本には書かない
        expect('isRejected' in (await readSession(secondPath)).takes[0]).toBe(false);
    });

    it('複製は同じ指紋の別のテイクとして取り込み、削除したテイクは記録を残す', async () => {
        const take = (await readSession(secondPath)).takes[0];
        await copyFile(path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'duplicate.mp4'));
        await waitForSession('duplicate', async () => (await readSession(secondPath)).takes.length === 2);
        const duplicate = (await readSession(secondPath)).takes.find((entry: { id: string }) => entry.id !== originalID);
        expect(duplicate.file.identity.fingerprint).toBe(take.file.identity.fingerprint);
        expect(duplicate.file.identity.ino).not.toBe(take.file.identity.ino);
        expect(duplicate.origin).toBe('manual');
        expect(duplicate.ratings).toEqual({ video: null, audio: null });
        await waitForSession('duplicate take tile', async () => (await readSession(secondPath)).takes.find((entry: { id: string }) => entry.id === duplicate.id)?.tile);
        await rm(path.join(secondPath, 'duplicate.mp4'));
        await waitForSession('delete', async () => (await readSession(secondPath)).takes.find((entry: { id: string }) => entry.id === duplicate.id)?.status === 'deleted');
        expect((await readSession(secondPath)).takes).toHaveLength(2);
    });

    // 複数選択と取り消しは、同じ action を通してまとめて検証する
    it('複数のテイクへの評価と不採用をまとめて行い、取り消しで戻す', async () => {
        await copyFile(path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'another.mp4'));
        await waitForSession('second active take', async () => (await readSession(secondPath)).takes.length === 3);
        await waitForSession('new take tile', async () => (await readSession(secondPath)).takes.find((entry: { file?: { name: string } }) => entry.file?.name === 'another.mp4')?.tile);
        const activeIDs: string[] = (await readSession(secondPath)).takes.filter((entry: { status: string }) => entry.status === 'completed').map((entry: { id: string }) => entry.id);
        await client.action(secondRoute, { intent: 'rateTakes', takeIDs: activeIDs, ratings: { video: 1, audio: 1 } });
        expect((await readSession(secondPath)).takes.filter((entry: { id: string; ratings: { video: number } }) => activeIDs.includes(entry.id) && entry.ratings.video === 1)).toHaveLength(2);
        await client.action(secondRoute, { intent: 'undoTakeOperation' });
        expect((await readSession(secondPath)).takes.find((entry: { id: string }) => entry.id === originalID).ratings.video).toBe(3);
        await client.action(secondRoute, { intent: 'setRejected', takeIDs: activeIDs, isRejected: true });
        expect((await readSession(secondPath)).takes.filter((entry: { file: { name: string } }) => entry.file.name.startsWith('Rejected/'))).toHaveLength(2);
        await client.action(secondRoute, { intent: 'undoTakeOperation' });
        expect((await readSession(secondPath)).takes.filter((entry: { file: { name: string } }) => entry.file.name.startsWith('Rejected/'))).toHaveLength(0);
    });

    it('下書きを保存し、同じ構成の版は1つだけ記録する', async () => {
        const draft = { ...second.draft, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Example prompt' }]] }] } };
        await client.action(secondRoute, { intent: 'saveDraft', draft });
        expect((await readSession(secondPath)).draft.prompt.segments[0].paragraphs[0][0].text).toBe('Example prompt');
        await client.action(secondRoute, { intent: 'recordVersion', composition: draft });
        await client.action(secondRoute, { intent: 'recordVersion', composition: draft });
        expect((await readSession(secondPath)).versions).toHaveLength(1);
        second.draft = draft;
    });

    // 実際の動画配信を Range・HEAD・範囲外指定で確認する
    it('動画を Range・HEAD・範囲外の指定で配信し、作品の置き場の外は拒否する', async () => {
        const mediaURL = server.base + '/api/files/' + second.path + '/renamed.mp4';
        const rangeResponse = await fetch(mediaURL, { headers: { Range: 'bytes=0-15' } });
        expect(rangeResponse.status).toBe(206);
        expect((await rangeResponse.arrayBuffer()).byteLength).toBe(16);
        const suffixResponse = await fetch(mediaURL, { headers: { Range: 'bytes=-8' } });
        expect(suffixResponse.status).toBe(206);
        expect((await suffixResponse.arrayBuffer()).byteLength).toBe(8);
        expect((await fetch(mediaURL, { method: 'HEAD' })).status).toBe(200);
        expect((await fetch(mediaURL, { headers: { Range: 'bytes=99999999-' } })).status).toBe(416);
        // ブラウザ以外の一般的なクライアントでも範囲指定で取得できる
        await promisify(execFile)('curl', ['--fail', '--silent', '--show-error', '--range', '0-15', '--output', path.join(directory, 'range.bin'), new URL(mediaURL).href], { windowsHide: true });
        expect((await fetch(server.base + '/api/files/..%5c..%5cpackage.json')).status).toBe(400);
    });

    it('動画と画像のサムネイルを作り、アップロードした参照の説明を保存する', async () => {
        const videoThumbnail = await fetch(server.base + '/api/thumbnails/' + second.path + '/renamed.mp4');
        expect(videoThumbnail.status).toBe(200);
        expect((await sharp(Buffer.from(await videoThumbnail.arrayBuffer())).metadata()).format).toBe('jpeg');
        const form = new FormData();
        form.set('intent', 'uploadReference');
        form.set('kind', 'Other');
        form.set('file', new File([await solidPng(960, 540, '#808080')], 'reference.png', { type: 'image/png' }));
        const uploaded = await client.formAction<{ path: string }>(projectRoute, form);
        await client.action(projectRoute, { intent: 'saveReferenceDescription', path: uploaded.path, description: 'Reference description' });
        const imageThumbnail = await fetch(server.base + '/api/thumbnails/' + uploaded.path);
        const metadata = await sharp(Buffer.from(await imageThumbnail.arrayBuffer())).metadata();
        expect([metadata.width, metadata.height]).toEqual([480, 270]);
        const catalogRes = await fetch(`${server.base}/api/references?projectId=${encodeURIComponent(project.id)}`);
        expect(catalogRes.status).toBe(200);
        const catalog = ((await catalogRes.json()) as { references: ProjectLoaderData['references'] }).references;
        expect(catalog.find((entry) => entry.name === 'reference.png')?.description).toBe('Reference description');
    });

    it('定型文ブロックを作成・編集・ごみ箱へ移し、使用数を数える', async () => {
        const block = await client.action('/library', { intent: 'createBlock', name: 'Example block', content: { paragraphs: [[{ type: 'text', text: 'Block text' }]] } });
        const draft = { ...second.draft, prompt: { segments: [...second.draft.prompt.segments, { type: 'block', blockId: block.id }] } };
        await client.action(secondRoute, { intent: 'saveDraft', draft });
        expect((await client.loader<LibraryLoaderData>('/library')).blocks.find((entry) => entry.id === block.id)?.usageCount).toBe(1);
        expect((await client.loader<SessionLoaderData>(secondRoute)).blocks.find((entry) => entry.id === block.id)?.usageCount).toBe(1);
        await client.action('/library', { intent: 'editBlock', blockID: block.id, name: 'Edited block', content: { paragraphs: [[{ type: 'text', text: 'Changed text' }]] } });
        expect((await client.loader<LibraryLoaderData>('/library')).blocks[0].name).toBe('Edited block');
        await client.action('/library', { intent: 'deleteBlock', blockID: block.id });
        expect((await client.loader<LibraryLoaderData>('/library')).blocks).toHaveLength(0);
    });

    // SSE の接続を開き、MCP と共有する操作からの通知を確認する
    it('操作の後に変更通知 (SSE) を送る', async () => {
        const abort = new AbortController();
        const events = await fetch(server.base + '/api/events', { signal: abort.signal });
        expect(events.headers.get('Content-Type')?.split(';')[0]).toBe('text/event-stream');
        const reader = events.body!.getReader();
        await reader.read();
        await client.action(secondRoute, { intent: 'saveTakeMemo', takeID: originalID, memo: 'SSE check' });
        let eventText = '';
        while (!eventText.includes('event: changed')) eventText += new TextDecoder().decode((await reader.read()).value);
        abort.abort();
    });

    it('テイク・素材ツール・ライブラリ・承認待ちの画面の loader が応答する', async () => {
        await client.loader(`${secondRoute}/takes/${originalID}`);
        await client.loader(projectRoute + '/materials');
        await client.loader('/library');
        await client.loader('/approvals');
    });
});
