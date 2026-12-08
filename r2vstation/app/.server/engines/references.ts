import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import express from 'express';
import mime from 'mime-types';
import sharp from 'sharp';
import { z } from 'zod';

import { fileConcurrency, identify, mapConcurrent, readJSON, replaceFile, resolveInside, sameFile, serialize, walk, writeJSON } from '~/.server/fs';

import type { Server } from 'node:http';
import type { Config } from '~/.server/config';
import type { PreparedReference } from '~/.server/engines/adapter';
import type { Composition, FileIdentity } from '~/.server/schema';

const execute = promisify(execFile);
const durationSchema = z.object({
    format: z.object({ duration: z.coerce.number().positive() }),
    streams: z.array(z.object({ avg_frame_rate: z.string().optional() })),
});
const videoSchema = z.object({ streams: z.array(z.object({
    codec_type: z.string(), codec_name: z.string().optional(), width: z.number().optional(), height: z.number().optional(), avg_frame_rate: z.string().optional(),
})) });
type ReferenceCandidate = { filePath: string; size: number; ino?: string; dev?: string; identity?: Promise<FileIdentity> };
export type ReferenceSearch = { paths: Map<string, Promise<ReferenceCandidate[]>>; canRefreshContent?: boolean };

/** 記録された身元から参照の現在地を探し、元ファイルの差し替えを検出する。
 * @param root 作品のルート
 * @param reference 記録された参照
 * @param search 同じ loader 内で共有する索引と、同じファイル ID の内容更新を許可する指定
 * @returns 現在の参照と絶対パス
 */
export async function locateReference(root: string, reference: Composition['references'][number], search: ReferenceSearch = { paths: new Map() }) {
    const originalPath = await resolveInside(root, reference.path);
    const copies: { reference: typeof reference; filePath: string }[] = [];
    /** サイズで候補を絞り、内容の更新を許可した場合は同じファイル ID の最新版も読む。
     * @param candidate ファイルの候補
     * @returns 身元が一致した現在地
     */
    const match = async (candidate: ReferenceCandidate) => {
        const { filePath } = candidate;
        try {
            const canRefreshContent = search.canRefreshContent && (candidate.ino === undefined ||
                (candidate.ino === reference.identity.ino && candidate.dev === reference.identity.dev));
            if (!canRefreshContent && candidate.size !== reference.identity.size) return;
            const identity = await (candidate.identity ??= identify(filePath));
            if (identity.fingerprint === reference.identity.fingerprint || (search.canRefreshContent && sameFile(identity, reference.identity))) {
                const located = { reference: { ...reference, identity, path: path.relative(root, filePath).split(path.sep).join('/') }, filePath };
                if (sameFile(identity, reference.identity)) return located;
                copies.push(located);
            }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    };
    // 通常の読み出しでは、記録された1ファイルだけを確認する
    try {
        const direct = await match({ filePath: originalPath, size: (await stat(originalPath)).size });
        if (direct) return direct;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    // 改名先の候補一覧は要求ごとに1回だけ作り、別作品への移動にも同じ索引で追随する
    if (!search.paths.has(root)) search.paths.set(root, (async () => {
        const files = (await walk(root)).filter((filePath) => !path.basename(filePath).startsWith('.'));
        const entries = await mapConcurrent(files, fileConcurrency, async (filePath): Promise<ReferenceCandidate | null> => {
            try {
                const info = await stat(filePath, { bigint: true });
                return { filePath, size: Number(info.size), ino: String(info.ino), dev: String(info.dev) };
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                return null;
            }
        });
        return entries.filter((entry): entry is ReferenceCandidate => entry !== null);
    })());
    const candidates = await search.paths.get(root)!;
    // メタデータで ID の一致を先に選び、改名先の1ファイルだけ指紋を計算する
    const exact = candidates.find((candidate) => candidate.ino === reference.identity.ino && candidate.dev === reference.identity.dev);
    if (exact) {
        const located = await match(exact);
        if (located) return located;
    }
    // match() がサイズで弾く候補は先に外し、残りだけを並べ替える (作品ルート全体の候補を参照ごとに並べ替えると遅いため)
    const isMatchable = (candidate: ReferenceCandidate) => candidate.size === reference.identity.size || (search.canRefreshContent === true &&
        (candidate.ino === undefined || (candidate.ino === reference.identity.ino && candidate.dev === reference.identity.dev)));
    const remaining = candidates.filter((candidate) => candidate.filePath !== originalPath && candidate !== exact && isMatchable(candidate));
    // 元の作品と共有素材を先に探し、無関係な作品のファイルを読む回数を抑える
    const owner = reference.path.split('/')[0];
    const isPreferred = (candidate: ReferenceCandidate) => [owner, 'Library'].includes(path.relative(root, candidate.filePath).split(path.sep)[0]);
    const prioritized = [...remaining.filter(isPreferred), ...remaining.filter((candidate) => !isPreferred(candidate))];
    for (const candidate of prioritized) {
        const located = await match(candidate);
        if (located) return located;
    }
    // 別ボリュームへの移動など、ID が変わった場合は内容が一致する候補が1件のときだけ補完する
    if (copies.length === 1) return copies[0];
    throw new Error(`参照「${path.basename(reference.path)}」が見つからないか、内容が変わっています。参照を選び直してください。`);
}

/** 指紋ごとのメディア情報 (尺・フレームレート) のインメモリキャッシュ */
const mediaInfoCache = new Map<string, { duration: number; frameRate?: number }>();
const MEDIA_INFO_CACHE_MAX = 4096;

/** 入力動画・音声の尺と、動画の実フレームレートを同じキャッシュから取得する。
 * @param filePath メディアの絶対パス
 * @param cacheDirectory 指紋をキーにしたメディア情報のキャッシュ先
 * @returns 秒数とフレームレート (音声では未定義)
 */
export async function referenceMediaInfo(filePath: string, cacheDirectory: string): Promise<{ duration: number; frameRate?: number }> {
    const identity = await identify(filePath);
    const cached = mediaInfoCache.get(identity.fingerprint);
    if (cached !== undefined) return cached;
    // 尺だけのキャッシュと区別し、フレームレートも記録された情報を共有する
    const cachePath = path.join(cacheDirectory, identity.fingerprint + '-media.json');
    const info = await serialize(cachePath, async () => {
        try { return await readJSON(cachePath, durationSchema); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=avg_frame_rate', '-of', 'json', filePath], { windowsHide: true });
        const result = durationSchema.parse(JSON.parse(stdout));
        await writeJSON(cachePath, durationSchema, result);
        return result;
    });
    const [frames, seconds] = (info.streams[0]?.avg_frame_rate ?? '0/1').split('/').map(Number);
    const frameRate = frames / seconds;
    const computed = { duration: info.format.duration, frameRate: Number.isFinite(frameRate) && frameRate > 0 ? frameRate : undefined };
    if (mediaInfoCache.size >= MEDIA_INFO_CACHE_MAX) {
        const oldestKey = mediaInfoCache.keys().next().value;
        if (oldestKey !== undefined) mediaInfoCache.delete(oldestKey);
    }
    mediaInfoCache.set(identity.fingerprint, computed);
    return computed;
}

/** 入力動画・音声の実際の尺を取得する。
 * @param filePath メディアの絶対パス
 * @param cacheDirectory メディア情報のキャッシュ先
 * @returns 秒数
 */
export async function referenceDuration(filePath: string, cacheDirectory: string): Promise<number> {
    return (await referenceMediaInfo(filePath, cacheDirectory)).duration;
}

/** 参照動画から音声トラックだけを無劣化で外した複製を作り、キャッシュから返す。
 * 映像は再エンコードせず (`-c:v copy`)、同じ元ファイルには一度だけ ffmpeg を実行する。
 * @param filePath 元の動画の絶対パス
 * @param identity 元の動画の身元 (指紋をキャッシュのキーにする)
 * @param cacheDirectory 音声を外した複製の置き場
 * @param signal 終了通知
 * @returns 音声を外した複製の絶対パス (元のファイル名に _noaudio を付けた名前)
 */
export async function mutedVideoCopy(filePath: string, identity: FileIdentity, cacheDirectory: string, signal?: AbortSignal): Promise<string> {
    const source = path.parse(filePath);
    // Runway のアセット名にも使われるので、元の名前が読める形で置く
    const directory = path.join(cacheDirectory, identity.fingerprint);
    const destination = path.join(directory, `${source.name}_noaudio${source.ext}`);
    await serialize(directory, async () => {
        try { await stat(destination); return; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        await mkdir(directory, { recursive: true });
        // 書き込み途中のファイルを完成品として再利用しないよう、一時ファイルに書いてから置き換える
        const temporary = path.join(directory, `${randomBytes(8).toString('hex')}.tmp${source.ext}`);
        try {
            await execute('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', filePath, '-map', '0:v', '-c:v', 'copy', '-an', '-movflags', '+faststart', temporary], { windowsHide: true, signal });
            await rename(temporary, destination);
        } finally {
            await rm(temporary, { force: true });
        }
    });
    return destination;
}

/** 参照の現在地を探し、エンジンへ送るファイルを決める。
 * 音声を渡さない設定の参照動画は、音声を外した複製とその身元を返す。
 * @param config 作品ルートの設定
 * @param dataDirectory キャッシュの保存先
 * @param reference 固定した参照
 * @param signal 終了通知
 * @returns 送るファイルの絶対パスと身元、元の参照の現在地
 */
export async function resolveSendFile(config: Pick<Config, 'projectsRoot'>, dataDirectory: string, reference: Composition['references'][number], signal?: AbortSignal) {
    const located = await locateReference(config.projectsRoot, reference);
    if (reference.kind !== 'video' || reference.includeAudio !== false) return { filePath: located.filePath, identity: located.reference.identity, located };
    const filePath = await mutedVideoCopy(located.filePath, located.reference.identity, path.join(dataDirectory, 'cache/muted-refs'), signal);
    return { filePath, identity: await identify(filePath), located };
}

/** 投入に登録した動画だけを、専用の配信口と quick tunnel で公開する。 */
export class ReferenceDelivery {
    private server?: Server;
    private child?: ChildProcess;
    private completion?: Promise<void>;
    private publicUrl = '';
    private readonly token = randomBytes(32).toString('hex');

    /**
     * @param cloudflaredPath cloudflared の実行ファイルのパス
     */
    constructor(private readonly cloudflaredPath: string) {}

    /** 配信口をループバックにだけ開き、トンネルの URL を待つ。
     * @param files この投入で公開する動画の絶対パス
     * @param signal サーバー終了時の中断通知
     * @returns 各入力動画に対応する公開 URL
     */
    async start(files: string[], signal: AbortSignal): Promise<string[]> {
        const app = express();
        app.disable('x-powered-by');
        // express のファイル配信を使い、登録したパス以外はすべて 404 にする
        // 作品の置き場や一時フォルダの途中にドット始まりのフォルダがあっても配信できるよう dotfiles を許可する
        files.forEach((filePath, index) => app.get(`/${this.token}/${index}`, (_request, response) => response.sendFile(filePath, { dotfiles: 'allow' })));
        app.use((_request, response) => { response.sendStatus(404); });
        try {
            this.server = app.listen(0, '127.0.0.1');
            await new Promise<void>((resolve, reject) => { this.server!.once('listening', resolve); this.server!.once('error', reject); });
            const address = this.server.address();
            if (!address || typeof address === 'string') throw new Error('参照動画の配信口を開けませんでした。');
            const child = spawn(this.cloudflaredPath, ['tunnel', '--url', `http://127.0.0.1:${address.port}`, '--no-autoupdate'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            this.child = child;
            this.completion = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()); });
            let onAbort = () => {};
            this.publicUrl = await new Promise<string>((resolve, reject) => {
                let output = '';
                const timeout = setTimeout(() => reject(new Error(`参照動画の公開 URL を取得できませんでした。${output.slice(-1500)}`)), 45000);
                /** cloudflared の出力から割り当てられた URL を拾う。
                 * @param chunk プロセスの出力
                 */
                const onData = (chunk: Buffer) => {
                    output += chunk.toString();
                    const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
                    // URL の割り当て後、Cloudflare との接続も確立してから投入先へ渡す
                    if (match && output.includes('Registered tunnel connection')) { clearTimeout(timeout); resolve(match[0]); }
                };
                child.stdout!.on('data', onData);
                child.stderr!.on('data', onData);
                child.once('error', (error) => { clearTimeout(timeout); reject(error); });
                child.once('close', () => { clearTimeout(timeout); reject(new Error(`参照動画のトンネルが終了しました。${output.slice(-1500)}`)); });
                onAbort = () => { clearTimeout(timeout); reject(signal.reason); };
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) onAbort();
            }).finally(() => signal.removeEventListener('abort', onAbort));
            // 新しいホスト名が名前解決でき、登録した参照を配信できるところまで待つ
            // 新しいホスト名が公開の DNS で引けるまでの時間は Cloudflare の状況で数秒から2分ほどまで変わるので、最大3分待つ
            // 割り当て直後から短い間隔で問い合わせると「存在しない」という応答が DNS に残って解決が遅れるので、最初に10秒待ってから問い合わせる
            const deadline = Date.now() + 180000;
            let isReady = false;
            let failure: unknown;
            await delay(10000, undefined, { signal });
            while (Date.now() < deadline) {
                try {
                    const response = await fetch(`${this.publicUrl}/${this.token}/0`, { method: 'HEAD', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
                    if (response.ok) { isReady = true; break; }
                    failure = new Error(`Reference delivery returned ${response.status}`);
                } catch (error) { signal.throwIfAborted(); failure = error; }
                await delay(5000, undefined, { signal });
            }
            if (!isReady) throw new Error(`参照動画の公開 URL に接続できませんでした。${String(failure)}`);
            console.log(`Reference tunnel started: ${child.pid}`);
            return files.map((_file, index) => `${this.publicUrl}/${this.token}/${index}`);
        } catch (error) { await this.close(); throw error; }
    }

    /** 自分で起動したトンネルと配信口を閉じ、子プロセスの終了を待つ。 */
    async close(): Promise<void> {
        if (this.child && this.child.exitCode === null) {
            this.child.kill();
            await this.completion;
            console.log(`Reference tunnel stopped: ${this.child.pid}`);
        }
        this.child = undefined;
        if (this.server) {
            this.server.closeAllConnections();
            await new Promise<void>((resolve) => this.server!.close(() => resolve()));
            this.server = undefined;
        }
    }
}

/** 送信用に変換した参照のキャッシュの置き場 (既存のキャッシュを使い続けるため、フォルダ名は変えない)。
 * @param dataDirectory 設定とキャッシュの保存先
 * @returns キャッシュのフォルダ
 */
export function referenceCacheDirectory(dataDirectory: string): string {
    return path.join(dataDirectory, 'cache/modelark');
}

/** 送信先ごとの画像の制約 */
export type ReferenceImageRules = {
    /** キャッシュのファイル名に入れる送信先の名前 (変換条件が違う送信先でキャッシュを共有しない) */
    cacheTag: string;
    /** 長辺の上限 (上限がない送信先は Infinity) */
    maxEdge: number;
    /** エンコード後の容量の上限 */
    maxBytes: number;
    /** PNG・JPEG に加えて、元のまま送れる画像形式 */
    supportsWebP?: boolean;
    /** 縮小後も保つ短辺の下限 */
    minShortEdge?: number;
    /** 受け付ける縦横比 (幅 / 高さ) の範囲 */
    aspectRange?: [number, number];
    /** 短辺や縦横比が範囲外のときに出す理由 */
    sizeError?: string;
};

/** 送信先の制約を満たす画像はそのまま使い、変換した PNG や JPEG はキャッシュする。
 * @param filePath 元の画像
 * @param identity 元の画像の身元 (キャッシュのキー)
 * @param dataDirectory 設定とキャッシュの保存先
 * @param rules 送信先の制約
 * @param signal 終了通知
 * @returns 送る画像のパスと MIME タイプ
 */
export async function prepareReferenceImage(filePath: string, identity: FileIdentity, dataDirectory: string, rules: ReferenceImageRules, signal: AbortSignal): Promise<{ filePath: string; contentType: 'image/png' | 'image/jpeg' | 'image/webp' }> {
    const metadata = await sharp(filePath).metadata();
    if (!metadata.width || !metadata.height) throw new Error('参照画像の大きさを読み取れません。別の画像を選んでください。');
    const aspect = metadata.width / metadata.height;
    // 送信先が短辺と縦横比を制限する場合は、変換前に元の画像で確かめる
    if ((rules.minShortEdge !== undefined && Math.min(metadata.width, metadata.height) < rules.minShortEdge) || (rules.aspectRange && (aspect < rules.aspectRange[0] || aspect > rules.aspectRange[1]))) {
        throw new Error(rules.sizeError ?? '参照画像の大きさか縦横比が送信先の条件に合いません。別の画像を選んでください。');
    }
    const contentType = mime.lookup(filePath);
    // 形式・容量・寸法が範囲内なら、再エンコードによる画質の変化を避ける
    const isSupportedFormat = (contentType === 'image/png' && metadata.format === 'png') ||
        (contentType === 'image/jpeg' && metadata.format === 'jpeg') ||
        (rules.supportsWebP === true && contentType === 'image/webp' && metadata.format === 'webp');
    if (isSupportedFormat && (metadata.pages ?? 1) === 1 && Math.max(metadata.width, metadata.height) <= rules.maxEdge && (await stat(filePath)).size <= rules.maxBytes) {
        return { filePath, contentType };
    }
    const directory = referenceCacheDirectory(dataDirectory);
    await mkdir(directory, { recursive: true });
    const hasTransparency = metadata.hasAlpha && !(await sharp(filePath).stats()).isOpaque;
    const extension = hasTransparency ? '.png' : '.jpg';
    const edgeTag = Number.isFinite(rules.maxEdge) ? `${rules.maxEdge}px` : 'orig';
    const destination = path.join(directory, `${identity.fingerprint}-max-${rules.cacheTag}-${edgeTag}-transparent-png-jpeg85-v2${extension}`);
    // 同じ素材を同時に投入した場合も、変換条件を含むキャッシュの作成を1回にまとめる
    await serialize(destination, async () => {
        try { await stat(destination); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            let edge = Math.min(rules.maxEdge, Math.max(metadata.width!, metadata.height!));
            // エンコード後の容量を測り、容量上限を超えた場合だけ縦横比を保ってさらに縮小する
            while (true) {
                signal.throwIfAborted();
                const image = sharp(filePath).rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true });
                const { data, info } = await (hasTransparency ? image.png() : image.jpeg({ quality: 85 })).toBuffer({ resolveWithObject: true });
                if (rules.minShortEdge !== undefined && Math.min(info.width, info.height) < rules.minShortEdge) throw new Error(`縮小した参照画像の短辺が${rules.minShortEdge}ピクセル未満になります。大きさの設定か参照画像を選び直してください。`);
                if (data.length <= rules.maxBytes) { await replaceFile(destination, data); break; }
                if (edge <= 1) throw new Error('参照画像を送信できる容量に縮小できませんでした。別の画像を選んでください。');
                edge = Math.max(1, Math.floor(edge * Math.min(0.9, Math.sqrt(rules.maxBytes / data.length) * 0.95)));
            }
        }
    });
    return { filePath: destination, contentType: hasTransparency ? 'image/png' : 'image/jpeg' };
}

/** ffmpeg で参照を変換し、結果をキャッシュする。中断時に不完全な変換結果を残さないよう、一時ファイルへ書き出してから移す。
 * @param filePath 元のファイル
 * @param destination キャッシュの保存先
 * @param args 入力と出力の間に置く ffmpeg の引数
 * @param signal 終了通知
 * @returns 変換後のファイルのパス
 */
export async function transcodeReference(filePath: string, destination: string, args: string[], signal: AbortSignal): Promise<string> {
    await mkdir(path.dirname(destination), { recursive: true });
    await serialize(destination, async () => {
        try { await stat(destination); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${randomUUID()}.tmp${path.extname(destination)}`);
            try {
                await execute('ffmpeg', ['-v', 'error', '-nostdin', '-threads', '1', '-i', filePath, ...args, '-y', temporary], { windowsHide: true, signal });
                await rename(temporary, destination);
            } catch (convertError) {
                await rm(temporary, { force: true });
                throw convertError;
            }
        }
    });
    return destination;
}

/** ffmpeg の引数: H.264 / AAC の MP4 にする */
export const mp4TranscodeArgs = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart'];
/** ffmpeg の引数: 44.1kHz ステレオの 16bit WAV にする */
export const wavTranscodeArgs = ['-vn', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2'];

/** ファイルを data URI にする。
 * @param filePath 送るファイル
 * @param contentType MIME タイプ
 * @returns data URI
 */
export async function readDataUri(filePath: string, contentType: string): Promise<string> {
    const bytes = await readFile(filePath);
    return `data:${contentType};base64,${bytes.toString('base64')}`;
}

/** 参照ファイルの MIME タイプを拡張子から決める。
 * @param filePath 送るファイル
 * @returns MIME タイプ
 */
export function referenceContentType(filePath: string): string {
    const contentType = mime.lookup(filePath);
    if (!contentType) throw new Error('参照ファイルの形式を判別できません。別の形式で保存してください。');
    return contentType;
}

/** ffprobe で参照動画の映像と音声のストリームを読み取る。
 * @param filePath 参照動画
 * @param signal 終了通知
 * @returns ストリームの一覧
 */
export async function probeVideoStreams(filePath: string, signal: AbortSignal) {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', filePath], { windowsHide: true, signal });
    return videoSchema.parse(JSON.parse(stdout)).streams;
}

/** 元の参照を変更せず、送信先ごとの変換を並び順のまま適用する。
 * @param config ファイルの設定
 * @param dataDirectory 派生ファイルの保存先
 * @param references 固定した参照の並び
 * @param signal 終了通知
 * @param convert 送るファイル1件を送信先の形にする処理
 * @returns API に送る参照
 */
export async function mapReferences(
    config: Pick<Config, 'projectsRoot'>,
    dataDirectory: string,
    references: Composition['references'],
    signal: AbortSignal,
    convert: (reference: Composition['references'][number], file: { filePath: string; identity: FileIdentity }) => Promise<PreparedReference>,
): Promise<PreparedReference[]> {
    const prepared: PreparedReference[] = [];
    // 種類ごとの番号は元の並びを保ち、変換で順序を変えない
    for (const reference of references) {
        // 音声を渡さない設定の参照動画は、音声を外した複製を送る
        const { filePath, identity } = await resolveSendFile(config, dataDirectory, reference, signal);
        signal.throwIfAborted();
        prepared.push(await convert(reference, { filePath, identity }));
    }
    return prepared;
}
