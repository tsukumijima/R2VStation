import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import styles from './VConTimeline.module.scss';

import type { MouseEvent, PointerEvent } from 'react';
import type { FrameEasing, VConFrameData } from '~/previs/interpolation';

/** タイムライン上の音声トラックアイテム (BGM 等) */
export interface VConAudioTrackItem {
    id: string;
    filePath: string;
    label: string;
    startSec: number;
    inSec: number;
    outSec: number;
    volume: number;
    fadeInSec: number;
    fadeOutSec: number;
    muted: boolean;
}

/** タイムライン上の1カット */
export interface VConCutItem {
    id: string;
    title: string;
    durationSec: number;
    sceneDescription: string;
    dialogues: { id: string; speaker: string; text: string; offsetSec: number; durationSec: number }[];
    transitionIn: 'cut' | 'fade' | 'dissolve';
    transitionOut: 'cut' | 'fade' | 'dissolve';
    transitionDurationSec: number;
    mode: 'blank' | 'text' | '2d' | '3d' | 'video';
    worldId?: string;
    frames: VConFrameData[];
    videoSource?: { filePath: string; inSec: number; outSec: number; muted: boolean };
    linkedSessionIds: string[];
    selectedTakeRef?: { sessionId: string; takeId: string };
}

/** 作品内の選択可能な音声ファイル */
export interface AudioFileOption {
    filePath: string;
    label: string;
    durationSec?: number;
}

const MODE_BADGE: Record<VConCutItem['mode'], { label: string; icon: string }> = {
    blank: { label: '黒', icon: 'material-symbols:rectangle-outline' },
    text: { label: '字コンテ', icon: 'material-symbols:notes' },
    '2d': { label: '2D', icon: 'solar:gallery-linear' },
    '3d': { label: '3D', icon: 'material-symbols:view-in-ar' },
    video: { label: '動画', icon: 'solar:videocamera-record-linear' },
};

const EASING_LABELS: Record<FrameEasing, string> = {
    linear: '等速',
    'ease-in-out': '両端ゆっくり',
    'ease-in': '頭ゆっくり',
    'ease-out': 'お尻ゆっくり',
    quick: 'クイック',
};

interface VConTimelineProps {
    cuts: VConCutItem[];
    audioTracks: VConAudioTrackItem[];
    availableAudios: AudioFileOption[];
    bpm: number | null;
    bpmOffsetSec: number;
    currentSec: number;
    isPlaying: boolean;
    selectedCutId: string | null;
    rangeCutIds: string[];
    selectedFrameId: string | null;
    onSeek: (sec: number) => void;
    onTogglePlay: () => void;
    onSelectCut: (cutId: string, isRangeSelect: boolean) => void;
    onSelectFrame: (cutId: string, frameId: string) => void;
    onResizeCut: (cutId: string, nextDurationSec: number, isRollEdit: boolean) => void;
    onAddFrameAtPlayhead: () => void;
    onMoveFrame: (cutId: string, frameId: string, nextOffsetSec: number) => void;
    onChangeFrameEasing: (cutId: string, frameId: string, easing: FrameEasing) => void;
    onDeleteFrame: (cutId: string, frameId: string) => void;
    onSplitCutAtPlayhead: () => void;
    onTrimCutToPlayhead: () => void;
    onAddCut: (mode: VConCutItem['mode']) => void;
    onAddAudioTrack: (audio: AudioFileOption) => void;
    onUpdateAudioTrack: (id: string, patch: Partial<VConAudioTrackItem>) => void;
    onDeleteAudioTrack: (id: string) => void;
    onUpdateBpm: (bpm: number | null, offsetSec: number) => void;
    onSendRangeToSession: () => void;
}

/**
 * 2層タイムライン (上段: BGM・音声トラック＋REAPER 風フェードハンドル、下段: 隙間なし Flexbox カット列＋楔フレーム)
 */
export function VConTimeline({
    cuts,
    audioTracks,
    availableAudios,
    bpm,
    bpmOffsetSec,
    currentSec,
    isPlaying,
    selectedCutId,
    rangeCutIds,
    selectedFrameId,
    onSeek,
    onTogglePlay,
    onSelectCut,
    onSelectFrame,
    onResizeCut,
    onAddFrameAtPlayhead,
    onMoveFrame,
    onChangeFrameEasing,
    onDeleteFrame,
    onSplitCutAtPlayhead,
    onTrimCutToPlayhead,
    onAddCut,
    onAddAudioTrack,
    onUpdateAudioTrack,
    onDeleteAudioTrack,
    onUpdateBpm,
    onSendRangeToSession,
}: VConTimelineProps) {
    const pxPerSec = useSignal(56);
    const isAudioPickerOpen = useSignal(false);
    const isBpmEditorOpen = useSignal(false);
    const scrollRef = useRef<HTMLDivElement | null>(null);

    // 各カットの開始秒を計算する (隙間なしの直列累積)
    const cutOffsets: { cut: VConCutItem; startSec: number; endSec: number }[] = [];
    let cursor = 0;
    for (const cut of cuts) {
        const startSec = cursor;
        cursor += Math.max(cut.durationSec, 0.2);
        cutOffsets.push({ cut, startSec, endSec: cursor });
    }
    const maxAudioEnd = audioTracks.reduce((acc, item) => Math.max(acc, item.startSec + Math.max(item.outSec - item.inSec, 0.5)), 0);
    const totalSec = Math.max(cursor, maxAudioEnd, 15);
    const trackWidthPx = Math.max(Math.ceil((totalSec + 4) * pxPerSec.value), 960);

    // 選択範囲の合計秒数
    const rangeCuts = cutOffsets.filter((entry) => rangeCutIds.includes(entry.cut.id));
    const rangeDurationSec = rangeCuts.reduce((acc, entry) => acc + entry.cut.durationSec, 0);

    // 現在選択中のカットと楔フレーム
    const activeCutEntry = cutOffsets.find((entry) => entry.cut.id === selectedCutId) ?? null;
    const activeFrame = activeCutEntry?.cut.frames.find((frame) => frame.id === selectedFrameId) ?? null;
    const activeDragCleanupRef = useRef<(() => void) | null>(null);

    // アンマウント時に未終了のドラッグリスナーが残らないよう確実に解除する
    useEffect(() => () => {
        activeDragCleanupRef.current?.();
        activeDragCleanupRef.current = null;
    }, []);

    /**
     * ウィンドウレベルのポインタドラッグを開始し、pointerup・pointercancel・unmount のすべてで確実に後始末する
     *
     * @param pointerId 開始ポインタ ID
     * @param onMove ドラッグ中の移動ハンドラ
     */
    const startWindowDrag = (pointerId: number, onMove: (moveEvent: globalThis.PointerEvent) => void) => {
        activeDragCleanupRef.current?.();
        const handleMove = (moveEvent: globalThis.PointerEvent) => {
            if (moveEvent.pointerId !== pointerId) return;
            onMove(moveEvent);
        };
        const cleanup = () => {
            window.removeEventListener('pointermove', handleMove);
            window.removeEventListener('pointerup', handleEnd);
            window.removeEventListener('pointercancel', handleEnd);
            if (activeDragCleanupRef.current === cleanup) {
                activeDragCleanupRef.current = null;
            }
        };
        const handleEnd = (endEvent: globalThis.PointerEvent) => {
            if (endEvent.pointerId !== pointerId) return;
            cleanup();
        };
        activeDragCleanupRef.current = cleanup;
        window.addEventListener('pointermove', handleMove);
        window.addEventListener('pointerup', handleEnd);
        window.addEventListener('pointercancel', handleEnd);
    };

    /**
     * ルーラー上のクリック・ドラッグで再生位置を移動する
     *
     * @param event ポインタ押下イベント
     */
    const handleRulerPointerDown = (event: PointerEvent<HTMLDivElement>) => {
        const el = event.currentTarget;
        const rect = el.getBoundingClientRect();
        const update = (clientX: number) => {
            const nextSec = Math.max(0, (clientX - rect.left) / pxPerSec.value);
            onSeek(Math.round(nextSec * 24) / 24);
        };
        update(event.clientX);
        startWindowDrag(event.pointerId, (moveEvent) => update(moveEvent.clientX));
    };

    /**
     * カット右端のドラッグで尺を変更する (通常: リップル押し出し、Shift 押下: 隣と尺分けロール)
     *
     * @param event ポインタ押下イベント
     * @param cut 対象カット
     */
    const handleResizeHandleDown = (event: PointerEvent<HTMLDivElement>, cut: VConCutItem) => {
        event.stopPropagation();
        const startX = event.clientX;
        const origDuration = cut.durationSec;
        startWindowDrag(event.pointerId, (moveEvent) => {
            const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
            const snapped = Math.max(0.25, Math.round((origDuration + deltaSec) * 24) / 24);
            onResizeCut(cut.id, snapped, moveEvent.shiftKey);
        });
    };

    /**
     * キーフレームの縦線をドラッグしてカット内オフセット時刻を変更する
     *
     * @param event ポインタ押下イベント
     * @param cut 親カット
     * @param frame 移動対象のキーフレーム
     */
    const handleFrameDragDown = (event: PointerEvent<HTMLButtonElement>, cut: VConCutItem, frame: VConFrameData) => {
        event.stopPropagation();
        onSelectFrame(cut.id, frame.id);
        // 先頭フレーム (offsetSec === 0) はカットを構成する起点のため固定
        if (frame.offsetSec <= 0.001) return;
        const startX = event.clientX;
        const origOffset = frame.offsetSec;
        startWindowDrag(event.pointerId, (moveEvent) => {
            const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
            const nextOffset = Math.min(
                Math.max(0.1, Math.round((origOffset + deltaSec) * 24) / 24),
                Math.max(cut.durationSec - 0.05, 0.1),
            );
            onMoveFrame(cut.id, frame.id, nextOffset);
        });
    };

    /**
     * BGM アイテム本体をドラッグして開始時刻を移動する
     *
     * @param event ポインタ押下イベント
     * @param track 音声アイテム
     */
    const handleAudioMoveDown = (event: PointerEvent<HTMLDivElement>, track: VConAudioTrackItem) => {
        event.stopPropagation();
        const startX = event.clientX;
        const origStart = track.startSec;
        startWindowDrag(event.pointerId, (moveEvent) => {
            const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
            const nextStart = Math.max(0, Math.round((origStart + deltaSec) * 24) / 24);
            onUpdateAudioTrack(track.id, { startSec: nextStart });
        });
    };

    /**
     * REAPER 風の左上・右上フェードハンドルをドラッグしてフェード秒数を調整する
     *
     * @param event ポインタ押下イベント
     * @param track 音声アイテム
     * @param edge 'in' | 'out'
     */
    const handleFadeDragDown = (event: PointerEvent<HTMLDivElement>, track: VConAudioTrackItem, edge: 'in' | 'out') => {
        event.stopPropagation();
        const startX = event.clientX;
        const origFade = edge === 'in' ? track.fadeInSec : track.fadeOutSec;
        const itemLen = Math.max(track.outSec - track.inSec, 0.5);
        startWindowDrag(event.pointerId, (moveEvent) => {
            const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
            const raw = edge === 'in' ? origFade + deltaSec : origFade - deltaSec;
            const clamped = Math.min(Math.max(0, Math.round(raw * 20) / 20), itemLen * 0.8);
            if (edge === 'in') {
                onUpdateAudioTrack(track.id, { fadeInSec: clamped });
            } else {
                onUpdateAudioTrack(track.id, { fadeOutSec: clamped });
            }
        });
    };

    /**
     * 秒数を mm:ss.ff (24fps) 形式へ整形する
     *
     * @param sec 秒数
     * @returns タイムコード文字列
     */
    const formatTimecode = (sec: number): string => {
        const safe = Math.max(0, sec);
        const mins = Math.floor(safe / 60);
        const secs = Math.floor(safe % 60);
        const frames = Math.floor((safe - Math.floor(safe)) * 24);
        return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}+${String(frames).padStart(2, '0')}`;
    };

    // BPM ビートグリッドの縦線位置を生成する
    const beatLines: { sec: number; isBar: boolean }[] = [];
    if (bpm !== null && bpm >= 40 && bpm <= 260) {
        const beatSec = 60 / bpm;
        let idx = 0;
        for (let t = Math.max(0, bpmOffsetSec); t <= totalSec + 2; t += beatSec) {
            beatLines.push({ sec: t, isBar: idx % 4 === 0 });
            idx++;
        }
    }

    const secMarks: number[] = [];
    for (let s = 0; s <= Math.ceil(totalSec + 2); s += 1) {
        secMarks.push(s);
    }

    return (
        <section className={styles['timeline']} aria-label="Vコンテ タイムライン">
            <div className={styles['timeline__toolbar']}>
                <div className={styles['timeline__group']}>
                    <Tooltip content="再生 / 一時停止 (Space)">
                        <button type="button" className={[styles['timeline__btn'], styles['timeline__btn--primary']].join(' ')} onClick={onTogglePlay}>
                            <Icon icon={isPlaying === true ? 'material-symbols:pause' : 'material-symbols:play-arrow'} width={18} />
                            <span>{isPlaying === true ? '停止' : '再生'}</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="先頭へ戻る (Home)">
                        <button type="button" className={styles['timeline__icon-btn']} aria-label="先頭へ" onClick={() => onSeek(0)}>
                            <Icon icon="material-symbols:skip-previous" width={18} />
                        </button>
                    </Tooltip>
                    <span className={styles['timeline__timecode']}>
                        {formatTimecode(currentSec)} / {formatTimecode(cursor)}
                    </span>
                </div>

                <div className={styles['timeline__group']}>
                    <Tooltip content="再生位置でカットの尺を切り詰める">
                        <button type="button" className={styles['timeline__btn']} onClick={onTrimCutToPlayhead}>
                            <Icon icon="material-symbols:content-cut" width={15} />
                            <span>尺切り</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="再生位置でカットを2つに分割する">
                        <button type="button" className={styles['timeline__btn']} onClick={onSplitCutAtPlayhead}>
                            <Icon icon="material-symbols:call-split" width={15} />
                            <span>分割</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="現在位置にキーフレームを追加する">
                        <button type="button" className={styles['timeline__btn']} onClick={onAddFrameAtPlayhead}>
                            <Icon icon="material-symbols:add-diamond-outline" width={15} />
                            <span>キー</span>
                        </button>
                    </Tooltip>
                    {activeFrame !== null && activeCutEntry !== null && activeFrame.offsetSec > 0.001 && (
                        <>
                            <select
                                className={styles['timeline__select']}
                                value={activeFrame.easing}
                                aria-label="キーフレームの速さの変化"
                                onChange={(e) => onChangeFrameEasing(activeCutEntry.cut.id, activeFrame.id, e.target.value as FrameEasing)}
                            >
                                {(Object.entries(EASING_LABELS) as [FrameEasing, string][]).map(([key, label]) => (
                                    <option key={key} value={key}>{label}</option>
                                ))}
                            </select>
                            <Tooltip content="選択中のキーフレームを削除する">
                                <button
                                    type="button"
                                    className={styles['timeline__icon-btn']}
                                    aria-label="キーフレームを削除"
                                    onClick={() => onDeleteFrame(activeCutEntry.cut.id, activeFrame.id)}
                                >
                                    <Icon icon="solar:trash-bin-trash-linear" width={16} />
                                </button>
                            </Tooltip>
                        </>
                    )}
                </div>

                <div className={styles['timeline__group']}>
                    <Tooltip content="新しいカットを末尾に追加">
                        <button type="button" className={styles['timeline__btn']} onClick={() => onAddCut('text')}>
                            <Icon icon="material-symbols:add" width={15} /><span>カット</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="黒のブランクカットを追加">
                        <button type="button" className={styles['timeline__btn']} onClick={() => onAddCut('blank')}>
                            <Icon icon="material-symbols:rectangle-outline" width={14} /><span>黒</span>
                        </button>
                    </Tooltip>
                    <button
                        type="button"
                        className={[styles['timeline__btn'], isAudioPickerOpen.value === true ? styles['timeline__btn--on'] : ''].join(' ')}
                        onClick={() => { isAudioPickerOpen.value = !isAudioPickerOpen.value; isBpmEditorOpen.value = false; }}
                    >
                        <Icon icon="solar:music-note-2-linear" width={15} /><span>BGM</span>
                    </button>
                    <button
                        type="button"
                        className={[styles['timeline__btn'], bpm !== null ? styles['timeline__btn--on'] : ''].join(' ')}
                        onClick={() => { isBpmEditorOpen.value = !isBpmEditorOpen.value; isAudioPickerOpen.value = false; }}
                    >
                        <Icon icon="solar:stopwatch-linear" width={15} />
                        <span>{bpm !== null ? `${bpm}` : 'BPM'}</span>
                    </button>
                    {rangeCutIds.length > 0 && (
                        <Tooltip content={`選択した ${rangeCutIds.length} カット (${rangeDurationSec.toFixed(1)}s) をプリビズ MP4 にして生成セッションへ送る`}>
                            <button
                                type="button"
                                className={[styles['timeline__btn'], styles['timeline__btn--accent']].join(' ')}
                                onClick={onSendRangeToSession}
                            >
                                <Icon icon="solar:clapperboard-play-linear" width={14} />
                                <span>生成へ ({rangeDurationSec.toFixed(1)}s)</span>
                            </button>
                        </Tooltip>
                    )}
                    <div className={styles['timeline__zoom']}>
                        <Icon icon="material-symbols:zoom-in" width={15} />
                        <input
                            type="range"
                            min={24}
                            max={140}
                            step={4}
                            value={pxPerSec.value}
                            aria-label="タイムライン拡大率"
                            onChange={(e) => { pxPerSec.value = Number(e.target.value); }}
                        />
                    </div>
                </div>
            </div>

            {isAudioPickerOpen.value === true && (
                <div className={styles['timeline__popover']}>
                    <strong>04_Media/Music 等から BGM を追加</strong>
                    <div className={styles['timeline__audio-list']}>
                        {availableAudios.length === 0 && (
                            <span className={styles['timeline__hint']}>04_Media/Music に音声ファイルがありません。エクスプローラーで配置するとここに出ます。</span>
                        )}
                        {availableAudios.map((audio) => (
                            <button
                                key={audio.filePath}
                                type="button"
                                className={styles['timeline__btn']}
                                onClick={() => {
                                    onAddAudioTrack(audio);
                                    isAudioPickerOpen.value = false;
                                }}
                            >
                                <Icon icon="solar:music-note-linear" width={15} />
                                <span>{audio.label}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {isBpmEditorOpen.value === true && (
                <div className={styles['timeline__popover']}>
                    <strong>BPM グリッド設定</strong>
                    <div className={styles['timeline__bpm-row']}>
                        <label>
                            <span>BPM</span>
                            <input
                                type="number"
                                min={40}
                                max={260}
                                step={1}
                                value={bpm ?? ''}
                                placeholder="例: 128"
                                onChange={(e) => {
                                    const raw = e.target.value.trim();
                                    onUpdateBpm(raw === '' ? null : Number(raw), bpmOffsetSec);
                                }}
                            />
                        </label>
                        <label>
                            <span>開始オフセット (秒)</span>
                            <input
                                type="number"
                                min={0}
                                max={30}
                                step={0.05}
                                value={bpmOffsetSec}
                                onChange={(e) => onUpdateBpm(bpm, Math.max(0, Number(e.target.value)))}
                            />
                        </label>
                        <button type="button" className={styles['timeline__btn']} onClick={() => onUpdateBpm(null, 0)}>
                            <Icon icon="material-symbols:close" width={15} /><span>グリッド解除</span>
                        </button>
                    </div>
                </div>
            )}

            <div ref={scrollRef} className={[styles['timeline__scroll'], 'scrollbar-thin'].join(' ')}>
                <div className={styles['timeline__canvas']} style={{ width: `${trackWidthPx}px` }}>
                    {/* BPM グリッド縦線 */}
                    {beatLines.map((line, index) => (
                        <div
                            key={`beat-${index}`}
                            className={[styles['timeline__beat'], line.isBar === true ? styles['timeline__beat--bar'] : ''].join(' ')}
                            style={{ left: `${line.sec * pxPerSec.value}px` }}
                        />
                    ))}

                    {/* ルーラー */}
                    <div className={styles['timeline__ruler']} onPointerDown={handleRulerPointerDown}>
                        {secMarks.map((sec) => (
                            <div key={sec} className={styles['timeline__sec-mark']} style={{ left: `${sec * pxPerSec.value}px` }}>
                                <span>{sec}s</span>
                            </div>
                        ))}
                    </div>

                    {/* 上段: BGM・音声トラック (絶対時間配置 + REAPER 風視覚フェード) */}
                    <div className={styles['timeline__audio-lane']}>
                        <div className={styles['timeline__lane-tag']}>BGM / 音声</div>
                        {audioTracks.map((track) => {
                            const lenSec = Math.max(track.outSec - track.inSec, 0.5);
                            const widthPx = Math.max(lenSec * pxPerSec.value, 28);
                            const leftPx = track.startSec * pxPerSec.value;
                            const fadeInPx = Math.min(track.fadeInSec * pxPerSec.value, widthPx * 0.8);
                            const fadeOutPx = Math.min(track.fadeOutSec * pxPerSec.value, widthPx * 0.8);
                            return (
                                <div
                                    key={track.id}
                                    className={[styles['timeline__audio-item'], track.muted === true ? styles['timeline__audio-item--muted'] : ''].join(' ')}
                                    style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                                    onPointerDown={(e) => handleAudioMoveDown(e, track)}
                                >
                                    {/* REAPER 風の斜めフェードイン / フェードアウト可視化 SVG */}
                                    <svg className={styles['timeline__fade-svg']} viewBox={`0 0 ${widthPx} 36`} preserveAspectRatio="none" aria-hidden="true">
                                        {fadeInPx > 1 && (
                                            <polygon points={`0,0 ${fadeInPx},0 0,36`} fill="rgba(10, 14, 20, 0.55)" />
                                        )}
                                        {fadeInPx > 1 && (
                                            <line x1={0} y1={36} x2={fadeInPx} y2={0} stroke="rgba(130, 201, 255, 0.9)" strokeWidth={1.6} />
                                        )}
                                        {fadeOutPx > 1 && (
                                            <polygon points={`${widthPx - fadeOutPx},0 ${widthPx},0 ${widthPx},36`} fill="rgba(10, 14, 20, 0.55)" />
                                        )}
                                        {fadeOutPx > 1 && (
                                            <line x1={widthPx - fadeOutPx} y1={0} x2={widthPx} y2={36} stroke="rgba(130, 201, 255, 0.9)" strokeWidth={1.6} />
                                        )}
                                    </svg>
                                    <div
                                        className={[styles['timeline__fade-handle'], styles['timeline__fade-handle--in']].join(' ')}
                                        style={{ left: `${Math.max(fadeInPx - 5, 0)}px` }}
                                        title={`フェードイン: ${track.fadeInSec.toFixed(2)}s (左右ドラッグで調整)`}
                                        onPointerDown={(e) => handleFadeDragDown(e, track, 'in')}
                                    />
                                    <div
                                        className={[styles['timeline__fade-handle'], styles['timeline__fade-handle--out']].join(' ')}
                                        style={{ right: `${Math.max(fadeOutPx - 5, 0)}px` }}
                                        title={`フェードアウト: ${track.fadeOutSec.toFixed(2)}s (左右ドラッグで調整)`}
                                        onPointerDown={(e) => handleFadeDragDown(e, track, 'out')}
                                    />
                                    <span className={styles['timeline__audio-label']}>{track.label}</span>
                                    <div className={styles['timeline__audio-actions']}>
                                        <button
                                            type="button"
                                            aria-label={track.muted === true ? 'ミュート解除' : 'ミュート'}
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onClick={() => onUpdateAudioTrack(track.id, { muted: !track.muted })}
                                        >
                                            <Icon icon={track.muted === true ? 'material-symbols:volume-off' : 'material-symbols:volume-up'} width={14} />
                                        </button>
                                        <button
                                            type="button"
                                            aria-label="BGM を削除"
                                            onPointerDown={(e) => e.stopPropagation()}
                                            onClick={() => onDeleteAudioTrack(track.id)}
                                        >
                                            <Icon icon="material-symbols:close" width={14} />
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {/* 下段: 隙間なし Flexbox カット列 + キーフレーム */}
                    <div className={styles['timeline__cut-lane']}>
                        <div className={styles['timeline__lane-tag']}>カット列</div>
                        <div className={styles['timeline__cut-flex']}>
                            {cutOffsets.map(({ cut, startSec }, index) => {
                                // ルーラー・プレイヘッドと同じ時間スケールで幅を決める (短いカットの連続で位置ズレを起こさない)
                                const widthPx = Math.max(cut.durationSec * pxPerSec.value, 2);
                                const isSelected = selectedCutId === cut.id;
                                const isInRange = rangeCutIds.includes(cut.id);
                                const badge = MODE_BADGE[cut.mode];
                                return (
                                    <div
                                        key={cut.id}
                                        className={[
                                            styles['timeline__cut'],
                                            styles[`timeline__cut--${cut.mode}`],
                                            isSelected === true ? styles['timeline__cut--selected'] : '',
                                            isInRange === true ? styles['timeline__cut--range'] : '',
                                        ].join(' ')}
                                        style={{ width: `${widthPx}px` }}
                                        onClick={(event: MouseEvent<HTMLDivElement>) => {
                                            onSelectCut(cut.id, event.shiftKey);
                                            onSeek(startSec);
                                        }}
                                    >
                                        <div className={styles['timeline__cut-head']}>
                                            <span className={styles['timeline__cut-num']}>C{String(index + 1).padStart(2, '0')}</span>
                                            <span className={styles['timeline__cut-badge']}>
                                                <Icon icon={badge.icon} width={12} />
                                                <span>{badge.label}</span>
                                            </span>
                                            <span className={styles['timeline__cut-dur']}>{cut.durationSec.toFixed(1)}s</span>
                                        </div>
                                        <p className={styles['timeline__cut-desc']}>
                                            {cut.title || cut.sceneDescription || '未記入のカット'}
                                        </p>

                                        {/* キーフレーム縦線 (先頭は固定、途中・末尾は左右ドラッグ可能) */}
                                        {cut.frames.map((frame) => {
                                            const isFirst = frame.offsetSec <= 0.001;
                                            const isFrameActive = selectedFrameId === frame.id && isSelected === true;
                                            const leftPx = Math.max(0, Math.min(frame.offsetSec * pxPerSec.value, Math.max(widthPx - 6, 0)));
                                            const frameLabel = isFirst === true
                                                ? '開始フレーム (固定)'
                                                : `キーフレーム ${frame.offsetSec.toFixed(2)}s (${EASING_LABELS[frame.easing]})`;
                                            return (
                                                <button
                                                    key={frame.id}
                                                    type="button"
                                                    className={[
                                                        styles['timeline__wedge'],
                                                        isFirst === true ? styles['timeline__wedge--start'] : '',
                                                        isFrameActive === true ? styles['timeline__wedge--active'] : '',
                                                    ].join(' ')}
                                                    style={{ left: `${leftPx}px` }}
                                                    title={frameLabel}
                                                    aria-label={frameLabel}
                                                    onPointerDown={(e) => handleFrameDragDown(e, cut, frame)}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onSelectFrame(cut.id, frame.id);
                                                        onSeek(startSec + frame.offsetSec);
                                                    }}
                                                />
                                            );
                                        })}

                                        {/* 右端の尺調整ハンドル (通常: 押し出し、Shift: ロール) */}
                                        <div
                                            className={styles['timeline__resize']}
                                            title="ドラッグで尺変更 (押し出し) / Shift+ドラッグで隣と尺分け"
                                            onPointerDown={(e) => handleResizeHandleDown(e, cut)}
                                        />
                                    </div>
                                );
                            })}
                        </div>
                    </div>

                    {/* プレイヘッド */}
                    <div
                        className={styles['timeline__playhead']}
                        style={{ left: `${currentSec * pxPerSec.value}px` }}
                    />
                </div>
            </div>
        </section>
    );
}
