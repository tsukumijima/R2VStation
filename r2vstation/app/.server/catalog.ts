import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { fileConcurrency, mapConcurrent, readJSON, resolveInside } from '~/.server/fs';
import { projectSchema, sessionSchema, type Project, type Session } from '~/.server/schema';

export const projectFolders = ['01_Project', '02_Reference', '03_Previs', '04_Media', '05_Export', '06_Document'];
export const projectSubfolders = [
    '02_Reference/Location', '02_Reference/Look', '02_Reference/Motion', '02_Reference/Other',
    '04_Media/Generated/Images', '04_Media/Generated/Videos',
    '04_Media/Camera', '04_Media/Voice', '04_Media/SoundEffect', '04_Media/Music',
];
export type ProjectEntry = Project & { path: string; missingFolders: string[] };
export type SessionEntry = { path: string; data: Session };

/** Session.json の mtimeMs ベースのインメモリキャッシュ (同一ファイルの重複読込・Zod 検証を省く) */
const sessionJsonCache = new Map<string, { mtimeMs: bigint; size: bigint; ino: bigint; data: Session }>();
const sessionReadErrors = new Map<string, string>();

/** Session.json を含まないことが明確なフォルダ名 (再帰走査を打ち切って高速化する) */
const SESSION_SKIP_DIRS = new Set([
    '01_Project', '02_Reference', '03_Previs', '05_Export', '06_Document',
    'Rejected', 'Assets', 'Exports', 'Camera', 'Voice', 'SoundEffect', 'Music',
]);

/** Session.json を mtimeMs キャッシュ付きで読み込む。
 * @param filePath Session.json の絶対パス
 * @param shouldClone 呼び出し元でデータを書き換える場合に複製するか
 * @returns 検証済みのセッションデータ
 */
async function readSessionCached(filePath: string, shouldClone: boolean): Promise<Session> {
    const info = await stat(filePath, { bigint: true });
    const cached = sessionJsonCache.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.ino === info.ino) {
        return shouldClone ? structuredClone(cached.data) : cached.data;
    }
    const data = await readJSON(filePath, sessionSchema);
    sessionJsonCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, data });
    return shouldClone ? structuredClone(data) : data;
}

/** 作品フォルダ配下の Session.json だけを並列走査で列挙する (不要な大量メディアフォルダは掘らない)。
 * @param directory 走査するディレクトリ
 * @param depth 現在の深さ
 * @returns 見つかった Session.json の絶対パス一覧
 */
async function findSessionJsonFiles(directory: string, depth = 0): Promise<string[]> {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch { return []; }
    const found: string[] = [];
    const subdirs: string[] = [];
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile() && entry.name === 'Session.json') {
            found.push(path.join(directory, entry.name));
        } else if (entry.isDirectory() && !SESSION_SKIP_DIRS.has(entry.name) && depth < 5) {
            subdirs.push(path.join(directory, entry.name));
        }
    }
    if (subdirs.length > 0) {
        const nested = await Promise.all(subdirs.map((sub) => findSessionJsonFiles(sub, depth + 1)));
        for (const list of nested) found.push(...list);
    }
    return found;
}

/** 作品をファイルから列挙する。
 * @param root 作品ルート
 * @returns 作品一覧と作品として開けるフォルダ
 */
export async function listProjects(root: string): Promise<{ projects: ProjectEntry[]; candidates: string[] }> {
    const projects: ProjectEntry[] = [];
    const candidates: string[] = [];
    // 作品の認定は JSON の存在で行い、表示名から身元を推測しない
    const entries = await readdir(root, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
        if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === 'Library' || entry.name.startsWith('.')) return;
        const directory = path.join(root, entry.name);
        const children = await readdir(directory);
        if (children.includes('R2VStation.json')) {
            const data = await readJSON(await resolveInside(root, path.join(entry.name, 'R2VStation.json')), projectSchema);
            projects.push({ ...data, path: entry.name, missingFolders: projectFolders.filter((name) => !children.includes(name)) });
        } else if (/^\d{6}_/.test(entry.name)) candidates.push(entry.name);
    }));
    projects.sort((a, b) => a.path.localeCompare(b.path));
    candidates.sort();
    return { projects, candidates };
}

/** 改名されたフォルダも含め、作品配下のセッションを列挙する。
 * @param directory 作品の絶対パス
 * @param options clone を false にすると読み取り専用用途でキャッシュの複製を省く
 * @returns パスと正本の組
 */
export async function listSessions(directory: string, options: { clone?: boolean } = {}): Promise<SessionEntry[]> {
    const shouldClone = options.clone !== false;
    const files = await findSessionJsonFiles(directory);
    files.sort();
    // セッションが多い作品でも Session.json を同時に開きすぎないよう、同時実行数を絞る
    const entries = await mapConcurrent(files, fileConcurrency, async (filePath) => {
        try {
            const data = await readSessionCached(filePath, shouldClone);
            sessionReadErrors.delete(filePath);
            return { path: path.dirname(filePath), data };
        } catch (error) {
            // 破損した正本はそのまま残し、他のセッションは引き続き処理する
            const message = String(error);
            if (sessionReadErrors.get(filePath) !== message) console.error('Cannot read session', filePath, error);
            sessionReadErrors.set(filePath, message);
            return undefined;
        }
    });
    return entries.filter((entry) => entry !== undefined);
}
