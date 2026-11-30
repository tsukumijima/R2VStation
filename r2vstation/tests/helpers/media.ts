import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import sharp from 'sharp';


const execute = promisify(execFile);

/** ffmpeg を非表示で実行し、検証用の短い動画や音声を作る。出力先は上書きする。
 * @param args 入力と出力を含む ffmpeg の引数
 */
export async function ffmpeg(...args: string[]): Promise<void> {
    await execute('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true });
}

/** テストパターンの H.264 動画を作る。
 * @param filePath 出力先
 * @param options 寸法・フレームレート・秒数・音声の有無
 */
export async function createTestVideo(filePath: string, options: { size?: string; rate?: number; duration?: number; hasAudio?: boolean } = {}): Promise<void> {
    const { size = '640x360', rate = 24, duration = 2, hasAudio = false } = options;
    await ffmpeg(
        '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`,
        ...(hasAudio ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`, '-c:a', 'aac'] : []),
        '-t', String(duration), '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', filePath,
    );
}

/** 正弦波の WAV を作る。
 * @param filePath 出力先
 * @param duration 秒数
 */
export async function createTestAudio(filePath: string, duration = 2): Promise<void> {
    await ffmpeg('-f', 'lavfi', '-i', `sine=frequency=440:duration=${duration}`, '-threads', '1', filePath);
}

/** ffprobe で動画の長さを読む。
 * @param filePath 対象の動画
 * @returns 秒数
 */
export async function probeDuration(filePath: string): Promise<number> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath], { windowsHide: true });
    return Number(JSON.parse(stdout).format.duration);
}

/** 単色の PNG を作る。
 * @param width 幅
 * @param height 高さ
 * @param background 背景色
 * @returns PNG のバイト列
 */
export async function solidPng(width: number, height: number, background = '#357087'): Promise<Buffer> {
    return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}
