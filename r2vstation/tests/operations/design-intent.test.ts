import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { identify } from '~/.server/fs';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { createTempDirectory } from '../helpers/temp';

import type { SessionDesignIntentVersion } from '~/.server/schema';


const directory = await createTempDirectory('design-intent');
let fixtureCount = 0;

/** 一時作品と操作層を組み立て、テストの終了時に追随を閉じる。
 * @returns 作品ルート・追随・操作層・一時作品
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
    return { root, sync, operations, project };
}

describe('セッションの設計意図', () => {
    it('凍結前の版は上書きし、同じ本文は版を上げず、生成の投入で凍結してテイクに版を記録した後は次の版を作る', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'image');
        // 記録のないセッションへの空の保存は、Session.json に設計意図を作らない
        let saved = await f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: '  ', via: 'ui' });
        expect(saved.designIntent).toBeUndefined();
        // 設計意図のないセッションでも投入でき、テイクに版番号を記録しない
        const beforeIntent = await f.operations.reserveGeneration(f.project.id, session.id);
        expect(beforeIntent.designIntentVersion).toBeUndefined();

        saved = await f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: 'Keep the backlight of the reference photo.\n', via: 'mcp' });
        expect(saved.designIntent?.versions).toEqual([expect.objectContaining({ version: 1, isFrozen: false, updatedVia: 'mcp', text: 'Keep the backlight of the reference photo.' })]);
        saved = await f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: 'Keep the backlight. Hide the hands on purpose.', via: 'ui' });
        expect(saved.designIntent?.versions).toEqual([expect.objectContaining({ version: 1, isFrozen: false, updatedVia: 'ui', text: 'Keep the backlight. Hide the hands on purpose.' })]);

        const take = await f.operations.reserveGeneration(f.project.id, session.id);
        expect(take.designIntentVersion).toBe(1);
        saved = (await f.operations.readSession(f.project.id, session.id)).session;
        expect(saved.designIntent?.versions[0].isFrozen).toBe(true);

        // 凍結済みの版と同じ本文なら新しい版を作らず、違う本文なら凍結した版を残して次の版を作る
        saved = await f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: 'Keep the backlight. Hide the hands on purpose.', via: 'mcp' });
        expect(saved.designIntent?.versions).toHaveLength(1);
        saved = await f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: 'Show the hands this time.', via: 'mcp' });
        expect(saved.designIntent?.currentVersion).toBe(2);
        expect(saved.designIntent?.versions.map((version) => [version.version, version.isFrozen, version.text])).toEqual([
            [1, true, 'Keep the backlight. Hide the hands on purpose.'],
            [2, false, 'Show the hands this time.'],
        ]);
        // 生成済みのテイクは、生成した時点の版を指したまま変わらない
        expect(saved.takes.find((entry) => entry.id === take.id)?.designIntentVersion).toBe(1);
        await expect(f.operations.saveSessionDesignIntent(f.project.id, session.id, { text: 'x'.repeat(20001), via: 'mcp' })).rejects.toThrow(/20000文字以内/);
    });

    it('テイクを別のセッションへ移すと、生成時点の設計意図の版を移動先の同じ本文の版へ付け替える', async () => {
        const f = await createFixture();
        const intent = (version: number, text: string, isFrozen: boolean): SessionDesignIntentVersion => ({ version, updatedAt: '2026-12-09T00:00:00.000Z', isFrozen, text, updatedVia: 'ui' });
        const source = await f.operations.createSession(f.project.id, 'Session A');
        const takeID = randomUUID();
        await f.operations.changeSession(f.project.id, source.id, async (session, sessionDirectory) => {
            const filePath = path.join(sessionDirectory, 'Take01.mp4');
            await writeFile(filePath, randomUUID().repeat(64));
            session.designIntent = { currentVersion: 1, versions: [intent(1, 'Quiet wonder at the first sight of the sea.', true)] };
            session.takes.push({
                id: takeID, version: 0, number: 1, origin: 'manual', status: 'completed', createdAt: '2026-12-09T00:00:00Z',
                ratings: { video: null, audio: null }, memo: '', agentMemo: '', file: { name: 'Take01.mp4', identity: await identify(filePath) }, designIntentVersion: 1,
            });
        });
        // 移動先には同じ版番号で別の意図がある
        const target = await f.operations.createSession(f.project.id, 'Session B');
        await f.operations.changeSession(f.project.id, target.id, (session) => { session.designIntent = { currentVersion: 1, versions: [intent(1, 'Lively chase on the beach.', false)] }; });
        await rename(path.join(f.root, source.path, 'Take01.mp4'), path.join(f.root, target.path, 'Take01.mp4'));
        await f.sync.scanProject(f.project.path);
        const moved = (await f.operations.openProject(f.project.id)).sessions.find((session) => session.id === target.id)!;
        expect(moved.takes.find((entry) => entry.id === takeID)?.designIntentVersion).toBe(2);
        // 移動先の現行版は変えず、移動したテイクの意図を凍結した複製として追加する
        expect(moved.designIntent?.currentVersion).toBe(1);
        expect(moved.designIntent?.versions.map((version) => [version.version, version.isFrozen, version.text])).toEqual([
            [1, false, 'Lively chase on the beach.'],
            [2, true, 'Quiet wonder at the first sight of the sea.'],
        ]);

        // 設計意図のないセッションへ移すと、移動したテイクの版を現行版として作る
        const third = await f.operations.createSession(f.project.id, 'Session C');
        await rename(path.join(f.root, target.path, 'Take01.mp4'), path.join(f.root, third.path, 'Take01.mp4'));
        await f.sync.scanProject(f.project.path);
        const created = (await f.operations.openProject(f.project.id)).sessions.find((session) => session.id === third.id)!;
        expect(created.takes.find((entry) => entry.id === takeID)?.designIntentVersion).toBe(1);
        expect(created.designIntent).toEqual({ currentVersion: 1, versions: [expect.objectContaining({ version: 1, isFrozen: true, text: 'Quiet wonder at the first sight of the sea.' })] });
    });
});
