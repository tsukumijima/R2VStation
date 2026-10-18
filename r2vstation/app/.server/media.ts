import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { createReadableStreamFromReadable } from '@react-router/node';
import mime from 'mime-types';
import parseRange from 'range-parser';
import sharp from 'sharp';
import writeFileAtomic from 'write-file-atomic';

import { identify, imageExtensions, resolveInside, serialize, videoExtensions } from '~/.server/fs';

/** ルート内のファイルを Range・HEAD 対応で返す。
 * @param root 作品ルート
 * @param relativePath 対象の相対パス
 * @param request HTTP リクエスト
 * @returns ファイルの応答
 */
export async function serveFile(root: string, relativePath: string, request: Request): Promise<Response> {
    const filePath = await resolveInside(root, relativePath);
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('ファイルを選んでください。');
    const headers = new Headers({
        'Accept-Ranges': 'bytes', 'Content-Type': mime.lookup(filePath) || 'application/octet-stream',
        'Content-Length': String(info.size), 'Last-Modified': info.mtime.toUTCString(),
        'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff',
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
    const abort = () => stream.destroy();
    request.signal.addEventListener('abort', abort, { once: true });
    stream.once('close', () => request.signal.removeEventListener('abort', abort));
    return new Response(createReadableStreamFromReadable(stream), { status, headers });
}

/** 画像の縮小か動画の代表フレームをキャッシュして返す。
 * @param root 作品ルート
 * @param cacheDirectory キャッシュ先
 * @param relativePath 対象の相対パス
 * @returns JPEG の応答
 */
export async function serveThumbnail(root: string, cacheDirectory: string, relativePath: string): Promise<Response> {
    const filePath = await resolveInside(root, relativePath);
    const identity = await identify(filePath);
    const cachePath = path.join(cacheDirectory, `${identity.fingerprint}.jpg`);
    const image = await serialize(cachePath, async () => {
        try {
            return await readFile(cachePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const extension = path.extname(filePath).toLowerCase();
        let input: string | Buffer;
        if (imageExtensions.has(extension)) input = filePath;
        else if (videoExtensions.has(extension)) input = await representativeFrame(filePath);
        else throw new Error('画像か動画を選んでください。');
        const output = await sharp(input).rotate().resize({ width: 480, height: 270, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
        await mkdir(cacheDirectory, { recursive: true });
        await writeFileAtomic(cachePath, output);
        return output;
    });
    return new Response(new Uint8Array(image), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' } });
}

/** ffmpeg で先頭の代表フレームを取り出す。
 * @param filePath 動画の絶対パス
 * @returns PNG のバイト列
 */
function representativeFrame(filePath: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const process = spawn('ffmpeg', ['-v', 'error', '-i', filePath, '-frames:v', '1', '-vf', 'scale=480:-2', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { windowsHide: true });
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
