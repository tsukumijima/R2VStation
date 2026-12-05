import { randomUUID } from 'node:crypto';

import { resolveInside } from '~/.server/fs';
import { cutTimings, cutVideo } from '~/.server/vcon-export';
import { splitCutIntervalsByVideoItems } from '~/utils/vconVideoItems';

import type { VCon } from '~/.server/schema';

// YMM4 (YukkuriMovieMaker v4) のプロジェクトの JSON に合わせた形
// 実物のプロジェクト (4.56 系) を読んで確かめた要点:
// - ファイルは UTF-8 (BOM 付き) の JSON で、ルートに FilePath・SelectedTimelineIndex・Timelines・Characters・CollapsedGroups を持つ
// - Frame (開始位置) と Length (尺) はフレーム数、ContentOffset (素材の使い始め) は TimeSpan の文字列 (hh:mm:ss.fffffff)
// - FadeIn と FadeOut は秒、Volume は % (100 で元の音量) のアニメーション値
// - Layer は 0 がタイムラインの最上段で、数が大きいほど下の段 (映像は下の段ほど手前に描かれる)

/** YMM4 のアニメーション値 (動かない一定値) を作る。
 * @param value 値
 * @returns アニメーション値の JSON
 */
function animation(value: number) {
    const point = (x: number, y: number) => ({ Point: { X: x, Y: y }, ControlPoint1: { X: -0.3, Y: -0.3 }, ControlPoint2: { X: 0.3, Y: 0.3 } });
    return { Values: [{ Value: value }], Span: 0, AnimationType: 'なし', Bezier: { Points: [point(0, 0), point(1, 1)], IsQuadratic: false } };
}

/** 秒を YMM4 の TimeSpan の文字列にする。
 * @param seconds 秒
 * @returns 「00:00:04.2083333」の形 (端数がなければ「00:00:04」)
 */
export function timeSpan(seconds: number): string {
    const ticks = Math.round(seconds * 1e7);
    const whole = Math.floor(ticks / 1e7);
    const fraction = ticks % 1e7;
    const text = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map((part) => String(part).padStart(2, '0')).join(':');
    return fraction === 0 ? text : `${text}.${String(fraction).padStart(7, '0')}`;
}

/** 全アイテムに共通する配置の項目を作る。
 * @param layer レイヤー番号
 * @param frame 開始フレーム
 * @param length 尺 (フレーム数)
 * @param isHidden 非表示 (無音) にするか
 * @returns 共通の項目
 */
function placement(layer: number, frame: number, length: number, isHidden = false) {
    return { Group: 0, Frame: frame, Layer: layer, KeyFrames: { Frames: [], Count: 0 }, Length: Math.max(1, length), PlaybackRate: 100, Remark: '', IsLocked: false, IsHidden: isHidden };
}

/** 映像アイテムの描画の項目を作る。
 * @param fadeIn フェードインの秒
 * @param fadeOut フェードアウトの秒
 * @returns 描画の項目
 */
function visual(fadeIn: number, fadeOut: number) {
    return {
        X: animation(0), Y: animation(0), Z: animation(0), Opacity: animation(100), Zoom: animation(100), Rotation: animation(0),
        FadeIn: fadeIn, FadeOut: fadeOut, Blend: 'Normal', IsInverted: false, IsClippingWithObjectAbove: false, IsAlwaysOnTop: false, IsZOrderEnabled: false, VideoEffects: [],
    };
}

/** 音声を持つアイテム (動画・音声) に共通する項目を作る。
 * @param filePath 素材の絶対パス
 * @param volume 音量 (%)
 * @param contentOffset 素材の使い始めの秒
 * @returns 音声の項目
 */
function sound(filePath: string, volume: number, contentOffset: number) {
    return {
        IsWaveformEnabled: false, FilePath: filePath, AudioTrackIndex: 0,
        Volume: animation(volume), Pan: animation(0), PlaybackRate2: animation(100), PlaybackRateAudioProcessingMode: 'Resampling',
        ContentOffset: timeSpan(contentOffset), IsLooped: false, EchoIsEnabled: false, EchoInterval: 0.1, EchoAttenuation: 40, AudioEffects: [],
    };
}

/** 未採用のカットに置く仮のテキストアイテムを作る。
 * @param text 表示する文
 * @param vcon 解像度
 * @param position 配置
 * @param fades フェードの秒
 * @returns テキストアイテム
 */
function textItem(text: string, vcon: VCon, position: ReturnType<typeof placement>, fades: { fadeIn: number; fadeOut: number }) {
    const fontSize = Math.round(vcon.resolution.height / 18);
    return {
        $type: 'YukkuriMovieMaker.Project.Items.TextItem, YukkuriMovieMaker',
        Text: text, Decorations: [], Font: 'Yu Gothic UI', FontSize: animation(fontSize), LineHeight2: animation(160), LetterSpacing2: animation(0),
        WordWrap: 'NoWrap', MaxWidth: animation(vcon.resolution.width), BasePoint: 'CenterCenter', FontColor: '#FFFFFFFF', Style: 'Normal', StyleColor: '#FF000000',
        Bold: false, Italic: false, Underline: false, Strikethrough: false, IsTrimEndSpace: false, IsDevidedPerCharacter: false,
        DisplayInterval: 0, DisplayDirection: 'FromFirst', HideInterval: 0, HideDirection: 'FromFirst',
        ...visual(fades.fadeIn, fades.fadeOut),
        ...position, PlaybackRate2: animation(100), ContentOffset: '00:00:00',
    };
}

/** Vコンテから YMM4 のプロジェクトの土台を作る (一方通行の書き出し)。
 * 上の段から BGM・音声トラック (1トラック1レイヤー)、その下の段に映像のカットを並べる。
 * 映像のカットは、動画のカットの素材か採用テイクを使い、どちらもなければプリビズ動画の該当区間か仮のテキストにする。
 * @param options Vコンテ・作品のパス・未採用カット用のプリビズ動画・保存先・採用テイクの解決
 * @returns UTF-8 (BOM 付き) の .ymmp のバイト列
 */
export async function exportVConToYmmp(options: { vcon: VCon; directory: string; filePath: string; previsVideo?: string; resolveTake?: (sessionId: string, takeId: string) => string | undefined }): Promise<Buffer> {
    const { vcon } = options;
    const fps = vcon.fps;
    const frames = (seconds: number) => Math.round(seconds * fps);
    const items: Record<string, unknown>[] = [];
    const audioTracks = vcon.audioTracks;
    // 音声トラックを上の段から順に置く
    for (const [layer, track] of audioTracks.entries()) {
        items.push({
            $type: 'YukkuriMovieMaker.Project.Items.AudioItem, YukkuriMovieMaker',
            ...sound(await resolveInside(options.directory, track.filePath), track.volume, track.inSec),
            FadeIn: track.fadeInSec, FadeOut: track.fadeOutSec,
            ...placement(layer, frames(track.startSec), frames(track.outSec - track.inSec), track.muted),
        });
    }
    const timings = vcon.cuts.length ? cutTimings(vcon) : [];
    const itemsByCutId = new Map<string, VCon['videoItems']>();
    for (const item of vcon.videoItems) {
        const list = itemsByCutId.get(item.cutId) ?? [];
        list.push(item);
        itemsByCutId.set(item.cutId, list);
    }

    // 下絵レイヤーが必要か (previsVideo 指定時、または完成動画アイテムで覆われていないカットが存在するとき) を判定する
    const hasVideoItems = vcon.videoItems.length > 0;
    const needsBaseCutLayer = timings.some(({ cut }) => {
        if (options.previsVideo) return true;
        const cutItems = itemsByCutId.get(cut.id) ?? [];
        if (cutItems.length === 0) return true;
        return splitCutIntervalsByVideoItems(cut.durationSec, cutItems).some((interval) => interval.item === null);
    });
    const baseCutLayer = audioTracks.length;
    const videoItemBaseLayer = hasVideoItems && needsBaseCutLayer ? baseCutLayer + 1 : baseCutLayer;
    // 完成動画アイテムが同一時刻で重なる場合だけ追加サブレイヤーへ逃がすため、レーンごとの終了フレームを追跡する
    const videoLaneEndFrames: number[] = [];

    for (const { cut, startSec, index } of timings) {
        const startFrame = frames(startSec);
        const cutFrames = Math.max(1, frames(startSec + cut.durationSec) - startFrame);
        // カットの入りと終わりのフェード (ディゾルブは前後を重ねると尺が変わるので、フェードで代用する)
        const fades = {
            fadeIn: cut.transitionIn === 'cut' ? 0 : Math.min(cut.transitionDurationSec, cut.durationSec / 2),
            fadeOut: cut.transitionOut === 'cut' ? 0 : Math.min(cut.transitionDurationSec, cut.durationSec / 2),
        };
        const cutItems = itemsByCutId.get(cut.id) ?? [];
        const hasUncoveredGap = cutItems.length === 0
            || splitCutIntervalsByVideoItems(cut.durationSec, cutItems).some((interval) => interval.item === null);

        // 下絵レイヤー (プリビズ動画・レガシー動画ソース・未完成カットの仮テキスト) を配置する
        if (needsBaseCutLayer && (options.previsVideo !== undefined || hasUncoveredGap)) {
            const video = await cutVideo(cut, options.directory, options.resolveTake);
            const source = video ?? (options.previsVideo ? { filePath: options.previsVideo, inSec: startSec, maxDurationSec: undefined, isMuted: true } : undefined);
            if (source) {
                // 動画ソースに終了位置 (outSec) があるときは、指定区間を越えた映像や音声が入らないよう尺を収める
                const itemLength = source.maxDurationSec !== undefined ? Math.max(1, Math.min(cutFrames, frames(source.maxDurationSec))) : cutFrames;
                items.push({
                    $type: 'YukkuriMovieMaker.Project.Items.VideoItem, YukkuriMovieMaker',
                    ...sound(source.filePath, source.isMuted ? 0 : 100, source.inSec),
                    ...visual(fades.fadeIn, fades.fadeOut),
                    ...placement(baseCutLayer, startFrame, itemLength),
                });
            } else {
                const position = placement(baseCutLayer, startFrame, cutFrames);
                const text = [cut.title, cut.sceneDescription].filter((part) => part.trim()).join('\n') || `カット${index + 1}`;
                items.push(textItem(text, vcon, position, fades));
            }
        }

        // カットへ属する完成動画アイテムを、切り出し開始 (ContentOffset) と表示尺 (Length) ごと YMM4 の VideoItem として配置する
        for (const videoItem of cutItems) {
            const clippedDurationSec = Math.min(
                Math.max(0, cut.durationSec - videoItem.offsetInCutSec),
                Math.max(0, videoItem.outSec - videoItem.inSec),
            );
            if (clippedDurationSec <= 1e-4) continue;
            const itemStartSec = startSec + videoItem.offsetInCutSec;
            const itemFrame = frames(itemStartSec);
            const itemLength = Math.max(1, frames(itemStartSec + clippedDurationSec) - itemFrame);
            let laneOffset = videoLaneEndFrames.findIndex((endFrame) => endFrame <= itemFrame);
            if (laneOffset === -1) {
                laneOffset = videoLaneEndFrames.length;
                videoLaneEndFrames.push(itemFrame + itemLength);
            } else {
                videoLaneEndFrames[laneOffset] = itemFrame + itemLength;
            }
            const itemFadeIn = videoItem.offsetInCutSec <= 0.001 ? fades.fadeIn : 0;
            const itemFadeOut = videoItem.offsetInCutSec + clippedDurationSec >= cut.durationSec - 0.001 ? fades.fadeOut : 0;
            items.push({
                $type: 'YukkuriMovieMaker.Project.Items.VideoItem, YukkuriMovieMaker',
                ...sound(await resolveInside(options.directory, videoItem.filePath), videoItem.muted ? 0 : videoItem.volume, videoItem.inSec),
                ...visual(itemFadeIn, itemFadeOut),
                ...placement(videoItemBaseLayer + laneOffset, itemFrame, itemLength),
            });
        }
    }
    const totalCutFrames = timings.length > 0 ? frames(timings.at(-1)!.endSec) : 1;
    const length = Math.max(1, totalCutFrames, ...items.map((item) => (item.Frame as number) + (item.Length as number)));
    const layerSettings = [
        ...audioTracks.map((track, layer) => ({ Layer: layer, Label: track.label || null, Color: '#00FFFFFF', IsHidden: false, Volume: 0 })),
        ...(timings.length && needsBaseCutLayer ? [{ Layer: baseCutLayer, Label: hasVideoItems ? 'カット (下絵)' : 'カット', Color: '#00FFFFFF', IsHidden: false, Volume: 0 }] : []),
        ...videoLaneEndFrames.map((_endFrame, laneOffset) => ({
            Layer: videoItemBaseLayer + laneOffset,
            Label: laneOffset === 0 ? '完成動画' : `完成動画 ${laneOffset + 1}`,
            Color: '#00FFFFFF',
            IsHidden: false,
            Volume: 0,
        })),
    ];
    const project = {
        FilePath: options.filePath,
        SelectedTimelineIndex: 0,
        Timelines: [{
            ID: randomUUID(), Name: 'メイン',
            VideoInfo: { FPS: fps, Hz: 44100, Width: vcon.resolution.width, Height: vcon.resolution.height, BackgroundColor: '#00FFFFFF' },
            VerticalLine: { IsEnabled: vcon.bpm !== null, StartFrame: frames(vcon.bpmOffsetSec), LineType: 'BPM', Line: { $type: 'YukkuriMovieMaker.Project.VerticalBPMLine, YukkuriMovieMaker.Plugin', BPM: vcon.bpm ?? 120 }, Group: 4 },
            Items: items, LayerSettings: { Items: layerSettings }, CurrentFrame: 0, Length: length,
            MaxLayer: Math.max(0, ...items.map((item) => item.Layer as number)),
        }],
        Characters: [], CollapsedGroups: [],
    };
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(project), 'utf8')]);
}
