import { spawn } from 'node:child_process';

/**
 * フレームを1回の連続デコードで取り出し、コールバックで1枚ずつ処理する。
 * @param videoPath 元動画の絶対パス
 * @param indexes 重複のない昇順のフレーム番号 (all なら全フレーム)
 * @param width 出力画素の横幅
 * @param height 出力画素の高さ
 * @param onFrame 画素と選択順の添字を受け取る処理
 * @param signal 中断の合図
 * @returns デコードしたフレーム数 (ffmpeg の正常終了後に解決する)
 */
export async function readFrames(
    videoPath: string, indexes: number[] | 'all', width: number, height: number,
    onFrame: (pixels: Uint8ClampedArray, index: number) => void, signal?: AbortSignal,
): Promise<number> {
    let filter = `scale=${width}:${height},setsar=1`;
    // 全フレームを読むときは select を挟まず、デコード順に全フレームを渡す
    if (indexes !== 'all') {
        let terms = indexes.map((index) => `eq(n\\,${index})`);
        // 長い加算をそのまま並べると ffmpeg の式パーサーの再帰上限に達するため、二分木にする
        while (terms.length > 1) {
            terms = Array.from({ length: Math.ceil(terms.length / 2) }, (_, index) =>
                terms[index * 2 + 1] === undefined ? terms[index * 2] : `(${terms[index * 2]}+${terms[index * 2 + 1]})`);
        }
        filter = `select=${terms[0]},${filter}`;
    }
    const child = spawn('ffmpeg', [
        '-v', 'error', '-nostdin', '-threads', '1', '-i', videoPath, '-map', '0:v:0',
        '-an', '-sn', '-filter_threads', '1', '-vf', filter,
        '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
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
        // 不完全なデコード結果を、完成したタイルやカット解析の結果として保存しない
        if (filled !== 0 || (indexes !== 'all' && frameIndex !== indexes.length)) {
            throw new Error('動画のフレームを最後まで読み込めませんでした。');
        }
        return frameIndex;
    } finally {
        // コールバックが失敗した場合も、この呼び出しで起動した子プロセスだけを終了する
        if (child.exitCode === null) child.kill();
        await completion.catch(() => {});
    }
}
