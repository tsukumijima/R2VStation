import { spawn } from 'node:child_process';
import { createReadStream, type ReadStream } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { createReadableStreamFromReadable } from '@react-router/node';
import mime from 'mime-types';
import parseRange from 'range-parser';
import sharp from 'sharp';

import { identify, imageExtensions, replaceFile, resolveInside, serialize, videoExtensions } from '~/.server/fs';

/** 配信ストリームを操作層と共有し、Windows の改名前に読み取りハンドルを解放する。 */
export class MediaAccess {
    private readonly streams = new Map<ReadStream, string>();

    /**
     * @param root 作品ルート
     */
    constructor(private readonly root: string) {}

    /** 作品ごとに、読み取り処理とフォルダの変更を直列に実行する。
     * @param filePath 読み取るファイル
     * @param operation 読み取り処理
     * @returns 処理結果
     */
    async read<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
        const owner = path.relative(this.root, filePath).split(path.sep)[0];
        return serialize(path.join(this.root, owner), operation);
    }

    /** 配信中の読み取りを登録する。
     * @param stream 配信ストリーム
     * @param filePath 配信元
     */
    track(stream: ReadStream, filePath: string): void {
        this.streams.set(stream, filePath);
        stream.once('close', () => this.streams.delete(stream));
    }

    /** 改名するフォルダ配下の配信を閉じ、OS のハンドル解放まで待つ。
     * @param directory 改名元のフォルダ
     */
    async release(directory: string): Promise<void> {
        for (const [stream, filePath] of this.streams) {
            const relative = path.relative(directory, filePath);
            if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
            const closed = new Promise<void>((resolve) => stream.once('close', resolve));
            stream.destroy();
            await closed;
        }
    }
}

/** ルート内のファイルを Range・HEAD 対応で返す。
 * @param root 作品ルート
 * @param relativePath 対象の相対パス
 * @param request HTTP リクエスト
 * @param access 操作層と共有する読み取りの管理
 * @returns ファイルの応答
 */
export async function serveFile(root: string, relativePath: string, request: Request, access?: MediaAccess): Promise<Response> {
    const filePath = path.resolve(root, relativePath);
    if (access) return access.read(filePath, () => fileResponse(root, relativePath, request, access));
    return fileResponse(root, relativePath, request);
}

/** 検証したファイルから応答を作る。
 * @param root 配信ルート
 * @param relativePath 相対パス
 * @param request HTTP リクエスト
 * @param access 配信ハンドルの登録先
 * @returns ファイルの応答
 */
async function fileResponse(root: string, relativePath: string, request: Request, access?: MediaAccess): Promise<Response> {
    const filePath = await resolveInside(root, relativePath);
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('ファイルを選んでください。');
    // 同じパスで別のファイルに差し替わっても取り違えないよう、ファイル ID・サイズ・更新日時から検証子を作る
    const etag = `W/"${info.ino.toString(16)}-${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const validators = { 'ETag': etag, 'Last-Modified': info.mtime.toUTCString(), 'Cache-Control': 'no-cache' };
    // ブラウザが同じ内容を持っていれば本文を送らない (Range 付きの再生でも、条件の判定を先に行う)
    if (isNotModified(request, etag)) return new Response(null, { status: 304, headers: validators });
    const headers = new Headers({
        'Accept-Ranges': 'bytes', 'Content-Type': mime.lookup(filePath) || 'application/octet-stream',
        'Content-Length': String(info.size), ...validators, 'X-Content-Type-Options': 'nosniff',
    });
    let start = 0;
    let end = info.size - 1;
    let status = 200;
    const range = request.headers.get('range');
    if (range) {
        const parsed = parseRange(info.size, range, { combine: true });
        if (parsed === -1) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${info.size}` } });
        // 単一範囲を返し、複数範囲や壊れた指定は通常の全体応答にする
        if (parsed !== -2 && parsed.type === 'bytes' && parsed.length === 1) {
            ({ start, end } = parsed[0]);
            status = 206;
            headers.set('Content-Range', `bytes ${start}-${end}/${info.size}`);
            headers.set('Content-Length', String(end - start + 1));
        }
    }
    if (request.method === 'HEAD' || info.size === 0) return new Response(null, { status, headers });
    const stream = createReadStream(filePath, { start, end });
    access?.track(stream, filePath);
    const abort = () => stream.destroy();
    request.signal.addEventListener('abort', abort, { once: true });
    stream.once('close', () => request.signal.removeEventListener('abort', abort));
    return new Response(createReadableStreamFromReadable(stream), { status, headers });
}

/** 画像の縮小か動画の代表フレームをキャッシュして返す。
 * @param root 作品ルート
 * @param cacheDirectory キャッシュ先
 * @param relativePath 対象の相対パス
 * @param access 操作層と共有する読み取りの管理
 * @param size 1600 を指定すると長辺 1600px 以内のカード用画像を返す (省略時は 480×270px 以内)
 * @param request HTTP リクエスト (渡すと、ブラウザが同じ画像を持っているときに 304 を返す)
 * @returns JPEG の応答
 */
export async function serveThumbnail(root: string, cacheDirectory: string, relativePath: string, access?: MediaAccess, size?: 1600, request?: Request): Promise<Response> {
    const filePath = await resolveInside(root, relativePath);
    const identity = access ? await access.read(filePath, () => identify(filePath)) : await identify(filePath);
    // サムネイルの中身は元の素材の指紋と大きさだけで決まるので、それを検証子にする
    const etag = `"${identity.fingerprint}${size === 1600 ? '-1600' : ''}"`;
    const validators = { 'ETag': etag, 'Cache-Control': 'no-cache' };
    if (request !== undefined && isNotModified(request, etag)) return new Response(null, { status: 304, headers: validators });
    const cachePath = path.join(cacheDirectory, `${identity.fingerprint}${size === 1600 ? '-1600' : ''}.jpg`);
    const image = await serialize(cachePath, async () => {
        try {
            return await readFile(cachePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const extension = path.extname(filePath).toLowerCase();
        let input: string | Buffer;
        if (imageExtensions.has(extension)) input = filePath;
        else if (videoExtensions.has(extension)) input = await representativeFrame(filePath, size);
        else throw new Error('画像か動画を選んでください。');
        const bounds = size === 1600 ? { width: 1600, height: 1600 } : { width: 480, height: 270 };
        const output = await sharp(input).rotate().resize({ ...bounds, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
        // 解析中の改名や差し替えを確かめてからキャッシュへ置き、別の素材の画像を返さない
        const currentIdentity = access ? await access.read(filePath, () => identify(filePath)) : await identify(filePath);
        if (currentIdentity.fingerprint !== identity.fingerprint) throw new Error('素材が変わりました。一覧を読み直してください。');
        await mkdir(cacheDirectory, { recursive: true });
        await replaceFile(cachePath, output);
        return output;
    });
    return new Response(new Uint8Array(image), { headers: { 'Content-Type': 'image/jpeg', ...validators } });
}

/** ブラウザが送った If-None-Match が今の内容の ETag と一致し、本文を送らずに済むか判定する (弱い比較)。
 * 更新日時を保ったまま別のファイルへ差し替えても取り違えないよう、If-Modified-Since では判定しない。
 * @param request HTTP リクエスト
 * @param etag 今の内容の ETag
 * @returns 304 を返してよければ true
 */
function isNotModified(request: Request, etag: string): boolean {
    const ifNoneMatch = request.headers.get('if-none-match');
    if (ifNoneMatch === null) return false;
    const current = etag.replace(/^W\//, '');
    return ifNoneMatch.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === current);
}

/** ffmpeg で先頭の代表フレームを取り出す。
 * @param filePath 動画の絶対パス
 * @param size カード用画像の長辺 (省略時は幅 480px)
 * @returns PNG のバイト列
 */
function representativeFrame(filePath: string, size?: 1600): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const scale = size === 1600 ? 'scale=1600:1600:force_original_aspect_ratio=decrease' : 'scale=480:-2';
        const process = spawn('ffmpeg', ['-v', 'error', '-i', filePath, '-frames:v', '1', '-vf', scale, '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { windowsHide: true });
        const chunks: Buffer[] = [];
        const errors: Buffer[] = [];
        process.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        process.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
        process.on('error', reject);
        process.on('close', (code) => {
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(`動画のサムネイルを作成できませんでした。${Buffer.concat(errors).toString('utf8')}`));
        });
    });
}

/** MCP で画像を見せるために、向きを補正して縦横1600ピクセル以内の JPEG に縮小する。
 * 動画として出力された WebP・APNG は先頭のフレームを使い、透過部分は切り抜きの縁が見分けやすい灰色で埋める。
 * @param filePath 画像の絶対パス
 * @returns JPEG のバイト列
 */
export function previewJpeg(filePath: string): Promise<Buffer> {
    return sharp(filePath).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#808080' }).jpeg({ quality: 80 }).toBuffer();
}

/** 指定時刻のフレームを元の解像度の PNG で取り出す。
 * @param filePath 動画の絶対パス
 * @param seconds 切り出す時刻の秒数
 * @returns PNG のバイト列
 */
export function captureFrame(filePath: string, seconds: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const process = spawn('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', filePath, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { windowsHide: true });
        const chunks: Buffer[] = [];
        const errors: Buffer[] = [];
        process.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        process.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
        process.on('error', reject);
        process.on('close', (code) => {
            const output = Buffer.concat(chunks);
            // 終端を越えた時刻では ffmpeg が成功しても画像を返さない
            if (code === 0 && output.length > 0) resolve(output);
            else reject(new Error(`このフレームを切り出せませんでした。動画の再生時刻を確認してください。${Buffer.concat(errors).toString('utf8')}`));
        });
    });
}
