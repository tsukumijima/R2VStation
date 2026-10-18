import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { listProjects, listSessions, projectFolders, projectSubfolders, type ProjectEntry, type SessionEntry } from '~/.server/catalog';
import { audioExtensions, identify, imageExtensions, readJSON, recycle, resolveInside, sameFile, serialize, validateName, videoExtensions, walk, writeJSON } from '~/.server/fs';
import { blockContentSchema, blockSchema, compositionSchema, folderSchema, projectSchema, ratingChangeSchema, sessionSchema, type Composition, type PromptBlock, type Session, type Take } from '~/.server/schema';
import { assertAbsent, type FileSync } from '~/.server/sync';

import type { Config } from '~/.server/config';

export type SessionView = Session & { path: string; takes: (Take & { isRejected: boolean; path?: string; tilePath?: string })[] };
export type ReferenceView = { path: string; name: string; identity: Awaited<ReturnType<typeof identify>>; kind: 'image' | 'video' | 'audio'; description: string };
export type BlockView = PromptBlock & { usageCount: number };
const defaultComposition: Composition = {
    engine: { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: true },
    references: [], prompt: { segments: [] },
};

/** 画面と MCP が共有する、ファイルを正本とした操作。 */
export class Operations {
    /**
     * @param config 検証済みの設定
     * @param sync プロセスが所有する追随処理
     */
    constructor(readonly config: Config, readonly sync: FileSync) {}

    /** 作品と作品として開ける既存フォルダを返す。
     * @returns 作品と候補の一覧
     */
    async listProjects() { return listProjects(this.config.projectsRoot); }

    /** 7フォルダを備えた作品を作る。
     * @param name 作品名
     * @returns 作った作品
     */
    async createProject(name: string): Promise<ProjectEntry> {
        const validName = validateName(name);
        const relative = `${dayjs().format('YYYYMM')}_${validName}`;
        const directory = await resolveInside(this.config.projectsRoot, relative);
        await serialize(directory, async () => {
            await mkdir(directory);
            await writeJSON(path.join(directory, 'R2VStation.json'), projectSchema, {
                schemaVersion: 1, id: randomUUID(), name: validName, createdAt: new Date().toISOString(),
            });
            await this.makeFolders(directory);
        });
        this.sync.notify();
        return (await this.listProjects()).projects.find((project) => project.path === relative)!;
    }

    /** 既存フォルダを移動せず、作品の識別情報だけを追加する。
     * @param relativePath 作品として開く候補のパス
     * @returns 足りないフォルダを含む作品情報
     */
    async openProjectFolder(relativePath: string): Promise<ProjectEntry> {
        const candidates = (await this.listProjects()).candidates;
        if (!candidates.includes(relativePath)) throw new Error('作品として開けるフォルダを選んでください。');
        const directory = await resolveInside(this.config.projectsRoot, relativePath);
        await serialize(directory, async () => {
            const filePath = path.join(directory, 'R2VStation.json');
            await assertAbsent(filePath);
            await writeJSON(filePath, projectSchema, {
                schemaVersion: 1, id: randomUUID(), name: relativePath.replace(/^\d{6}_/, ''), createdAt: new Date().toISOString(),
            });
        });
        this.sync.notify();
        return (await this.listProjects()).projects.find((project) => project.path === relativePath)!;
    }

    /** 作品を開き、手動操作に追随してから情報を返す。
     * @param projectID 作品 ID
     * @returns 作品とセッション一覧
     */
    async openProject(projectID: string): Promise<{ project: ProjectEntry; sessions: SessionView[] }> {
        const project = await this.findProject(projectID);
        await this.sync.scanProject(project.path);
        const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path));
        return { project, sessions: sessions.map((entry) => this.sessionView(entry)) };
    }

    /** 利用者の操作で足りない標準フォルダを追加する。
     * @param projectID 作品 ID
     */
    async createMissingFolders(projectID: string): Promise<void> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        await serialize(directory, () => this.makeFolders(directory));
        this.sync.notify();
    }

    /** 標準フォルダを作成する。
     * @param directory 作品の絶対パス
     */
    private async makeFolders(directory: string): Promise<void> {
        for (const folder of [...projectFolders, ...projectSubfolders]) {
            const target = await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, path.join(directory, folder)));
            await mkdir(target, { recursive: true });
        }
    }

    /** セッションを日時付きフォルダに作成する。
     * @param projectID 作品 ID
     * @param name セッション名 (省略時は日時のみ)
     * @param draft 初期の編集内容
     * @returns セッションの表示用データ
     */
    async createSession(projectID: string, name = '', draft: Composition = defaultComposition): Promise<SessionView> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        const validName = name ? validateName(name) : '';
        return serialize(directory, async () => {
            const sessionPath = await resolveInside(this.config.projectsRoot, path.join(project.path, '05_Media/Generated/Videos', dayjs().format('YYYYMMDD-HHmm') + (validName ? `_${validName}` : '')));
            await mkdir(path.dirname(sessionPath), { recursive: true });
            await mkdir(sessionPath);
            const data = sessionSchema.parse({
                schemaVersion: 1, id: randomUUID(), name: validName || dayjs().format('YYYYMMDD-HHmm'),
                createdAt: new Date().toISOString(), draft: compositionSchema.parse(draft), versions: [], takes: [],
            });
            await serialize(path.join(sessionPath, 'Session.json'), () => writeJSON(path.join(sessionPath, 'Session.json'), sessionSchema, data));
            this.sync.notify();
            return this.sessionView({ path: sessionPath, data });
        });
    }

    /** セッションの表示名とフォルダ名を変更する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param name 新しい名前
     * @returns 更新したセッション
     */
    async renameSession(projectID: string, sessionID: string, name: string): Promise<SessionView> {
        const validName = validateName(name);
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        return serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            const target = path.join(path.dirname(entry.path), validName);
            if (target !== entry.path) { await assertAbsent(target); await rename(entry.path, target); }
            entry.path = target;
            entry.data.name = validName;
            await serialize(path.join(target, 'Session.json'), () => writeJSON(path.join(target, 'Session.json'), sessionSchema, entry.data));
            this.sync.notify();
            return this.sessionView(entry);
        });
    }

    /** 編集中の内容を自動保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param draft 編集内容
     * @returns 更新したセッション
     */
    async saveDraft(projectID: string, sessionID: string, draft: Composition): Promise<SessionView> {
        const validDraft = compositionSchema.parse(draft);
        return this.changeSession(projectID, sessionID, (session) => { session.draft = validDraft; });
    }

    /** 投入する内容の版を記録する。同じ内容なら最後の版を返す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param composition 投入内容
     * @returns 版番号
     */
    async recordVersion(projectID: string, sessionID: string, composition: Composition): Promise<number> {
        const valid = compositionSchema.parse(composition);
        const result = await this.changeSession(projectID, sessionID, (session) => {
            const last = session.versions.at(-1);
            if (last && JSON.stringify(last.composition) === JSON.stringify(valid)) return;
            session.versions.push({ version: (last?.version ?? 0) + 1, createdAt: new Date().toISOString(), composition: valid });
        });
        return result.versions.at(-1)!.version;
    }

    /** 複数テイクの評価を1回の書き込みで更新する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeIDs 対象の ID 一覧
     * @param ratings 映像・音声の評価
     * @returns 更新したセッション
     */
    async rateTakes(projectID: string, sessionID: string, takeIDs: string[], ratings: Partial<Take['ratings']>): Promise<SessionView> {
        const valid = ratingChangeSchema.parse(ratings);
        return this.changeSession(projectID, sessionID, (session) => {
            const takes = this.selectTakes(session, takeIDs);
            this.captureUndo(session, takes);
            for (const take of takes) take.ratings = { ...take.ratings, ...valid };
        });
    }

    /** テイクのメモを保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID テイク ID
     * @param memo メモ
     * @returns 更新したセッション
     */
    async saveTakeMemo(projectID: string, sessionID: string, takeID: string, memo: string): Promise<SessionView> {
        z.string().parse(memo);
        return this.changeSession(projectID, sessionID, (session) => {
            const takes = this.selectTakes(session, [takeID]);
            this.captureUndo(session, takes);
            takes[0].memo = memo;
        });
    }

    /** テイクとタイルを採用・不採用の置き場所へ移す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeIDs 対象の ID 一覧
     * @param isRejected 不採用にするか
     * @returns 更新したセッション
     */
    async setRejected(projectID: string, sessionID: string, takeIDs: string[], isRejected: boolean): Promise<SessionView> {
        z.boolean().parse(isRejected);
        return this.changeSession(projectID, sessionID, async (session, directory) => {
            const takes = this.selectTakes(session, takeIDs);
            const moves: { source: string; target: string }[] = [];
            for (const take of takes) {
                if (!take.file || take.status === 'deleted') throw new Error('ファイルのあるテイクを選んでください。');
                for (const file of [take.file, take.tile]) {
                    if (!file) continue;
                    const target = (isRejected ? 'Rejected/' : '') + path.basename(file.name);
                    if (file.name !== target) moves.push({ source: path.join(directory, file.name), target: path.join(directory, target) });
                }
            }
            await this.moveFiles(moves);
            this.captureUndo(session, takes);
            for (const take of takes) {
                for (const file of [take.file, take.tile]) {
                    if (file) file.name = (isRejected ? 'Rejected/' : '') + path.basename(file.name);
                }
            }
        });
    }

    /** 直前の評価・メモ・採否の操作を1回で取り消す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @returns 更新したセッション
     */
    async undoTakeOperation(projectID: string, sessionID: string): Promise<SessionView> {
        return this.changeSession(projectID, sessionID, async (session, directory) => {
            if (!session.undo) throw new Error('元に戻せる操作がありません。');
            const moves: { source: string; target: string }[] = [];
            const entries = session.undo.takes.map((snapshot) => ({ snapshot, take: this.selectTakes(session, [snapshot.id])[0] }));
            for (const { snapshot, take } of entries) {
                for (const key of ['file', 'tile'] as const) {
                    const current = take[key];
                    const previous = snapshot[key];
                    if (current && previous && sameFile(current.identity, previous.identity) && current.name !== previous.name) {
                        moves.push({ source: path.join(directory, current.name), target: path.join(directory, previous.name) });
                    }
                }
            }
            await this.moveFiles(moves);
            for (const { snapshot, take } of entries) {
                take.ratings = snapshot.ratings;
                take.memo = snapshot.memo;
                for (const key of ['file', 'tile'] as const) {
                    if (take[key] && snapshot[key] && sameFile(take[key]!.identity, snapshot[key]!.identity)) take[key]!.name = snapshot[key]!.name;
                }
            }
            delete session.undo;
        });
    }

    /** 手作業で変わったファイルを同期してから、セッションを読み書きする。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param change 更新処理
     * @returns 更新後の表示用データ
     */
    private async changeSession(projectID: string, sessionID: string, change: (session: Session, directory: string) => void | Promise<void>): Promise<SessionView> {
        const project = await this.findProject(projectID);
        await this.sync.scanProject(project.path);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        return serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            const filePath = path.join(entry.path, 'Session.json');
            await serialize(filePath, async () => {
                entry.data = await readJSON(filePath, sessionSchema);
                await change(entry.data, entry.path);
                await writeJSON(filePath, sessionSchema, entry.data);
            });
            this.sync.notify();
            return this.sessionView(entry);
        });
    }

    /** 指定したテイクを検証して取り出す。
     * @param session セッションの正本
     * @param takeIDs テイク ID 一覧
     * @returns 重複を除いたテイク
     */
    private selectTakes(session: Session, takeIDs: string[]): Take[] {
        z.array(z.string().uuid()).min(1).parse(takeIDs);
        return [...new Set(takeIDs)].map((id) => {
            const take = session.takes.find((entry) => entry.id === id);
            if (!take) throw new Error('テイクが見つかりません。一覧を読み直してください。');
            return take;
        });
    }

    /** 取り消しに必要な操作前の値をセッションへ記録する。
     * @param session セッションの正本
     * @param takes 操作対象
     */
    private captureUndo(session: Session, takes: Take[]): void {
        session.undo = { takes: takes.map((take) => structuredClone({ id: take.id, ratings: take.ratings, memo: take.memo, file: take.file, tile: take.tile })) };
    }

    /** 衝突を先に確認してファイルを移す。途中の失敗時は移動済みの分を戻す。
     * @param moves 移動元と移動先
     */
    private async moveFiles(moves: { source: string; target: string }[]): Promise<void> {
        for (const move of moves) {
            await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, move.source));
            await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, move.target));
            await assertAbsent(move.target);
        }
        const completed: typeof moves = [];
        try {
            for (const move of moves) {
                await mkdir(path.dirname(move.target), { recursive: true });
                await rename(move.source, move.target);
                completed.push(move);
            }
        } catch (error) {
            for (const move of completed.reverse()) await rename(move.target, move.source);
            throw error;
        }
    }

    /** 指定した種類の参照フォルダへアップロードする。
     * @param destination 作品 ID と種類、またはキャラクター名と種類
     * @param name ファイル名
     * @param bytes アップロード内容
     * @returns 保存した参照
     */
    async uploadReference(destination: { projectID: string; kind: string } | { character: string; kind: string }, name: string, bytes: Uint8Array): Promise<ReferenceView> {
        let relative: string;
        if ('projectID' in destination) {
            const project = await this.findProject(destination.projectID);
            const kind = z.enum(['Location', 'Look', 'Motion', 'Other']).parse(destination.kind);
            relative = path.join(project.path, '02_Reference', kind);
        } else {
            const kind = z.enum(['Capture', 'Face', 'Outfit', 'Sheet', 'Look']).parse(destination.kind);
            relative = path.join('Library/Characters', validateName(destination.character), kind);
        }
        const filePath = await resolveInside(this.config.projectsRoot, path.join(relative, validateName(name)));
        const kind = this.mediaKind(filePath);
        if (!kind) throw new Error('画像・動画・音声のファイルを選んでください。');
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, bytes, { flag: 'wx' });
        this.sync.notify();
        return { path: this.relative(filePath), name: path.basename(filePath), identity: await identify(filePath), kind, description: '' };
    }

    /** 参照ファイルの説明を保存する。
     * @param relativePath 参照の相対パス
     * @param description 説明文
     */
    async saveReferenceDescription(relativePath: string, description: string): Promise<void> {
        z.string().parse(description);
        const filePath = await resolveInside(this.config.projectsRoot, relativePath);
        if (!this.mediaKind(filePath)) throw new Error('説明を付ける画像・動画・音声を選んでください。');
        const identity = await identify(filePath);
        const metadataPath = path.join(path.dirname(filePath), 'R2VStation.Folder.json');
        const ownerPath = path.join(this.config.projectsRoot, relativePath.split(/[/\\]/)[0]);
        await serialize(ownerPath, () => serialize(metadataPath, async () => {
            let folder;
            try { folder = await readJSON(metadataPath, folderSchema); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                folder = folderSchema.parse({ schemaVersion: 1, files: [] });
            }
            let entry = folder.files.find((file) => sameFile(file.identity, identity));
            if (!entry) { entry = { name: path.basename(filePath), identity }; folder.files.push(entry); }
            entry.description = description;
            await writeJSON(metadataPath, folderSchema, folder);
        }));
        this.sync.notify();
    }

    /** 名前と説明文で作品・共有ライブラリの参照を検索する。
     * @param query 部分一致する文字列
     * @param projectID 作品 ID。省略時は共有ライブラリのみ
     * @returns 一致した参照
     */
    async searchReferences(query = '', projectID?: string): Promise<ReferenceView[]> {
        const roots = [path.join(this.config.projectsRoot, 'Library/Characters')];
        if (projectID) {
            const project = await this.findProject(projectID);
            roots.push(await resolveInside(this.config.projectsRoot, path.join(project.path, '02_Reference')));
        }
        const results: ReferenceView[] = [];
        for (const root of roots) {
            const paths = await walk(root);
            const folders = new Map<string, z.infer<typeof folderSchema>>();
            for (const filePath of paths.filter((entry) => path.basename(entry) === 'R2VStation.Folder.json')) {
                folders.set(path.dirname(filePath), await readJSON(filePath, folderSchema));
            }
            for (const filePath of paths) {
                const kind = this.mediaKind(filePath);
                if (!kind) continue;
                const identity = await identify(filePath);
                const metadata = folders.get(path.dirname(filePath))?.files.find((file) => sameFile(file.identity, identity));
                const name = path.basename(filePath);
                const description = metadata?.description ?? '';
                if (`${name}\n${description}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
                    results.push({ path: this.relative(filePath), name, identity, kind, description });
                }
            }
        }
        return results;
    }

    /** 定型文ブロックと、現在それを使うセッション数を返す。
     * @returns ブロック一覧
     */
    async listBlocks(): Promise<BlockView[]> {
        const blocks: PromptBlock[] = [];
        for (const filePath of await walk(path.join(this.config.projectsRoot, 'Library/PromptBlocks'))) {
            if (filePath.endsWith('.json')) blocks.push(await readJSON(filePath, blockSchema));
        }
        const sessions: Session[] = [];
        for (const project of (await this.listProjects()).projects) {
            sessions.push(...(await listSessions(await resolveInside(this.config.projectsRoot, project.path))).map((entry) => entry.data));
        }
        return blocks.map((block) => ({ ...block, usageCount: sessions.filter((session) =>
            session.draft.prompt.segments.some((segment) => segment.type === 'block' && segment.blockId === block.id)).length }));
    }

    /** 定型文ブロックを作る。
     * @param name ブロック名
     * @param content ブロックの内容
     * @returns 作ったブロック
     */
    async createBlock(name: string, content: PromptBlock['content']): Promise<PromptBlock> {
        const validName = validateName(name);
        const block = blockSchema.parse({ schemaVersion: 1, id: randomUUID(), name: validName, content: blockContentSchema.parse(content), updatedAt: new Date().toISOString() });
        const filePath = await resolveInside(this.config.projectsRoot, path.join('Library/PromptBlocks', validName + '.json'));
        await serialize(filePath, async () => { await assertAbsent(filePath); await writeJSON(filePath, blockSchema, block); });
        this.sync.notify();
        return block;
    }

    /** 定型文ブロックの元を編集する。
     * @param blockID ブロック ID
     * @param name 表示名
     * @param content 内容
     * @returns 更新したブロック
     */
    async editBlock(blockID: string, name: string, content: PromptBlock['content']): Promise<PromptBlock> {
        const filePath = await this.findBlockPath(blockID);
        return serialize(filePath, async () => {
            const block = await readJSON(filePath, blockSchema);
            block.name = validateName(name);
            block.content = blockContentSchema.parse(content);
            block.updatedAt = new Date().toISOString();
            await writeJSON(filePath, blockSchema, block);
            this.sync.notify();
            return block;
        });
    }

    /** 定型文ブロックをごみ箱へ送る。
     * @param blockID ブロック ID
     */
    async deleteBlock(blockID: string): Promise<void> {
        const filePath = await this.findBlockPath(blockID);
        await serialize(filePath, () => recycle([filePath]));
        this.sync.notify();
    }

    /** ID から定型文ブロックのパスを探す。
     * @param blockID ブロック ID
     * @returns 正本の絶対パス
     */
    private async findBlockPath(blockID: string): Promise<string> {
        for (const filePath of await walk(path.join(this.config.projectsRoot, 'Library/PromptBlocks'))) {
            if (filePath.endsWith('.json') && (await readJSON(filePath, blockSchema)).id === blockID) return filePath;
        }
        throw new Error('定型文ブロックが見つかりません。');
    }

    /** 作品 ID を正本から解決する。
     * @param projectID 作品 ID
     * @returns 作品の情報
     */
    private async findProject(projectID: string): Promise<ProjectEntry> {
        const project = (await this.listProjects()).projects.find((entry) => entry.id === projectID);
        if (!project) throw new Error('作品が見つかりません。');
        return project;
    }

    /** セッション ID を正本から解決する。
     * @param directory 作品の絶対パス
     * @param sessionID セッション ID
     * @returns セッションと現在のパス
     */
    private async findSession(directory: string, sessionID: string): Promise<SessionEntry> {
        const session = (await listSessions(directory)).find((entry) => entry.data.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。');
        return session;
    }

    /** 正本から表示用の採否と配信パスを求める。
     * @param entry セッションとパス
     * @returns loader で返すセッション
     */
    private sessionView(entry: SessionEntry): SessionView {
        return { ...entry.data, path: this.relative(entry.path), takes: entry.data.takes.map((take) => ({
            ...take, isRejected: take.file?.name.startsWith('Rejected/') ?? false,
            path: take.file ? this.relative(path.join(entry.path, take.file.name)) : undefined,
            tilePath: take.tile ? this.relative(path.join(entry.path, take.tile.name)) : undefined,
        })) };
    }

    /** projectsRoot 基準の相対パスにそろえる。
     * @param filePath 絶対パス
     * @returns URL と正本で使う相対パス
     */
    private relative(filePath: string): string { return path.relative(this.config.projectsRoot, filePath).split(path.sep).join('/'); }

    /** 拡張子から参照の種類を判定する。
     * @param filePath ファイルのパス
     * @returns 対応するメディアの種類
     */
    private mediaKind(filePath: string): ReferenceView['kind'] | undefined {
        const extension = path.extname(filePath).toLowerCase();
        if (imageExtensions.has(extension)) return 'image';
        if (videoExtensions.has(extension)) return 'video';
        if (audioExtensions.has(extension)) return 'audio';
        return undefined;
    }
}
