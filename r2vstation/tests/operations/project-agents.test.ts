import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';

import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('project-agents');
let fixtureCount = 0;

/** 一時作品置き場と操作層を作成する。
 * @returns 一時作品置き場と操作層
 */
async function createFixture() {
    const root = path.join(directory, String(fixtureCount++), 'projects');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, path.join(path.dirname(root), 'data'));
    onTestFinished(async () => {
        await sync.close();
    });
    return { operations, root };
}

describe('作品ごとの AGENTS.md 配置と .git フォルダ除外', () => {
    it('新規作品作成時に AGENTS.md のひな形を配置し、ルートと作品の AGENTS.md パスを返す', async () => {
        const { operations, root } = await createFixture();
        await mkdir(path.join(root, '.git'), { recursive: true });
        await writeFile(path.join(root, 'AGENTS.md'), '# Global Rules\n', 'utf8');

        const project = await operations.createProject('Sample Project');
        const listed = await operations.listProjects();
        expect(listed.candidates).not.toContain('.git');
        expect(listed.projects.map((entry) => entry.id)).toEqual([project.id]);

        const guidance = await operations.agentsGuidancePaths(project.id);
        expect(guidance.rootAgentsMdPath).toBe(path.join(root, 'AGENTS.md'));
        expect(guidance.projectAgentsMdPath).toBe(path.join(root, project.path, 'AGENTS.md'));

        const content = await readFile(guidance.projectAgentsMdPath!, 'utf8');
        expect(content).toContain('# Sample Project');
        expect(content).toContain('06_Document/');
    });
});
