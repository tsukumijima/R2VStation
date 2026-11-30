import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import trash from 'trash';
import writeFileAtomic from 'write-file-atomic';
import { z } from 'zod';

import type { FileIdentity } from '~/.server/schema';

const pending = new Map<string, Promise<unknown>>();
const lockOwnerSchema = z.object({ pid: z.number().int().positive(), createdAt: z.number().int() });
export const videoExtensions = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v']);
export const imageExtensions = new Set(['.jpg', '.jpeg', '.png', '.apng', '.webp', '.gif', '.avif', '.bmp']);
export const audioExtensions = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);

/** 同じパスの読み取りから書き込みまでを直列に実行する。
 * @param filePath 排他対象の絶対パス
 * @param operation 正本を操作する処理
 * @returns 操作の結果
 */
export async function serialize<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    const absolute = path.resolve(filePath);
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    const previous = pending.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(async () => {
        let release: (() => Promise<void>) | undefined;
        for (let attempt = 1; !release; attempt++) {
            release = await tryFileLock(absolute);
            if (!release) await delay(Math.min(attempt * 10, 200));
        }
        try { return await operation(); }
        finally { await release(); }
    });
    pending.set(key, result);
    try {
        return await result;
    } finally {
        // 後続があれば、その処理が終わるまで列を保持する
        if (pending.get(key) === result) pending.delete(key);
    }
}

/** 終了時の中断後に、すでに登録されたファイル操作の完了を待つ。 */
export async function drainFileOperations(): Promise<void> {
    await Promise.allSettled(pending.values());
}

/** 生存するプロセスのロックを保持し、空いていれば所有権を返す。
 * @param target 排他対象の絶対パス
 * @returns 排他を解放する関数。使用中なら undefined
 */
export async function tryFileLock(target: string): Promise<(() => Promise<void>) | undefined> {
    const parent = path.dirname(target);
    await mkdir(parent, { recursive: true });
    const lockPath = path.join(parent, `.${path.basename(target)}.lock`);
    const readOwner = async () => {
        try { return await readJSON(lockPath, lockOwnerSchema); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return undefined;
        }
    };
    const isAlive = (pid: number) => {
        try { process.kill(pid, 0); return true; }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
            if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
            throw error;
        }
    };
    const owner = await readOwner();
    if (owner) {
        if (isAlive(owner.pid)) return undefined;
        // 回収者同士を直列化し、古い PID を読んだ別の回収者が後継のロックを消す競合を防ぐ
        const releaseReaper = await tryFileLock(lockPath + '.reaper');
        if (!releaseReaper) return undefined;
        try {
            const current = await readOwner();
            if (current && !isAlive(current.pid)) await unlink(lockPath);
        } finally { await releaseReaper(); }
    }
    // O_EXCL で作った同一ボリューム上のファイルに所有者を書いてから、排他的なリンクで公開する
    // 作成直後にクラッシュしても、他プロセスが空のロックを読むことはない
    const temporary = path.join(parent, `.r2vtmp-lock-${process.pid}-${randomUUID()}`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
        try { await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() })); }
        finally { await handle.close(); }
        try { await link(temporary, lockPath); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            return undefined;
        }
        return () => unlink(lockPath);
    } finally { await unlink(temporary); }
}

/** JSON を読み、スキーマで検証する。
 * @param filePath JSON の絶対パス
 * @param schema 正本のスキーマ
 * @returns 検証済みの値
 */
export async function readJSON<T>(filePath: string, schema: z.ZodType<T>): Promise<T> {
    return schema.parse(JSON.parse(await readFile(filePath, 'utf8')));
}

/** 検証した JSON を一時ファイルから置き換える。呼び出し元で serialize を使う。
 * @param filePath JSON の絶対パス
 * @param schema 正本のスキーマ
 * @param value 保存する値
 */
export async function writeJSON<T>(filePath: string, schema: z.ZodType<T>, value: T): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await replaceFile(filePath, JSON.stringify(schema.parse(value), null, 4) + '\n');
}

/** 一時ファイルに書いてから置き換える。置き換え先を別の処理が読んでいる間の拒否は、待って書き直す。
 * @param filePath 置き換えるファイルの絶対パス
 * @param data 書き込む内容
 */
export async function replaceFile(filePath: string, data: string | Buffer): Promise<void> {
    // Windows では置き換え先を開いている処理があると rename が EPERM になるので、読み込みが終わるまで最大5秒待つ
    // https://github.com/isaacs/node-graceful-fs/blob/main/polyfills.js
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
        try {
            return await writeFileAtomic(filePath, data);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code ?? '';
            if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || Date.now() - startedAt > 5000) throw error;
            await delay(Math.min(attempt * 10, 100));
        }
    }
}

/** 完成した一時ファイルを、同名なら連番を付けて隣へ保存する。
 * @param filePath 希望する保存先
 * @param data 書き込む内容
 * @returns 実際の保存先
 */
export async function writeUniqueFile(filePath: string, data: Buffer): Promise<string> {
    return serialize(filePath, async () => {
        await mkdir(path.dirname(filePath), { recursive: true });
        const temporary = filePath + `.tmp-${randomUUID()}`;
        await replaceFile(temporary, data);
        try {
            const parsed = path.parse(filePath);
            // 書き込み済みの一時ファイルへのハードリンクを排他的に作り、同名の既存ファイルを保持する
            for (let number = 1; ; number++) {
                const destination = path.join(parsed.dir, parsed.name + (number === 1 ? '' : `-${String(number).padStart(2, '0')}`) + parsed.ext);
                try { await link(temporary, destination); return destination; }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
            }
        } finally {
            await unlink(temporary);
        }
    });
}

/** 多数のファイルを開く処理を同時に走らせる数の既定値 (ファイルハンドルの枯渇を防ぐ) */
export const fileConcurrency = 16;

/** 配列の各要素へ非同期の処理を、同時実行数を制限して適用する。結果は入力と同じ順に並ぶ。
 * @param items 処理する要素
 * @param limit 同時に走らせる処理の上限
 * @param task 要素ごとの処理
 * @returns 各要素の処理結果
 */
export async function mapConcurrent<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    // 空いた枠から次の要素を取り、1件の失敗で全体を失敗させる (Promise.all と同じ扱い)
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await task(items[index], index);
        }
    }));
    return results;
}

/** identify() のインメモリキャッシュ (mtimeMs・size・ino・dev が一致すれば再読込を省く) */
const identityCache = new Map<string, { mtimeMs: bigint; identity: FileIdentity }>();
const IDENTITY_CACHE_MAX = 4096;

/** resolveInside() でルート実パスの解決結果を保持するキャッシュ */
const rootRealpathCache = new Map<string, string>();

/** ファイル ID と、サイズ・先頭・中間・末尾の指紋を取得する。
 * @param filePath 対象の絶対パス
 * @returns ファイルの身元
 */
export async function identify(filePath: string): Promise<FileIdentity> {
    const info = await stat(filePath, { bigint: true });
    const size = Number(info.size);
    const ino = String(info.ino);
    const dev = String(info.dev);
    const cached = identityCache.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.identity.size === size && cached.identity.ino === ino && cached.identity.dev === dev) {
        return cached.identity;
    }
    const hash = createHash('sha256').update(String(size));
    const handle = await open(filePath, 'r');
    try {
        // 小さいファイルも同じ3地点の規則で読み、全体読み込みの量を一定にする
        for (const offset of [0, Math.max(0, Math.floor(size / 2) - 32768), Math.max(0, size - 65536)]) {
            const buffer = Buffer.alloc(Math.min(65536, size - offset));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
            hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        await handle.close();
    }
    const identity: FileIdentity = { ino, dev, size, fingerprint: hash.digest('hex') };
    if (identityCache.size >= IDENTITY_CACHE_MAX) {
        const oldestKey = identityCache.keys().next().value;
        if (oldestKey !== undefined) identityCache.delete(oldestKey);
    }
    identityCache.set(filePath, { mtimeMs: info.mtimeMs, identity });
    return identity;
}

/** ファイル ID の一致を判定する。
 * @param left 記録された身元
 * @param right 現在の身元
 * @returns 同じ実体なら true
 */
export function sameFile(left: FileIdentity, right: FileIdentity): boolean {
    return left.ino === right.ino && left.dev === right.dev;
}

/** ルート内のパスを返す。既存の祖先の実パスまで確認する。
 * @param root 許可するルート
 * @param relativePath ルートからの相対パス
 * @returns 検証済みの絶対パス
 */
export async function resolveInside(root: string, relativePath: string): Promise<string> {
    const target = path.resolve(root, relativePath);
    let rootPath = rootRealpathCache.get(root);
    if (rootPath === undefined) {
        rootPath = await realpath(root);
        rootRealpathCache.set(root, rootPath);
    }
    assertInside(root, target);
    let ancestor = target;
    // 新規ファイルでは、最初に存在する親までさかのぼってリンク先を確かめる
    while (true) {
        try {
            assertInside(rootPath, await realpath(ancestor));
            return target;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            ancestor = path.dirname(ancestor);
        }
    }
}

/** パスがルート内か検証する。
 * @param root 許可するルート
 * @param target 対象の絶対パス
 */
function assertInside(root: string, target: string): void {
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        throw new Error('作品フォルダの外は指定できません。');
    }
}

/** 人が付ける名前を1階層のファイル名として検証する。
 * @param name 入力された名前
 * @returns 検証済みの名前
 */
export function validateName(name: string): string {
    return z.string().trim().min(1).refine((value) =>
        !/[<>:"/\\|?*]/.test(value) && ![...value].some((character) => character.charCodeAt(0) < 32) && !/[. ]$/.test(value) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) && value !== '..',
    '名前に使用できない文字が含まれています。').parse(name);
}

/** リンクをたどらずにフォルダ配下のファイルを列挙する。
 * @param directory 起点の絶対パス
 * @returns ファイルの絶対パス一覧
 */
export async function walk(directory: string): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    const files: string[] = [];
    // シンボリックリンクとジャンクションを走査対象から外す
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...await walk(entryPath));
        else if (entry.isFile()) files.push(entryPath);
    }
    return files;
}

/** Windows を含む OS のごみ箱へ送る。
 * @param filePaths 削除する絶対パス一覧
 */
export async function recycle(filePaths: string[]): Promise<void> {
    await trash(filePaths, { glob: false });
}

