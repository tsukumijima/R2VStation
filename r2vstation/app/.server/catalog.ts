import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { readJSON, resolveInside, walk } from '~/.server/fs';
import { projectSchema, sessionSchema, type Project, type Session } from '~/.server/schema';

export const projectFolders = ['01_Storyboard', '02_Reference', '03_Project', '04_Render', '05_Media', '06_Export', '07_Document'];
export const projectSubfolders = [
    '02_Reference/Location', '02_Reference/Look', '02_Reference/Motion', '02_Reference/Other',
    '05_Media/Generated/Images', '05_Media/Generated/Videos',
    '05_Media/Camera', '05_Media/Voice', '05_Media/SoundEffect', '05_Media/Music',
];
export type ProjectEntry = Project & { path: string; missingFolders: string[] };
export type SessionEntry = { path: string; data: Session };

/** 作品をファイルから列挙する。
 * @param root 作品ルート
 * @returns 作品一覧と作品として開けるフォルダ
 */
export async function listProjects(root: string): Promise<{ projects: ProjectEntry[]; candidates: string[] }> {
    const projects: ProjectEntry[] = [];
    const candidates: string[] = [];
    // 作品の認定は JSON の存在で行い、表示名から身元を推測しない
    for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === 'Library') continue;
        const directory = path.join(root, entry.name);
        const children = await readdir(directory);
        if (children.includes('R2VStation.json')) {
            const data = await readJSON(await resolveInside(root, path.join(entry.name, 'R2VStation.json')), projectSchema);
            projects.push({ ...data, path: entry.name, missingFolders: projectFolders.filter((name) => !children.includes(name)) });
        } else if (/^\d{6}_/.test(entry.name)) candidates.push(entry.name);
    }
    return { projects, candidates };
}

/** 改名されたフォルダも含め、作品配下のセッションを列挙する。
 * @param directory 作品の絶対パス
 * @returns パスと正本の組
 */
export async function listSessions(directory: string): Promise<SessionEntry[]> {
    const result: SessionEntry[] = [];
    for (const filePath of await walk(directory)) {
        if (path.basename(filePath) !== 'Session.json') continue;
        result.push({ path: path.dirname(filePath), data: await readJSON(filePath, sessionSchema) });
    }
    return result;
}
