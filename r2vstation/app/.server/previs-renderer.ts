import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';
import { z } from 'zod';

import { readJSON, replaceFile, writeJSON } from '~/.server/fs';

import type { Page } from 'patchright';
import type { HeadlessBrowser } from '~/.server/headless-browser';
import type { LeaderService } from '~/.server/services';
import type { PrevisCaptureResult, PrevisCaptureSpec } from '~/previs/previs-shot';

/** データディレクトリ内の、3D プリビズの描画ジョブの置き場 */
export const previsJobsPath = 'previs-jobs';

/** 描画結果のカラー PNG と 1ch 8bit グレースケールの深度 PNG */
export type PrevisRenderOutput = { color: Buffer; depth: Buffer };

/** ショットを描画する処理。テストでは GPU を使わない実装に差し替える */
export type PrevisRenderer = (spec: PrevisCaptureSpec, signal?: AbortSignal) => Promise<PrevisRenderOutput>;

/** 依頼側がジョブの完了を待つ上限。GLB の多いワールドの初回読み込みも含めて収まる長さにする */
const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
/** ヘッドレスのページでの1ショットの描画の上限 */
const CAPTURE_TIMEOUT_MS = 2 * 60 * 1000;
/** 依頼側とリーダーがジョブの置き場を見に行く間隔 */
const POLL_INTERVAL_MS = 200;
/** 依頼したプロセスが終了して取り残されたジョブを片付けるまでの時間 */
const STALE_JOB_MS = 60 * 60 * 1000;

const jobRequestSchema = z.object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    createdAt: z.string(),
    spec: z.custom<PrevisCaptureSpec>((value) => typeof value === 'object' && value !== null),
});
const jobResultSchema = z.union([
    z.object({ ok: z.literal(true), width: z.number().int().positive(), height: z.number().int().positive() }),
    z.object({ ok: z.literal(false), error: z.string() }),
]);

/**
 * ジョブ ID から、依頼・結果・画像のファイルの絶対パスを求める
 *
 * @param directory ジョブの置き場の絶対パス
 * @param id ジョブ ID
 * @returns ジョブのファイルの絶対パス
 */
function jobFiles(directory: string, id: string) {
    return {
        request: path.join(directory, `${id}.json`),
        result: path.join(directory, `${id}.result.json`),
        color: path.join(directory, `${id}.color.png`),
        depth: path.join(directory, `${id}.depth.png`),
    };
}

/**
 * ジョブのファイルを片付ける。すでにないファイルは無視する
 *
 * @param directory ジョブの置き場の絶対パス
 * @param id ジョブ ID
 */
async function removeJobFiles(directory: string, id: string): Promise<void> {
    await Promise.all(Object.values(jobFiles(directory, id)).map(async (filePath) => {
        // データディレクトリ内の一時ファイルなので、ごみ箱を通さず消す
        try { await unlink(filePath); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }));
}

/**
 * 描画ジョブをデータディレクトリへ置き、リーダーのプロセスが描画し終えるのを待つ
 *
 * 自動操作の Chrome はリーダーだけが持つため、フォロワーからの依頼もリーダー自身の依頼も同じ置き場を通す。
 *
 * @param dataDirectory 設定とキャッシュの保存先
 * @param spec 描画するショット
 * @param signal 依頼の中断通知
 * @returns カラーと深度の PNG
 */
export async function requestPrevisRender(dataDirectory: string, spec: PrevisCaptureSpec, signal?: AbortSignal): Promise<PrevisRenderOutput> {
    const directory = path.join(dataDirectory, previsJobsPath);
    await mkdir(directory, { recursive: true });
    const id = randomUUID();
    const files = jobFiles(directory, id);
    await writeJSON(files.request, jobRequestSchema, { schemaVersion: 1, id, createdAt: new Date().toISOString(), spec });
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    try {
        // リーダーが結果を書くまで待つ (結果の JSON は画像を書き終えてから置かれる)
        for (;;) {
            signal?.throwIfAborted();
            let result: z.infer<typeof jobResultSchema> | undefined;
            try { result = await readJSON(files.result, jobResultSchema); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            if (result) {
                if (result.ok === false) throw new Error(result.error);
                return { color: await readFile(files.color), depth: await readFile(files.depth) };
            }
            if (Date.now() > deadline) {
                throw new Error('3D プリビズの描画が時間内に終わりませんでした。R2VStation のサーバーが起動しているか確認してから、もう一度撮影してください。');
            }
            await delay(POLL_INTERVAL_MS, undefined, { signal });
        }
    } finally {
        await removeJobFiles(directory, id);
    }
}

/**
 * ヘッドレスのページで1ショットを描画し、カラー PNG と 1ch の深度 PNG を返す
 *
 * @param page previs 専用タブ
 * @param port 自分の HTTP の待ち受けポート
 * @param spec 描画するショット
 * @returns カラーと深度の PNG
 */
async function captureOnPage(page: Page, port: number, spec: PrevisCaptureSpec): Promise<PrevisRenderOutput & { width: number; height: number }> {
    const captureUrl = `http://127.0.0.1:${port}/previs-capture`;
    // 描画ページは使い回し、サーバーの再起動などで別の画面になっていたら開き直す
    if (page.url() !== captureUrl) await page.goto(captureUrl, { waitUntil: 'load' });
    /**
     * 描画ページで1ショットを描画する。画面の部品はブラウザでだけ動くため、hydration が終わって描画関数が公開されるまでページ内で待つ
     * patchright は既定で分離された実行環境で評価し、ページのスクリプトが window に置いた関数が見えないため、isolatedContext に false を渡す
     *
     * @returns 描画ページが返した結果
     */
    const evaluateCapture = () => page.evaluate(async (input) => {
        for (let attempt = 0; attempt < 300 && typeof window.r2vPrevisCapture !== 'function'; attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
        if (typeof window.r2vPrevisCapture !== 'function') throw new Error('3D プリビズの描画画面を開けませんでした。');
        return window.r2vPrevisCapture(input);
    }, spec, undefined, false);
    const capture = evaluateCapture().catch(async (error: unknown) => {
        // 描画ページが再読み込みで作り直されていたら (開発サーバーの依存の再構築など)、開き直して1回だけやり直す
        if (!(error instanceof Error) || !/r2vPrevisCapture|Execution context was destroyed|描画画面を開けませんでした/.test(error.message)) throw error;
        await page.goto(captureUrl, { waitUntil: 'load' });
        return evaluateCapture();
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('3D プリビズの描画が時間内に終わりませんでした。ワールドの .glb が大きすぎないか確認してください。')), CAPTURE_TIMEOUT_MS);
    });
    let result: PrevisCaptureResult;
    try {
        result = await Promise.race([capture, timeout]);
    } catch (error) {
        // 描画が止まったページは次のジョブで使わず、読み込み直させる
        await page.goto('about:blank').catch(() => undefined);
        // 描画ページで投げた理由 (欠けた .glb など) を、自動操作の接頭辞を外して画面へ返す
        if (error instanceof Error) throw new Error(error.message.replace(/^page\.evaluate: (?:\w*Error: )?/, '').split('\n')[0], { cause: error });
        throw error;
    } finally {
        clearTimeout(timer);
    }
    const color = Buffer.from(result.colorPngBase64, 'base64');
    const raw = Buffer.from(result.depthGrayBase64, 'base64');
    if (raw.length !== result.width * result.height) throw new Error('深度画像の画素数が解像度と一致しません。');
    // 深度はトーンマッピングやガンマを通さない値なので、1ch 8bit のグレースケール PNG としてそのまま保存する
    // sharp は既定で sRGB の3チャンネルへ変換して書き出すため、グレースケールのまま保存するよう明示する
    const depth = await sharp(raw, { raw: { width: result.width, height: result.height, channels: 1 } }).toColourspace('b-w').png().toBuffer();
    return { color, depth, width: result.width, height: result.height };
}

/**
 * リーダーの間だけ、データディレクトリに置かれた描画ジョブを previs 専用タブで処理する常駐処理を作る
 *
 * services.ts の leaderServices に登録して使う。
 *
 * @returns リーダーの常駐処理
 */
export function createPrevisLeaderService(): LeaderService {
    let controller: AbortController | undefined;
    let loop: Promise<void> | undefined;
    let isProcessing = false;

    /**
     * 1件のジョブを描画して結果を書く
     *
     * @param browser 自動操作の Chrome
     * @param directory ジョブの置き場の絶対パス
     * @param id ジョブ ID
     * @param port HTTP の待ち受けポート
     * @param signal 停止の通知
     */
    const processJob = async (browser: HeadlessBrowser, directory: string, id: string, port: number | undefined, signal: AbortSignal) => {
        const files = jobFiles(directory, id);
        const request = await readJSON(files.request, jobRequestSchema);
        let outcome: z.infer<typeof jobResultSchema>;
        try {
            if (port === undefined) throw new Error('HTTP を待ち受けていないため 3D プリビズを描画できません。');
            const rendered = await browser.run(signal, (page) => captureOnPage(page, port, request.spec), 'previs');
            await replaceFile(files.color, rendered.color);
            await replaceFile(files.depth, rendered.depth);
            outcome = { ok: true, width: rendered.width, height: rendered.height };
        } catch (error) {
            // 停止による中断は結果を書かず、次のリーダーが同じジョブを描画し直す
            if (signal.aborted) throw error;
            console.error('Previs render failed', error);
            outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        await writeJSON(files.result, jobResultSchema, outcome);
    };

    return {
        start: async ({ browser, dataDirectory, port }) => {
            const directory = path.join(dataDirectory, previsJobsPath);
            await mkdir(directory, { recursive: true });
            controller = new AbortController();
            const { signal } = controller;
            loop = (async () => {
                while (!signal.aborted) {
                    try {
                        const names = await readdir(directory);
                        // 依頼したプロセスが終了したり待ち切れずに離れたりして取り残されたジョブは、描画せずに片付ける
                        const staleIds = new Set<string>();
                        for (const name of names) {
                            const id = /^([0-9a-f-]{36})\./.exec(name)?.[1];
                            if (id !== undefined && Date.now() - (await stat(path.join(directory, name))).mtimeMs > STALE_JOB_MS) staleIds.add(id);
                        }
                        for (const id of staleIds) await removeJobFiles(directory, id);
                        const pending = names.filter((name) => /^[0-9a-f-]{36}\.json$/.test(name) && !names.includes(name.replace(/\.json$/, '.result.json')));
                        for (const name of pending.sort()) {
                            if (signal.aborted) break;
                            const id = name.slice(0, -'.json'.length);
                            if (staleIds.has(id)) continue;
                            isProcessing = true;
                            try { await processJob(browser, directory, id, port, signal); }
                            finally { isProcessing = false; }
                        }
                    } catch (error) {
                        if (signal.aborted) break;
                        // 依頼側が待ち切れずに消したジョブなどは次の巡回で読み直す
                        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Previs job loop failed', error);
                    }
                    await delay(POLL_INTERVAL_MS, undefined, { signal }).catch(() => undefined);
                }
            })();
        },
        stop: async () => {
            controller?.abort();
            await loop;
            controller = undefined;
            loop = undefined;
        },
        isBusy: () => isProcessing,
    };
}
