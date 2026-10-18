import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';

const execute = promisify(execFile);
const probeSchema = z.object({
    streams: z.array(z.object({
        width: z.number().positive(),
        height: z.number().positive(),
        sample_aspect_ratio: z.string().optional(),
        side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
    })),
    frames: z.array(z.object({ best_effort_timestamp_time: z.string(), pkt_duration_time: z.string().optional() })),
});

export type VideoInfo = {
    duration: number;
    width: number;
    height: number;
    timestamps: number[];
};

/**
 * 動画の表示寸法と、表示順のフレーム時刻を取得する。
 * @param videoPath 元動画の絶対パス
 * @returns 回転と画素比を反映した寸法、動画尺、先頭基準の時刻
 */
export async function probeVideo(videoPath: string): Promise<VideoInfo> {
    const { stdout } = await execute('ffprobe', [
        '-v', 'error', '-threads', '1', '-select_streams', 'v:0',
        '-show_streams', '-show_frames', '-show_entries',
        'stream=width,height,sample_aspect_ratio:stream_side_data=rotation:frame=best_effort_timestamp_time,pkt_duration_time',
        '-of', 'json', videoPath,
    ], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    const info = probeSchema.parse(JSON.parse(stdout));
    const stream = info.streams[0];
    // 音声だけのファイルや、フレームのない動画は生成対象にできない
    if (stream === undefined || info.frames.length === 0) {
        throw new Error('動画のフレームを取得できませんでした。');
    }
    const firstTime = Number(info.frames[0].best_effort_timestamp_time);
    const timestamps = info.frames.map((frame) => Number(frame.best_effort_timestamp_time) - firstTime);
    const lastDuration = Number(info.frames.at(-1)!.pkt_duration_time)
        || timestamps.at(-1)! - (timestamps.at(-2) ?? 0);
    const duration = timestamps.at(-1)! + lastDuration;
    // 壊れた時刻情報を ffmpeg の選択式へ渡す前に止める
    if (!Number.isFinite(duration) || duration <= 0 || timestamps.some((time) => !Number.isFinite(time))) {
        throw new Error('動画の長さを取得できませんでした。');
    }
    const [numerator, denominator] = (stream.sample_aspect_ratio ?? '1:1').split(':').map(Number);
    const width = Math.round(stream.width * (numerator > 0 && denominator > 0 ? numerator / denominator : 1));
    const rotation = stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0;
    const isRotated = Math.abs(rotation) % 180 === 90;
    return { duration, width: isRotated ? stream.height : width, height: isRotated ? width : stream.height, timestamps };
}

/**
 * WebCodecs と同じく、指定時刻を含む表示フレームの添字を選ぶ。
 * @param timestamps 先頭基準のフレーム時刻
 * @param time 取得する時刻
 * @returns 指定時刻以下で最後に始まるフレームの添字
 */
export function findFrameIndex(timestamps: number[], time: number): number {
    let low = 0;
    let high = timestamps.length;
    // 可変フレームレートでも、丸めたフレーム番号に頼らず表示時刻で選ぶ
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (timestamps[middle] <= time + 0.0000001) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return Math.max(0, low - 1);
}

/**
 * 選んだフレームを1回の連続デコードで取り出し、コールバックで1枚ずつ処理する。
 * @param videoPath 元動画の絶対パス
 * @param indexes 重複のない昇順のフレーム添字
 * @param width 出力画素の横幅
 * @param height 出力画素の高さ
 * @param onFrame 画素と選択順の添字を受け取る処理
 * @returns ffmpeg の正常終了後に解決する Promise
 */
export async function readFrames(
    videoPath: string, indexes: number[], width: number, height: number,
    onFrame: (pixels: Uint8ClampedArray, index: number) => void,
): Promise<void> {
    let terms = indexes.map((index) => `eq(n\\,${index})`);
    // 長い加算をそのまま並べると ffmpeg の式パーサーの再帰上限に達するため、二分木にする
    while (terms.length > 1) {
        terms = Array.from({ length: Math.ceil(terms.length / 2) }, (_, index) =>
            terms[index * 2 + 1] === undefined ? terms[index * 2] : `(${terms[index * 2]}+${terms[index * 2 + 1]})`);
    }
    const selection = terms[0];
    const child = spawn('ffmpeg', [
        '-v', 'error', '-nostdin', '-threads', '1', '-i', videoPath, '-map', '0:v:0',
        '-an', '-sn', '-filter_threads', '1', '-vf', `select=${selection},scale=${width}:${height},setsar=1`,
        '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const completion = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => {
            // stderr は失敗理由として呼び出し側へ返す
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg failed (${code}): ${stderr}`));
        });
    });
    // 読み出し中の失敗でも、終了待ちの Promise を未処理のまま残さない
    void completion.catch(() => {});
    const frameBytes = width * height * 4;
    const pixels = new Uint8ClampedArray(frameBytes);
    let filled = 0;
    let frameIndex = 0;
    try {
        // パイプの断片をフレーム単位へまとめ、動画全体をメモリに保持しない
        for await (const chunk of child.stdout) {
            let offset = 0;
            while (offset < chunk.length) {
                const length = Math.min(frameBytes - filled, chunk.length - offset);
                pixels.set(chunk.subarray(offset, offset + length), filled);
                filled += length;
                offset += length;
                if (filled === frameBytes) {
                    onFrame(pixels, frameIndex++);
                    filled = 0;
                }
            }
        }
        await completion;
        // 不完全なデコード結果を完成したタイルとして保存しない
        if (filled !== 0 || frameIndex !== indexes.length) {
            throw new Error('動画のフレームを最後まで読み込めませんでした。');
        }
    } finally {
        // コールバックが失敗した場合も、この呼び出しで起動した子プロセスだけを終了する
        if (child.exitCode === null) child.kill();
        await completion.catch(() => {});
    }
}
