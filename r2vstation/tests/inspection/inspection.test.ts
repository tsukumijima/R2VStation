import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_INSPECTION_BUDGET_BYTES, inspectMedia, inspectionViewSchema, type InspectionItem, type InspectionSource, type InspectionView } from '~/.server/inspection';

import { createTestVideo, ffmpeg } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';


const execute = promisify(execFile);
const directory = await createTempDirectory('inspection');
const cacheDirectory = path.join(directory, 'cache');
/** 各フレームの輝度にフレーム番号の5倍を焼き込んだ 1280x720・24fps・48フレームの動画 */
const indexedVideo = path.join(directory, 'indexed.mp4');
/** 3カットに分けた indexedVideo の境界 (2番目は1フレームだけの極短カット) */
const indexedCuts = [{ startFrame: 0, endFrame: 13 }, { startFrame: 13, endFrame: 14 }, { startFrame: 14, endFrame: 48 }];
/** 毎フレーム異なるノイズで JPEG が大きくなる 1920x1080・24フレームの動画 */
const noiseVideo = path.join(directory, 'noise.mp4');
/** 音声付きの 1920x1080・2秒の動画 */
const audioVideo = path.join(directory, 'audio.mp4');
/**
 * 静止 (0〜23)・動き (24〜47)・静止 (48〜71) の3区間を持つ 640x360・24fps・72フレームの動画。
 * 後半の静止の 57〜59 フレームだけ、瞬きに見立てた 12x6 ピクセルの白い四角を描く。
 */
const holdVideo = path.join(directory, 'hold.mp4');
/** 左半分が透明で右半分が不透明な赤の 64x48 の PNG */
const transparentPng = path.join(directory, 'transparent.png');
/** 保存上は 200x100 で左半分が赤・右半分が青、EXIF で 90 度回転して 100x200 で表示する JPEG */
const rotatedJpeg = path.join(directory, 'rotated.jpg');
/** 長辺 2048 ピクセルを超える 3000x2000 の JPEG */
const largeJpeg = path.join(directory, 'large.jpg');
/** 圧縮の効かないノイズの 1600x1200 の PNG */
const noisePng = path.join(directory, 'noise.png');

type Block = CallToolResult['content'][number];
type ImageBlock = Extract<Block, { type: 'image' }>;
type Manifest = {
    budgetBytes: number;
    usedBytes: number;
    items: { label: string; media: Record<string, unknown>; views: { type: string; returned: Record<string, unknown>[] }[] }[];
    warnings?: string[];
    errors?: { label: string; view?: string; message: string }[];
    remaining?: ({ id: string; views: InspectionView[] })[];
};

beforeAll(async () => {
    await Promise.all([
        ffmpeg(
            '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=24', '-frames:v', '48',
            '-vf', 'format=yuv420p,geq=lum=\'N*5\':cb=128:cr=128', '-c:v', 'libx264', '-crf', '10', '-threads', '1', '-pix_fmt', 'yuv420p', indexedVideo,
        ),
        ffmpeg(
            '-f', 'lavfi', '-i', 'color=c=gray:s=1920x1080:r=24', '-frames:v', '24',
            '-vf', 'noise=alls=60:allf=t+u', '-c:v', 'libx264', '-crf', '12', '-threads', '1', '-pix_fmt', 'yuv420p', noiseVideo,
        ),
        createTestVideo(audioVideo, { size: '1920x1080', duration: 2, hasAudio: true }),
        ffmpeg(
            '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24',
            '-filter_complex', [
                '[0:v]split=3[s0][s1][s2]',
                '[s0]trim=end_frame=1,loop=loop=23:size=1:start=0,setpts=N/24/TB[a]',
                '[s1]trim=start_frame=24:end_frame=48,setpts=PTS-STARTPTS[b]',
                '[s2]trim=start_frame=47:end_frame=48,loop=loop=23:size=1:start=0,setpts=N/24/TB,drawbox=x=300:y=150:w=12:h=6:color=white:t=fill:enable=\'between(n,9,11)\'[c]',
                '[a][b][c]concat=n=3:v=1:a=0,format=yuv420p[v]',
            ].join(';'),
            '-map', '[v]', '-c:v', 'libx264', '-crf', '10', '-threads', '1', holdVideo,
        ),
    ]);
    const transparent = Buffer.alloc(64 * 48 * 4);
    for (let y = 0; y < 48; y++) {
        for (let x = 32; x < 64; x++) transparent.set([255, 0, 0, 255], (y * 64 + x) * 4);
    }
    await sharp(transparent, { raw: { width: 64, height: 48, channels: 4 } }).png().toFile(transparentPng);
    const stored = Buffer.alloc(200 * 100 * 3);
    for (let y = 0; y < 100; y++) {
        for (let x = 0; x < 200; x++) stored.set(x < 100 ? [255, 0, 0] : [0, 0, 255], (y * 200 + x) * 3);
    }
    await sharp(stored, { raw: { width: 200, height: 100, channels: 3 } }).jpeg({ quality: 100 }).withMetadata({ orientation: 6 }).toFile(rotatedJpeg);
    await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#357087' } }).jpeg().toFile(largeJpeg);
    const noise = Buffer.alloc(1600 * 1200 * 3);
    for (let index = 0; index < noise.length; index++) noise[index] = Math.floor(Math.random() * 256);
    await sharp(noise, { raw: { width: 1600, height: 1200, channels: 3 } }).png().toFile(noisePng);
});

/**
 * 1件の対象を検品する。
 * @param source 検品する実体
 * @param views 見せ方 (入力の形で渡し、スキーマの既定値を補う)
 * @param options クライアント名とバイト予算
 * @returns ツール結果とマニフェスト
 */
async function inspect(source: InspectionSource, views?: z.input<typeof inspectionViewSchema>[], options: { clientName?: string; budgetBytes?: number } = {}) {
    return inspectItems([{ reference: { id: 'target' }, label: 'Take01', source, views: views?.map((view) => inspectionViewSchema.parse(view)) }], options);
}

/**
 * 複数の対象を検品し、先頭のマニフェストを読む。
 * @param items 検品する対象
 * @param options クライアント名とバイト予算
 * @returns ツール結果とマニフェスト
 */
async function inspectItems(items: InspectionItem<{ id: string }>[], options: { clientName?: string; budgetBytes?: number } = {}) {
    const result = await inspectMedia(items, { cacheDirectory, ...options });
    const [first, ...blocks] = result.content;
    expect(first.type).toBe('text');
    const manifest = JSON.parse((first as Extract<Block, { type: 'text' }>).text) as Manifest;
    return { result, manifest, blocks };
}

/**
 * 結果から画像ブロックだけを、直前のテキストと組にして取り出す。
 * @param blocks マニフェストより後のブロック
 * @returns 画像の直前のテキストと画像ブロック
 */
function imagesOf(blocks: Block[]): { label: string; image: ImageBlock }[] {
    return blocks.flatMap((block, index) => {
        if (block.type !== 'image') return [];
        const previous = blocks[index - 1];
        expect(previous?.type).toBe('text');
        return [{ label: (previous as Extract<Block, { type: 'text' }>).text, image: block }];
    });
}

/**
 * 画像ブロックを RGB の画素へ戻す。
 * @param image 画像ブロック
 * @returns 画素と寸法
 */
async function decode(image: ImageBlock): Promise<{ data: Buffer; width: number; height: number; channels: number }> {
    const { data, info } = await sharp(Buffer.from(image.data, 'base64')).raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height, channels: info.channels };
}

/**
 * 画素の値を読む。
 * @param pixels decode() の結果
 * @param x 横位置
 * @param y 縦位置
 * @returns 各チャンネルの値
 */
function pixelAt(pixels: { data: Buffer; width: number; channels: number }, x: number, y: number): number[] {
    const offset = (y * pixels.width + x) * pixels.channels;
    return [...pixels.data.subarray(offset, offset + pixels.channels)];
}

/**
 * indexedVideo のフレームを RGB にしたときの輝度を求める。
 * 焼き込んだのは limited range (16〜235) の Y の値なので、RGB では 0〜255 へ伸びる。
 * @param frame フレーム番号
 * @returns RGB の各チャンネルの値
 */
function indexedLuma(frame: number): number {
    return Math.min(255, Math.max(0, Math.round((frame * 5 - 16) * 255 / 219)));
}

/**
 * Codex に原寸で渡す指定が、Codex の既定で縮小される画像にだけ付いていることを確認する。
 * @param image 画像ブロック
 */
async function expectCodexDetail(image: ImageBlock): Promise<void> {
    const { width, height } = await sharp(Buffer.from(image.data, 'base64')).metadata();
    const isResizedByCodex = Math.max(width, height) > 2048 || Math.ceil(width / 32) * Math.ceil(height / 32) > 2500;
    expect(image._meta?.['codex/imageDetail'] === 'original').toBe(isResizedByCodex);
}

/**
 * ffprobe で動画の寸法・フレーム数・音声の有無を読む。
 * @param filePath 動画
 * @returns 寸法・フレーム数・音声の有無
 */
async function probe(filePath: string): Promise<{ width: number; height: number; frames: number; hasAudio: boolean }> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,width,height,nb_read_frames', '-of', 'json', filePath], { windowsHide: true });
    const streams = JSON.parse(stdout).streams as { codec_type: string; width?: number; height?: number; nb_read_frames?: string }[];
    const video = streams.find((stream) => stream.codec_type === 'video')!;
    return { width: video.width!, height: video.height!, frames: Number(video.nb_read_frames), hasAudio: streams.some((stream) => stream.codec_type === 'audio') };
}

describe('静止画の検品', () => {
    it('透過 PNG の透明部分に、指定した4種の背景を敷く', async () => {
        const expectations = { '#808080': [128, 128, 128], '#000000': [0, 0, 0], '#ffffff': [255, 255, 255] } as const;
        for (const background of ['checkerboard', '#808080', '#000000', '#ffffff'] as const) {
            const { blocks } = await inspect({ type: 'image', filePath: transparentPng }, [{ type: 'image', format: 'png', background }]);
            const [{ label, image }] = imagesOf(blocks);
            expect(label).toContain(`background ${background}`);
            const pixels = await decode(image);
            expect(pixels.channels).toBe(3);
            // 不透明な赤はどの背景でも変わらない
            expect(pixelAt(pixels, 40, 5)).toEqual([255, 0, 0]);
            if (background === 'checkerboard') {
                // 16 ピクセル角の市松模様で、隣の升目は別の色になる
                expect(pixelAt(pixels, 5, 5)).toEqual([255, 255, 255]);
                expect(pixelAt(pixels, 20, 5)).toEqual([204, 204, 204]);
                expect(pixelAt(pixels, 20, 20)).toEqual([255, 255, 255]);
            } else {
                expect(pixelAt(pixels, 5, 5)).toEqual(expectations[background]);
            }
        }
        // 等倍の切り出しにも同じ背景を敷く
        const { blocks } = await inspect({ type: 'image', filePath: transparentPng }, [{ type: 'crop', crop: { x: 24, y: 0, width: 16, height: 8 }, background: '#000000' }]);
        const pixels = await decode(imagesOf(blocks)[0].image);
        expect(pixelAt(pixels, 0, 0)).toEqual([0, 0, 0]);
        expect(pixelAt(pixels, 15, 0)).toEqual([255, 0, 0]);
    });

    it('EXIF の回転を適用した表示上の座標で切り出す', async () => {
        const { manifest, blocks } = await inspect({ type: 'image', filePath: rotatedJpeg }, [
            { type: 'image' },
            { type: 'crop', crop: { x: 0, y: 0, width: 100, height: 50 } },
            // 保存上の高さ 100 を超える位置なので、表示上の座標で読めていないと範囲外になる
            { type: 'crop', crop: { x: 0, y: 150, width: 100, height: 50 } },
        ]);
        expect(manifest.items[0].media).toMatchObject({ type: 'image', width: 100, height: 200 });
        expect(manifest.errors).toBeUndefined();
        const [full, top, bottom] = await Promise.all(imagesOf(blocks).map(({ image }) => decode(image)));
        expect([full.width, full.height]).toEqual([100, 200]);
        // 90 度回転で、保存上の左半分 (赤) が表示上の上半分になる
        expect([top.width, top.height, bottom.width, bottom.height]).toEqual([100, 50, 100, 50]);
        const [topRed, , topBlue] = pixelAt(top, 50, 25);
        const [bottomRed, , bottomBlue] = pixelAt(bottom, 50, 25);
        expect(topRed).toBeGreaterThan(200);
        expect(topBlue).toBeLessThan(60);
        expect(bottomBlue).toBeGreaterThan(200);
        expect(bottomRed).toBeLessThan(60);
    });

    it('切り出しを縮小せず等倍の画素で返し、1枚の上限を超える範囲は縮小せずに失敗させる', async () => {
        const crop = { x: 123, y: 45, width: 300, height: 200 };
        const { manifest, blocks } = await inspect({ type: 'image', filePath: noisePng }, [
            { type: 'crop', crop },
            { type: 'crop', crop: { x: 0, y: 0, width: 1600, height: 1200 } },
        ]);
        const images = imagesOf(blocks);
        expect(images).toHaveLength(1);
        expect(images[0].image.mimeType).toBe('image/png');
        const pixels = await decode(images[0].image);
        const original = await sharp(noisePng).extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height }).raw().toBuffer();
        expect([pixels.width, pixels.height]).toEqual([300, 200]);
        expect(pixels.data.equals(original)).toBe(true);
        expect(manifest.errors).toEqual([expect.objectContaining({ view: 'crop', message: expect.stringContaining('範囲を狭めて') })]);
    });

    it('長辺 2048 ピクセルを超える画像にだけ Codex の原寸指定を付ける', async () => {
        const large = imagesOf((await inspect({ type: 'image', filePath: largeJpeg })).blocks);
        const { width, height } = await sharp(Buffer.from(large[0].image.data, 'base64')).metadata();
        // 既定の長辺の上限 2560 ピクセルへ縮小し、品質95・色差の間引きなしの JPEG で返す
        expect([width, height]).toEqual([2560, 1707]);
        expect(large[0].image.mimeType).toBe('image/jpeg');
        expect(large[0].image._meta).toEqual({ 'codex/imageDetail': 'original' });
        const small = imagesOf((await inspect({ type: 'image', filePath: rotatedJpeg })).blocks);
        expect(small[0].image._meta).toBeUndefined();
    });
});

describe('動画テイクの検品', () => {
    it('各カットの代表フレームを、原寸の別々の画像として指定したフレームから返す', async () => {
        const { manifest, blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [{ type: 'cutFrames' }, { type: 'cutFrames', cutNumbers: [1], position: 'start-middle-end' }]);
        expect(manifest.items[0].media).toMatchObject({ type: 'video', width: 1280, height: 720, totalFrames: 48, cutsSource: 'analysis' });
        const images = imagesOf(blocks);
        expect(images.map(({ label }) => label)).toEqual([
            'Take01 C1 frame 6 (0.250s)', 'Take01 C2 frame 13 (0.542s)', 'Take01 C3 frame 30 (1.250s)',
            'Take01 C1 frame 0 (0.000s)', 'Take01 C1 frame 6 (0.250s)', 'Take01 C1 frame 12 (0.500s)',
        ]);
        for (const [index, frame] of [6, 13, 30, 0, 6, 12].entries()) {
            const pixels = await decode(images[index].image);
            expect([pixels.width, pixels.height]).toEqual([1280, 720]);
            // 文字を焼き込まないので、中央の輝度はそのフレームの値のまま
            expect(Math.abs(pixelAt(pixels, 640, 360)[0] - indexedLuma(frame))).toBeLessThanOrEqual(4);
            await expectCodexDetail(images[index].image);
        }
    });

    it('frames と seconds で任意のフレームを原寸で返す', async () => {
        const { blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [{ type: 'frames', frames: [40, 3] }, { type: 'frames', seconds: [1.0] }]);
        const images = imagesOf(blocks);
        expect(images.map(({ label }) => label)).toEqual(['Take01 C3 frame 40 (1.667s)', 'Take01 C1 frame 3 (0.125s)', 'Take01 C3 frame 24 (1.000s)']);
        expect(Math.abs(pixelAt(await decode(images[0].image), 10, 10)[0] - indexedLuma(40))).toBeLessThanOrEqual(4);
    });

    it('モーションストリップはカットの先頭と末尾のフレームを重複なく含め、1フレームのカットも1コマで返す', async () => {
        const { manifest, blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [{ type: 'motionStrip' }]);
        const returned = manifest.items[0].views[0].returned as { cutNumber: number; startFrame: number; endFrame: number; width: number; height: number; grid: { columns: number; rows: number }; frames: number[] }[];
        expect(returned.map((strip) => strip.cutNumber)).toEqual([1, 2, 3]);
        const images = imagesOf(blocks);
        expect(images).toHaveLength(3);
        for (const [index, strip] of returned.entries()) {
            expect(strip.frames[0]).toBe(strip.startFrame);
            expect(strip.frames.at(-1)).toBe(strip.endFrame - 1);
            expect(new Set(strip.frames).size).toBe(strip.frames.length);
            expect([...strip.frames].sort((left, right) => left - right)).toEqual(strip.frames);
            expect(Math.max(strip.width, strip.height)).toBeLessThanOrEqual(1920);
            expect(images[index].label).toContain(`C${strip.cutNumber} motion strip 1/1: frames ${strip.startFrame}-${strip.endFrame - 1}`);
            await expectCodexDetail(images[index].image);
            // 先頭と末尾のコマの映像が、それぞれ先頭と末尾のフレームから描かれている
            const pixels = await decode(images[index].image);
            expect([pixels.width, pixels.height]).toEqual([strip.width, strip.height]);
            const cellWidth = strip.width / strip.grid.columns;
            const cellHeight = strip.height / strip.grid.rows;
            const last = strip.frames.length - 1;
            expect(Math.abs(pixelAt(pixels, 5, 5)[0] - indexedLuma(strip.startFrame))).toBeLessThanOrEqual(6);
            const lastCell = { x: Math.floor(last % strip.grid.columns * cellWidth + cellWidth / 2), y: Math.floor(Math.floor(last / strip.grid.columns) * cellHeight + 5) };
            expect(Math.abs(pixelAt(pixels, lastCell.x, lastCell.y)[0] - indexedLuma(strip.endFrame - 1))).toBeLessThanOrEqual(6);
        }
        // 24fps の動画から既定の 8fps (3フレームおき) の表示時刻でコマを選び、末尾のフレームを必ず最後に置く
        // 輝度がフレームごとに変わる動画なので、重複として間引かれるコマはない
        expect(returned.map((strip) => strip.frames)).toEqual([[0, 3, 6, 9, 12], [13], [14, 17, 20, 23, 26, 29, 32, 35, 38, 41, 44, 47]]);
    });

    it('モーションストリップは静止の途中のコマだけを間引き、静止の始まりと終わり・瞬きのような一瞬の変化のコマを残して、静止の長さを示す', async () => {
        const { manifest, blocks } = await inspect({ type: 'video', filePath: holdVideo }, [{ type: 'motionStrip' }, { type: 'motionStrip', dedupe: false }]);
        // 1枚に収まらないコマは複数のパートに分かれるので、パートを通したコマと静止の秒数にまとめて比べる
        const [deduped, all] = manifest.items[0].views.map((view) => {
            const parts = view.returned as { frames: number[]; holds: Record<string, number>; sampledFrameCount: number; keptFrameCount: number }[];
            return { ...parts[0], frames: parts.flatMap((part) => part.frames), holds: Object.assign({}, ...parts.map((part) => part.holds)) as Record<string, number> };
        });
        // 間引かない指定では、8fps の候補をすべて並べる
        expect(all.frames).toEqual([...Array.from({ length: 24 }, (_, index) => index * 3), 71]);
        // 前半の静止は先頭と動き始めの直前、後半の静止は止まった直後・四角が光る直前と光ったコマと消えたコマ・末尾だけを残す
        expect(deduped.frames).toEqual([0, 21, 24, 27, 30, 33, 36, 39, 42, 45, 48, 54, 57, 60, 71]);
        expect(deduped).toMatchObject({ sampledFrameCount: 25, keptFrameCount: 15 });
        // 間引いた直後のコマには、直前のコマから静止していた秒数を添える
        expect(deduped.holds).toEqual({ 21: 0.875, 54: 0.25, 71: 0.458 });
        const [{ label }] = imagesOf(blocks);
        expect(label).toContain('15 of 25 frames sampled at 8 fps, 10 near-duplicate frames skipped');
    });

    it('1コマの短辺の下限を保てないほどコマが多いカットは複数の画像に分け、予算で打ち切ったときは続きのパートから再取得できる', async () => {
        const source: InspectionSource = { type: 'video', filePath: indexedVideo };
        const { manifest, blocks } = await inspect(source, [{ type: 'motionStrip' }]);
        const returned = manifest.items[0].views[0].returned as { part: number; partCount: number; frames: number[]; width: number; height: number; grid: { columns: number; rows: number } }[];
        // 17コマは 640x360 のコマで1枚に12コマまでしか並ばないので、9コマと8コマの2枚に分ける
        expect(returned.map((strip) => [strip.part, strip.partCount, strip.frames.length])).toEqual([[1, 2, 9], [2, 2, 8]]);
        expect(returned.flatMap((strip) => strip.frames)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45, 47]);
        const images = imagesOf(blocks);
        expect(images.map(({ label }) => label.match(/motion strip (\d\/\d)/)![1])).toEqual(['1/2', '2/2']);
        for (const [index, strip] of returned.entries()) {
            expect(Math.max(strip.width, strip.height)).toBeLessThanOrEqual(1920);
            expect(Math.min(strip.width / strip.grid.columns, strip.height / strip.grid.rows)).toBeGreaterThanOrEqual(360);
            // 各パートの先頭のコマは、そのパートの先頭のフレームから描かれている
            expect(Math.abs(pixelAt(await decode(images[index].image), 5, 5)[0] - indexedLuma(strip.frames[0]))).toBeLessThanOrEqual(6);
        }

        // 1パートだけ入る予算で打ち切ると、そのカットの続きのパートを remaining に返し、再実行で残りのパートだけを返す
        const firstPartBytes = blocks.slice(0, 2).reduce((total, block) => total + Buffer.byteLength(JSON.stringify(block)), 0);
        const views = [inspectionViewSchema.parse({ type: 'motionStrip' })];
        const first = await inspectItems([{ reference: { id: 'long-cut' }, label: 'Take01', source, views }], { budgetBytes: 64 * 1024 + firstPartBytes + 1024 });
        expect(imagesOf(first.blocks)).toHaveLength(1);
        expect(first.manifest.remaining).toEqual([{ id: 'long-cut', views: [{ ...views[0], cutNumbers: [1], fromPart: 2 }] }]);
        const second = await inspectItems(first.manifest.remaining!.map(({ views: remainingViews, ...reference }) => ({ reference, label: 'Take01', source, views: remainingViews })));
        const rest = second.manifest.items[0].views[0].returned as { part: number; frames: number[] }[];
        expect(rest.map((strip) => [strip.part, strip.frames])).toEqual([[2, [27, 30, 33, 36, 39, 42, 45, 47]]]);
        expect(second.manifest.remaining).toBeUndefined();
    });

    it('frameRange で連続フレームを並べて、または1枚ずつ返し、24フレームを超える範囲は断る', async () => {
        const { manifest, blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [
            { type: 'frameRange', startFrame: 10, endFrame: 16 },
            { type: 'frameRange', startFrame: 10, endFrame: 16, layout: 'individual' },
            { type: 'frameRange', startFrame: 0, endFrame: 30 },
        ]);
        const images = imagesOf(blocks);
        expect(images).toHaveLength(7);
        expect(images[0].label).toBe('Take01 C1-C2-C3 frames 10-15 step 1 (0.417s-0.625s), 6 frames');
        expect(images.slice(1).map(({ label }) => label.match(/frame (\d+)/)![1])).toEqual(['10', '11', '12', '13', '14', '15']);
        expect(manifest.errors).toEqual([expect.objectContaining({ view: 'frameRange', message: expect.stringContaining('24 フレームまで') })]);
    });

    it('表示上の座標でフレームを等倍に切り出す', async () => {
        const { blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [{ type: 'crop', frame: 20, crop: { x: 1000, y: 500, width: 280, height: 220 } }]);
        const [{ label, image }] = imagesOf(blocks);
        expect(label).toBe('Take01 C3 frame 20 (0.833s) crop x=1000 y=500 280x220 (100%, PNG)');
        const pixels = await decode(image);
        expect([pixels.width, pixels.height]).toEqual([280, 220]);
        expect(Math.abs(pixelAt(pixels, 100, 100)[0] - indexedLuma(20))).toBeLessThanOrEqual(4);
    });
});

describe('応答のバイト予算', () => {
    it('既定の 12 MiB に収まる分だけ返し、remaining の再実行で残りを重複なく取得できる', async () => {
        const source: InspectionSource = { type: 'video', filePath: noiseVideo };
        const firstViews = [inspectionViewSchema.parse({ type: 'frameRange', startFrame: 0, endFrame: 24, layout: 'individual' })];
        let items: InspectionItem<{ id: string }>[] = [{ reference: { id: 'noise' }, label: 'Noise', source, views: firstViews }];
        const receivedFrames: number[] = [];
        let rounds = 0;
        while (items.length > 0) {
            const { result, manifest, blocks } = await inspectItems(items);
            rounds++;
            expect(manifest.budgetBytes).toBe(DEFAULT_INSPECTION_BUDGET_BYTES);
            // 応答全体 (マニフェストを含む) が予算に収まる
            expect(result.content.reduce((total, block) => total + Buffer.byteLength(JSON.stringify(block)), 0)).toBeLessThanOrEqual(DEFAULT_INSPECTION_BUDGET_BYTES);
            const images = imagesOf(blocks);
            expect(images.length).toBeGreaterThan(0);
            for (const { label, image } of images) {
                receivedFrames.push(Number(label.match(/frame (\d+)/)![1]));
                expect(image.data.length).toBeLessThanOrEqual(5 * 1024 * 1024);
            }
            // 続きは同じ対象の参照に、残りのフレームだけの見せ方を付けた形で返る
            items = (manifest.remaining ?? []).map(({ views, ...reference }) => ({ reference, label: 'Noise', source, views }));
            if (rounds === 1) {
                expect(manifest.remaining).toEqual([{ id: 'noise', views: [{ ...firstViews[0], startFrame: images.length }] }]);
            }
        }
        expect(rounds).toBeGreaterThan(1);
        expect(receivedFrames).toEqual(Array.from({ length: 24 }, (_, index) => index));
    });

    it('予算を使い切った後の対象は、解析せずにそのまま remaining へ回す', async () => {
        const views = [inspectionViewSchema.parse({ type: 'frames', frames: [0, 1, 2] })];
        const { manifest } = await inspectItems([
            { reference: { id: 'first' }, label: 'Noise', source: { type: 'video', filePath: noiseVideo }, views },
            { reference: { id: 'second' }, label: 'Missing', source: { type: 'video', filePath: path.join(directory, 'missing.mp4') } },
        ], { budgetBytes: 4 * 1024 * 1024 });
        expect(manifest.remaining?.[0].id).toBe('first');
        expect(manifest.remaining?.[1]).toEqual({ id: 'second', views: [inspectionViewSchema.parse({ type: 'cutFrames' })] });
        expect(manifest.errors).toBeUndefined();
    });
});

describe('検品用の動画リソース', () => {
    it('Claude Code と Codex には動画の blob を送らず、理由だけを返す', async () => {
        for (const clientName of ['claude-code', 'codex-mcp-client']) {
            const { manifest, blocks } = await inspect({ type: 'video', filePath: audioVideo }, [{ type: 'video' }], { clientName });
            expect(blocks.some((block) => block.type === 'resource')).toBe(false);
            expect(blocks).toEqual([expect.objectContaining({ type: 'text', text: expect.stringContaining('inspection video skipped') })]);
            expect(manifest.warnings).toEqual([expect.stringContaining(clientName)]);
        }
    });

    it('動画を読めるクライアントには、720p の軽量な MP4 をテイク全体かカットごとに添付する', async () => {
        const { blocks } = await inspect({ type: 'video', filePath: audioVideo, cuts: [{ startFrame: 0, endFrame: 24 }, { startFrame: 24, endFrame: 48 }] }, [
            { type: 'video' },
            { type: 'video', scope: 'cut', cutNumbers: [2] },
        ], { clientName: 'antigravity' });
        const resources = blocks.filter((block): block is Extract<Block, { type: 'resource' }> => block.type === 'resource');
        expect(resources).toHaveLength(2);
        const [whole, cut] = await Promise.all(resources.map(async (block, index) => {
            expect(block.resource.mimeType).toBe('video/mp4');
            const filePath = path.join(directory, `resource-${index}.mp4`);
            await writeFile(filePath, Buffer.from((block.resource as { blob: string }).blob, 'base64'));
            return probe(filePath);
        }));
        expect(whole).toEqual({ width: 1280, height: 720, frames: 48, hasAudio: true });
        expect(cut).toEqual({ width: 1280, height: 720, frames: 24, hasAudio: true });
    });
});

describe('対象の失敗', () => {
    it('解決に失敗した対象とカット境界の食い違いを errors に載せ、すべて失敗したときだけ isError にする', async () => {
        const { result, manifest } = await inspectItems([
            { reference: { id: 'a' }, label: 'Missing', source: { type: 'error', message: 'テイクが見つかりません。' } },
            { reference: { id: 'b' }, label: 'Take01', source: { type: 'video', filePath: indexedVideo, cuts: [{ startFrame: 0, endFrame: 40 }] } },
        ]);
        expect(result.isError).toBe(true);
        expect(manifest.errors?.map((error) => error.label)).toEqual(['Missing', 'Take01']);
        const partial = await inspectItems([
            { reference: { id: 'a' }, label: 'Missing', source: { type: 'error', message: 'テイクが見つかりません。' } },
            { reference: { id: 'c' }, label: 'Image', source: { type: 'image', filePath: rotatedJpeg } },
        ]);
        expect(partial.result.isError).toBeUndefined();
    });

    it('対象自体は解決できても全ビューが失敗したときは isError を付ける', async () => {
        const { result, manifest } = await inspectItems([
            { reference: { id: 'crop-oob' }, label: 'Image', source: { type: 'image', filePath: rotatedJpeg }, views: [inspectionViewSchema.parse({ type: 'crop', crop: { x: 9999, y: 0, width: 100, height: 100 } })] },
        ]);
        expect(result.isError).toBe(true);
        expect(manifest.errors).toHaveLength(1);
    });

    it('cutFrames の start-middle-end が予算を超えるときは1枚単位で分割し remaining に未返却フレームを返す', async () => {
        const source: InspectionSource = { type: 'video', filePath: noiseVideo, cuts: [{ startFrame: 0, endFrame: 24 }] };
        const { manifest, blocks } = await inspectItems([
            { reference: { id: 'cut-budget' }, label: 'Noise', source, views: [inspectionViewSchema.parse({ type: 'cutFrames', position: 'start-middle-end' })] },
        ], { budgetBytes: 4 * 1024 * 1024 });
        const images = imagesOf(blocks);
        expect(images.length).toBeGreaterThanOrEqual(1);
        expect(images.length).toBeLessThan(3);
        expect(manifest.remaining?.[0]?.views).toEqual([{ type: 'frames', frames: expect.any(Array) }]);
    });

    it('続きのフレームが1回に取得できる枚数を超えるときは、そのまま再実行できる枚数ごとに分けて remaining に返す', async () => {
        // 3フレームずつの16カットの start-middle-end で48フレームを指定する
        const source: InspectionSource = { type: 'video', filePath: indexedVideo, cuts: Array.from({ length: 16 }, (_, index) => ({ startFrame: index * 3, endFrame: index * 3 + 3 })) };
        // 1フレームの画像とテキストのバイト数から、マニフェストの確保分 (64 KiB) に加えて3枚ほどしか入らない予算を求める
        const { blocks: single } = await inspect(source, [{ type: 'frames', frames: [0] }]);
        const unitBytes = single.reduce((total, block) => total + Buffer.byteLength(JSON.stringify(block)), 0);
        const { manifest, blocks } = await inspectItems([
            { reference: { id: 'many-cuts' }, label: 'Indexed', source, views: [inspectionViewSchema.parse({ type: 'cutFrames', position: 'start-middle-end' })] },
        ], { budgetBytes: 64 * 1024 + Math.floor(unitBytes * 3.5) });
        const views = manifest.remaining![0].views;
        const remainingFrames = views.flatMap((view) => view.type === 'frames' ? view.frames! : []);
        expect(imagesOf(blocks)).toHaveLength(3);
        expect(remainingFrames).toEqual(Array.from({ length: 45 }, (_, index) => index + 3));
        expect(views.length).toBeGreaterThan(1);
        for (const view of views) expect(inspectionViewSchema.safeParse(view).success, JSON.stringify(view)).toBe(true);
    });

    it('1フレームのカット動画でも欠落せず1フレームの検品用 MP4 を返す', async () => {
        const { blocks } = await inspect({ type: 'video', filePath: indexedVideo, cuts: indexedCuts }, [
            { type: 'video', scope: 'cut', cutNumbers: [2] },
        ], { clientName: 'antigravity' });
        const resource = blocks.find((block): block is Extract<Block, { type: 'resource' }> => block.type === 'resource');
        expect(resource).toBeDefined();
        const filePath = path.join(directory, 'resource-single-frame.mp4');
        await writeFile(filePath, Buffer.from((resource!.resource as { blob: string }).blob, 'base64'));
        expect((await probe(filePath)).frames).toBe(1);
    });
});
