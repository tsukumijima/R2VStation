import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';

import { resolveInside } from '~/.server/fs';
import { splitCutIntervalsByVideoItems } from '~/utils/vconVideoItems';

import type { VCon, VConCut, VConFrame } from '~/.server/schema';

const execute = promisify(execFile);

export type CutTiming = { cut: VConCut; index: number; startSec: number; endSec: number };
export type ExportedVideo = { durationSec: number; paddedSec: number; fps: number; width: number; height: number; hasAudio: boolean };
type AudioSource = { filePath: string; startSec: number; inSec: number; durationSec: number; volume: number; fadeInSec: number; fadeOutSec: number };
type Segment = { args: string[]; frameCount: number; durationSec: number; fadeInSec: number; fadeOutSec: number };
export type RenderedCutPiece = { image: Buffer; durationSec: number };

/** Vコンテ上の各カットの開始・終了秒を求め、指定した範囲が連続しているか確かめる。
 * @param vcon Vコンテ
 * @param cutIds 範囲のカット ID (省略時は全カット)
 * @returns Vコンテの並び順のカットと、Vコンテ全体での開始・終了秒
 */
export function cutTimings(vcon: VCon, cutIds?: string[]): CutTiming[] {
    let cursor = 0;
    const all = vcon.cuts.map((cut, index) => {
        const timing = { cut, index, startSec: cursor, endSec: cursor + cut.durationSec };
        cursor = timing.endSec;
        return timing;
    });
    if (!cutIds) {
        if (all.length === 0) throw new Error('Vコンテにカットがありません。');
        return all;
    }
    const selected = all.filter(({ cut }) => cutIds.includes(cut.id));
    const unknown = cutIds.filter((id) => !vcon.cuts.some((cut) => cut.id === id));
    if (unknown.length) throw new Error(`カット ${unknown.join('・')} が見つかりません。Vコンテを読み直してください。`);
    // 途中のカットが抜けた範囲は1本の動画にできないので、連続した範囲だけを受け付ける
    if (selected.some((timing, position) => position > 0 && timing.index !== selected[position - 1].index + 1)) throw new Error('連続したカットを選んでください。');
    return selected;
}

/** 端数を黒で埋めた書き出しの尺を求める (例: 11.4秒は12秒にする)。
 * @param durationSec 実際の尺
 * @returns 整数秒に切り上げた尺
 */
export function paddedDuration(durationSec: number): number {
    return Math.max(1, Math.ceil(durationSec - 1e-6));
}

/** 字幕カードや 2D の構成を描くフォントを登録する。 */
function registerFont(): void {
    // 画面と同じ同梱フォントを使い、ホストのインストール済みフォントに依存させない
    const fontPath = fileURLToPath(new URL('../../public/assets/fonts/LINESeedJP-Regular.woff2', import.meta.url));
    if (!GlobalFonts.has('VCon Card') && !GlobalFonts.registerFromPath(fontPath, 'VCon Card')) throw new Error('書き出しに使うフォントを読み込めませんでした。');
}

/** 字コンテ・ブランク・3D のカットを表す静止画を描く。
 * @param vcon 解像度を持つ Vコンテ
 * @param lines 中央に描く文 (空なら黒一色)
 * @returns PNG のバイト列
 */
export async function renderCard(vcon: Pick<VCon, 'resolution'>, lines: string[]): Promise<Buffer> {
    const { width, height } = vcon.resolution;
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#000000';
    context.fillRect(0, 0, width, height);
    const text = lines.filter((line) => line.trim());
    if (text.length) {
        registerFont();
        const fontSize = Math.round(height / 18);
        context.font = `${fontSize}px "VCon Card"`;
        context.fillStyle = '#ffffff';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        // 日本語は単語の区切りがないので、1文字ずつ幅を測って折り返す
        const wrapped: string[] = [];
        for (const paragraph of text.flatMap((line) => line.split('\n'))) {
            let current = '';
            for (const character of paragraph) {
                if (context.measureText(current + character).width > width * 0.84 && current) { wrapped.push(current); current = character; }
                else current += character;
            }
            wrapped.push(current);
        }
        const lineHeight = fontSize * 1.6;
        const top = height / 2 - (wrapped.length - 1) * lineHeight / 2;
        wrapped.forEach((line, index) => context.fillText(line, width / 2, top + index * lineHeight));
    }
    return canvas.toBuffer('image/png');
}

/** 2D キャンバスのキーフレーム1つを、画像を重ねた静止画にする。
 * @param vcon 解像度を持つ Vコンテ
 * @param frame 描くキーフレーム
 * @param directory 作品の絶対パス
 * @returns PNG のバイト列
 */
export async function renderStage2d(vcon: Pick<VCon, 'resolution'>, frame: Pick<VConFrame, 'layers2d' | 'canvasBg'>, directory: string): Promise<Buffer> {
    const width = Math.max(2, vcon.resolution.width & ~1);
    const height = Math.max(2, vcon.resolution.height & ~1);
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = frame.canvasBg === 'white' ? '#ffffff' : '#000000';
    context.fillRect(0, 0, width, height);
    // zIndex の小さい順に重ね、画面の Canvas2DEditor と同じ座標系 (x・y はキャンバス比 %、scale=1 でキャンバスへ contain フィット) で描く
    for (const layer of [...frame.layers2d ?? []].sort((left, right) => left.zIndex - right.zIndex)) {
        let image;
        try { image = await loadImage(await readFile(await resolveInside(directory, layer.filePath))); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`2D の画像「${layer.filePath}」が見つかりません。Vコンテの画像を選び直してください。`);
            throw error;
        }
        const fit = Math.min(width / Math.max(image.width, 1), height / Math.max(image.height, 1));
        const drawWidth = image.width * fit;
        const drawHeight = image.height * fit;
        context.save();
        context.globalAlpha = layer.opacity;
        context.translate(width / 2 + (layer.x / 100) * width, height / 2 + (layer.y / 100) * height);
        context.scale(layer.scale, layer.scale);
        context.rotate(layer.rotationDeg * Math.PI / 180);
        context.drawImage(image, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
        context.restore();
    }
    return canvas.toBuffer('image/png');
}

/** 動画に音声トラックがあるか調べる。
 * @param filePath 動画の絶対パス
 * @returns 音声トラックがあれば true
 */
async function hasAudioStream(filePath: string): Promise<boolean> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', filePath], { windowsHide: true });
    return stdout.trim().length > 0;
}

/** カットに当てる動画 (動画のカットの素材か、採用したテイク) を求める。
 * @param cut カット
 * @param directory 作品の絶対パス
 * @param resolveTake 採用テイクの動画の絶対パスを引く関数
 * @returns 動画の絶対パス、使い始めの秒、素材として使える最大尺、音声を使うか。動画を当てないカットは undefined
 */
export async function cutVideo(cut: VConCut, directory: string, resolveTake?: (sessionId: string, takeId: string) => string | undefined) {
    if (cut.mode !== 'video') return undefined;
    if (cut.videoSource) {
        return {
            filePath: await resolveInside(directory, cut.videoSource.filePath),
            inSec: cut.videoSource.inSec,
            maxDurationSec: Math.max(0.05, cut.videoSource.outSec - cut.videoSource.inSec),
            isMuted: cut.videoSource.muted,
        };
    }
    const take = cut.selectedTakeRef ? resolveTake?.(cut.selectedTakeRef.sessionId, cut.selectedTakeRef.takeId) : undefined;
    return take ? { filePath: take, inSec: 0, maxDurationSec: undefined as number | undefined, isMuted: false } : undefined;
}

/** 書き出し範囲に重なる BGM・音声トラックと、動画のカットの音声を集める。
 * @param vcon Vコンテ
 * @param directory 作品の絶対パス
 * @param rangeStart Vコンテ上の書き出し開始秒
 * @param rangeEnd Vコンテ上の書き出し終了秒
 * @param resolveTake 採用テイクの動画の絶対パスを引く関数
 * @returns 範囲内で鳴らす音声
 */
async function collectAudio(vcon: VCon, directory: string, rangeStart: number, rangeEnd: number, resolveTake?: (sessionId: string, takeId: string) => string | undefined): Promise<AudioSource[]> {
    const sources: AudioSource[] = [];
    for (const track of vcon.audioTracks) {
        if (track.muted) continue;
        sources.push({ filePath: await resolveInside(directory, track.filePath), startSec: track.startSec, inSec: track.inSec, durationSec: track.outSec - track.inSec, volume: track.volume, fadeInSec: track.fadeInSec, fadeOutSec: track.fadeOutSec });
    }
    for (const { cut, startSec } of cutTimings(vcon)) {
        const cutVideoItems = vcon.videoItems.filter((item) => item.cutId === cut.id);
        if (cutVideoItems.length > 0) {
            const intervals = splitCutIntervalsByVideoItems(cut.durationSec, cutVideoItems);
            const fallbackVideo = await cutVideo(cut, directory, resolveTake);
            for (const interval of intervals) {
                const intervalStart = startSec + interval.startSec;
                const intervalDuration = interval.endSec - interval.startSec;
                if (intervalStart >= rangeEnd || intervalStart + intervalDuration <= rangeStart) continue;
                if (interval.item !== null) {
                    if (interval.item.muted || interval.item.volume <= 0) continue;
                    const itemFilePath = await resolveInside(directory, interval.item.filePath);
                    if (!await hasAudioStream(itemFilePath)) continue;
                    sources.push({
                        filePath: itemFilePath,
                        startSec: intervalStart,
                        inSec: interval.sourceInSec,
                        durationSec: intervalDuration,
                        volume: interval.item.volume,
                        fadeInSec: 0,
                        fadeOutSec: 0,
                    });
                } else if (fallbackVideo && !fallbackVideo.isMuted) {
                    const playableSec = fallbackVideo.maxDurationSec !== undefined
                        ? Math.max(0, Math.min(intervalDuration, fallbackVideo.maxDurationSec - interval.startSec))
                        : intervalDuration;
                    if (playableSec > 0.001 && await hasAudioStream(fallbackVideo.filePath)) {
                        sources.push({
                            filePath: fallbackVideo.filePath,
                            startSec: intervalStart,
                            inSec: fallbackVideo.inSec + interval.startSec,
                            durationSec: playableSec,
                            volume: 100,
                            fadeInSec: 0,
                            fadeOutSec: 0,
                        });
                    }
                }
            }
            continue;
        }
        const video = await cutVideo(cut, directory, resolveTake);
        const playableSec = video?.maxDurationSec !== undefined ? Math.min(cut.durationSec, video.maxDurationSec) : cut.durationSec;
        if (!video || video.isMuted || startSec >= rangeEnd || startSec + playableSec <= rangeStart || !await hasAudioStream(video.filePath)) continue;
        sources.push({ filePath: video.filePath, startSec, inSec: video.inSec, durationSec: playableSec, volume: 100, fadeInSec: 0, fadeOutSec: 0 });
    }
    // 範囲と重なる部分だけを残し、素材の中の使い始めを範囲の開始に合わせてずらす
    return sources.flatMap((source) => {
        const overlapStart = Math.max(source.startSec, rangeStart);
        const overlapEnd = Math.min(source.startSec + source.durationSec, rangeEnd);
        if (overlapEnd - overlapStart <= 0.001) return [];
        const skipped = overlapStart - source.startSec;
        // 範囲の開始より前に始まるフェードインは残りの長さだけ、範囲の終わりで切れる音声のフェードアウトはかけない
        const isCutAtEnd = source.startSec + source.durationSec > rangeEnd + 0.001;
        return [{ ...source, startSec: overlapStart - rangeStart, inSec: source.inSec + skipped, durationSec: overlapEnd - overlapStart,
            fadeInSec: Math.max(0, source.fadeInSec - skipped), fadeOutSec: isCutAtEnd ? 0 : Math.min(source.fadeOutSec, overlapEnd - overlapStart) }];
    });
}

/** 音声の入力と filter_complex の連鎖を作る。
 * @param sources 範囲内で鳴らす音声
 * @param firstInput 最初の音声の入力番号
 * @param totalSec 書き出しの尺 (端数の埋めを含む)
 * @returns ffmpeg の入力引数と、[aout] を作るフィルタ (音声がなければ空)
 */
function audioGraph(sources: AudioSource[], firstInput: number, totalSec: number): { args: string[]; filters: string[] } {
    if (sources.length === 0) return { args: [], filters: [] };
    const args = sources.flatMap((source) => ['-ss', source.inSec.toFixed(3), '-t', source.durationSec.toFixed(3), '-i', source.filePath]);
    const filters = sources.map((source, index) => {
        const chain = [`[${firstInput + index}:a]aresample=48000`, 'aformat=channel_layouts=stereo', `volume=${(source.volume / 100).toFixed(3)}`];
        if (source.fadeInSec > 0) chain.push(`afade=t=in:st=0:d=${source.fadeInSec.toFixed(3)}`);
        if (source.fadeOutSec > 0) chain.push(`afade=t=out:st=${Math.max(0, source.durationSec - source.fadeOutSec).toFixed(3)}:d=${source.fadeOutSec.toFixed(3)}`);
        chain.push(`adelay=${Math.round(source.startSec * 1000)}:all=1`);
        return chain.join(',') + `[a${index}]`;
    });
    filters.push(`${sources.map((_source, index) => `[a${index}]`).join('')}amix=inputs=${sources.length}:normalize=0:duration=longest,apad,atrim=0:${totalSec.toFixed(3)}[aout]`);
    return { args, filters };
}

/** 映像の入力1つを、解像度・フレームレート・フレーム数をそろえた連鎖にする。
 * @param input 入力番号
 * @param vcon 解像度とフレームレート
 * @param segment フレーム数・尺・フェード
 * @param label 出力のラベル
 * @returns フィルタの連鎖
 */
function videoChain(input: number, vcon: VCon, segment: Pick<Segment, 'frameCount' | 'durationSec' | 'fadeInSec' | 'fadeOutSec'>, label: string): string {
    const width = Math.max(2, vcon.resolution.width & ~1);
    const height = Math.max(2, vcon.resolution.height & ~1);
    const frameCount = Math.max(1, segment.frameCount);
    const padSec = (frameCount / vcon.fps + 0.5).toFixed(3);
    const chain = [
        `[${input}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease`, `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
        'setsar=1', `fps=${vcon.fps}`, 'format=yuv420p',
        // 素材がカットより短いときは最後のフレームを止めて指定フレーム数を厳密に満たす
        `tpad=stop_mode=clone:stop_duration=${padSec}`, `trim=end_frame=${frameCount}`, 'setpts=PTS-STARTPTS',
    ];
    // ディゾルブは前後のカットを重ねると尺が変わるので、プリビズではフェードで代用する
    if (segment.fadeInSec > 0) chain.push(`fade=t=in:st=0:d=${segment.fadeInSec.toFixed(3)}`);
    if (segment.fadeOutSec > 0) chain.push(`fade=t=out:st=${Math.max(0, segment.durationSec - segment.fadeOutSec).toFixed(3)}:d=${segment.fadeOutSec.toFixed(3)}`);
    return chain.join(',') + `[${label}]`;
}

/** 映像 [vc] の末尾を黒のフレームで埋めて、生成モデルの秒数単位 (整数秒) の [vout] にする。
 * @param fps 出力のフレームレート
 * @param contentFrames 映像本体の合計フレーム数
 * @param paddedSec 埋めた後の尺 (整数秒)
 * @returns フィルタの連鎖
 */
function padChain(fps: number, contentFrames: number, paddedSec: number): string {
    const targetFrames = Math.max(contentFrames, Math.round(paddedSec * fps));
    const extraFrames = Math.max(0, targetFrames - contentFrames);
    // すでにフレーム数でぴったり切り揃えているため、不足分だけをフレーム単位で黒埋めする
    return `[vc]fps=${fps},tpad=stop_mode=add:stop=${extraFrames}:color=black,trim=end_frame=${targetFrames},setpts=PTS-STARTPTS[vout]`;
}

/** ffmpeg で MP4 を書き出し、バイト列を返す。
 * @param args 入力とフィルタの引数
 * @param output 一時ファイルの出力先
 * @returns MP4 のバイト列
 */
async function encode(args: string[], output: string): Promise<Buffer> {
    try {
        await execute('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? '';
        throw new Error(`プリビズ動画を書き出せませんでした。${stderr.slice(-1500)}`);
    }
    return readFile(output);
}

/** カットの範囲をサーバーで描いて、端数を黒で埋めた MP4 にする。
 * @param options Vコンテ・範囲・作品のパス・一時フォルダ・音声を含めるか・採用テイクの解決・画面で描画済みの 3D カット画像
 * @returns 書き出した MP4 と尺
 */
export async function exportRangeVideo(options: {
    vcon: VCon;
    range: CutTiming[];
    directory: string;
    temporaryDirectory: string;
    includeAudio: boolean;
    resolveTake?: (sessionId: string, takeId: string) => string | undefined;
    renderedCutPieces?: Map<string, RenderedCutPiece[]>;
}): Promise<ExportedVideo & { data: Buffer }> {
    const { vcon, range, directory } = options;
    const width = Math.max(2, vcon.resolution.width & ~1);
    const height = Math.max(2, vcon.resolution.height & ~1);
    await mkdir(options.temporaryDirectory, { recursive: true });
    const temporary = await mkdtemp(path.join(options.temporaryDirectory, 'range-'));
    try {
        const segments: Segment[] = [];
        let stillCount = 0;
        let cursorSec = 0;
        let cursorFrame = 0;
        /** 累積時刻から次の境界フレーム番号を求め、丸め誤差の蓄積を防ぐ。
         * @param durationSec 区間の秒数
         * @returns この区間に割り当てる厳密なフレーム数
         */
        const allocateFrames = (durationSec: number): number => {
            cursorSec += durationSec;
            const nextFrame = Math.max(cursorFrame + 1, Math.round(cursorSec * vcon.fps));
            const count = nextFrame - cursorFrame;
            cursorFrame = nextFrame;
            return count;
        };
        /** 静止画を一時フォルダに置き、必要フレーム数ぶん繰り返す入力にする。
         * @param image PNG のバイト列
         * @param frameCount 表示するフレーム数
         * @returns ffmpeg の入力引数
         */
        const still = async (image: Buffer, frameCount: number) => {
            const filePath = path.join(temporary, `still-${String(stillCount++).padStart(4, '0')}.png`);
            await writeFile(filePath, image);
            const dur = ((frameCount + 1) / vcon.fps).toFixed(3);
            return ['-loop', '1', '-framerate', String(vcon.fps), '-t', dur, '-i', filePath];
        };
        /**
         * カットの指定区間に対して下絵 (レガシー動画・3D・2D・字コンテ・黒) のセグメントを追加する。
         * @param cut 対象カット
         * @param intervalStartSec カット内の区間開始秒
         * @param intervalEndSec カット内の区間終了秒
         * @param segFadeInSec この区間のフェードイン秒
         * @param segFadeOutSec この区間のフェードアウト秒
         */
        const appendBaseCutInterval = async (
            cut: VConCut,
            intervalStartSec: number,
            intervalEndSec: number,
            segFadeInSec: number,
            segFadeOutSec: number,
        ): Promise<void> => {
            const spanSec = intervalEndSec - intervalStartSec;
            if (spanSec <= 1e-4) return;
            const video = await cutVideo(cut, directory, options.resolveTake);
            if (video) {
                const frameCount = allocateFrames(spanSec);
                const maxRemain = video.maxDurationSec !== undefined ? Math.max(0.05, video.maxDurationSec - intervalStartSec) : spanSec;
                const inputLimit = Math.min(spanSec, maxRemain);
                segments.push({
                    args: ['-ss', (video.inSec + intervalStartSec).toFixed(3), '-t', inputLimit.toFixed(3), '-i', video.filePath],
                    frameCount, durationSec: frameCount / vcon.fps, fadeInSec: segFadeInSec, fadeOutSec: segFadeOutSec,
                });
                return;
            }
            const pieces: RenderedCutPiece[] = [];
            const preRendered = options.renderedCutPieces?.get(cut.id);
            if (preRendered && preRendered.length > 0) {
                // 画面で事前描画された 3D ピースのうち対象区間と重なる部分だけを切り出して並べる
                let pieceCursor = 0;
                for (const piece of preRendered) {
                    const pieceStart = pieceCursor;
                    const pieceEnd = pieceCursor + piece.durationSec;
                    pieceCursor = pieceEnd;
                    const overlapStart = Math.max(pieceStart, intervalStartSec);
                    const overlapEnd = Math.min(pieceEnd, intervalEndSec);
                    if (overlapEnd - overlapStart > 1e-4) {
                        pieces.push({ image: piece.image, durationSec: overlapEnd - overlapStart });
                    }
                }
            } else if (cut.mode === '2d') {
                // 2D はキーフレームごとに構成を描き、次のキーフレームまで同じ絵を保つ (画像のないキーフレームは直前の絵を保つ)
                const keyframes = cut.frames.filter((frame) => frame.offsetSec < cut.durationSec);
                let previous: Buffer | undefined;
                for (const [index, frame] of keyframes.entries()) {
                    const end = keyframes[index + 1]?.offsetSec ?? cut.durationSec;
                    if (frame.layers2d || frame.canvasBg || !previous) previous = await renderStage2d(vcon, frame, directory);
                    const overlapStart = Math.max(frame.offsetSec, intervalStartSec);
                    const overlapEnd = Math.min(end, intervalEndSec);
                    if (overlapEnd - overlapStart > 1e-4) {
                        pieces.push({ image: previous, durationSec: overlapEnd - overlapStart });
                    }
                }
            } else {
                const lines = cut.mode === 'blank' ? [] : cut.mode === '3d' ? [cut.title, cut.sceneDescription, '(3D プリビズは画面からの書き出しで描画されます)'] : [cut.title, cut.sceneDescription];
                pieces.push({ image: await renderCard(vcon, lines), durationSec: spanSec });
            }
            for (const [index, piece] of pieces.entries()) {
                const frameCount = allocateFrames(piece.durationSec);
                segments.push({
                    args: await still(piece.image, frameCount),
                    frameCount, durationSec: frameCount / vcon.fps,
                    fadeInSec: index === 0 ? segFadeInSec : 0, fadeOutSec: index === pieces.length - 1 ? segFadeOutSec : 0,
                });
            }
        };
        for (const { cut } of range) {
            const fadeInSec = cut.transitionIn === 'cut' ? 0 : Math.min(cut.transitionDurationSec, cut.durationSec / 2);
            const fadeOutSec = cut.transitionOut === 'cut' ? 0 : Math.min(cut.transitionDurationSec, cut.durationSec / 2);
            const cutVideoItems = vcon.videoItems.filter((item) => item.cutId === cut.id);
            if (cutVideoItems.length === 0) {
                await appendBaseCutInterval(cut, 0, cut.durationSec, fadeInSec, fadeOutSec);
                continue;
            }
            const intervals = splitCutIntervalsByVideoItems(cut.durationSec, cutVideoItems);
            for (const [intervalIndex, interval] of intervals.entries()) {
                const segFadeIn = intervalIndex === 0 ? fadeInSec : 0;
                const segFadeOut = intervalIndex === intervals.length - 1 ? fadeOutSec : 0;
                if (interval.item !== null) {
                    const spanSec = interval.endSec - interval.startSec;
                    const frameCount = allocateFrames(spanSec);
                    const itemFilePath = await resolveInside(directory, interval.item.filePath);
                    segments.push({
                        args: ['-ss', interval.sourceInSec.toFixed(3), '-t', spanSec.toFixed(3), '-i', itemFilePath],
                        frameCount, durationSec: frameCount / vcon.fps, fadeInSec: segFadeIn, fadeOutSec: segFadeOut,
                    });
                } else {
                    await appendBaseCutInterval(cut, interval.startSec, interval.endSec, segFadeIn, segFadeOut);
                }
            }
        }
        const durationSec = range.at(-1)!.endSec - range[0].startSec;
        const paddedSec = paddedDuration(durationSec);
        const audio = audioGraph(options.includeAudio ? await collectAudio(vcon, directory, range[0].startSec, range.at(-1)!.endSec, options.resolveTake) : [], segments.length, paddedSec);
        const filters = [
            ...segments.map((segment, index) => videoChain(index, vcon, segment, `v${index}`)),
            `${segments.map((_segment, index) => `[v${index}]`).join('')}concat=n=${segments.length}:v=1:a=0[vc]`,
            padChain(vcon.fps, cursorFrame, paddedSec),
            ...audio.filters,
        ];
        const data = await encode([...segments.flatMap((segment) => segment.args), ...audio.args, '-filter_complex', filters.join(';'), '-map', '[vout]', ...(audio.args.length ? ['-map', '[aout]'] : []), '-r', String(vcon.fps), '-frames:v', String(Math.round(paddedSec * vcon.fps))], path.join(temporary, 'output.mp4'));
        return { data, durationSec, paddedSec, fps: vcon.fps, width, height, hasAudio: audio.args.length > 0 };
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}
