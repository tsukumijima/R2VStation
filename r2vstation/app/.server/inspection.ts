import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createCanvas, GlobalFonts, ImageData } from '@napi-rs/canvas';
import sharp from 'sharp';
import { z } from 'zod';

import { probeVideo as probeVideoStructure } from '~/.server/cuts/probe';
import { identify } from '~/.server/fs';
import { readFrames } from '~/.server/tiles/ffmpeg';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type VideoInfo = {
    width: number;
    height: number;
    duration: number;
    timestamps: number[];
};

/**
 * 動画の表示寸法・尺・全フレームの表示時刻を取得する。
 * @param filePath 動画の絶対パス
 * @returns 動画の表示寸法と各フレームの表示開始秒
 */
async function probeVideo(filePath: string): Promise<VideoInfo> {
    const probed = await probeVideoStructure(filePath);
    return {
        width: probed.displayWidth,
        height: probed.displayHeight,
        duration: probed.durationSec,
        timestamps: probed.frames.map((frame) => frame.startSec),
    };
}

/**
 * 指定時刻に対応するフレーム番号を返す。
 * @param timestamps 各フレームの表示開始秒 (昇順)
 * @param time 検索する秒数
 * @returns 該当するフレーム番号
 */
function findFrameIndex(timestamps: number[], time: number): number {
    let low = 0;
    let high = timestamps.length;
    // 可変フレームレートでも、丸めたフレーム番号に頼らず表示時刻で選ぶ
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (timestamps[middle] <= time + 0.0000001) low = middle + 1;
        else high = middle;
    }
    return Math.max(0, low - 1);
}

const execute = promisify(execFile);

/** 応答全体の既定のバイト予算 (Claude Code の MCP 応答の展開後上限 16 MiB に余裕を残す) */
export const DEFAULT_INSPECTION_BUDGET_BYTES = 12 * 1024 * 1024;
/** 先頭のマニフェストのために、予算から先に確保しておくバイト数 */
const MANIFEST_RESERVE_BYTES = 64 * 1024;
/** Claude Code と Antigravity が1枚の画像として受け取れる Base64 の上限 */
const IMAGE_BASE64_LIMIT_BYTES = 5 * 1024 * 1024;
/** frames と frameRange で1回に取得できるフレーム数の上限 */
const FRAME_REQUEST_LIMIT = 24;
/** 検品用 MP4 の変換条件を変えたときに、古いキャッシュを使わないための版 */
const INSPECTION_VIDEO_VERSION = 2;
/** 細部の検品で色のにじみを出さないよう、色差を間引かない JPEG にする */
const JPEG_OPTIONS = { quality: 95, chromaSubsampling: '4:4:4' } as const;
/**
 * MCP のクライアントが、動画リソース (と音声) をモデルへ渡せるかを判定する。
 * Claude Code は画像・PDF 以外の blob を破棄し、Codex は動画を入力にできないため、名前で判定する。
 * @param clientName MCP の initialize で受け取ったクライアント名
 * @returns 動画を渡せるか (名前が分からないときは渡せるとみなす)
 */
export function canClientViewVideo(clientName?: string): boolean {
    return !/claude|codex/i.test(clientName ?? '');
}

const backgroundSchema = z.enum(['checkerboard', '#808080', '#000000', '#ffffff']).default('#808080')
    .describe('透過部分に敷く背景。抜き残しや白フチ・黒フチを見るときに切り替えます');
const cutNumbersSchema = z.array(z.number().int().positive()).min(1).optional().describe('対象のカット番号 (先頭のカットが 1)。省略時は全カット');

/** 1件の素材に対する見せ方。画像は image と crop、動画はそれ以外と crop を使える */
export const inspectionViewSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('image'),
        maxLongSide: z.number().int().min(256).max(8192).default(2560).describe('長辺の上限 (これより小さい画像は原寸のまま)'),
        format: z.enum(['jpeg', 'png']).default('jpeg').describe('jpeg は品質95・色差の間引きなし、png はロスレス'),
        background: backgroundSchema,
    }),
    z.object({
        type: z.literal('crop'),
        crop: z.object({
            x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
            width: z.number().int().positive(), height: z.number().int().positive(),
        }).describe('EXIF や動画の回転を適用した後の表示上の画素座標。縮小せず 100% 等倍の PNG で返します'),
        frame: z.number().int().nonnegative().optional().describe('動画で切り出すフレーム番号 (seconds とどちらか1つ)'),
        seconds: z.number().nonnegative().optional().describe('動画で切り出す時刻の秒数 (frame とどちらか1つ)'),
        background: backgroundSchema,
    }),
    z.object({
        type: z.literal('cutFrames'),
        cutNumbers: cutNumbersSchema,
        position: z.enum(['middle', 'start-middle-end']).default('middle').describe('各カットから返すフレーム'),
    }),
    z.object({
        type: z.literal('frames'),
        frames: z.array(z.number().int().nonnegative()).min(1).max(FRAME_REQUEST_LIMIT).optional().describe('フレーム番号 (seconds とどちらか1つ)'),
        seconds: z.array(z.number().nonnegative()).min(1).max(FRAME_REQUEST_LIMIT).optional().describe('時刻の秒数 (frames とどちらか1つ)'),
    }),
    z.object({
        type: z.literal('motionStrip'),
        cutNumbers: cutNumbersSchema,
        fps: z.number().int().min(4).max(12).default(8).describe('候補のコマを選ぶ間隔 (1秒あたりのコマ数)'),
        dedupe: z.boolean().default(true).describe('ほぼ動きのないコマを間引く (カットの先頭と末尾、動き始めと止まり際のコマは残す)'),
        minCellShortSide: z.number().int().min(90).max(1080).default(360).describe('1コマの短辺の下限 (動画がこれより小さければ原寸)。1枚に収まらないコマは次の画像へ分けます'),
        // Antigravity は長辺 2000 ピクセルを超える画像を縮小し、Claude Code は 28 ピクセル角で 4784 パッチを超える画像を縮小する
        // 1920 ピクセル角は両方の上限に収まる最大の大きさなので、1コマの大きさは長辺を伸ばさず画像を分けて保つ
        maxLongSide: z.number().int().min(640).max(4096).default(1920).describe('1枚のストリップ画像の長辺の上限'),
        fromPart: z.number().int().positive().optional().describe('先頭のカットをこのパート番号から返す (remaining の続き用)'),
    }),
    z.object({
        type: z.literal('frameRange'),
        startFrame: z.number().int().nonnegative(),
        endFrame: z.number().int().positive().describe('この番号のフレームは含まない'),
        step: z.number().int().positive().default(1),
        layout: z.enum(['strip', 'individual']).default('strip').describe('strip は1枚に並べ、individual は1フレームずつ原寸で返します'),
    }),
    z.object({
        type: z.literal('video'),
        scope: z.enum(['take', 'cut']).default('take').describe('take はテイク全体、cut は cutNumbers のカットごとに切り出します'),
        cutNumbers: cutNumbersSchema,
    }),
]);

export type InspectionView = z.infer<typeof inspectionViewSchema>;
type InspectionBackground = z.infer<typeof backgroundSchema>;
type ContentBlock = CallToolResult['content'][number];

/** 配線側で解決済みの検品対象の実体 */
export type InspectionSource =
    | { type: 'image'; filePath: string }
    // cuts は Session.json の cuts の半開区間。カット解析前なら省略し、テイク全体を1カットとして扱う
    | { type: 'video'; filePath: string; cuts?: { startFrame: number; endFrame: number }[] }
    // 対象の解決に失敗した理由。ほかの対象は返しつつ、マニフェストの errors に載せる
    | { type: 'error'; message: string };

/** 検品する1件の対象と見せ方 */
export type InspectionItem<Reference extends object> = {
    /** MCP の入力で対象を指す部分。remaining に views と一緒にそのまま返し、再実行に使えるようにする */
    reference: Reference;
    /** 画像の直前のテキストに付ける短い名前 (Take03・02_Reference/Look/a.png など) */
    label: string;
    source: InspectionSource;
    /** 省略時は画像なら image、動画なら cutFrames */
    views?: InspectionView[];
};

export type InspectionOptions = {
    /** 検品用 MP4 を元ファイルの指紋ごとに保存するフォルダ */
    cacheDirectory: string;
    budgetBytes?: number;
    /** MCP の initialize で受け取ったクライアント名 */
    clientName?: string;
    /** クライアントが動画をモデルへ渡せるか (省略時は clientName から canClientViewVideo で判定する) */
    canViewVideo?: boolean;
    /** マニフェストに添える配線側の情報 (review_take に渡すテイクの指紋とカット境界など) */
    manifestExtras?: Record<string, unknown>;
};

/** 予算判定の単位。同じユニットのブロックはすべて返すか、すべて remaining へ回す */
type RenderedUnit = { blocks: ContentBlock[]; detail: Record<string, unknown>; warning?: string };

/** 1つの見せ方をユニットへ展開した計画 */
type ViewPlan = {
    view: InspectionView;
    render: () => Promise<RenderedUnit[]>;
    /** 指定したユニット以降だけを取得する見せ方を返す */
    narrow: (from: number) => InspectionView | InspectionView[];
};

type ItemPlan = {
    media: Record<string, unknown>;
    views: (ViewPlan | { view: InspectionView; error: string })[];
};

/**
 * 素材を検品用の MCP 応答にする。
 * 先頭に JSON のマニフェストを置き、各画像の直前に短いテキストを添える。
 * 応答全体がバイト予算に収まる完全なユニットだけを返し、入りきらない分は再実行に渡せる remaining としてマニフェストに載せる。
 * @param items 検品する対象と見せ方
 * @param options キャッシュの置き場・バイト予算・クライアント名
 * @returns MCP のツール結果 (すべての対象が失敗したときだけ isError)
 */
export async function inspectMedia<Reference extends object>(items: InspectionItem<Reference>[], options: InspectionOptions): Promise<CallToolResult> {
    const budgetBytes = options.budgetBytes ?? DEFAULT_INSPECTION_BUDGET_BYTES;
    const limit = budgetBytes - MANIFEST_RESERVE_BYTES;
    const isVideoBlocked = !(options.canViewVideo ?? canClientViewVideo(options.clientName));
    const blocks: ContentBlock[] = [];
    const manifestItems: Record<string, unknown>[] = [];
    const remaining: (Reference & { views: InspectionView[] })[] = [];
    const warnings = new Set<string>();
    const errors: { label: string; view?: InspectionView['type']; message: string }[] = [];
    let usedBytes = 0;
    let isStopped = false;
    let failedItemCount = 0;

    for (const item of items) {
        // 解決に失敗した対象は、ほかの対象を止めずに理由だけを返す
        if (item.source.type === 'error') {
            errors.push({ label: item.label, message: item.source.message });
            failedItemCount++;
            continue;
        }
        const views = item.views ?? [inspectionViewSchema.parse({ type: item.source.type === 'image' ? 'image' : 'cutFrames' })];
        // 予算を使い切った後の対象は、動画の解析もせずにそのまま続きへ回す
        if (isStopped) {
            remaining.push({ ...item.reference, views });
            continue;
        }
        let plan: ItemPlan;
        try {
            plan = item.source.type === 'image'
                ? await planImage(item.source.filePath, item.label, views)
                : await planVideo(item.source.filePath, item.source.cuts, item.label, views, options.cacheDirectory, isVideoBlocked ? options.clientName ?? 'unknown' : undefined);
        } catch (error) {
            errors.push({ label: item.label, message: error instanceof Error ? error.message : String(error) });
            failedItemCount++;
            continue;
        }
        const manifestViews: Record<string, unknown>[] = [];
        const leftoverViews: InspectionView[] = [];
        for (const viewPlan of plan.views) {
            if ('error' in viewPlan) {
                errors.push({ label: item.label, view: viewPlan.view.type, message: viewPlan.error });
                continue;
            }
            if (isStopped) {
                leftoverViews.push(viewPlan.view);
                continue;
            }
            let units: RenderedUnit[];
            try {
                units = await viewPlan.render();
            } catch (error) {
                errors.push({ label: item.label, view: viewPlan.view.type, message: error instanceof Error ? error.message : String(error) });
                continue;
            }
            const returned: Record<string, unknown>[] = [];
            for (const [unitIndex, unit] of units.entries()) {
                // 1枚の上限を超える画像はクライアントが縮小か破棄をするので、等倍を保つため縮小せずに範囲の指定し直しを求める
                if (unit.blocks.some((block) => block.type === 'image' && block.data.length > IMAGE_BASE64_LIMIT_BYTES)) {
                    errors.push({ label: item.label, view: viewPlan.view.type, message: imageLimitMessage(viewPlan.view) });
                    continue;
                }
                const unitBytes = unit.blocks.reduce((total, block) => total + Buffer.byteLength(JSON.stringify(block)), 0);
                // 空の応答にも入らないユニットを続きへ回すと、再実行しても永久に返せないので失敗として返す
                if (unitBytes > limit) {
                    errors.push({ label: item.label, view: viewPlan.view.type, message: `この1件だけで応答の予算 (${formatMebibytes(budgetBytes)}) を超えるため返せません。範囲を狭めて再実行してください。` });
                    continue;
                }
                // 入りきらない地点で打ち切り、以降のユニットを再実行用の見せ方にまとめる
                if (usedBytes + unitBytes > limit) {
                    isStopped = true;
                    leftoverViews.push(...[viewPlan.narrow(unitIndex)].flat());
                    break;
                }
                blocks.push(...unit.blocks);
                usedBytes += unitBytes;
                returned.push(unit.detail);
                if (unit.warning) warnings.add(unit.warning);
            }
            manifestViews.push({ type: viewPlan.view.type, returned });
        }
        manifestItems.push({ label: item.label, reference: item.reference, media: plan.media, views: manifestViews });
        if (leftoverViews.length > 0) remaining.push({ ...item.reference, views: leftoverViews });
    }

    const manifest = {
        budgetBytes, usedBytes, ...options.manifestExtras, items: manifestItems,
        ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
        ...(errors.length > 0 ? { errors } : {}),
        ...(remaining.length > 0 ? {
            remaining,
            remainingNote: '応答の予算に収まらなかった分です。remaining をそのまま items に渡して再実行すると続きを取得できます。',
        } : {}),
    };
    const hasAllFailed = items.length > 0 && (failedItemCount === items.length || (blocks.length === 0 && errors.length > 0 && remaining.length === 0));
    return {
        content: [{ type: 'text', text: JSON.stringify(manifest) }, ...blocks],
        ...(hasAllFailed ? { isError: true } : {}),
    };
}

/**
 * 画像の見せ方をユニットへ展開する。
 * @param filePath 画像の絶対パス
 * @param label テキストに付ける名前
 * @param views 見せ方
 * @returns 画像の寸法と、見せ方ごとの計画
 */
async function planImage(filePath: string, label: string, views: InspectionView[]): Promise<ItemPlan> {
    const metadata = await sharp(filePath).metadata();
    // EXIF の回転を適用した後の寸法を、切り出し座標の基準にする
    const { width, height } = metadata.autoOrient;
    const hasAlpha = metadata.hasAlpha;
    const plans: ItemPlan['views'] = views.map((view) => {
        if (view.type === 'image') {
            return {
                view, narrow: () => view,
                render: async () => {
                    const { data, info } = await sharp(filePath).autoOrient()
                        .resize({ width: view.maxLongSide, height: view.maxLongSide, fit: 'inside', withoutEnlargement: true })
                        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
                    const encoded = await encodeImage(data, info.width, info.height, hasAlpha ? view.background : null, view.format);
                    const isResized = info.width !== width || info.height !== height;
                    const text = `${label} image ${info.width}x${info.height}${isResized ? ` (original ${width}x${height})` : ''} ${view.format.toUpperCase()}${hasAlpha ? ` background ${view.background}` : ''}`;
                    return [{ blocks: [textBlock(text), imageBlock(encoded, view.format, info.width, info.height)], detail: { width: info.width, height: info.height } }];
                },
            };
        }
        if (view.type === 'crop') {
            if (view.frame !== undefined || view.seconds !== undefined) return { view, error: '画像の切り出しには frame・seconds を指定できません。' };
            const boundsError = cropBoundsError(view.crop, width, height);
            if (boundsError) return { view, error: boundsError };
            return {
                view, narrow: () => view,
                render: async () => {
                    const { data, info } = await sharp(filePath).autoOrient()
                        .extract({ left: view.crop.x, top: view.crop.y, width: view.crop.width, height: view.crop.height })
                        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
                    const encoded = await encodeImage(data, info.width, info.height, hasAlpha ? view.background : null, 'png');
                    return [cropUnit(encoded, view.crop, `${label} crop`, hasAlpha ? view.background : undefined)];
                },
            };
        }
        return { view, error: `${view.type} は動画にだけ使えます。画像には image か crop を指定してください。` };
    });
    return { media: { type: 'image', width, height, hasAlpha }, views: plans };
}

/**
 * 動画の見せ方をユニットへ展開する。
 * @param filePath 動画の絶対パス
 * @param sourceCuts Session.json のカット境界 (カット解析前は undefined)
 * @param label テキストに付ける名前
 * @param views 見せ方
 * @param cacheDirectory 検品用 MP4 のキャッシュの置き場
 * @param blockedClientName 動画リソースを渡せないクライアントの名前 (渡せるときは undefined)
 * @returns 動画の寸法・カット一覧と、見せ方ごとの計画
 */
async function planVideo(
    filePath: string, sourceCuts: { startFrame: number; endFrame: number }[] | undefined, label: string,
    views: InspectionView[], cacheDirectory: string, blockedClientName: string | undefined,
): Promise<ItemPlan> {
    const info = await probeVideo(filePath);
    const totalFrames = info.timestamps.length;
    // 呼び出し元が評価などの余分な項目を持つカット配列を渡しても、マニフェストへ漏れないよう境界だけに絞る
    const cuts = sourceCuts ? sourceCuts.map(({ startFrame, endFrame }) => ({ startFrame, endFrame })) : [{ startFrame: 0, endFrame: totalFrames }];
    // 検品中に別の動画へ差し替わった場合などに、存在しないフレームを指さないよう境界を照合する
    if (cuts.length === 0 || cuts[0].startFrame !== 0 || cuts.at(-1)!.endFrame !== totalFrames
        || cuts.some((cut, index) => cut.startFrame >= cut.endFrame || (index > 0 && cuts[index - 1].endFrame !== cut.startFrame))) {
        throw new Error(`カット境界が動画のフレーム数 (${totalFrames}) と合いません。カット解析の完了を待ってから再実行してください。`);
    }
    const secondsOf = (frame: number) => frame < totalFrames ? info.timestamps[frame] : info.duration;
    const cutNumberOf = (frame: number) => cuts.findIndex((cut) => frame >= cut.startFrame && frame < cut.endFrame) + 1;
    const frameLabel = (frame: number) => `${label} C${cutNumberOf(frame)} frame ${frame} (${secondsOf(frame).toFixed(3)}s)`;

    /**
     * 指定したカット番号を検証し、カットの一覧にする。
     * @param cutNumbers 指定されたカット番号 (省略時は全カット)
     * @returns カット番号と境界
     */
    function selectCuts(cutNumbers: number[] | undefined): { cutNumber: number; startFrame: number; endFrame: number }[] {
        const numbers = cutNumbers ?? cuts.map((_, index) => index + 1);
        const unknown = numbers.filter((number) => number > cuts.length);
        if (unknown.length > 0) throw new Error(`カット ${unknown.map((number) => `C${number}`).join('・')} はありません。この動画のカットは C1〜C${cuts.length} です。`);
        return numbers.map((cutNumber) => ({ cutNumber, ...cuts[cutNumber - 1] }));
    }

    /**
     * 原寸のフレームを1枚ずつ返すユニットを作る。
     * @param groups ユニットごとのフレーム番号
     * @returns ユニット
     */
    async function renderFullFrames(groups: number[][]): Promise<RenderedUnit[]> {
        const decoded = await decodeFrames(filePath, groups.flat(), info.width, info.height);
        return Promise.all(groups.map(async (frames) => {
            const blocks: ContentBlock[] = [];
            for (const frame of frames) {
                const encoded = await encodeImage(decoded.get(frame)!, info.width, info.height, null, 'jpeg');
                blocks.push(textBlock(frameLabel(frame)), imageBlock(encoded, 'jpeg', info.width, info.height));
            }
            return { blocks, detail: { frames: frames.map((frame) => ({ frame, seconds: roundSeconds(secondsOf(frame)), cutNumber: cutNumberOf(frame) })) } };
        }));
    }

    /**
     * 複数のフレームを並べたストリップのユニットを作る。
     * @param frames 並べるフレーム番号
     * @param maxLongSide 長辺の上限
     * @param text 画像の直前のテキスト
     * @param detail マニフェストに載せる内容
     * @returns ユニット
     */
    async function renderStripUnit(frames: number[], maxLongSide: number, text: string, detail: Record<string, unknown>): Promise<RenderedUnit> {
        const layout = planStripLayout(info, frames.length, maxLongSide);
        const decoded = await decodeFrames(filePath, frames, layout.cellWidth, layout.frameHeight);
        const strip = await drawStrip(info, frames, decoded, layout, new Map());
        return { blocks: [textBlock(text), imageBlock(strip.data, 'jpeg', strip.width, strip.height)], detail: { ...detail, width: strip.width, height: strip.height, grid: strip.grid, frames } };
    }

    const plans: ItemPlan['views'] = views.map((view): ItemPlan['views'][number] => {
        try {
            switch (view.type) {
                case 'cutFrames': {
                    const selected = selectCuts(view.cutNumbers);
                    // カット内で複数枚 (start-middle-end) を返す場合も、1枚ずつ予算を判定して未返却フレームを remaining へ回す
                    const flatFrames = selected.flatMap(({ startFrame, endFrame }) => {
                        const middle = startFrame + Math.floor((endFrame - startFrame - 1) / 2);
                        return view.position === 'middle' ? [middle] : [...new Set([startFrame, middle, endFrame - 1])];
                    });
                    return {
                        view, render: () => renderFullFrames(flatFrames.map((frame) => [frame])),
                        // 続きの frames は1回に取得できる枚数ごとに分け、remaining をそのまま再実行に渡せるようにする
                        narrow: (from) => Array.from({ length: Math.ceil((flatFrames.length - from) / FRAME_REQUEST_LIMIT) }, (_, index) => ({
                            type: 'frames' as const, frames: flatFrames.slice(from + index * FRAME_REQUEST_LIMIT, from + (index + 1) * FRAME_REQUEST_LIMIT),
                        })),
                    };
                }
                case 'frames': {
                    if ((view.frames === undefined) === (view.seconds === undefined)) throw new Error('frames と seconds のどちらか1つを指定してください。');
                    const frames = view.frames ?? view.seconds!.map((seconds) => {
                        if (seconds >= info.duration) throw new Error(`${seconds} 秒は動画の長さ (${info.duration.toFixed(3)} 秒) を超えています。`);
                        return findFrameIndex(info.timestamps, seconds);
                    });
                    const outside = frames.filter((frame) => frame >= totalFrames);
                    if (outside.length > 0) throw new Error(`フレーム ${outside.join('・')} はありません。この動画のフレームは 0〜${totalFrames - 1} です。`);
                    return {
                        view, render: () => renderFullFrames(frames.map((frame) => [frame])),
                        narrow: (from) => view.frames ? { ...view, frames: view.frames.slice(from) } : { ...view, seconds: view.seconds!.slice(from) },
                    };
                }
                case 'motionStrip': {
                    const selected = selectCuts(view.cutNumbers);
                    // render で返したユニットごとのカットの位置とパート番号。予算で打ち切ったときの続きの見せ方を作るのに使う
                    const unitParts: { cutIndex: number; part: number }[] = [];
                    return {
                        view,
                        narrow: (from) => {
                            const { cutIndex, part } = unitParts[from];
                            const { fromPart: _fromPart, ...base } = view;
                            const rest = selected.slice(cutIndex + 1).map((cut) => cut.cutNumber);
                            if (part === 1) return { ...base, cutNumbers: [selected[cutIndex].cutNumber, ...rest] };
                            // カットの途中のパートで打ち切ったときは、そのカットの続きのパートと残りのカットを分けて返す
                            return [{ ...base, cutNumbers: [selected[cutIndex].cutNumber], fromPart: part }, ...(rest.length > 0 ? [{ ...base, cutNumbers: rest }] : [])];
                        },
                        render: async () => {
                            const candidatesOfCuts = selected.map(({ startFrame, endFrame }) => selectMotionFrames(info.timestamps, startFrame, endFrame, view.fps));
                            // 間引きの判定に使う縮小フレームは、全カットの候補を1回のデコードでまとめて取り出す
                            const analysis = view.dedupe ? await decodeAnalysisLumas(filePath, info, candidatesOfCuts.flat()) : undefined;
                            const capacity = stripCapacity(info, view.minCellShortSide, view.maxLongSide);
                            const units: RenderedUnit[] = [];
                            for (const [cutIndex, { cutNumber, startFrame, endFrame }] of selected.entries()) {
                                const candidates = candidatesOfCuts[cutIndex];
                                const { frames, holds } = analysis ? dedupeMotionFrames(candidates, analysis, info.timestamps) : { frames: candidates, holds: new Map<number, number>() };
                                // 1コマの短辺の下限を保てる枚数ごとに分け、各パートのコマ数をそろえる
                                const partCount = Math.ceil(frames.length / capacity);
                                const perPart = Math.ceil(frames.length / partCount);
                                const parts = Array.from({ length: partCount }, (_, index) => frames.slice(index * perPart, (index + 1) * perPart));
                                const firstPart = cutIndex === 0 ? view.fromPart ?? 1 : 1;
                                if (firstPart > partCount) throw new Error(`C${cutNumber} のモーションストリップは ${partCount} パートなので、パート ${firstPart} はありません。`);
                                // パートごとにコマ数がほぼ同じなので、最も多いパートの並べ方をそのカットの全パートで使い、1回のデコードで済ませる
                                const layout = planStripLayout(info, perPart, view.maxLongSide);
                                const decoded = await decodeFrames(filePath, parts.slice(firstPart - 1).flat(), layout.cellWidth, layout.frameHeight);
                                for (let part = firstPart; part <= partCount; part++) {
                                    const partFrames = parts[part - 1];
                                    const strip = await drawStrip(info, partFrames, decoded, layout, holds);
                                    const skippedCount = candidates.length - frames.length;
                                    const text = `${label} C${cutNumber} motion strip ${part}/${partCount}: frames ${startFrame}-${endFrame - 1} (${secondsOf(startFrame).toFixed(3)}s-${secondsOf(endFrame - 1).toFixed(3)}s), `
                                        + `cells f${partFrames[0]}-f${partFrames.at(-1)!}, ${frames.length} of ${candidates.length} frames sampled at ${view.fps} fps`
                                        + (skippedCount > 0 ? `, ${skippedCount} near-duplicate frames skipped (a cell labeled "hold" stayed still since the previous cell)` : '');
                                    units.push({
                                        blocks: [textBlock(text), imageBlock(strip.data, 'jpeg', strip.width, strip.height)],
                                        detail: {
                                            cutNumber, startFrame, endFrame, part, partCount, sampledFrameCount: candidates.length, keptFrameCount: frames.length,
                                            width: strip.width, height: strip.height, grid: strip.grid, frames: partFrames,
                                            holds: Object.fromEntries(partFrames.filter((frame) => holds.has(frame)).map((frame) => [frame, roundSeconds(holds.get(frame)!)])),
                                        },
                                    });
                                    unitParts.push({ cutIndex, part });
                                }
                            }
                            return units;
                        },
                    };
                }
                case 'frameRange': {
                    if (view.startFrame >= view.endFrame || view.endFrame > totalFrames) {
                        throw new Error(`frameRange は 0 <= startFrame < endFrame <= ${totalFrames} の範囲で指定してください。`);
                    }
                    const frames = Array.from({ length: Math.ceil((view.endFrame - view.startFrame) / view.step) }, (_, index) => view.startFrame + index * view.step);
                    if (frames.length > FRAME_REQUEST_LIMIT) {
                        throw new Error(`1回に取得できるのは ${FRAME_REQUEST_LIMIT} フレームまでです。endFrame を ${view.startFrame + FRAME_REQUEST_LIMIT * view.step} 以下にするか、step を増やしてください。`);
                    }
                    if (view.layout === 'individual') {
                        return {
                            view, render: () => renderFullFrames(frames.map((frame) => [frame])),
                            narrow: (from) => ({ ...view, startFrame: frames[from] }),
                        };
                    }
                    const cutNumbers = [...new Set(frames.map(cutNumberOf))].map((number) => `C${number}`).join('-');
                    const text = `${label} ${cutNumbers} frames ${view.startFrame}-${frames.at(-1)!} step ${view.step} (${secondsOf(view.startFrame).toFixed(3)}s-${secondsOf(frames.at(-1)!).toFixed(3)}s), ${frames.length} frames`;
                    return {
                        view, narrow: () => view,
                        // ドリルダウンは細部を見るために使うので、ストリップの長辺の上限は motionStrip の既定と揃える
                        render: async () => [await renderStripUnit(frames, 1920, text, { startFrame: view.startFrame, endFrame: view.endFrame, step: view.step })],
                    };
                }
                case 'crop': {
                    if ((view.frame === undefined) === (view.seconds === undefined)) throw new Error('動画の切り出しには frame と seconds のどちらか1つを指定してください。');
                    const frame = view.frame ?? findFrameIndex(info.timestamps, view.seconds!);
                    if (frame >= totalFrames || (view.seconds !== undefined && view.seconds >= info.duration)) throw new Error(`切り出すフレームが動画の範囲 (0〜${totalFrames - 1}) の外です。`);
                    const boundsError = cropBoundsError(view.crop, info.width, info.height);
                    if (boundsError) throw new Error(boundsError);
                    return {
                        view, narrow: () => view,
                        render: async () => {
                            const decoded = await decodeFrames(filePath, [frame], info.width, info.height);
                            const { data, info: cropped } = await sharp(decoded.get(frame)!, { raw: { width: info.width, height: info.height, channels: 4 } })
                                .extract({ left: view.crop.x, top: view.crop.y, width: view.crop.width, height: view.crop.height })
                                .raw().toBuffer({ resolveWithObject: true });
                            const encoded = await encodeImage(data, cropped.width, cropped.height, null, 'png');
                            return [cropUnit(encoded, view.crop, `${frameLabel(frame)} crop`, undefined)];
                        },
                    };
                }
                case 'video': {
                    const selected = view.scope === 'cut' ? selectCuts(view.cutNumbers) : [];
                    const unitCount = view.scope === 'cut' ? selected.length : 1;
                    return {
                        view, narrow: (from) => view.scope === 'cut' ? { ...view, cutNumbers: selected.slice(from).map((cut) => cut.cutNumber) } : view,
                        render: async () => {
                            // モデルへ届かない動画を変換・送信しても予算を浪費するだけなので、理由だけをテキストで返す
                            if (blockedClientName !== undefined) {
                                const warning = `このクライアント (${blockedClientName}) は MCP の動画リソースをモデルへ渡せないため、検品用の動画を添付しませんでした。cutFrames・motionStrip・frameRange の画像で確認してください。`;
                                return Array.from({ length: unitCount }, () => ({ blocks: [textBlock(`${label} inspection video skipped: ${warning}`)], detail: { skipped: true }, warning }));
                            }
                            const ranges = view.scope === 'cut'
                                ? selected.map(({ cutNumber, startFrame, endFrame }) => ({ cutNumber, startFrame, endFrame, startSec: secondsOf(startFrame), endSec: secondsOf(endFrame) }))
                                : [undefined];
                            const units: RenderedUnit[] = [];
                            for (const range of ranges) {
                                const video = await encodeInspectionVideo(filePath, cacheDirectory, range);
                                const text = range
                                    ? `${label} C${range.cutNumber} inspection video (720p, frames ${range.startFrame}-${range.endFrame - 1}, ${range.startSec.toFixed(3)}s-${range.endSec.toFixed(3)}s)`
                                    : `${label} inspection video (720p, whole take, ${info.duration.toFixed(3)}s)`;
                                units.push({
                                    blocks: [textBlock(text), { type: 'resource', resource: { uri: pathToFileURL(video.cachePath).href, mimeType: 'video/mp4', blob: video.data.toString('base64') } }],
                                    detail: range ? { cutNumber: range.cutNumber, startFrame: range.startFrame, endFrame: range.endFrame, bytes: video.data.length } : { bytes: video.data.length },
                                });
                            }
                            return units;
                        },
                    };
                }
                case 'image':
                    throw new Error('image は画像にだけ使えます。動画には cutFrames・frames・motionStrip・frameRange・crop・video を指定してください。');
            }
        } catch (error) {
            return { view, error: error instanceof Error ? error.message : String(error) };
        }
    });

    return {
        media: {
            type: 'video', width: info.width, height: info.height, totalFrames,
            durationSec: roundSeconds(info.duration), fps: Math.round(totalFrames / info.duration * 1000) / 1000,
            cutsSource: sourceCuts ? 'analysis' : 'whole-take',
            cuts: cuts.map((cut, index) => ({ cutNumber: index + 1, ...cut, startSec: roundSeconds(secondsOf(cut.startFrame)), endSec: roundSeconds(secondsOf(cut.endFrame)) })),
        },
        views: plans,
    };
}

/**
 * モーションストリップに並べるフレームを選ぶ。
 * カットの先頭と末尾のフレームを必ず含め、その間を指定の間隔で表示時刻から選ぶ (可変フレームレートでも間隔を保つ)。
 * @param timestamps 先頭基準のフレーム時刻
 * @param startFrame カットの先頭フレーム
 * @param endFrame カットの終端 (このフレームは含まない)
 * @param fps 1秒あたりのコマ数
 * @returns 重複のない昇順のフレーム番号
 */
function selectMotionFrames(timestamps: number[], startFrame: number, endFrame: number, fps: number): number[] {
    const lastFrame = endFrame - 1;
    const frames = [startFrame];
    for (let step = 1; timestamps[startFrame] + step / fps < timestamps[lastFrame]; step++) {
        const frame = findFrameIndex(timestamps, timestamps[startFrame] + step / fps);
        if (frame > frames.at(-1)! && frame < lastFrame) frames.push(frame);
    }
    // 末尾の直前に間隔の半分より近いコマがあると末尾と見分けにくいので、そのコマを外す
    if (frames.length > 1 && timestamps[lastFrame] - timestamps[frames.at(-1)!] < 0.5 / fps) frames.pop();
    if (lastFrame > startFrame) frames.push(lastFrame);
    return frames;
}

/** 間引きの判定に使う縮小フレームの短辺 (ピクセル) */
const DEDUPE_ANALYSIS_SHORT_SIDE = 180;
/** 間引きの判定で輝度の差を平均するブロックの1辺 (縮小フレーム上のピクセル)。瞬きのような狭い範囲の変化を画面全体の平均で埋もれさせない */
const DEDUPE_BLOCK_SIZE = 8;
/**
 * ブロックごとの平均の輝度差 (0〜255) の最大値がこれ未満のコマどうしを、動きのない重複とみなす。
 * Seedance の 720p・24fps のテイクを 8fps で比べると、完全に静止した区間は 1〜4、湯気や頭のわずかな揺れは 4〜9 に分布したため、静止だけを外す値にしている。
 */
const DEDUPE_THRESHOLD = 5;

/**
 * ストリップのコマの下に置く、フレーム番号と秒数の帯の高さを求める。
 * @param cellWidth コマの横幅
 * @param aspectRatio 動画の表示上の縦横比 (横 / 縦)
 * @returns 帯の高さ
 */
function bandHeightOf(cellWidth: number, aspectRatio: number): number {
    return Math.max(20, Math.round(cellWidth / aspectRatio * 0.1));
}

/**
 * 1コマの短辺の下限を保ったまま、長辺の上限に収まる1枚のストリップに並べられるコマ数を求める。
 * @param info 動画の表示寸法
 * @param minCellShortSide 1コマの短辺の下限 (動画がこれより小さければ原寸)
 * @param maxLongSide 画像の長辺の上限
 * @returns 1枚に並べられるコマ数 (1以上)
 */
function stripCapacity(info: VideoInfo, minCellShortSide: number, maxLongSide: number): number {
    const aspectRatio = info.width / info.height;
    const shortSide = Math.min(minCellShortSide, info.width, info.height);
    const cellWidth = info.width >= info.height ? Math.round(shortSide * aspectRatio) : shortSide;
    const frameHeight = Math.round(cellWidth / aspectRatio);
    const columns = Math.max(1, Math.floor(maxLongSide / cellWidth));
    const rows = Math.max(1, Math.floor(maxLongSide / (frameHeight + bandHeightOf(cellWidth, aspectRatio))));
    return columns * rows;
}

type StripLayout = { columns: number; cellWidth: number; frameHeight: number; bandHeight: number };

/**
 * 縦横とも長辺の上限に収まる並べ方のうち、1コマが最も大きくなる列数とコマの寸法を選ぶ。
 * @param info 動画の表示寸法
 * @param count 並べるコマ数
 * @param maxLongSide 画像の長辺の上限
 * @returns 列数とコマの寸法
 */
function planStripLayout(info: VideoInfo, count: number, maxLongSide: number): StripLayout {
    const aspectRatio = info.width / info.height;
    let best = { columns: 1, cellWidth: 0 };
    for (let columns = 1; columns <= count; columns++) {
        const rows = Math.ceil(count / columns);
        let cellWidth = Math.floor(Math.min(maxLongSide / columns, info.width, maxLongSide / rows / (1.1 / aspectRatio)));
        while (cellWidth > 16 && rows * (Math.round(cellWidth / aspectRatio) + bandHeightOf(cellWidth, aspectRatio)) > maxLongSide) cellWidth--;
        if (cellWidth > best.cellWidth) best = { columns, cellWidth };
    }
    return { ...best, frameHeight: Math.round(best.cellWidth / aspectRatio), bandHeight: bandHeightOf(best.cellWidth, aspectRatio) };
}

/**
 * 複数のフレームを、原本のフレーム番号と秒数を焼き込んだ1枚の画像に並べる。
 * @param info 動画の表示寸法とフレーム時刻
 * @param frames 並べるフレーム番号 (昇順)
 * @param decoded コマの寸法でデコードしたフレームの画素
 * @param layout 列数とコマの寸法
 * @param holds 直前のコマから動きのないフレームを間引いたコマと、直前のコマからの秒数
 * @returns JPEG と画像の寸法、左上から右へ行ごとに並べたコマの列数と行数
 */
async function drawStrip(
    info: VideoInfo, frames: number[], decoded: Map<number, Buffer>, layout: StripLayout, holds: Map<number, number>,
): Promise<{ data: Buffer; width: number; height: number; grid: { columns: number; rows: number } }> {
    const { cellWidth, frameHeight, bandHeight } = layout;
    // コマ数が並べ方の想定より少ないパートでは、空の列と行を作らない
    const columns = Math.min(layout.columns, frames.length);
    const rows = Math.ceil(frames.length / columns);
    // 同梱フォントだけを登録し、本番バンドル (build/server/) からも解決できるようにフォールバック経路を持つ
    const bundledFontPath = fileURLToPath(new URL('./tiles/fonts/OpenSans.ttf', import.meta.url));
    const fallbackFontPath = path.resolve(process.cwd(), 'app/.server/tiles/fonts/OpenSans.ttf');
    const fontPath = existsSync(bundledFontPath) ? bundledFontPath : fallbackFontPath;
    if (!GlobalFonts.has('Tile Caption') && !GlobalFonts.registerFromPath(fontPath, 'Tile Caption')) {
        throw new Error('ストリップ画像のフォントを読み込めませんでした。');
    }
    const canvas = createCanvas(cellWidth * columns, (frameHeight + bandHeight) * rows);
    const context = canvas.getContext('2d');
    context.fillStyle = '#000000';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.font = `600 ${Math.round(bandHeight * 0.62)}px "Tile Caption"`;
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    context.fillStyle = '#FFFFFF';
    for (const [index, frame] of frames.entries()) {
        const left = index % columns * cellWidth;
        const top = Math.floor(index / columns) * (frameHeight + bandHeight);
        const pixels = decoded.get(frame)!;
        context.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), cellWidth, frameHeight), left, top);
        // 映像に重ねず、下の帯へ原本のフレーム番号と秒数を書く。間引いた直後のコマには、直前のコマから静止していた秒数を添える
        const hold = holds.get(frame);
        context.fillText(`f${frame}  ${info.timestamps[frame].toFixed(3)}s${hold !== undefined ? `  hold ${hold.toFixed(3)}s` : ''}`, left + bandHeight * 0.3, top + frameHeight + bandHeight / 2);
    }
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const data = await encodeImage(Buffer.from(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength), canvas.width, canvas.height, null, 'jpeg');
    return { data, width: canvas.width, height: canvas.height, grid: { columns, rows } };
}

type AnalysisLumas = { width: number; height: number; lumas: Map<number, Float32Array> };

/**
 * 間引きの判定に使うため、指定したフレームを短辺 180 ピクセルへ縮小した輝度で取り出す。
 * @param filePath 動画の絶対パス
 * @param info 動画の表示寸法
 * @param frames フレーム番号 (重複・順不同でよい)
 * @returns 縮小フレームの寸法と、フレーム番号ごとの輝度 (0〜255)
 */
async function decodeAnalysisLumas(filePath: string, info: VideoInfo, frames: number[]): Promise<AnalysisLumas> {
    const scale = Math.min(1, DEDUPE_ANALYSIS_SHORT_SIDE / Math.min(info.width, info.height));
    const width = Math.max(1, Math.round(info.width * scale));
    const height = Math.max(1, Math.round(info.height * scale));
    const lumas = new Map<number, Float32Array>();
    // readFrames は画素の配列を使い回すので、受け取った時点で輝度へ変換して保持する
    const indexes = [...new Set(frames)].sort((left, right) => left - right);
    await readFrames(filePath, indexes, width, height, (pixels, index) => {
        const luma = new Float32Array(width * height);
        for (let pixel = 0; pixel < luma.length; pixel++) luma[pixel] = pixels[pixel * 4] * 0.299 + pixels[pixel * 4 + 1] * 0.587 + pixels[pixel * 4 + 2] * 0.114;
        lumas.set(indexes[index], luma);
    });
    return { width, height, lumas };
}

/**
 * 2枚の縮小フレームの違いを、8 ピクセル角のブロックごとの平均の輝度差の最大値で求める。
 * 画面全体の平均では、瞬きや指先のような狭い範囲の動きが静止した背景に埋もれるため、最も変化したブロックで判定する。
 * @param analysis 縮小フレームの寸法と輝度
 * @param left 比べるフレーム番号
 * @param right 比べるフレーム番号
 * @returns ブロックごとの平均の輝度差 (0〜255) の最大値
 */
function frameDifference(analysis: AnalysisLumas, left: number, right: number): number {
    const a = analysis.lumas.get(left)!;
    const b = analysis.lumas.get(right)!;
    let maximum = 0;
    for (let blockTop = 0; blockTop < analysis.height; blockTop += DEDUPE_BLOCK_SIZE) {
        for (let blockLeft = 0; blockLeft < analysis.width; blockLeft += DEDUPE_BLOCK_SIZE) {
            let sum = 0;
            let count = 0;
            for (let y = blockTop; y < Math.min(blockTop + DEDUPE_BLOCK_SIZE, analysis.height); y++) {
                for (let x = blockLeft; x < Math.min(blockLeft + DEDUPE_BLOCK_SIZE, analysis.width); x++) {
                    sum += Math.abs(a[y * analysis.width + x] - b[y * analysis.width + x]);
                    count++;
                }
            }
            maximum = Math.max(maximum, sum / count);
        }
    }
    return maximum;
}

/**
 * モーションストリップの候補から、ほぼ動きのない重複のコマを間引く。
 * 前後の候補とも直前に残したコマとも違いがないコマだけを外すので、カットの先頭と末尾、静止の始まり (止まり際) と終わり (動き始め) のコマは残る。
 * ゆっくりした動きでも、直前に残したコマから違いが積み重なった時点のコマを残す。
 * @param candidates 候補のフレーム番号 (昇順)
 * @param analysis 候補の縮小フレームの輝度
 * @param timestamps 各フレームの表示開始秒
 * @returns 残すフレーム番号と、間引いた直後に残したコマごとの直前のコマからの秒数
 */
function dedupeMotionFrames(candidates: number[], analysis: AnalysisLumas, timestamps: number[]): { frames: number[]; holds: Map<number, number> } {
    const holds = new Map<number, number>();
    if (candidates.length <= 2) return { frames: candidates, holds };
    const isStill = (left: number, right: number) => frameDifference(analysis, left, right) < DEDUPE_THRESHOLD;
    const kept = [0];
    for (let index = 1; index < candidates.length - 1; index++) {
        const lastKept = candidates[kept.at(-1)!];
        // 前後の候補と直前に残したコマのすべてと違いがなければ、静止の途中のコマとして外す
        if (isStill(candidates[index - 1], candidates[index]) && isStill(candidates[index], candidates[index + 1]) && isStill(lastKept, candidates[index])) continue;
        kept.push(index);
    }
    kept.push(candidates.length - 1);
    for (let position = 1; position < kept.length; position++) {
        // 直前に残したコマとの間に外したコマがあれば、そのコマまで静止していた秒数を記録する
        if (kept[position] - kept[position - 1] > 1) holds.set(candidates[kept[position]], timestamps[candidates[kept[position]]] - timestamps[candidates[kept[position - 1]]]);
    }
    return { frames: kept.map((index) => candidates[index]), holds };
}

/**
 * 指定したフレームを1回の連続デコードで取り出す。
 * @param filePath 動画の絶対パス
 * @param frames フレーム番号 (重複・順不同でよい)
 * @param width 出力の横幅
 * @param height 出力の高さ
 * @returns フレーム番号ごとの RGBA の画素
 */
async function decodeFrames(filePath: string, frames: number[], width: number, height: number): Promise<Map<number, Buffer>> {
    const indexes = [...new Set(frames)].sort((left, right) => left - right);
    const decoded = new Map<number, Buffer>();
    // readFrames は画素の配列を使い回すので、フレームごとに複製して保持する
    await readFrames(filePath, indexes, width, height, (pixels, index) => {
        decoded.set(indexes[index], Buffer.from(pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + pixels.byteLength)));
    });
    return decoded;
}

/**
 * RGBA の画素を、必要なら背景と合成して JPEG か PNG にする。
 * @param pixels RGBA の画素
 * @param width 横幅
 * @param height 高さ
 * @param background 透過部分に敷く背景 (透過のない画素は null で合成しない)
 * @param format 出力形式
 * @returns 画像のバイト列
 */
async function encodeImage(pixels: Buffer, width: number, height: number, background: InspectionBackground | null, format: 'jpeg' | 'png'): Promise<Buffer> {
    const raw = { width, height, channels: 4 } as const;
    let image: sharp.Sharp;
    if (background === 'checkerboard') {
        // 16 ピクセル角の白と明るい灰色の市松模様の上へ、透過を保ったまま重ねる
        const rows = [0, 1].map((phase) => {
            const row = Buffer.alloc(width * 3);
            for (let x = 0; x < width; x++) row.fill((Math.floor(x / 16) + phase) % 2 === 0 ? 0xFF : 0xCC, x * 3, x * 3 + 3);
            return row;
        });
        const board = Buffer.alloc(width * height * 3);
        for (let y = 0; y < height; y++) rows[Math.floor(y / 16) % 2].copy(board, y * width * 3);
        const composed = await sharp(board, { raw: { width, height, channels: 3 } }).composite([{ input: pixels, raw }]).raw().toBuffer({ resolveWithObject: true });
        image = sharp(composed.data, { raw: { width, height, channels: composed.info.channels } }).removeAlpha();
    } else if (background !== null) {
        image = sharp(pixels, { raw }).flatten({ background });
    } else {
        image = sharp(pixels, { raw }).removeAlpha();
    }
    return format === 'png' ? image.png().toBuffer() : image.jpeg(JPEG_OPTIONS).toBuffer();
}

/**
 * 1枚の画像が Base64 で 5 MiB を超えたときに、見せ方に合わせた次の一手を返す。
 * @param view 見せ方
 * @returns 失敗の理由
 */
function imageLimitMessage(view: InspectionView): string {
    if (view.type === 'crop') {
        return `切り出した PNG (${view.crop.width}x${view.crop.height}) が1枚の上限 (Base64 で 5 MiB) を超えます。等倍のまま返すため縮小はしないので、範囲を狭めて再実行してください。`;
    }
    if (view.type === 'image') return '画像が1枚の上限 (Base64 で 5 MiB) を超えます。format を jpeg にするか、crop で範囲を指定してください。';
    return '画像が1枚の上限 (Base64 で 5 MiB) を超えます。maxLongSide を小さくするか、フレームの範囲を狭めて再実行してください。';
}

/**
 * 等倍の切り出しのユニットを作る。
 * @param encoded PNG のバイト列
 * @param crop 切り出し範囲
 * @param prefix テキストの先頭
 * @param background 合成した背景 (透過がないときは undefined)
 * @returns ユニット
 */
function cropUnit(encoded: Buffer, crop: { x: number; y: number; width: number; height: number }, prefix: string, background: InspectionBackground | undefined): RenderedUnit {
    const text = `${prefix} x=${crop.x} y=${crop.y} ${crop.width}x${crop.height} (100%, PNG${background ? `, background ${background}` : ''})`;
    return { blocks: [textBlock(text), imageBlock(encoded, 'png', crop.width, crop.height)], detail: { crop } };
}

/**
 * 切り出し範囲が表示寸法に収まるかを調べる。
 * @param crop 切り出し範囲
 * @param width 表示上の横幅
 * @param height 表示上の高さ
 * @returns はみ出すときの理由 (収まるときは undefined)
 */
function cropBoundsError(crop: { x: number; y: number; width: number; height: number }, width: number, height: number): string | undefined {
    if (crop.x + crop.width <= width && crop.y + crop.height <= height) return undefined;
    return `切り出し範囲 (x=${crop.x} y=${crop.y} ${crop.width}x${crop.height}) が表示上の寸法 ${width}x${height} からはみ出しています。`;
}

/**
 * MCP の画像ブロックを作る。
 * Codex の既定 (detail: high) は長辺 2048 ピクセルか 32 ピクセル角 2500 パッチを超えると縮小するため、超える画像には原寸で渡す指定を付ける。
 * @param data 画像のバイト列
 * @param format 画像の形式
 * @param width 横幅
 * @param height 高さ
 * @returns 画像ブロック
 */
function imageBlock(data: Buffer, format: 'jpeg' | 'png', width: number, height: number): ContentBlock {
    const needsOriginalDetail = Math.max(width, height) > 2048 || Math.ceil(width / 32) * Math.ceil(height / 32) > 2500;
    return {
        type: 'image', mimeType: `image/${format}`, data: data.toString('base64'),
        ...(needsOriginalDetail ? { _meta: { 'codex/imageDetail': 'original' } } : {}),
    };
}

/**
 * MCP のテキストブロックを作る。
 * @param text 本文
 * @returns テキストブロック
 */
function textBlock(text: string): ContentBlock {
    return { type: 'text', text };
}

/**
 * 秒数をミリ秒の精度に丸める。
 * @param seconds 秒数
 * @returns 丸めた秒数
 */
function roundSeconds(seconds: number): number {
    return Math.round(seconds * 1000) / 1000;
}

/**
 * バイト数を MiB の表記にする。
 * @param bytes バイト数
 * @returns 12 MiB のような表記
 */
function formatMebibytes(bytes: number): string {
    return `${Math.round(bytes / 1024 / 1024 * 10) / 10} MiB`;
}

/**
 * 検品用の軽量な MP4 (短辺 720 ピクセル・CRF 26・AAC 160 kbps) を作り、元ファイルの指紋ごとにキャッシュする。
 * @param filePath 元動画の絶対パス
 * @param cacheDirectory キャッシュの置き場
 * @param range 切り出すカット (省略時はテイク全体)
 * @returns MP4 のバイト列とキャッシュの絶対パス
 */
async function encodeInspectionVideo(
    filePath: string, cacheDirectory: string, range: { startFrame: number; endFrame: number; startSec: number; endSec: number } | undefined,
): Promise<{ data: Buffer; cachePath: string }> {
    const { fingerprint } = await identify(filePath);
    const key = createHash('sha256').update(JSON.stringify([INSPECTION_VIDEO_VERSION, fingerprint, range?.startFrame, range?.endFrame])).digest('hex').slice(0, 32);
    const cachePath = path.join(cacheDirectory, `${key}.mp4`);
    try {
        return { data: await readFile(cachePath), cachePath };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await mkdir(cacheDirectory, { recursive: true });
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time:stream=codec_type,start_time,r_frame_rate', '-of', 'json', filePath], { windowsHide: true });
    const probe = z.object({
        format: z.object({ start_time: z.string().optional() }),
        streams: z.array(z.object({ codec_type: z.string(), start_time: z.string().optional(), r_frame_rate: z.string().optional() })),
    }).parse(JSON.parse(stdout));
    const videoStream = probe.streams.find((stream) => stream.codec_type === 'video');
    const audioStream = probe.streams.find((stream) => stream.codec_type === 'audio');
    const validFrameRate = videoStream?.r_frame_rate && /^[1-9]\d*\/[1-9]\d*$/.test(videoStream.r_frame_rate)
        ? videoStream.r_frame_rate : undefined;
    // 短辺を 720 ピクセルに揃え、それより小さい動画は拡大しない (yuv420p のため寸法は偶数にする)
    const scale = 'scale=\'if(gte(iw,ih),-2,trunc(min(720,iw)/2)*2)\':\'if(gte(iw,ih),trunc(min(720,ih)/2)*2,-2)\'';
    const expectedFrames = range ? range.endFrame - range.startFrame : undefined;
    const args = ['-v', 'error', '-nostdin', '-y', '-i', filePath, '-map', '0:v:0',
        '-vf', range ? `select=between(n\\,${range.startFrame}\\,${range.endFrame - 1}),setpts=PTS-STARTPTS,${scale}` : scale,
        ...(range && validFrameRate ? ['-r', validFrameRate] : []),
        ...(expectedFrames !== undefined ? ['-frames:v', String(expectedFrames)] : []),
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '26', '-pix_fmt', 'yuv420p'];
    if (audioStream) {
        args.push('-map', '0:a:0');
        // ffmpeg は入力の最も早い開始時刻を 0 にそろえるので、映像の先頭がその基準からずれている分を足して音声を切り出す
        // asetpts でカット開始時刻を基準にシフトし、冒頭に無音がある音声トラックでも発音タイミングが前倒しされないようにする
        if (range) {
            const videoOffset = Number(videoStream?.start_time ?? 0) - Number(probe.format.start_time ?? 0);
            const offset = Number.isFinite(videoOffset) ? videoOffset : 0;
            const audioStart = offset + range.startSec;
            const audioEnd = offset + range.endSec;
            args.push('-af', `atrim=start=${audioStart}:end=${audioEnd},asetpts=PTS-(${audioStart})/TB,aresample=async=1:first_pts=0`);
        }
        args.push('-c:a', 'aac', '-b:a', '160k');
    } else {
        args.push('-an');
    }
    const temporary = path.join(cacheDirectory, `${key}.${randomUUID()}.tmp.mp4`);
    try {
        args.push('-movflags', '+faststart', temporary);
        await execute('ffmpeg', args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
        // 書き終えた一時ファイルだけを置き換え、途中で止まった MP4 をキャッシュとして読まない
        await rename(temporary, cachePath);
    } finally {
        await rm(temporary, { force: true });
    }
    return { data: await readFile(cachePath), cachePath };
}
