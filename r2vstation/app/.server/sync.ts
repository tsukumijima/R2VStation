import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

import { listProjects, listSessions, type SessionEntry } from '~/.server/catalog';
import { fileConcurrency, identify, imageExtensions, mapConcurrent, readJSON, recycle, resolveInside, sameFile, serialize, videoExtensions, walk, writeJSON } from '~/.server/fs';
import { folderSchema, generationBillingID, sessionSchema, type FileIdentity, type Folder, type SessionQcCriteriaVersion, type Take } from '~/.server/schema';
import { readTileMetadata, tileMetadataPath } from '~/.server/tiles/metadata';

import type { ReferenceSearch } from '~/.server/engines/references';

type LocatedFile = { path: string; identity: FileIdentity; session: SessionEntry };

/** 作品ルートを監視し、通知を合図に正本を読み直す。起動は server.js が所有する。 */
export class FileSync {
    readonly events = new EventEmitter();
    private watcher?: FSWatcher;
    private timer?: ReturnType<typeof setTimeout>;
    private flushTask?: Promise<void>;
    private readonly projectScans = new Set<Promise<void>>();
    private dirtyProjects = new Set<string>();
    private isLibraryDirty = false;
    private isRootDirty = false;
    private isAllDirty = false;
    private readonly knownSessions = new Map<string, string>();
    // 監視開始後に変更通知が来ていない作品パスを記録し、ページ遷移ごとの重複全走査を避ける
    private readonly cleanProjects = new Set<string>();
    // 参照の改名先を探すための作品ルート全体のファイル索引 (パス・サイズ・ファイル ID)
    // 画面の読み出しのたびに全ファイルを stat し直さないよう、監視の通知が来るまで使い回す
    private readonly referencePaths: ReferenceSearch['paths'] = new Map();

    /**
     * @param root 作品ルート
     */
    constructor(readonly root: string, private shouldReconcile = true) {}

    /** リーダーだけがファイルの実体をセッションに登録する。
     * @param shouldReconcile 自動で正本を更新してよいか
     */
    async setReconciliation(shouldReconcile: boolean): Promise<void> {
        this.shouldReconcile = shouldReconcile;
        this.cleanProjects.clear();
        if (shouldReconcile) await this.scanAll();
        else {
            await this.flushTask;
            await Promise.allSettled(this.projectScans);
        }
    }

    /** 画面に出す参照の現在地を調べるための索引を返す。
     * 監視の稼働中は、ファイルの変更通知で捨てる索引を読み出しの間で共有する。監視していないときは呼び出しごとに作り直す。
     * 課金を伴う投入では使わず、そのたびに作り直した索引で照合すること。
     * @returns locateReference に渡す索引
     */
    referenceSearch(): ReferenceSearch {
        return { paths: this.watcher !== undefined ? this.referencePaths : new Map() };
    }

    /** 起動時の全走査後に1つの監視を開始する。 */
    async start(): Promise<void> {
        await mkdir(this.root, { recursive: true });
        // ルートのハンドル1つで監視し、Windows でも子フォルダを手動で改名できるようにする
        this.watcher = watch(this.root, { recursive: true }, (_event, filename) => {
            // ロックファイルや一時ファイルなどの隠しファイル操作では参照の索引を捨てない
            if (filename !== null && /(^|[/\\])\./.test(filename)) return;
            this.referencePaths.clear();
            const top = filename?.split(path.sep)[0];
            // パスを特定できない通知では、共有素材も含めて全作品を見直す
            if (filename === null) { this.isAllDirty = true; this.isLibraryDirty = true; this.cleanProjects.clear(); }
            if (top === 'Library') this.isLibraryDirty = true;
            else if (top) { this.dirtyProjects.add(top); this.cleanProjects.delete(top); }
            this.isRootDirty = true;
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                this.flushTask = Promise.resolve(this.flushTask).then(() => this.flush()).catch((error) => console.error('Reconciliation failed', error));
            }, 200);
        });
        this.watcher.on('error', (error) => {
            console.error('File watcher failed', error);
            // 監視が止まると変更を検知できないため、監視に頼る再利用 (走査済みの作品・参照の索引) をやめて毎回読み直す
            this.watcher?.close();
            this.watcher = undefined;
            this.cleanProjects.clear();
            this.referencePaths.clear();
        });
        if (this.shouldReconcile) await this.scanAll();
        console.log('File watcher started: 1');
    }

    /** 全作品と共有素材を走査する。 */
    async scanAll(): Promise<void> {
        const { projects } = await listProjects(this.root);
        for (const project of projects) await this.scanProject(project.path, true);
        const library = await resolveInside(this.root, 'Library');
        await serialize(library, () => this.scanFolders(library));
    }

    /** 変更された作品をまとめて走査する。 */
    private async flush(): Promise<void> {
        const directories = [...this.dirtyProjects];
        const isLibraryDirty = this.isLibraryDirty;
        const isRootDirty = this.isRootDirty;
        const isAllDirty = this.isAllDirty;
        this.dirtyProjects.clear();
        this.isLibraryDirty = false;
        this.isRootDirty = false;
        this.isAllDirty = false;
        // フォロワーも OS の変更通知を画面へ届け、正本の更新はリーダーが行う
        if (!this.shouldReconcile) {
            if (isRootDirty) this.notify();
            return;
        }
        const { projects } = await listProjects(this.root);
        // セッション間の移動は作品単位で全体を突き合わせる
        for (const project of projects.filter((entry) => isAllDirty || directories.includes(entry.path))) await this.scanProject(project.path, true);
        if (isLibraryDirty) {
            const library = await resolveInside(this.root, 'Library');
            await serialize(library, () => this.scanFolders(library));
        }
        if (isRootDirty) this.notify();
    }

    /** 作品全体で身元を突き合わせ、セッションとフォルダの記録を更新する。
     * @param relativePath 作品ルートからの相対パス
     * @param force 監視中に変更通知がなくても強制的に再走査するか
     */
    async scanProject(relativePath: string, force = false): Promise<void> {
        if (!this.shouldReconcile) return;
        // 監視稼働中かつ変更検知されていない作品は前回の走査結果が有効なため再走査を省く
        if (!force && this.watcher !== undefined && this.cleanProjects.has(relativePath)) return;
        const directory = await resolveInside(this.root, relativePath);
        const scan = serialize(directory, async () => {
            if (!this.shouldReconcile || (!force && this.watcher !== undefined && this.cleanProjects.has(relativePath))) return;
            const sessions = await listSessions(directory);
            const original = new Map(sessions.map((session) => [session.path, JSON.stringify(session.data)]));
            const locations = new Map<string, { key: string; birthtime: number }>();
            // フォルダの身元は改名後も保持されるため、先に観測した元のセッションを優先できる
            for (const session of sessions) {
                const info = await stat(session.path, { bigint: true });
                locations.set(session.path, { key: `${info.dev}:${info.ino}`, birthtime: Number(info.birthtimeMs) });
            }
            const groups = new Map<string, SessionEntry[]>();
            for (const session of sessions) groups.set(session.data.id, [...groups.get(session.data.id) ?? [], session]);
            for (const [id, group] of groups) {
                // 起動前に複製されていた場合は、Windows が記録したフォルダの作成日時で前後を判定する
                group.sort((left, right) => Number(locations.get(right.path)!.key === this.knownSessions.get(id)) - Number(locations.get(left.path)!.key === this.knownSessions.get(id)) || locations.get(left.path)!.birthtime - locations.get(right.path)!.birthtime);
                if (group.length > 1 && !group.some((session) => locations.get(session.path)!.key === this.knownSessions.get(id)) && locations.get(group[0].path)!.birthtime === locations.get(group[1].path)!.birthtime) {
                    throw new Error('セッションの ID が重複し、元のフォルダを判別できません。複製した Session.json の ID を変更してから一覧を読み直してください。');
                }
                for (const copy of group.slice(1)) {
                    copy.data.id = crypto.randomUUID();
                    copy.data.identityRepair = { previousID: id, repairedAt: new Date().toISOString(), reason: 'セッションの複製を検出したため、新しい ID を付けました。' };
                    // 複製先には旧セッションの外部 URL と受付記録を引き継がない
                    delete copy.data.runway;
                    // 自律生成の枠は人が設定したセッションだけのものなので、複製で枠が増えないよう複製先からは外す
                    delete copy.data.autoPolicy;
                    const takeIDs = new Map(copy.data.takes.map((take) => [take.id, crypto.randomUUID()]));
                    const groupIDs = new Map(copy.data.takes.filter((take) => take.groupID).map((take) => [take.groupID!, crypto.randomUUID()]));
                    // 複製内のテイクは元の実体と分け、コピーしたファイルの身元へ対応付ける
                    for (const take of copy.data.takes) {
                        // テイク ID を付け直しても、元の生成への計上は同じ識別子でまとめる
                        if (take.cost) take.cost.billingID = generationBillingID(take);
                        take.id = takeIDs.get(take.id)!;
                        if (take.groupID) take.groupID = groupIDs.get(take.groupID);
                        if (take.draftOf) take.draftOf = takeIDs.get(take.draftOf);
                        for (const key of ['file', 'tile'] as const) {
                            const file = take[key];
                            if (!file) continue;
                            // コピーの途中でも次の走査で再照合できるよう、元の身元は照合待ちとして保存する
                            file.isIdentityPending = true;
                        }
                        // 複製した待ち行列を自動投入すると二重課金になるため、コピー側は承認待ちに戻す
                        if (['queued', 'preparing', 'submitting', 'generating'].includes(take.status)) {
                            take.status = 'reserved';
                            delete take.approval;
                            delete take.queueKey;
                            delete take.job;
                        }
                        delete take.clientRequestId;
                        delete take.approvalRequestId;
                        delete take.pendingImport;
                    }
                    delete copy.data.undo;
                    console.warn('Duplicate session ID repaired', { previousID: id, id: copy.data.id, path: copy.path });
                }
                for (const session of group) this.knownSessions.set(session.data.id, locations.get(session.path)!.key);
            }
            const files: LocatedFile[] = [];
            const derived = new Set<string>();
            // 作品フォルダの走査とファイルの身元の取得は1回の走査の中で使い回し、タイルの探索とフォルダの来歴の追随でも共有する
            const paths = await walk(directory);
            const identities = new Map<string, Promise<FileIdentity>>();
            const identifyOnce = (filePath: string) => {
                let identity = identities.get(filePath);
                if (identity === undefined) {
                    identity = identify(filePath);
                    identities.set(filePath, identity);
                }
                return identity;
            };
            /** 走査中に改名・削除したファイルを、走査結果と身元の記録へ反映する。
             * @param oldPath 元のパス
             * @param newPath 新しいパス (削除なら undefined)
             */
            const movePath = (oldPath: string, newPath?: string) => {
                const index = paths.indexOf(oldPath);
                if (index >= 0) paths.splice(index, 1);
                identities.delete(oldPath);
                if (newPath !== undefined) {
                    paths.push(newPath);
                    identities.delete(newPath);
                }
            };
            /** テイクの記録と身元が一致するタイルを、フレーム情報と一緒にごみ箱へ送り、記録から外す。
             * 別の画像に置き換わっていたら消さずに記録だけを外し、次の走査で読み直さない。
             * @param session タイルを記録したセッション
             * @param take タイルを持つテイク
             */
            const recycleTile = async (session: SessionEntry, take: Take) => {
                const tilePath = await resolveInside(this.root, path.relative(this.root, path.join(session.path, take.tile!.name)));
                try {
                    if (sameFile(take.tile!.identity, await identify(tilePath))) {
                        const metadata = await readTileMetadata(tilePath);
                        await recycle(metadata ? [tilePath, tileMetadataPath(tilePath)] : [tilePath]);
                        movePath(tilePath);
                        if (metadata) movePath(tileMetadataPath(tilePath));
                    }
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
                delete take.tile;
            };
            // 派生物はフォルダの来歴に記録された身元から除外する
            for (const filePath of paths) {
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
                        if (name.startsWith('.r2vtmp-') || (subdirectory === session.path && session.data.takes.some((take) => take.pendingImport?.name === name))) continue;
                        const extension = path.extname(name).toLowerCase();
                        if (!(session.data.kind === 'image' ? imageExtensions : videoExtensions).has(extension)) continue;
                        const filePath = await resolveInside(this.root, path.relative(this.root, path.join(subdirectory, name)));
                        if (!(await stat(filePath)).isFile()) continue;
                        const identity = await identifyOnce(filePath);
                        if (!derived.has(`${identity.dev}:${identity.ino}`)) files.push({ path: filePath, identity, session });
                    }
                }
            }
            const records = sessions.flatMap((session) => session.data.takes.filter((take) => take.file).map((take) => ({ session, take })));
            const matched = new Map<Take, LocatedFile>();
            const used = new Set<LocatedFile>();
            // 全件のファイル ID を先に確定し、複製が指紋の補完へ紛れ込むのを防ぐ
            for (const { take } of records) {
                if (take.file!.isIdentityPending) continue;
                const file = files.find((candidate) => !used.has(candidate) && sameFile(take.file!.identity, candidate.identity));
                if (file) { matched.set(take, file); used.add(file); }
            }
            // 複製の照合はコピー先だけに限り、元の動画と同じ指紋でも独立して確定する
            for (const { session, take } of records.filter(({ take }) => take.file!.isIdentityPending)) {
                const candidates = files.filter((file) => !used.has(file) && file.session === session && file.identity.fingerprint === take.file!.identity.fingerprint);
                const expected = candidates.find((file) => file.path === path.join(session.path, take.file!.name));
                const file = expected ?? (candidates.length === 1 ? candidates[0] : undefined);
                if (file) { matched.set(take, file); used.add(file); }
            }
            for (const { take } of records) {
                if (matched.has(take) || take.file!.isIdentityPending) continue;
                const candidates = files.filter((file) => !used.has(file) && file.identity.fingerprint === take.file!.identity.fingerprint);
                const hasExistingMatch = [...matched.values()].some((file) => file.identity.fingerprint === take.file!.identity.fingerprint);
                if (candidates.length === 1 && !hasExistingMatch) { matched.set(take, candidates[0]); used.add(candidates[0]); }
            }
            // 見つかった場所へ記録とタイルを移し、消えたファイルは削除済みとして残す
            for (const { session, take } of records) {
                const file = matched.get(take);
                if (!file) {
                    // 動画の削除が確定したら、身元が一致するタイルもごみ箱へ送る
                    if (!take.file!.isIdentityPending && take.tile && !take.tile.isIdentityPending) await recycleTile(session, take);
                    if (take.status === 'completed') take.status = 'deleted';
                    continue;
                }
                // ファイル ID が同じまま同じパスへ別の動画が上書きされたら、別の映像へ旧カット・カット解析・評価・タイルを引き継がない
                // 改名・Rejected/ への出し入れ・セッション間の移動では指紋が変わらないので、評価とカットをすべて保持する
                if (!take.file!.isIdentityPending && take.file!.identity.fingerprint !== file.identity.fingerprint) {
                    delete take.cuts;
                    delete take.cutsAnalysis;
                    // 人が手動で固定した全体評価と旧形式の評価も、上書き前の映像に付けたものなので外す
                    take.ratings = { video: null, audio: null };
                    delete take.isVideoRatingManual;
                    delete take.isLegacyRating;
                    delete take.agentRatings;
                    if (take.tile && !take.tile.isIdentityPending) await recycleTile(session, take);
                }
                if (session !== file.session) {
                    // 元の版を移動先の番号へ対応付け、同じ番号の別内容へ結び付くことを防ぐ
                    const version = session.data.versions.find((entry) => entry.version === take.version);
                    if (version) {
                        let targetVersion = file.session.data.versions.find((entry) => JSON.stringify(entry.composition) === JSON.stringify(version.composition) && JSON.stringify(entry.blocks) === JSON.stringify(version.blocks));
                        if (!targetVersion) {
                            targetVersion = { ...structuredClone(version), version: Math.max(0, ...file.session.data.versions.map((entry) => entry.version)) + 1 };
                            file.session.data.versions.push(targetVersion);
                        }
                        take.version = targetVersion.version;
                    }
                    // テイクと AI の採点が参照する事前検品ルーブリックの版も、移動先の同じ内容の版へ対応付ける
                    // 移動先に同じ内容の版がなければ凍結した複製を新しい版番号で追加し、同じ番号の別の基準を指さないようにする
                    const reviews = (take.cuts ?? []).flatMap((cut) => cut.agentReviews);
                    const criteriaContent = (entry: SessionQcCriteriaVersion) => JSON.stringify({ ...entry, version: 0, updatedAt: '', isFrozen: false });
                    const criteriaVersions = new Map<number, number>();
                    for (const versionNumber of new Set([take.qcCriteriaVersion, ...reviews.map((review) => review.qcCriteriaVersion)])) {
                        const criteria = session.data.qcCriteria?.versions.find((entry) => entry.version === versionNumber);
                        if (versionNumber === undefined || criteria === undefined) continue;
                        const targetVersions = file.session.data.qcCriteria?.versions ?? [];
                        let targetCriteria = targetVersions.find((entry) => criteriaContent(entry) === criteriaContent(criteria));
                        // 移動元で凍結した版を移動先の未凍結の同じ内容の版へ対応付けたら、移動先の版も凍結し、過去の AI の採点の前提を以後の編集で変えない
                        if (targetCriteria && criteria.isFrozen) targetCriteria.isFrozen = true;
                        if (!targetCriteria) {
                            targetCriteria = { ...structuredClone(criteria), version: Math.max(0, ...targetVersions.map((entry) => entry.version)) + 1, isFrozen: true };
                            // 移動先にルーブリックがなければ、移動したテイクの版を現在の版として作る
                            file.session.data.qcCriteria ??= { currentVersion: targetCriteria.version, versions: [] };
                            file.session.data.qcCriteria.versions.push(targetCriteria);
                        }
                        criteriaVersions.set(versionNumber, targetCriteria.version);
                    }
                    if (take.qcCriteriaVersion !== undefined) take.qcCriteriaVersion = criteriaVersions.get(take.qcCriteriaVersion) ?? take.qcCriteriaVersion;
                    for (const review of reviews) {
                        if (review.qcCriteriaVersion !== undefined) review.qcCriteriaVersion = criteriaVersions.get(review.qcCriteriaVersion) ?? review.qcCriteriaVersion;
                    }
                    // テイクの生成時点の設計意図の版も、移動先の同じ本文の版へ対応付ける (なければ凍結した複製を新しい版番号で追加する)
                    const designIntent = session.data.designIntent?.versions.find((entry) => entry.version === take.designIntentVersion);
                    if (designIntent !== undefined) {
                        const targetVersions = file.session.data.designIntent?.versions ?? [];
                        let targetIntent = targetVersions.find((entry) => entry.text === designIntent.text);
                        if (targetIntent && designIntent.isFrozen) targetIntent.isFrozen = true;
                        if (!targetIntent) {
                            targetIntent = { ...structuredClone(designIntent), version: Math.max(0, ...targetVersions.map((entry) => entry.version)) + 1, isFrozen: true };
                            file.session.data.designIntent ??= { currentVersion: targetIntent.version, versions: [] };
                            file.session.data.designIntent.versions.push(targetIntent);
                        }
                        take.designIntentVersion = targetIntent.version;
                    }
                    session.data.takes = session.data.takes.filter((entry) => entry !== take);
                    file.session.data.takes.push(take);
                }
                if (take.tile) {
                    let oldTile = path.join(session.path, take.tile.name);
                    const newTile = path.join(path.dirname(file.path), path.parse(file.path).name + '_tile.jpg');
                    // タイルもコピー先の実体だけに結び付け、遅れて届く場合は照合待ちを保持する
                    if (take.tile.isIdentityPending) {
                        try {
                            const identity = await identify(await resolveInside(this.root, path.relative(this.root, oldTile)));
                            if (identity.fingerprint === take.tile.identity.fingerprint) take.tile = { name: take.tile.name, identity };
                        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
                    }
                    if (!take.tile.isIdentityPending) {
                        try {
                            let isOriginal = false;
                            // 旧パスの画像も身元を確かめ、元タイルの現在地へ追随する
                            try {
                                const identity = await identify(oldTile);
                                isOriginal = sameFile(take.tile.identity, identity);
                                // フォルダごとコピーして戻したときはファイル ID だけが変わるので、動画と同じく指紋が同じなら同じタイルとして記録し直す
                                if (!isOriginal && identity.fingerprint === take.tile.identity.fingerprint) {
                                    take.tile = { name: take.tile.name, identity };
                                    isOriginal = true;
                                }
                            }
                            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
                            if (!isOriginal) {
                                let located: string | undefined;
                                for (const candidate of paths.filter((entry) => /\.(jpg|jpeg|png|webp)$/i.test(entry))) {
                                    if (sameFile(take.tile.identity, await identifyOnce(candidate))) { located = candidate; break; }
                                }
                                if (!located) delete take.tile;
                                oldTile = located ?? '';
                            }
                            if (oldTile) {
                                await resolveInside(this.root, path.relative(this.root, oldTile));
                                await resolveInside(this.root, path.relative(this.root, newTile));
                                // 同名の手作業ファイルがあれば上書きせず、衝突を利用者へ返す
                                if (oldTile !== newTile) {
                                    const metadata = await readTileMetadata(oldTile);
                                    await assertAbsent(newTile);
                                    // 手動の改名や移動でも、フレーム情報を画像と同じフォルダへ移す
                                    if (metadata) await assertAbsent(tileMetadataPath(newTile));
                                    await rename(oldTile, newTile);
                                    movePath(oldTile, newTile);
                                    if (metadata) {
                                        await rename(tileMetadataPath(oldTile), tileMetadataPath(newTile));
                                        movePath(tileMetadataPath(oldTile), tileMetadataPath(newTile));
                                    }
                                }
                                take.tile = { name: path.relative(file.session.path, newTile).split(path.sep).join('/'), identity: await identify(newTile) };
                            }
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
                    version: 0, status: 'completed', origin: 'manual',
                    file: { name: path.relative(file.session.path, file.path).split(path.sep).join('/'), identity: file.identity },
                    ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt: new Date().toISOString(),
                });
            }
            for (const session of sessions) {
                // アプリが付けた日時の接頭辞を除き、フォルダの改名と複製を表示名へ反映する
                session.data.name = path.basename(session.path).replace(/^\d{8}-\d{4}_/, '');
                if (original.get(session.path) === JSON.stringify(session.data)) continue;
                await serialize(path.join(session.path, 'Session.json'), () => writeJSON(path.join(session.path, 'Session.json'), sessionSchema, session.data));
                this.notify();
            }
            await this.scanFolders(directory, paths, identifyOnce);
            this.cleanProjects.add(relativePath);
        });
        this.projectScans.add(scan);
        try { await scan; }
        finally { this.projectScans.delete(scan); }
    }

    /** フォルダの説明と来歴を、作品内の移動・複製へ追随させる。
     * @param directory 作品か共有ライブラリの絶対パス
     * @param paths 作品の走査で取得済みのファイル一覧 (省略すると走査する)
     * @param identifyFile 作品の走査と共有する身元の取得
     */
    private async scanFolders(directory: string, paths?: string[], identifyFile: (filePath: string) => Promise<FileIdentity> = identify): Promise<void> {
        paths ??= await walk(directory);
        const folders = new Map<string, Folder>();
        for (const filePath of paths.filter((entry) => path.basename(entry) === 'R2VStation.Folder.json')) {
            folders.set(path.dirname(filePath), await readJSON(filePath, folderSchema));
        }
        const media = paths.filter((entry) => !entry.endsWith('.json') && !path.basename(entry).startsWith('.'));
        // 作品内の全メディアを同時に開かないよう、身元の取得は同時実行数を絞る
        // 作品の走査の初めに取得した一覧を使うため、走査中に消えたファイルは読み飛ばす
        const identities = (await mapConcurrent(media, fileConcurrency, async (filePath) => {
            try { return [{ path: filePath, identity: await identifyFile(filePath) }]; }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
                throw error;
            }
        })).flat();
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
        this.watcher?.close();
        await this.flushTask;
        await Promise.allSettled(this.projectScans);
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
