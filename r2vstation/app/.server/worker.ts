import { createWriteStream, openAsBlob } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { z } from 'zod';

import { transfer } from '~/.server/transfer';

const videoOptions = {
    output_format: z.enum(['Transparent WebP', 'Transparent APNG', 'H.264 MP4']).default('Transparent WebP'),
    mp4_background: z.enum(['BB (Blue Background)', 'GB (Green Background)', 'RB (Red Background)']).default('GB (Green Background)'),
};
const videoBackgroundRemovalOptions = {
    ...videoOptions,
    temporal_stability: z.number().min(0).max(0.9).default(0.32),
    edge_stability: z.number().min(0).max(0.9).default(0.42),
    small_object_stability: z.number().min(0).max(0.9).default(0.55),
    small_object_max_area: z.number().int().min(0).max(20000).default(1800),
};
const animeDehaloOptions = {
    preset: z.enum(['day', 'night', 'reference']).default('day'),
    mask_mode: z.enum(['foreground', 'full']).default('foreground'),
    dehalo_strength: z.number().min(0).max(1).optional(),
    edge_softness: z.number().min(0).max(0.5).optional(),
    gamma: z.number().min(0.7).max(1.2).optional(),
    saturation: z.number().min(0.8).max(1.4).optional(),
    line_warmth: z.number().min(0).max(0.5).optional(),
};
export const workerOptionsSchema = z.discriminatedUnion('tool', [
    z.strictObject({ tool: z.literal('image-ben3') }),
    z.strictObject({ tool: z.literal('image-rmbg') }),
    z.strictObject({
        tool: z.literal('image-anime-matte'),
        should_decontaminate: z.boolean().default(true),
        is_white_background: z.boolean().default(false),
    }),
    z.strictObject({
        tool: z.literal('image-color-deburn'),
        preset: z.enum(['standard', 'gentle']).default('standard'),
        strength: z.number().min(0).max(1).default(1),
    }),
    z.strictObject({ tool: z.literal('image-anime-dehalo'), ...animeDehaloOptions }),
    z.strictObject({ tool: z.literal('video-ben3'), ...videoBackgroundRemovalOptions }),
    z.strictObject({ tool: z.literal('video-rmbg'), ...videoBackgroundRemovalOptions }),
    z.strictObject({ tool: z.literal('video-anime-dehalo'), ...animeDehaloOptions, should_keep_audio: z.boolean().default(true) }),
    z.strictObject({
        tool: z.literal('matanyone2'), ...videoOptions,
        initial_mask_mode: z.enum(['Auto', 'Alpha channel', 'White foreground', 'Black foreground']).default('Auto'),
        warmup_frames: z.number().int().min(1).max(30).default(10),
        erode_kernel: z.number().int().min(0).max(30).default(8),
        dilate_kernel: z.number().int().min(0).max(30).default(8),
        max_size: z.number().int().min(-1).max(2160).default(720),
        use_anime_line_refinement: z.boolean().default(false),
    }),
    z.strictObject({
        tool: z.literal('sam3'), ...videoOptions,
        method: z.enum(['video', 'frame', 'matting']).default('matting'),
        prompt: z.string().trim().min(1).default('person'),
        output_format: videoOptions.output_format.default('H.264 MP4'),
        mp4_background: videoOptions.mp4_background.default('BB (Blue Background)'),
        should_keep_audio: z.boolean().default(true), scene_threshold: z.number().min(0).max(1).default(0.3),
        reset_seconds: z.number().nonnegative().default(0), max_size: z.number().int().min(-1).max(2160).default(720),
    }),
    z.strictObject({
        tool: z.literal('sam3-preview'), prompt: z.string().trim().min(1).default('person'),
        preview_seconds: z.number().nonnegative().default(0),
        mp4_background: videoOptions.mp4_background.default('BB (Blue Background)'),
    }),
]);
export const workerJobSchema = z.object({
    id: z.string().min(1), status: z.enum(['queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed']),
    progress: z.number().min(0).max(1), message: z.string(), error: z.string().nullable(),
    files: z.array(z.object({ name: z.string().min(1), url: z.string() })),
});
const healthSchema = z.object({
    status: z.literal('ok'), version: z.string(), uptime_seconds: z.number(),
    has_gpu: z.boolean(), loaded_models: z.array(z.string()),
});
const offlineMessage = 'Worker が起動していないか、接続できません。GPU マシンの r2vstation-worker フォルダで uv run task serve を実行し、接続先を確認してください。';

/** 設定された Worker のジョブ API を呼ぶ。GPU 処理は Worker が受け持つ。 */
export class WorkerClient {
    private healthCache?: { expiresAt: number; result: { isOnline: true; status: 'ok'; version: string; uptime_seconds: number; has_gpu: boolean; loaded_models: string[]; error: null } | { isOnline: false; error: string } };

    /**
     * @param url 設定の worker.url
     */
    constructor(private readonly url: string) {}

    /** Worker の起動状態を確認する。停止中に画面遷移を待たせないため短いタイムアウトと短時間キャッシュを使う。
     * @returns 稼働状態か起動の案内
     */
    async health() {
        const now = Date.now();
        if (this.healthCache && this.healthCache.expiresAt > now) return this.healthCache.result;
        try {
            const response = await this.request('/api/health', { signal: AbortSignal.timeout(1000) });
            const result = { isOnline: true as const, ...healthSchema.parse(await response.json()), error: null };
            this.healthCache = { expiresAt: now + 5000, result };
            return result;
        } catch (error) {
            const result = { isOnline: false as const, error: error instanceof Error ? error.message : String(error) };
            this.healthCache = { expiresAt: now + 5000, result };
            return result;
        }
    }

    /** 入力と設定をメモリへ全量保持せず送信する。
     * @param filePath 入力素材
     * @param options ツールの設定
     * @param signal サーバー終了の通知
     * @param initialCutout 任意の初期マスク
     * @returns 受け付けたジョブ
     */
    async create(filePath: string, options: z.infer<typeof workerOptionsSchema>, signal: AbortSignal, initialCutout?: string) {
        const form = new FormData();
        form.set('options', JSON.stringify(options));
        // ファイルを直接読む Blob を使い、大きな動画もメモリ使用量を抑えて送信する
        form.set('file', await openAsBlob(filePath), path.basename(filePath));
        if (initialCutout) form.set('initial_cutout', await openAsBlob(initialCutout), path.basename(initialCutout));
        return workerJobSchema.parse(await (await this.request('/api/jobs', { method: 'POST', body: form, signal }, true)).json());
    }

    /** 進捗を取得する。
     * @param id Worker のジョブ ID
     * @param signal サーバー終了の通知
     * @returns 現在の状態
     */
    async progress(id: string, signal: AbortSignal) {
        return workerJobSchema.parse(await (await this.request('/api/jobs/' + encodeURIComponent(id), { signal })).json());
    }

    /** 実行中の処理を取り消す。
     * @param id Worker のジョブ ID
     * @param signal サーバー終了の通知
     * @returns 取消要求後の状態
     */
    async cancel(id: string, signal: AbortSignal) {
        return workerJobSchema.parse(await (await this.request('/api/jobs/' + encodeURIComponent(id), { method: 'DELETE', signal })).json());
    }

    /** 成功したジョブのファイルを一時領域へ受け取る。
     * @param id Worker のジョブ ID
     * @param name 結果ファイル名
     * @param destination アプリの一時ファイル
     * @param signal サーバー終了の通知
     */
    async download(id: string, name: string, destination: string, signal: AbortSignal): Promise<void> {
        const response = await this.request(`/api/jobs/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`, { signal }, true);
        if (!response.body) throw new Error('Worker の結果ファイルが空です。もう一度実行してください。');
        await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(destination, { flags: 'wx' }), { signal });
    }

    /** 接続の失敗と Worker が返した処理の失敗を分けて伝える。
     * @param route API のパス
     * @param init リクエストの指定
     * @param isTransfer 大きなファイルの転送として、通信の停止だけを期限にするか
     * @returns HTTP 応答
     */
    private async request(route: string, init: RequestInit = {}, isTransfer = false): Promise<Response> {
        let response: Response;
        try {
            const url = this.url.replace(/\/$/, '') + route;
            response = isTransfer ? await transfer(url, init) : await fetch(url, { ...init, signal: AbortSignal.any([init.signal ?? new AbortController().signal, AbortSignal.timeout(30000)]) });
        } catch (error) {
            init.signal?.throwIfAborted();
            throw new Error(offlineMessage, { cause: error });
        }
        if (!response.ok) {
            const reason = await response.text();
            throw new Error(`Worker が処理を受け付けられませんでした (${response.status})。${reason}`);
        }
        return response;
    }
}
