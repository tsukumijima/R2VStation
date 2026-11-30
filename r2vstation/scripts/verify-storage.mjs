import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';
import sharp from 'sharp';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const configPath = path.join(process.env.R2VSTATION_DATA_DIR ?? path.join(appRoot, 'data'), 'config.json');
const base = `http://127.0.0.1:${process.env.PORT ?? 10600}`;

// 検証専用の設定は既存設定を上書きせず、一時フォルダだけを対象にする
if (process.argv.includes('--prepare')) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'r2vstation-storage-'));
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ projectsRoot: root }), { flag: 'wx' });
    console.log(JSON.stringify({ projectsRoot: root }));
    process.exit(0);
}

const { projectsRoot: root } = JSON.parse(await readFile(configPath, 'utf8'));
assert.equal(path.dirname(root), os.tmpdir());
assert.ok(path.basename(root).startsWith('r2vstation-storage-'));

/** 画面と同じデータ要求を送り、React Router の応答を展開する。
 * @param route 画面のパス
 * @param body action に渡す入力
 * @returns loader か action の結果
 */
async function requestData(route, body) {
    const dataPath = route === '/' ? '/_root.data' : route.replace(/\/$/, '') + '.data';
    const target = dataPath + (body !== undefined && (route === '/' || /^\/projects\/[^/]+$/.test(route)) ? '?index' : '');
    const response = await fetch(base + target, body === undefined ? undefined : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const decoded = (await decode(response.body, global)).value;
    assert.equal(response.status, 200, JSON.stringify(decoded));
    // action は単独の結果、loader は route ごとの結果を返す
    if (body !== undefined) {
        assert.ok(decoded.data?.ok, JSON.stringify(decoded));
        return decoded.data.result;
    }
    const result = Object.values(decoded).reverse().find(entry => entry?.data && Object.keys(entry.data).length);
    assert.ok(result, JSON.stringify(decoded));
    return result.data;
}

/** 正本が期待どおりになるまで、loader を呼ばずに待つ。
 * @param description 確認項目
 * @param predicate 正本に対する判定
 * @returns 成立までの時間
 */
async function waitFor(description, predicate) {
    const start = Date.now();
    while (Date.now() - start < 15000) {
        if (await predicate()) return Date.now() - start;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out: ${description}`);
}

/** 手動操作を PowerShell で実行する。
 * @param operation Move-Item・Copy-Item・Remove-Item
 * @param source 操作元
 * @param target 操作先
 */
function shellFile(operation, source, target = '') {
    const command = `${operation} -LiteralPath $env:R2V_SOURCE` + (target ? ' -Destination $env:R2V_TARGET' : '');
    execFileSync('pwsh.exe', ['-NoProfile', '-Command', command], { windowsHide: true, env: { ...process.env, R2V_SOURCE: source, R2V_TARGET: target } });
}

/** セッションの正本を直接読む。
 * @param directory セッションのフォルダ
 * @returns JSON の内容
 */
async function readSession(directory) { return JSON.parse(await readFile(path.join(directory, 'Session.json'), 'utf8')); }

const runID = randomUUID();
const project = await requestData('/', { intent: 'createProject', name: `Sample Project ${runID}` });
const projectPath = path.join(root, project.path);
const topFolders = (await readdir(projectPath, { withFileTypes: true })).filter((entry) => entry.isDirectory());
assert.equal(topFolders.length, 6);
console.log('Project folders: 6/6');

// 型が異なる既存フォルダは、利用者のファイルと階層を保ったまま認定する
const candidatePath = path.join(root, `202601_Existing Project ${runID}`);
await mkdir(path.join(candidatePath, '02_Media'), { recursive: true });
await writeFile(path.join(candidatePath, '02_Media/source.txt'), 'original');
const existing = await requestData('/', { intent: 'openProjectFolder', path: path.basename(candidatePath) });
assert.equal((await readdir(candidatePath)).length, 2);
assert.equal(await readFile(path.join(candidatePath, '02_Media/source.txt'), 'utf8'), 'original');
assert.equal(existing.missingFolders.length, 6);
await requestData(`/projects/${existing.id}`, { intent: 'createMissingFolders' });
assert.equal(await readFile(path.join(candidatePath, '02_Media/source.txt'), 'utf8'), 'original');
console.log('Existing folder: 0 moves, 0 renames, 6 missing folders added explicitly');

const projectRoute = `/projects/${project.id}`;
const first = await requestData(projectRoute, { intent: 'createSession', name: 'Session A' });
const second = await requestData(projectRoute, { intent: 'createSession', name: 'Session B' });
assert.match(path.basename(first.path), /^\d{8}-\d{4}_Session A$/);
const firstPath = path.join(root, first.path);
const secondPath = path.join(root, second.path);
const firstRoute = `${projectRoute}/sessions/${first.id}`;
const secondRoute = `${projectRoute}/sessions/${second.id}`;
const source = path.join(firstPath, 'source.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], { windowsHide: true });
let elapsed = await waitFor('manual addition', async () => (await readSession(firstPath)).takes.length === 1);
const original = (await readSession(firstPath)).takes[0];
assert.equal(original.origin, 'manual');
assert.equal(original.sentPrompt, undefined);
assert.equal(original.sentReferences, undefined);
console.log(`New file: 1 manual take, 0 provenance records, ${elapsed}ms`);
await requestData(firstRoute, { intent: 'rateTakes', takeIDs: [original.id], ratings: { video: 3, audio: 2 } });
await requestData(firstRoute, { intent: 'saveTakeMemo', takeID: original.id, memo: 'Keep this note' });
// Windows で FFmpeg が動画を開いている間の共有違反を避け、タイルも含めて移動を検証する
await waitFor('first take tile', async () => (await readSession(firstPath)).takes[0].tile);

shellFile('Move-Item', source, path.join(firstPath, 'renamed.mp4'));
elapsed = await waitFor('rename', async () => (await readSession(firstPath)).takes[0].file.name === 'renamed.mp4');
assert.equal((await readSession(firstPath)).takes[0].id, original.id);
console.log(`Rename: 1/1 ID retained, name updated, ${elapsed}ms`);

shellFile('Move-Item', path.join(firstPath, 'renamed.mp4'), path.join(secondPath, 'renamed.mp4'));
elapsed = await waitFor('session move', async () => (await readSession(firstPath)).takes.length === 0 && (await readSession(secondPath)).takes.length === 1);
let take = (await readSession(secondPath)).takes[0];
assert.equal(take.id, original.id);
assert.deepEqual(take.ratings, { video: 3, audio: 2 });
assert.equal(take.memo, 'Keep this note');
console.log(`Session move: source 0, destination 1, ID/ratings/memo retained, ${elapsed}ms`);

await mkdir(path.join(secondPath, 'Rejected'));
shellFile('Move-Item', path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'Rejected/renamed.mp4'));
elapsed = await waitFor('rejected', async () => (await readSession(secondPath)).takes[0].file.name === 'Rejected/renamed.mp4');
assert.equal((await requestData(secondRoute)).session.takes[0].isRejected, true);
shellFile('Move-Item', path.join(secondPath, 'Rejected/renamed.mp4'), path.join(secondPath, 'renamed.mp4'));
elapsed += await waitFor('accepted', async () => (await readSession(secondPath)).takes[0].file.name === 'renamed.mp4');
assert.equal((await requestData(secondRoute)).session.takes[0].isRejected, false);
assert.equal('isRejected' in (await readSession(secondPath)).takes[0], false);
console.log(`Rejected in/out: 2/2 transitions, 0 persisted rejection flags, ${elapsed}ms`);

shellFile('Copy-Item', path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'duplicate.mp4'));
elapsed = await waitFor('duplicate', async () => (await readSession(secondPath)).takes.length === 2);
const duplicate = (await readSession(secondPath)).takes.find((entry) => entry.id !== original.id);
assert.equal(duplicate.file.identity.fingerprint, take.file.identity.fingerprint);
assert.notEqual(duplicate.file.identity.ino, take.file.identity.ino);
assert.equal(duplicate.origin, 'manual');
assert.deepEqual(duplicate.ratings, { video: null, audio: null });
console.log(`Duplicate: 2 files, 2 IDs, 1 fingerprint, ${elapsed}ms`);

await waitFor('duplicate take tile', async () => (await readSession(secondPath)).takes.find((entry) => entry.id === duplicate.id)?.tile);
shellFile('Remove-Item', path.join(secondPath, 'duplicate.mp4'));
elapsed = await waitFor('delete', async () => (await readSession(secondPath)).takes.find((entry) => entry.id === duplicate.id)?.status === 'deleted');
assert.equal((await readSession(secondPath)).takes.length, 2);
console.log(`Delete: 1 deleted record retained, 1 completed record retained, ${elapsed}ms`);

// 複数選択と取り消しは、同じ action を通してまとめて検証する
shellFile('Copy-Item', path.join(secondPath, 'renamed.mp4'), path.join(secondPath, 'another.mp4'));
await waitFor('second active take', async () => (await readSession(secondPath)).takes.length === 3);
await waitFor('new take tile', async () => (await readSession(secondPath)).takes.find((entry) => entry.file?.name === 'another.mp4')?.tile);
const activeIDs = (await readSession(secondPath)).takes.filter((entry) => entry.status === 'completed').map((entry) => entry.id);
await requestData(secondRoute, { intent: 'rateTakes', takeIDs: activeIDs, ratings: { video: 1, audio: 1 } });
assert.equal((await readSession(secondPath)).takes.filter((entry) => activeIDs.includes(entry.id) && entry.ratings.video === 1).length, 2);
await requestData(secondRoute, { intent: 'undoTakeOperation' });
assert.equal((await readSession(secondPath)).takes.find((entry) => entry.id === original.id).ratings.video, 3);
await requestData(secondRoute, { intent: 'setRejected', takeIDs: activeIDs, isRejected: true });
assert.equal((await readSession(secondPath)).takes.filter((entry) => entry.file.name.startsWith('Rejected/')).length, 2);
await requestData(secondRoute, { intent: 'undoTakeOperation' });
assert.equal((await readSession(secondPath)).takes.filter((entry) => entry.file.name.startsWith('Rejected/')).length, 0);
console.log('Batch rating/rejection and undo: 2 takes, 4/4 actions');

const draft = { ...second.draft, prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Example prompt' }]] }] } };
await requestData(secondRoute, { intent: 'saveDraft', draft });
assert.equal((await readSession(secondPath)).draft.prompt.segments[0].paragraphs[0][0].text, 'Example prompt');
await requestData(secondRoute, { intent: 'recordVersion', composition: draft });
await requestData(secondRoute, { intent: 'recordVersion', composition: draft });
assert.equal((await readSession(secondPath)).versions.length, 1);
console.log('Draft save and repeated version: 1 saved draft, 1 version');

// 実際の動画配信を Range・HEAD・範囲外指定で確認する
const mediaURL = base + '/api/files/' + second.path + '/renamed.mp4';
const rangeResponse = await fetch(mediaURL, { headers: { Range: 'bytes=0-15' } });
assert.equal(rangeResponse.status, 206);
assert.equal((await rangeResponse.arrayBuffer()).byteLength, 16);
const suffixResponse = await fetch(mediaURL, { headers: { Range: 'bytes=-8' } });
assert.equal(suffixResponse.status, 206);
assert.equal((await suffixResponse.arrayBuffer()).byteLength, 8);
assert.equal((await fetch(mediaURL, { method: 'HEAD' })).status, 200);
assert.equal((await fetch(mediaURL, { headers: { Range: 'bytes=99999999-' } })).status, 416);
execFileSync('curl.exe', ['--fail', '--silent', '--show-error', '--range', '0-15', new URL(mediaURL).href], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
const outside = await fetch(base + '/api/files/..%5c..%5cpackage.json');
assert.equal(outside.status, 400);
console.log('File serving: 206 (16 bytes), suffix 206 (8 bytes), HEAD 200, 416, outside 400; curl passed');

const videoThumbnail = await fetch(base + '/api/thumbnails/' + second.path + '/renamed.mp4');
assert.equal(videoThumbnail.status, 200);
assert.equal((await sharp(Buffer.from(await videoThumbnail.arrayBuffer())).metadata()).format, 'jpeg');
const imageBytes = await sharp({ create: { width: 960, height: 540, channels: 3, background: '#808080' } }).png().toBuffer();
const form = new FormData();
form.set('intent', 'uploadReference'); form.set('kind', 'Other'); form.set('file', new File([imageBytes], 'reference.png', { type: 'image/png' }));
const upload = await fetch(base + projectRoute + '.data?index', { method: 'POST', body: form });
const uploaded = (await decode(upload.body, global)).value.data;
assert.ok(uploaded.ok, JSON.stringify(uploaded));
await requestData(projectRoute, { intent: 'saveReferenceDescription', path: uploaded.result.path, description: 'Reference description' });
const imageThumbnail = await fetch(base + '/api/thumbnails/' + uploaded.result.path);
const imageMetadata = await sharp(Buffer.from(await imageThumbnail.arrayBuffer())).metadata();
assert.equal(imageMetadata.width, 480);
assert.equal(imageMetadata.height, 270);
assert.equal((await requestData(projectRoute)).references.find((entry) => entry.name === 'reference.png').description, 'Reference description');
console.log('Thumbnails/upload/description: video JPEG, image 480x270, saved description');

const block = await requestData('/library', { intent: 'createBlock', name: 'Example block', content: { paragraphs: [[{ type: 'text', text: 'Block text' }]] } });
draft.prompt.segments.push({ type: 'block', blockId: block.id });
await requestData(secondRoute, { intent: 'saveDraft', draft });
assert.equal((await requestData('/library')).blocks.find((entry) => entry.id === block.id).usageCount, 1);
await requestData('/library', { intent: 'editBlock', blockID: block.id, name: 'Edited block', content: { paragraphs: [[{ type: 'text', text: 'Changed text' }]] } });
assert.equal((await requestData('/library')).blocks[0].name, 'Edited block');
await requestData('/library', { intent: 'deleteBlock', blockID: block.id });
assert.equal((await requestData('/library')).blocks.length, 0);
console.log('Blocks: create/edit/trash passed, usage count 1');

// SSE の接続を開き、MCP と共有する操作からの通知を確認する
const abort = new AbortController();
const events = await fetch(base + '/api/events', { signal: abort.signal });
assert.equal(events.headers.get('Content-Type')?.split(';')[0], 'text/event-stream');
const reader = events.body.getReader();
await reader.read();
await requestData(secondRoute, { intent: 'saveTakeMemo', takeID: original.id, memo: 'SSE check' });
let eventText = '';
while (!eventText.includes('event: changed')) eventText += new TextDecoder().decode((await reader.read()).value);
abort.abort();
console.log('SSE: changed event received');

await requestData(`${secondRoute}/takes/${original.id}`);
await requestData(projectRoute + '/materials');
await requestData('/approvals');
console.log('Loader routes: project/session/take/materials/library/approvals passed');
console.log(JSON.stringify({ projectsRoot: root, sessionPath: secondPath, projectID: project.id, sessionID: second.id, completed: true }));
