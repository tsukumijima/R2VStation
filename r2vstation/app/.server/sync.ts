import { EventEmitter } from 'node:events';
import { mkdir, readdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

import { watch, type FSWatcher } from 'chokidar';

import { listProjects, listSessions, type SessionEntry } from '~/.server/catalog';
import { identify, readJSON, resolveInside, sameFile, serialize, videoExtensions, walk, writeJSON } from '~/.server/fs';
import { folderSchema, sessionSchema, type FileIdentity, type Folder, type Take } from '~/.server/schema';

type LocatedFile = { path: string; identity: FileIdentity; session: SessionEntry };

/** 作品ルートを監視し、通知を合図に正本を読み直す。起動は server.js が所有する。 */
export class FileSync {
    readonly events = new EventEmitter();
    private watcher?: FSWatcher;
    private timer?: ReturnType<typeof setTimeout>;
    private dirtyProjects = new Set<string>();
    private isLibraryDirty = false;
    private isRootDirty = false;

    /**
     * @param root 作品ルート
     */
    constructor(readonly root: string) {}

    /** 起動時の全走査後に1つの監視を開始する。 */
    async start(): Promise<void> {
        await mkdir(this.root, { recursive: true });
        this.watcher = watch(this.root, { ignoreInitial: true, followSymlinks: false, ignored: /(^|[/\\])\./ });
        this.watcher.on('all', (_event, filePath) => {
            const relative = path.relative(this.root, filePath);
            const top = relative.split(path.sep)[0];
            if (top === 'Library') this.isLibraryDirty = true;
            else if (top) this.dirtyProjects.add(top);
            this.isRootDirty = true;
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => { void this.flush().catch((error) => console.error('Reconciliation failed', error)); }, 200);
        });
        this.watcher.on('error', (error) => console.error('File watcher failed', error));
        await new Promise<void>((resolve) => this.watcher!.once('ready', resolve));
        await this.scanAll();
        console.log('File watcher started: 1');
    }

    /** 全作品と共有素材を走査する。 */
    async scanAll(): Promise<void> {
        const { projects } = await listProjects(this.root);
        for (const project of projects) await this.scanProject(project.path);
        const library = await resolveInside(this.root, 'Library');
        await serialize(library, () => this.scanFolders(library));
    }

    /** 変更された作品をまとめて走査する。 */
    private async flush(): Promise<void> {
        const directories = [...this.dirtyProjects];
        const isLibraryDirty = this.isLibraryDirty;
        const isRootDirty = this.isRootDirty;
        this.dirtyProjects.clear();
        this.isLibraryDirty = false;
        this.isRootDirty = false;
        const { projects } = await listProjects(this.root);
        // セッション間の移動は作品単位で全体を突き合わせる
        for (const project of projects.filter((entry) => directories.includes(entry.path))) await this.scanProject(project.path);
        if (isLibraryDirty) {
            const library = await resolveInside(this.root, 'Library');
            await serialize(library, () => this.scanFolders(library));
        }
        if (isRootDirty) this.notify();
    }

    /** 作品全体で身元を突き合わせ、セッションとフォルダの記録を更新する。
     * @param relativePath 作品ルートからの相対パス
     */
    async scanProject(relativePath: string): Promise<void> {
        const directory = await resolveInside(this.root, relativePath);
        await serialize(directory, async () => {
            const sessions = await listSessions(directory);
            const original = new Map(sessions.map((session) => [session.path, JSON.stringify(session.data)]));
            const files: LocatedFile[] = [];
            const derived = new Set<string>();
            // 派生物はフォルダの来歴に記録された身元から除外する
            for (const filePath of await walk(directory)) {
                if (path.basename(filePath) !== 'R2VStation.Folder.json') continue;
                const folder = await readJSON(filePath, folderSchema);
                for (const file of folder.files) {
                    if (file.derivedFrom) derived.add(`${file.identity.dev}:${file.identity.ino}`);
                }
            }
            for (const session of sessions) {
                for (const subdirectory of [session.path, path.join(session.path, 'Rejected')]) {
                    let names: string[];
                    try {
                        names = await readdir(await resolveInside(this.root, path.relative(this.root, subdirectory)));
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                        throw error;
                    }
                    for (const name of names) {
                        if (!videoExtensions.has(path.extname(name).toLowerCase())) continue;
                        const filePath = await resolveInside(this.root, path.relative(this.root, path.join(subdirectory, name)));
                        if (!(await stat(filePath)).isFile()) continue;
                        const identity = await identify(filePath);
                        if (!derived.has(`${identity.dev}:${identity.ino}`)) files.push({ path: filePath, identity, session });
                    }
                }
            }
            const records = sessions.flatMap((session) => session.data.takes.filter((take) => take.file).map((take) => ({ session, take })));
            const matched = new Map<Take, LocatedFile>();
            const used = new Set<LocatedFile>();
            // 全件のファイル ID を先に確定し、複製が指紋の補完へ紛れ込むのを防ぐ
            for (const { take } of records) {
                const file = files.find((candidate) => !used.has(candidate) && sameFile(take.file!.identity, candidate.identity));
                if (file) { matched.set(take, file); used.add(file); }
            }
            for (const { take } of records) {
                if (matched.has(take)) continue;
                const candidates = files.filter((file) => !used.has(file) && file.identity.fingerprint === take.file!.identity.fingerprint);
                const hasExistingMatch = [...matched.values()].some((file) => file.identity.fingerprint === take.file!.identity.fingerprint);
                if (candidates.length === 1 && !hasExistingMatch) { matched.set(take, candidates[0]); used.add(candidates[0]); }
            }
            // 見つかった場所へ記録とタイルを移し、消えたファイルは削除済みとして残す
            for (const { session, take } of records) {
                const file = matched.get(take);
                if (!file) {
                    if (take.status === 'completed') take.status = 'deleted';
                    continue;
                }
                if (session !== file.session) {
                    session.data.takes = session.data.takes.filter((entry) => entry !== take);
                    file.session.data.takes.push(take);
                }
                if (take.tile) {
                    let oldTile = path.join(session.path, take.tile.name);
                    const newTile = path.join(path.dirname(file.path), path.parse(file.path).name + '_tile.jpg');
                    if (oldTile !== newTile) {
                        try {
                            // 手でタイルも動かされた場合は、記録と同じ身元の現在地を探す
                            try { await stat(oldTile); }
                            catch (error) {
                                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                                for (const candidate of (await walk(directory)).filter((entry) => entry.endsWith('_tile.jpg'))) {
                                    if (sameFile(take.tile.identity, await identify(candidate))) { oldTile = candidate; break; }
                                }
                            }
                            await resolveInside(this.root, path.relative(this.root, oldTile));
                            await resolveInside(this.root, path.relative(this.root, newTile));
                            // 同名の手作業ファイルがあれば上書きせず、衝突を利用者へ返す
                            if (oldTile !== newTile) { await assertAbsent(newTile); await rename(oldTile, newTile); }
                            take.tile = { name: path.relative(file.session.path, newTile).split(path.sep).join('/'), identity: await identify(newTile) };
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                            delete take.tile;
                        }
                    }
                }
                take.file = { name: path.relative(file.session.path, file.path).split(path.sep).join('/'), identity: file.identity };
                if (take.status === 'deleted') take.status = 'completed';
            }
            for (const file of files.filter((entry) => !used.has(entry))) {
                file.session.data.takes.push({
                    id: crypto.randomUUID(), number: Math.max(0, ...file.session.data.takes.map((take) => take.number)) + 1,
                    version: 0, status: 'completed', origin: 'manual', engine: file.session.data.draft.engine,
                    file: { name: path.relative(file.session.path, file.path).split(path.sep).join('/'), identity: file.identity },
                    ratings: { video: null, audio: null }, memo: '', createdAt: new Date().toISOString(),
                });
            }
            for (const session of sessions) {
                if (original.get(session.path) === JSON.stringify(session.data)) continue;
                await serialize(path.join(session.path, 'Session.json'), () => writeJSON(path.join(session.path, 'Session.json'), sessionSchema, session.data));
                this.notify();
            }
            await this.scanFolders(directory);
        });
    }

    /** フォルダの説明と来歴を、作品内の移動・複製へ追随させる。
     * @param directory 作品か共有ライブラリの絶対パス
     */
    private async scanFolders(directory: string): Promise<void> {
        const paths = await walk(directory);
        const folders = new Map<string, Folder>();
        for (const filePath of paths.filter((entry) => path.basename(entry) === 'R2VStation.Folder.json')) {
            folders.set(path.dirname(filePath), await readJSON(filePath, folderSchema));
        }
        const media = paths.filter((entry) => !entry.endsWith('.json') && !path.basename(entry).startsWith('.'));
        const identities = await Promise.all(media.map(async (filePath) => ({ path: filePath, identity: await identify(filePath) })));
        const used = new Set<string>();
        const records = [...folders].flatMap(([parent, folder]) => folder.files.map((file) => ({ parent, file })));
        const matches = new Map<typeof records[number], typeof identities[number]>();
        // フォルダの付帯情報も、すべての ID の一致を先に決める
        for (const record of records) {
            const match = identities.find((entry) => !used.has(entry.path) && sameFile(entry.identity, record.file.identity));
            if (match) { matches.set(record, match); used.add(match.path); }
        }
        for (const record of records.filter((entry) => !matches.has(entry))) {
            const candidates = identities.filter((entry) => !used.has(entry.path) && entry.identity.fingerprint === record.file.identity.fingerprint);
            if (candidates.length === 1 && ![...matches.values()].some((entry) => entry.identity.fingerprint === record.file.identity.fingerprint)) {
                matches.set(record, candidates[0]); used.add(candidates[0].path);
            }
        }
        const updated = new Map([...folders].map(([parent]) => [parent, { schemaVersion: 1, files: [] } as Folder]));
        for (const record of records) {
            const match = matches.get(record);
            // 消えた素材の説明は保持し、同じファイルが戻った場合に再利用する
            const parent = match ? path.dirname(match.path) : record.parent;
            if (!updated.has(parent)) updated.set(parent, { schemaVersion: 1, files: [] });
            updated.get(parent)!.files.push(match ? { ...record.file, identity: match.identity, name: path.basename(match.path) } : record.file);
        }
        for (const [parent, folder] of updated) {
            if (JSON.stringify(folder) === JSON.stringify(folders.get(parent))) continue;
            const filePath = path.join(parent, 'R2VStation.Folder.json');
            await serialize(filePath, () => writeJSON(filePath, folderSchema, folder));
            this.notify();
        }
    }

    /** 開いている画面へ、正本を読み直す通知を送る。 */
    notify(): void { this.events.emit('change', { type: 'changed' }); }

    /** 監視と待機中の通知を終了する。 */
    async close(): Promise<void> {
        if (this.timer) clearTimeout(this.timer);
        await this.watcher?.close();
        this.events.removeAllListeners();
        console.log('File watcher stopped: 0');
    }
}

/** 移動先に既存ファイルがあれば衝突として返す。
 * @param target 移動先の絶対パス
 */
export async function assertAbsent(target: string): Promise<void> {
    try {
        await stat(target);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
    }
    throw new Error('同じ名前のファイルが既にあります。別の名前を指定してください。');
}
