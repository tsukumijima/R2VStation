import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { createTempDirectory } from '../helpers/temp';

import type { Take } from '~/.server/schema';


const directory = await createTempDirectory('take-viewed');
let fixtureCount = 0;

/** 一時作品と操作層を組み立て、テストの終了時に監視を閉じる。
 * @returns 一時作品と操作層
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
    return { operations, project };
}

describe('生成完了テイクの未確認フラグ', () => {
    it('MCP 相当の評価・エージェント感想では未確認が消えず、人間の確認操作でのみ解除される', async () => {
        const { operations, project } = await createFixture();
        const session = await operations.createSession(project.id, 'Sample Session', undefined, 'video');
        const takeA = randomUUID();
        const takeB = randomUUID();
        const takeC = randomUUID();
        const engine = { ...session.draft.engine, draft: false };
        await operations.changeSession(project.id, session.id, (data) => {
            for (const [index, id] of [takeA, takeB, takeC].entries()) {
                data.takes.push({
                    id,
                    version: 0,
                    number: index + 1,
                    origin: 'generated',
                    engine,
                    status: 'completed',
                    isUnviewed: true,
                    createdAt: new Date().toISOString(),
                    ratings: { video: null, audio: null },
                    memo: '',
                    agentMemo: '',
                } as Take);
            }
        });

        // MCP 相当の操作 (markViewed なし) やエージェント感想の保存では未確認が残る
        await operations.rateTakes(project.id, session.id, [takeA], { video: 5 });
        await operations.saveTakeMemo(project.id, session.id, takeA, 'Agent review', 'agentMemo');
        await operations.saveTakeMemo(project.id, session.id, takeA, 'Agent review 2', 'agentMemo', { markViewed: true });
        let current = (await operations.readSession(project.id, session.id)).session;
        expect(current.takes.find((item) => item.id === takeA)?.isUnviewed).toBe(true);

        // 再生などによる明示的な確認で未確認が解除される
        await operations.markTakesViewed(project.id, session.id, [takeA]);
        current = (await operations.readSession(project.id, session.id)).session;
        expect(current.takes.find((item) => item.id === takeA)?.isUnviewed).toBeUndefined();
        expect(current.takes.find((item) => item.id === takeB)?.isUnviewed).toBe(true);

        // 画面からの人間による評価と人間の感想保存でも未確認が解除される
        await operations.rateTakes(project.id, session.id, [takeB], { video: 4 }, { markViewed: true });
        await operations.saveTakeMemo(project.id, session.id, takeC, 'Human note', 'memo', { markViewed: true });
        current = (await operations.readSession(project.id, session.id)).session;
        expect(current.takes.find((item) => item.id === takeB)?.isUnviewed).toBeUndefined();
        expect(current.takes.find((item) => item.id === takeC)?.isUnviewed).toBeUndefined();
    });
});
