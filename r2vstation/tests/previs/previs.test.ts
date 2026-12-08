import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { PrevisStudio } from '~/.server/previs';
import { createPrevisLeaderService, requestPrevisRender } from '~/.server/previs-renderer';
import { folderSchema, worldSchema } from '~/.server/schema';
import { FileSync } from '~/.server/sync';

import { createTempDirectory } from '../helpers/temp';

import type { HeadlessBrowser } from '~/.server/headless-browser';
import type { PrevisRenderOutput } from '~/.server/previs-renderer';
import type { LeaderServiceContext } from '~/.server/services';
import type { PrevisCaptureResult, PrevisCaptureSpec } from '~/previs/previs-shot';


const directory = await createTempDirectory('previs');
let fixtureCount = 0;

/**
 * 1ch のグレースケール PNG を作る (描画結果の代わり)
 *
 * @param value 全画素の値
 * @returns PNG
 */
async function grayPng(value: number): Promise<Buffer> {
    return sharp(Buffer.alloc(4 * 2, value), { raw: { width: 4, height: 2, channels: 1 } }).png().toBuffer();
}

/**
 * 一時作品置き場・操作層・描画の回数を数える偽の描画処理で、3D プリビズの操作層を作る
 *
 * @returns 操作層と作品フォルダと描画の呼び出し記録
 */
async function createFixture() {
    const root = path.join(directory, String(fixtureCount++), 'projects');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, path.join(path.dirname(root), 'data'));
    onTestFinished(async () => {
        await sync.close();
    });
    const project = await operations.createProject('Sample Project');
    const projectDirectory = path.join(root, project.path);
    // 描画のたびに別の画像を返し、どのリビジョンがどの描画の結果かを見分けられるようにする
    const renderer = vi.fn(async (_spec: PrevisCaptureSpec): Promise<PrevisRenderOutput> => {
        const count = renderer.mock.calls.length;
        return { color: await grayPng(count), depth: await grayPng(200 + count) };
    });
    const previs = new PrevisStudio(operations, renderer);
    return { operations, previs, project, projectDirectory, renderer };
}

describe('3D プリビズのワールドとショットの正本', () => {
    it('ワールドの配置を保存し直しても保存済みのショットとキャラクターの上書きを消さない', async () => {
        const { previs, project, projectDirectory } = await createFixture();
        // Vコンテに保存されていた作品別のキャラクターの上書きは、ワールドを作るときに取り込む
        await mkdir(path.join(projectDirectory, '03_Previs'), { recursive: true });
        await writeFile(path.join(projectDirectory, '03_Previs/VCon.json'), JSON.stringify({ schemaVersion: 1, characterOverrides: { 'Character A': { heightCm: 148 } } }));
        const world = await previs.saveWorld(project.id, { name: 'Room', characters: [{ id: 'c1', characterName: 'Character A', position: [0, 0, 0], rotationY: 0 }] });
        expect(world.characterOverrides).toEqual({ 'Character A': { heightCm: 148 } });

        const shot = await previs.upsertShot(project.id, world.id, { name: 'Wide', camera: { fovMm: 24 } });
        expect(shot.camera.fovMm).toBe(24);

        // 旧 MCP のように既定値で埋めた入力 (shots: [] と characterOverrides: {}) でも、ショットと上書きは残る
        await previs.saveWorld(project.id, {
            id: world.id, name: 'Room', objects: [{ id: 'desk', name: 'Desk', kind: 'box', position: [1, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }],
            shots: [], characterOverrides: {},
        });
        // キャラクターの上書きは名前ごとに指定した項目だけを足す
        const saved = await previs.saveWorld(project.id, { id: world.id, characterOverrides: { 'Character A': { color: '#112233' } } });
        expect(saved.shots.map((item) => item.id)).toEqual([shot.id]);
        expect(saved.objects.map((item) => item.id)).toEqual(['desk']);
        expect(saved.characterOverrides).toEqual({ 'Character A': { heightCm: 148, color: '#112233' } });
        // VCon.json を後から変えても、取り込み済みのワールドは VCon.json に依存しない
        await writeFile(path.join(projectDirectory, '03_Previs/VCon.json'), JSON.stringify({ schemaVersion: 1, characterOverrides: { 'Character A': { heightCm: 190 } } }));
        expect((await previs.resolveCharacters(await previs.readWorld(project.id, world.id)))[0].heightCm).toBe(148);
    });

    it('ショットは指定した id だけを更新し、同じ内容の再送ではファイルに触れない', async () => {
        const { previs, project, projectDirectory } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        const first = await previs.upsertShot(project.id, world.id, { id: 'a', name: 'A' });
        const second = await previs.upsertShot(project.id, world.id, { id: 'b', name: 'B', camera: { fovMm: 85 } });
        await previs.upsertShot(project.id, world.id, { id: 'a', camera: { fovMm: 50 } });
        const worldPath = path.join(projectDirectory, '03_Previs/Worlds/Room/World.json');
        const before = await readFile(worldPath, 'utf8');
        await previs.upsertShot(project.id, world.id, { id: 'a', camera: { fovMm: 50 } });
        expect(await readFile(worldPath, 'utf8')).toBe(before);

        const saved = worldSchema.parse(JSON.parse(before));
        expect(saved.shots.map((shot) => [shot.id, shot.name, shot.camera.fovMm])).toEqual([['a', 'A', 50], ['b', 'B', 85]]);
        expect(saved.shots[1].updatedAt).toBe(second.updatedAt);
        expect(saved.shots[0].camera.position).toEqual(first.camera.position);
    });

    it('手で複製して id が重複したワールドは、先に見つかった方を選ばずに理由付きで拒否する', async () => {
        const { previs, project, projectDirectory } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        await cp(path.join(projectDirectory, '03_Previs/Worlds/Room'), path.join(projectDirectory, '03_Previs/Worlds/Room - Copy'), { recursive: true });

        const listed = await previs.listWorlds(project.id);
        expect(listed.map((entry) => entry.duplicateIdFolders)).toEqual(expect.arrayContaining([['Room - Copy'], ['Room']]));
        await expect(previs.readWorld(project.id, world.id)).rejects.toThrow(/Room - Copy/);
        await expect(previs.upsertShot(project.id, world.id, { name: 'A' })).rejects.toThrow(/複数のフォルダ/);
        await expect(previs.saveWorld(project.id, { id: world.id, description: 'x' })).rejects.toThrow(/複数のフォルダ/);
    });
});

describe('3D プリビズのショットの書き出し', () => {
    it('同じ設定の再撮影は描画せずに既存の画像を返し、設定を変えると次のリビジョンへ書き出す', async () => {
        const { previs, project, projectDirectory, renderer } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        const shot = await previs.upsertShot(project.id, world.id, { id: 'wide', name: 'Wide Shot' });

        const first = await previs.renderShot(project.id, world.id, shot.id);
        expect(first).toMatchObject({ colorPath: '03_Previs/Exports/Room_Wide_Shot_r01.png', depthPath: '03_Previs/Exports/Room_Wide_Shot_r01_depth.png', revision: 1, isReused: false, isShotUpdated: true });
        expect(await readFile(path.join(projectDirectory, first.depthPath))).toEqual(await grayPng(201));

        // 同じ設定の再送は描画しない
        const again = await previs.renderShot(project.id, world.id, shot.id);
        expect(again).toMatchObject({ revision: 1, isReused: true, signature: first.signature });
        expect(renderer).toHaveBeenCalledTimes(1);

        // force は同じ設定でも描き直し、既存の画像は上書きしない
        const forced = await previs.renderShot(project.id, world.id, shot.id, { force: true });
        expect(forced.revision).toBe(2);
        expect(await readFile(path.join(projectDirectory, first.colorPath))).toEqual(await grayPng(1));

        // カメラを変えるとシグネチャが変わり、次のリビジョンになる
        await previs.upsertShot(project.id, world.id, { id: shot.id, camera: { fovMm: 85 } });
        const changed = await previs.renderShot(project.id, world.id, shot.id);
        expect(changed.revision).toBe(3);
        expect(changed.signature).not.toBe(first.signature);

        // 元のカメラへ戻すと、同じ設定の最新の画像 (r02) を使い回す
        await previs.upsertShot(project.id, world.id, { id: shot.id, camera: { fovMm: shot.camera.fovMm } });
        const reverted = await previs.renderShot(project.id, world.id, shot.id);
        expect(reverted).toMatchObject({ revision: 2, isReused: true, isShotUpdated: true });
        expect(renderer).toHaveBeenCalledTimes(3);
        const saved = await previs.readWorld(project.id, world.id);
        expect(saved.shots[0].outputs).toMatchObject({ revision: 2, colorPath: forced.colorPath, depthPath: forced.depthPath, signature: first.signature });

        // 来歴に、どのワールドのどのショットの何番目の描画かと、書き出した時点の内容のハッシュを記録する
        const folder = folderSchema.parse(JSON.parse(await readFile(path.join(projectDirectory, '03_Previs/Exports/R2VStation.Folder.json'), 'utf8')));
        const contentHash = expect.stringMatching(/^[0-9a-f]{64}$/);
        expect(folder.files.map((file) => [file.name, file.derivedFrom?.tool, file.derivedFrom?.settings])).toEqual([
            ['Room_Wide_Shot_r01.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 1, signature: first.signature, kind: 'color', contentHash }],
            ['Room_Wide_Shot_r01_depth.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 1, signature: first.signature, kind: 'depth', contentHash }],
            ['Room_Wide_Shot_r02.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 2, signature: first.signature, kind: 'color', contentHash }],
            ['Room_Wide_Shot_r02_depth.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 2, signature: first.signature, kind: 'depth', contentHash }],
            ['Room_Wide_Shot_r03.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 3, signature: changed.signature, kind: 'color', contentHash }],
            ['Room_Wide_Shot_r03_depth.png', 'previs', { worldId: world.id, shotId: 'wide', revision: 3, signature: changed.signature, kind: 'depth', contentHash }],
        ]);
        expect(await previs.findShotByExport(project.id, changed.colorPath)).toEqual({ worldId: world.id, shotId: 'wide' });
        // 一時ファイルを残さない
        expect((await readdir(path.join(projectDirectory, '03_Previs/Exports'))).filter((name) => name.startsWith('.r2vtmp-'))).toEqual([]);
    });

    it('手で置いた同名の画像があればリビジョンを進め、中身を書き換えられた画像は描き直す', async () => {
        const { previs, project, projectDirectory, renderer } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        const shot = await previs.upsertShot(project.id, world.id, { id: 'a', name: 'A' });
        await mkdir(path.join(projectDirectory, '03_Previs/Exports'), { recursive: true });
        await writeFile(path.join(projectDirectory, '03_Previs/Exports/Room_A_r01_depth.png'), 'manual');

        const first = await previs.renderShot(project.id, world.id, shot.id);
        expect(first.revision).toBe(2);
        expect(await readFile(path.join(projectDirectory, '03_Previs/Exports/Room_A_r01_depth.png'), 'utf8')).toBe('manual');

        // 片方の画像の中身を手で書き換えた成果物は使い回さない
        await writeFile(path.join(projectDirectory, first.depthPath), 'replaced by hand');
        const second = await previs.renderShot(project.id, world.id, shot.id);
        expect(second).toMatchObject({ revision: 3, isReused: false });
        expect(renderer).toHaveBeenCalledTimes(2);
    });

    it('描画中にショットが変わったら、古い設定の画像を最新として記録しない', async () => {
        const { operations, project } = await createFixture();
        const renderer = vi.fn(async (): Promise<PrevisRenderOutput> => {
            // 描画を待つ間に、人が別のアングルへ変えた
            await previs.upsertShot(project.id, worldId, { id: 'a', camera: { fovMm: 135 } });
            return { color: await grayPng(1), depth: await grayPng(2) };
        });
        const previs = new PrevisStudio(operations, renderer);
        const worldId = (await previs.saveWorld(project.id, { name: 'Room' })).id;
        await previs.upsertShot(project.id, worldId, { id: 'a', name: 'A' });

        const result = await previs.renderShot(project.id, worldId, 'a');
        expect(result).toMatchObject({ revision: 1, isShotUpdated: false });
        expect((await previs.readWorld(project.id, worldId)).shots[0].outputs).toBeUndefined();
    });

    it('ワールドの .glb が欠けていれば、代わりの箱で描かずに欠けたアセット名を返す', async () => {
        const { previs, project, renderer } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room', objects: [{ id: 'chair', name: 'Chair', kind: 'glb', assetPath: 'Assets/chair.glb', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }] });
        await previs.upsertShot(project.id, world.id, { id: 'a' });
        await expect(previs.renderShot(project.id, world.id, 'a')).rejects.toThrow(/Assets\/chair\.glb/);
        expect(renderer).not.toHaveBeenCalled();
    });

    it('外したショットは元の位置へ戻せる', async () => {
        const { previs, project } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        for (const id of ['a', 'b', 'c']) await previs.upsertShot(project.id, world.id, { id });
        const removed = await previs.deleteShot(project.id, world.id, 'b');
        expect((await previs.readWorld(project.id, world.id)).shots.map((shot) => shot.id)).toEqual(['a', 'c']);
        await previs.restoreShot(project.id, world.id, removed.shot, removed.index);
        expect((await previs.readWorld(project.id, world.id)).shots.map((shot) => shot.id)).toEqual(['a', 'b', 'c']);
    });

    it('末尾のショットを外してから新しいショットを作っても、外したショットの ID を使い回さない', async () => {
        const { previs, project } = await createFixture();
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        await previs.upsertShot(project.id, world.id, {});
        const last = await previs.upsertShot(project.id, world.id, {});
        const rendered = await previs.renderShot(project.id, world.id, last.id);
        const removed = await previs.deleteShot(project.id, world.id, last.id);

        const created = await previs.upsertShot(project.id, world.id, {});
        expect(created.id).not.toBe(last.id);
        // 外したショットの画像の来歴は、新しいショットではなく外したショットを指したまま
        expect(await previs.findShotByExport(project.id, rendered.colorPath)).toEqual({ worldId: world.id, shotId: last.id });
        // 外したショットを元に戻せる
        await previs.restoreShot(project.id, world.id, removed.shot, removed.index);
        expect((await previs.readWorld(project.id, world.id)).shots.map((shot) => shot.id)).toEqual([expect.any(String), last.id, created.id]);
    });

    it('ファイルの身元の指紋が読まない範囲だけを上書きした画像も、同じ設定では使い回さない', async () => {
        const { operations, project, projectDirectory } = await createFixture();
        // 実際の書き出しと同じく数百 KB の画像 (身元の指紋は先頭・中間・末尾の 64KB ずつしか読まない)
        const renderer = vi.fn(async (): Promise<PrevisRenderOutput> => ({ color: Buffer.alloc(400 * 1024, 1), depth: Buffer.alloc(400 * 1024, 2) }));
        const previs = new PrevisStudio(operations, renderer);
        const world = await previs.saveWorld(project.id, { name: 'Room' });
        await previs.upsertShot(project.id, world.id, { id: 'a', name: 'A' });
        const first = await previs.renderShot(project.id, world.id, 'a');

        // 同じ大きさのまま、指紋が読まない 100KB 付近だけを書き換える
        const depthPath = path.join(projectDirectory, first.depthPath);
        const edited = await readFile(depthPath);
        edited[100 * 1024] = 9;
        await writeFile(depthPath, edited);

        const second = await previs.renderShot(project.id, world.id, 'a');
        expect(second).toMatchObject({ revision: 2, isReused: false });
        expect(renderer).toHaveBeenCalledTimes(2);
    });

    it('VCon.json の上書きをまだ取り込んでいないワールドも、読むときから同じ外観で描き、初回の保存の後も同じ画像を使い回す', async () => {
        const { previs, project, projectDirectory, renderer } = await createFixture();
        await mkdir(path.join(projectDirectory, '03_Previs/Worlds/Legacy'), { recursive: true });
        await writeFile(path.join(projectDirectory, '03_Previs/VCon.json'), JSON.stringify({ schemaVersion: 1, characterOverrides: { 'Character A': { heightCm: 140 } } }));
        // characterOverrides を持たない、以前の形式の World.json
        await writeFile(path.join(projectDirectory, '03_Previs/Worlds/Legacy/World.json'), JSON.stringify({
            schemaVersion: 1, id: 'legacy', name: 'Legacy', characters: [{ id: 'c1', characterName: 'Character A', position: [0, 0, 0], rotationY: 0 }],
            shots: [{ id: 'a', name: 'A', camera: { position: [0, 1.5, 3], target: [0, 1, 0], fovMm: 35, fStop: 2.8, focusDistance: 3, bokehStrength: 1, exposureEv: 0, panFocus: false }, output: { width: 4, height: 2 }, depth: { nearMeters: 0.3, farMeters: 20 }, updatedAt: '2026-12-01T00:00:00.000Z' }],
        }));
        expect((await previs.resolveCharacters(await previs.readWorld(project.id, 'legacy')))[0].heightCm).toBe(140);
        const first = await previs.renderShot(project.id, 'legacy', 'a');
        expect(renderer.mock.calls[0][0].characters[0].heightCm).toBe(140);

        // 描画に関わらない説明の保存で、VCon.json の上書きを World.json へ取り込む
        await previs.saveWorld(project.id, { id: 'legacy', description: 'Updated' });
        expect(JSON.parse(await readFile(path.join(projectDirectory, '03_Previs/Worlds/Legacy/World.json'), 'utf8')).characterOverrides).toEqual({ 'Character A': { heightCm: 140 } });
        expect(await previs.renderShot(project.id, 'legacy', 'a')).toMatchObject({ isReused: true, signature: first.signature });
        expect(renderer).toHaveBeenCalledTimes(1);
    });

    it('同じ id の新しいワールドを同時に保存しても、フォルダを1つだけ作る', async () => {
        const { previs, project } = await createFixture();
        await Promise.all([
            previs.saveWorld(project.id, { id: 'same', name: 'Room' }),
            previs.saveWorld(project.id, { id: 'same', name: 'Room', description: 'Second' }),
        ]);
        const worlds = await previs.listWorlds(project.id);
        expect(worlds.map((entry) => [entry.id, entry.folder, entry.description])).toEqual([['same', 'Room', 'Second']]);
    });
});

describe('3D プリビズの描画ジョブのリーダーへの委譲', () => {
    it('依頼したジョブをリーダーが previs 専用タブで描画し、深度を 1ch のグレースケール PNG で返す', async () => {
        const dataDirectory = path.join(directory, 'leader-data');
        const roles: string[] = [];
        // 描画ページの代わりに、上の行が白・下の行が黒の深度を返す
        const page = {
            url: () => 'http://127.0.0.1:10600/previs-capture',
            goto: vi.fn(),
            evaluate: vi.fn(async (): Promise<PrevisCaptureResult> => ({
                colorPngBase64: (await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer()).toString('base64'),
                depthGrayBase64: Buffer.from([255, 255, 0, 0]).toString('base64'),
                width: 2,
                height: 2,
            })),
        };
        const browser = {
            run: async (_signal: AbortSignal, operation: (target: typeof page) => Promise<unknown>, role: string) => {
                roles.push(role);
                return operation(page);
            },
        } as unknown as HeadlessBrowser;
        const service = createPrevisLeaderService();
        await service.start({ browser, dataDirectory, port: 10600 } as LeaderServiceContext);
        onTestFinished(() => service.stop());

        const spec = { shot: { output: { width: 2, height: 2 } } } as PrevisCaptureSpec;
        const output = await requestPrevisRender(dataDirectory, spec);
        expect(roles).toEqual(['previs']);
        // ページのスクリプトが公開した描画関数を呼べるよう、分離されていない実行環境で評価する
        expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), spec, undefined, false);
        expect(await sharp(output.depth).metadata()).toMatchObject({ channels: 1, depth: 'uchar', format: 'png' });
        const depth = await sharp(output.depth).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
        expect([...depth.data]).toEqual([255, 255, 0, 0]);
        expect((await sharp(output.color).metadata()).width).toBe(2);
        // 依頼が終わったらジョブのファイルを残さない
        expect(await readdir(path.join(dataDirectory, 'previs-jobs'))).toEqual([]);
    });

    it('リーダーで描画に失敗したら、その理由を依頼側へ返す', async () => {
        const dataDirectory = path.join(directory, 'leader-failure');
        const browser = { run: async () => { throw new Error('3D アセットを読み込めませんでした (Assets/x.glb)。'); } } as unknown as HeadlessBrowser;
        const service = createPrevisLeaderService();
        await service.start({ browser, dataDirectory, port: 10600 } as LeaderServiceContext);
        onTestFinished(() => service.stop());
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        await expect(requestPrevisRender(dataDirectory, { shot: { output: { width: 2, height: 2 } } } as PrevisCaptureSpec)).rejects.toThrow('Assets/x.glb');
    });
});
