import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';

import styles from './VConTimeline.module.scss';

import type { MouseEvent, PointerEvent } from 'react';
import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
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

/** ドラッグ中のみ保持する軽量プレビュー状態 (pointerup 時に1回だけ親へ確定する) */
type DragPreview =
    | { kind: 'resize'; cutId: string; durationSec: number; isRollEdit: boolean }
    | { kind: 'frame'; cutId: string; frameId: string; offsetSec: number }
    | { kind: 'audio-move'; trackId: string; startSec: number }
    | { kind: 'audio-fade'; trackId: string; edge: 'in' | 'out'; valueSec: number }
    | { kind: 'reorder'; cutId: string; targetIndex: number }
    | null;

interface VConTimelineProps {
    cuts: VConCutItem[];
    audioTracks: VConAudioTrackItem[];
    availableAudios: AudioFileOption[];
    bpm: number | null;
    bpmOffsetSec: number;
    currentSec: number;
    isPlaying: boolean;
    isExporting?: boolean;
    heightPx?: number;
    selectedCutId: string | null;
    rangeCutIds: string[];
    selectedFrameId: string | null;
    onSeek: (sec: number) => void;
    onTogglePlay: () => void;
    onSelectCut: (cutId: string, isRangeSelect: boolean) => void;
    onSelectFrame: (cutId: string, frameId: string) => void;
    onResizeCut: (cutId: string, nextDurationSec: number, isRollEdit: boolean) => void;
    onReorderCuts: (cutIds: string[]) => void;
    onDuplicateCut: (cutId: string) => void;
    onDeleteCut: (cutId: string) => void;
    onEnterEditMode?: (cutId: string) => void;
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
 * 2層タイムライン (上段: BGM・音声トラック＋REAPER 風フェード、下段: Flexbox カット列＋キーフレーム)
 *
 * ツールバーにはトランスポート (5秒早送り・巻き戻し含む)・追加メニュー・BPM・生成への主役操作だけを置き、
 * カットやキーフレーム個別の操作は独自右クリックメニューへ集約する。縮尺スライダーは右下フッターへ常時固定する。
 */
export const VConTimeline = memo(function VConTimeline({
    cuts,
    audioTracks,
    availableAudios,
    bpm,
    bpmOffsetSec,
    currentSec,
    isPlaying,
    isExporting = false,
    heightPx = 248,
    selectedCutId,
    rangeCutIds,
    selectedFrameId,
    onSeek,
    onTogglePlay,
    onSelectCut,
    onSelectFrame,
    onResizeCut,
    onReorderCuts,
    onDuplicateCut,
    onDeleteCut,
    onEnterEditMode,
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
    const dragPreview = useSignal<DragPreview>(null);
    const contextMenu = useSignal<{ position: ContextMenuPosition; ariaLabel: string; items: ContextMenuItem[] } | null>(null);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLDivElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const activeDragCleanupRef = useRef<(() => void) | null>(null);
    const suppressNextClickRef = useRef(false);

    // BPM 設定中は 0.5 拍単位へ吸着させ、Alt キーを押している間だけ 24fps 自由移動にする
    const snapSecToBeat = (rawSec: number, isFreeDrag: boolean): number => {
        if (isFreeDrag === false && bpm !== null && bpm > 0) {
            const halfBeatSec = 30 / bpm;
            const snapped = bpmOffsetSec + Math.round((rawSec - bpmOffsetSec) / halfBeatSec) * halfBeatSec;
            return Math.max(0, Math.round(snapped * 240) / 240);
        }
        return Math.max(0, Math.round(rawSec * 24) / 24);
    };

    // BGM 追加・BPM 設定ポップオーバーは Escape キーまたは外側クリックで確実に閉じる
    const isAnyPopoverOpen = isAudioPickerOpen.value === true || isBpmEditorOpen.value === true;
    useEffect(() => {
        if (isAnyPopoverOpen === false) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                isAudioPickerOpen.value = false;
                isBpmEditorOpen.value = false;
            }
        };
        const onPointerDown = (event: globalThis.PointerEvent) => {
            if (popoverRef.current !== null && event.target instanceof Node && popoverRef.current.contains(event.target) === false) {
                isAudioPickerOpen.value = false;
                isBpmEditorOpen.value = false;
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('pointerdown', onPointerDown, true);
        return () => {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener('pointerdown', onPointerDown, true);
        };
    }, [isAnyPopoverOpen, isAudioPickerOpen, isBpmEditorOpen]);

    // ドラッグ中のプレビュー値を合成した表示用カット配列 (Undo や自動保存は pointerup で1回だけ行う)
    const effectiveCuts: VConCutItem[] = (() => {
        const preview = dragPreview.value;
        if (preview === null) return cuts;
        if (preview.kind === 'resize') {
            const idx = cuts.findIndex((c) => c.id === preview.cutId);
            if (idx === -1) return cuts;
            const copy = [...cuts];
            const current = copy[idx];
            const delta = preview.durationSec - current.durationSec;
            if (preview.isRollEdit === true && idx + 1 < copy.length) {
                const nextCut = copy[idx + 1];
                const nextNeighborDur = Math.max(0.25, nextCut.durationSec - delta);
                const actualDelta = nextCut.durationSec - nextNeighborDur;
                copy[idx] = { ...current, durationSec: Math.max(0.25, current.durationSec + actualDelta) };
                copy[idx + 1] = { ...nextCut, durationSec: nextNeighborDur };
            } else {
                copy[idx] = { ...current, durationSec: preview.durationSec };
            }
            return copy;
        }
        if (preview.kind === 'frame') {
            return cuts.map((c) => (
                c.id === preview.cutId
                    ? {
                        ...c,
                        frames: c.frames
                            .map((f) => (f.id === preview.frameId ? { ...f, offsetSec: preview.offsetSec } : f))
                            .sort((a, b) => a.offsetSec - b.offsetSec),
                    }
                    : c
            ));
        }
        return cuts;
    })();

    // ドラッグ中のプレビュー値を合成した表示用 BGM 配列
    const effectiveAudioTracks: VConAudioTrackItem[] = (() => {
        const preview = dragPreview.value;
        if (preview === null) return audioTracks;
        if (preview.kind === 'audio-move') {
            return audioTracks.map((t) => (t.id === preview.trackId ? { ...t, startSec: preview.startSec } : t));
        }
        if (preview.kind === 'audio-fade') {
            return audioTracks.map((t) => (
                t.id === preview.trackId
                    ? (preview.edge === 'in' ? { ...t, fadeInSec: preview.valueSec } : { ...t, fadeOutSec: preview.valueSec })
                    : t
            ));
        }
        return audioTracks;
    })();

    // 各カットの開始秒を計算する (隙間なしの直列累積)
    const cutOffsets: { cut: VConCutItem; startSec: number; endSec: number }[] = [];
    let cursor = 0;
    for (const cut of effectiveCuts) {
        const startSec = cursor;
        cursor += Math.max(cut.durationSec, 0.2);
        cutOffsets.push({ cut, startSec, endSec: cursor });
    }
    const maxAudioEnd = effectiveAudioTracks.reduce((acc, item) => Math.max(acc, item.startSec + Math.max(item.outSec - item.inSec, 0.5)), 0);
    const totalSec = Math.max(cursor, maxAudioEnd, 15);
    const trackWidthPx = Math.max(Math.ceil((totalSec + 4) * pxPerSec.value), 960);

    // 選択範囲の合計秒数
    const rangeCuts = cutOffsets.filter((entry) => rangeCutIds.includes(entry.cut.id));
    const rangeDurationSec = rangeCuts.reduce((acc, entry) => acc + entry.cut.durationSec, 0);
    const activeCutEntry = cutOffsets.find((entry) => entry.cut.id === selectedCutId) ?? null;
    const activeCutIndex = activeCutEntry !== null ? cutOffsets.indexOf(activeCutEntry) : -1;

    // アンマウント時に未終了のドラッグリスナーが残らないよう確実に解除する
    useEffect(() => () => {
        activeDragCleanupRef.current?.();
        activeDragCleanupRef.current = null;
    }, []);

    /**
     * ウィンドウレベルのポインタドラッグを開始し、pointerup・pointercancel・unmount で確実に後始末する
     *
     * @param pointerId 開始ポインタ ID
     * @param onMove ドラッグ中の移動ハンドラ
     * @param onEnd ドラッグ終了時の確定ハンドラ
     */
    const startWindowDrag = (
        pointerId: number,
        onMove: (moveEvent: globalThis.PointerEvent) => void,
        onEnd?: () => void,
    ) => {
        activeDragCleanupRef.current?.();
        const handleMove = (moveEvent: globalThis.PointerEvent) => {
            if (moveEvent.pointerId !== pointerId) return;
            onMove(moveEvent);
        };
        const cleanup = (shouldCommit: boolean) => {
            window.removeEventListener('pointermove', handleMove);
            window.removeEventListener('pointerup', handleUp);
            window.removeEventListener('pointercancel', handleCancel);
            if (activeDragCleanupRef.current === forceCleanup) {
                activeDragCleanupRef.current = null;
            }
            if (shouldCommit === true) {
                onEnd?.();
            }
        };
        const forceCleanup = () => cleanup(false);
        const handleUp = (endEvent: globalThis.PointerEvent) => {
            if (endEvent.pointerId !== pointerId) return;
            cleanup(true);
        };
        const handleCancel = (endEvent: globalThis.PointerEvent) => {
            if (endEvent.pointerId !== pointerId) return;
            dragPreview.value = null;
            cleanup(false);
        };
        activeDragCleanupRef.current = forceCleanup;
        window.addEventListener('pointermove', handleMove);
        window.addEventListener('pointerup', handleUp);
        window.addEventListener('pointercancel', handleCancel);
    };

    /**
     * ルーラーまたはプレイヘッド頭のドラッグで再生位置を移動する
     *
     * @param event ポインタ押下イベント
     */
    const handleScrubPointerDown = (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const canvas = canvasRef.current;
        if (canvas === null) return;
        const rect = canvas.getBoundingClientRect();
        const update = (clientX: number) => {
            const nextSec = Math.max(0, (clientX - rect.left) / pxPerSec.value);
            onSeek(Math.round(nextSec * 24) / 24);
        };
        update(event.clientX);
        startWindowDrag(event.pointerId, (moveEvent) => update(moveEvent.clientX));
    };

    /**
     * カット右端のドラッグで尺を変更する (ドラッグ中はローカルプレビュー、pointerup で1回確定)
     *
     * @param event ポインタ押下イベント
     * @param cut 対象カット
     * @param startSec このカットの開始秒数 (BPM 拍スナップの基準に使う)
     */
    const handleResizeHandleDown = (event: PointerEvent<HTMLDivElement>, cut: VConCutItem, startSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const startX = event.clientX;
        const origDuration = cut.durationSec;
        let latest = origDuration;
        let latestRoll = false;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
                const rawEndSec = startSec + origDuration + deltaSec;
                const snappedEndSec = snapSecToBeat(rawEndSec, moveEvent.altKey);
                latest = Math.max(0.25, Math.round((snappedEndSec - startSec) * 240) / 240);
                latestRoll = moveEvent.shiftKey;
                dragPreview.value = { kind: 'resize', cutId: cut.id, durationSec: latest, isRollEdit: latestRoll };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latest - origDuration) > 0.001) {
                    onResizeCut(cut.id, latest, latestRoll);
                }
            },
        );
    };

    /**
     * カット本体の横ドラッグで順番を並び替える (8px 以上動かすと並び替え開始)
     *
     * @param event ポインタ押下イベント
     * @param cut 対象カット
     * @param origIndex 現在の順番
     */
    const handleCutDragDown = (event: PointerEvent<HTMLDivElement>, cut: VConCutItem, origIndex: number) => {
        if (event.button !== 0 || event.shiftKey === true || cuts.length <= 1) return;
        const startX = event.clientX;
        const canvas = canvasRef.current;
        if (canvas === null) return;
        const rect = canvas.getBoundingClientRect();
        let isDraggingOrder = false;
        let targetIdx = origIndex;

        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                if (isDraggingOrder === false) {
                    if (Math.abs(moveEvent.clientX - startX) < 8) return;
                    isDraggingOrder = true;
                    suppressNextClickRef.current = true;
                }
                const relX = moveEvent.clientX - rect.left;
                // ポインタ位置がどのカットの中央より前かで挿入先インデックスを決める
                let nextIdx = cutOffsets.length;
                for (let i = 0; i < cutOffsets.length; i++) {
                    const midX = ((cutOffsets[i].startSec + cutOffsets[i].endSec) / 2) * pxPerSec.value;
                    if (relX < midX) {
                        nextIdx = i;
                        break;
                    }
                }
                targetIdx = nextIdx;
                dragPreview.value = { kind: 'reorder', cutId: cut.id, targetIndex: nextIdx };
            },
            () => {
                dragPreview.value = null;
                if (isDraggingOrder === false) return;
                window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
                // 元の位置と同じ（直前または直後）なら並べ替えない
                if (targetIdx === origIndex || targetIdx === origIndex + 1) return;
                const ids = cuts.map((c) => c.id);
                ids.splice(origIndex, 1);
                const insertAt = targetIdx > origIndex ? targetIdx - 1 : targetIdx;
                ids.splice(insertAt, 0, cut.id);
                onReorderCuts(ids);
            },
        );
    };

    /**
     * キーフレームの縦線をドラッグしてカット内オフセット時刻を変更する (pointerup で確定)
     *
     * @param event ポインタ押下イベント
     * @param cut 親カット
     * @param frame 移動対象のキーフレーム
     * @param startSec 親カットの開始秒数 (BPM 拍スナップの基準に使う)
     */
    const handleFrameDragDown = (event: PointerEvent<HTMLButtonElement>, cut: VConCutItem, frame: VConFrameData, startSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelectFrame(cut.id, frame.id);
        // 先頭フレーム (offsetSec === 0) はカットを構成する起点のため固定
        if (frame.offsetSec <= 0.001) return;
        const startX = event.clientX;
        const origOffset = frame.offsetSec;
        let latest = origOffset;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
                const snappedAbsSec = snapSecToBeat(startSec + origOffset + deltaSec, moveEvent.altKey);
                latest = Math.min(
                    Math.max(0.1, Math.round((snappedAbsSec - startSec) * 240) / 240),
                    Math.max(cut.durationSec - 0.05, 0.1),
                );
                dragPreview.value = { kind: 'frame', cutId: cut.id, frameId: frame.id, offsetSec: latest };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latest - origOffset) > 0.001) {
                    onMoveFrame(cut.id, frame.id, latest);
                }
            },
        );
    };

    /**
     * BGM アイテム本体をドラッグして開始時刻を移動する (pointerup で確定)
     *
     * @param event ポインタ押下イベント
     * @param track 音声アイテム
     */
    const handleAudioMoveDown = (event: PointerEvent<HTMLDivElement>, track: VConAudioTrackItem) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const startX = event.clientX;
        const origStart = track.startSec;
        let latest = origStart;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
                latest = snapSecToBeat(origStart + deltaSec, moveEvent.altKey);
                dragPreview.value = { kind: 'audio-move', trackId: track.id, startSec: latest };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latest - origStart) > 0.001) {
                    onUpdateAudioTrack(track.id, { startSec: latest });
                }
            },
        );
    };

    /**
     * REAPER 風の左上・右上フェードハンドルをドラッグしてフェード秒数を調整する (pointerup で確定)
     *
     * @param event ポインタ押下イベント
     * @param track 音声アイテム
     * @param edge 'in' | 'out'
     */
    const handleFadeDragDown = (event: PointerEvent<HTMLDivElement>, track: VConAudioTrackItem, edge: 'in' | 'out') => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const startX = event.clientX;
        const origFade = edge === 'in' ? track.fadeInSec : track.fadeOutSec;
        const itemLen = Math.max(track.outSec - track.inSec, 0.5);
        let latest = origFade;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.value;
                const raw = edge === 'in' ? origFade + deltaSec : origFade - deltaSec;
                latest = Math.min(Math.max(0, Math.round(raw * 20) / 20), itemLen * 0.8);
                dragPreview.value = { kind: 'audio-fade', trackId: track.id, edge, valueSec: latest };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latest - origFade) > 0.001) {
                    onUpdateAudioTrack(track.id, edge === 'in' ? { fadeInSec: latest } : { fadeOutSec: latest });
                }
            },
        );
    };

    /**
     * タイムライン全体を現在の表示幅へぴったり収める拡大率へ調整する
     */
    const fitTimelineToWidth = () => {
        const scroller = scrollRef.current;
        if (scroller === null) return;
        const fitted = Math.floor((scroller.clientWidth - 32) / Math.max(cursor, 5));
        pxPerSec.value = Math.min(140, Math.max(24, fitted));
    };

    /**
     * 秒数を mm:ss+ff (24fps) 形式へ整形する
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

    // 並び替えドラッグ中の挿入インジケーター横座標 (px)
    const dropIndicatorPx = (() => {
        const preview = dragPreview.value;
        if (preview?.kind !== 'reorder') return null;
        if (preview.targetIndex <= 0) return 0;
        if (preview.targetIndex >= cutOffsets.length) return cursor * pxPerSec.value;
        return cutOffsets[preview.targetIndex].startSec * pxPerSec.value;
    })();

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

    /**
     * タイムライン余白の右クリックメニューを開く
     *
     * @param event 右クリックイベント
     */
    const openLaneContextMenu = (event: MouseEvent<HTMLElement>) => {
        event.preventDefault();
        contextMenu.value = {
            position: { x: event.clientX, y: event.clientY },
            ariaLabel: 'タイムラインへの追加',
            items: [
                { key: 'add-text', label: '字コンテカットを追加', icon: 'material-symbols:notes', onAction: () => onAddCut('text') },
                { key: 'add-3d', label: '3D プリビズカットを追加', icon: 'material-symbols:view-in-ar', onAction: () => onAddCut('3d') },
                { key: 'add-2d', label: '2D コンテカットを追加', icon: 'solar:gallery-linear', onAction: () => onAddCut('2d') },
                { key: 'add-blank', label: '黒カットを追加', icon: 'material-symbols:rectangle-outline', onAction: () => onAddCut('blank') },
                {
                    key: 'add-bgm',
                    label: 'BGM・音声を追加',
                    icon: 'solar:music-note-2-linear',
                    onAction: () => {
                        isAudioPickerOpen.value = true;
                        isBpmEditorOpen.value = false;
                    },
                },
            ],
        };
    };

    return (
        <section className={styles['timeline']} style={{ height: heightPx }} aria-label="Vコンテ タイムライン">
            <div className={styles['timeline__toolbar']}>
                {/* 左: トランスポート (先頭へ・5秒/1秒巻き戻し・再生/停止・1秒/5秒早送り + 等幅タイムコード) */}
                <div className={styles['timeline__group']}>
                    <Tooltip content="先頭へ戻る (Home)">
                        <button type="button" className={styles['timeline__icon-btn']} aria-label="先頭へ" onClick={() => onSeek(0)}>
                            <Icon icon="material-symbols:skip-previous" width={17} />
                        </button>
                    </Tooltip>
                    <Tooltip content="5秒巻き戻し (J)">
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            aria-label="5秒巻き戻し"
                            onClick={() => onSeek(Math.max(0, Math.round((currentSec - 5) * 24) / 24))}
                        >
                            <Icon icon="solar:rewind-5-seconds-back-linear" width={16} />
                        </button>
                    </Tooltip>
                    <Tooltip content="1秒巻き戻し">
                        <button
                            type="button"
                            className={[styles['timeline__icon-btn'], styles['timeline__icon-btn--step']].join(' ')}
                            aria-label="1秒巻き戻し"
                            onClick={() => onSeek(Math.max(0, Math.round((currentSec - 1) * 24) / 24))}
                        >
                            <Icon icon="solar:rewind-back-linear" width={13} />
                            <span>1s</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="再生 / 一時停止 (Space)">
                        <button type="button" className={[styles['timeline__btn'], styles['timeline__btn--primary']].join(' ')} onClick={onTogglePlay}>
                            <Icon icon={isPlaying === true ? 'material-symbols:pause' : 'material-symbols:play-arrow'} width={18} />
                            <span>{isPlaying === true ? '停止' : '再生'}</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="1秒早送り">
                        <button
                            type="button"
                            className={[styles['timeline__icon-btn'], styles['timeline__icon-btn--step']].join(' ')}
                            aria-label="1秒早送り"
                            onClick={() => onSeek(Math.min(cursor, Math.round((currentSec + 1) * 24) / 24))}
                        >
                            <Icon icon="solar:rewind-forward-linear" width={13} />
                            <span>1s</span>
                        </button>
                    </Tooltip>
                    <Tooltip content="5秒早送り (L)">
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            aria-label="5秒早送り"
                            onClick={() => onSeek(Math.min(cursor, Math.round((currentSec + 5) * 24) / 24))}
                        >
                            <Icon icon="solar:rewind-5-seconds-forward-linear" width={16} />
                        </button>
                    </Tooltip>
                    <span className={[styles['timeline__timecode'], 'tabular-nums'].join(' ')}>
                        {formatTimecode(currentSec)} / {formatTimecode(cursor)}
                    </span>
                </div>

                {/* 右: 追加メニュー・BPM・選択カットを生成へ */}
                <div className={styles['timeline__group']}>
                    <Dropdown placement="top-end">
                        <DropdownTrigger>
                            <button type="button" className={styles['timeline__btn']}>
                                <Icon icon="material-symbols:add" width={15} />
                                <span>追加</span>
                                <Icon icon="solar:alt-arrow-down-linear" width={12} />
                            </button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="タイムラインへ追加"
                            onAction={(key) => {
                                if (key === 'keyframe') {
                                    onAddFrameAtPlayhead();
                                } else if (key === 'bgm') {
                                    isAudioPickerOpen.value = true;
                                    isBpmEditorOpen.value = false;
                                } else {
                                    onAddCut(key as VConCutItem['mode']);
                                }
                            }}
                        >
                            <DropdownItem key="text" startContent={<Icon icon="material-symbols:notes" width={16} />}>字コンテカット</DropdownItem>
                            <DropdownItem key="3d" startContent={<Icon icon="material-symbols:view-in-ar" width={16} />}>3D プリビズカット</DropdownItem>
                            <DropdownItem key="2d" startContent={<Icon icon="solar:gallery-linear" width={16} />}>2D コンテカット</DropdownItem>
                            <DropdownItem key="blank" startContent={<Icon icon="material-symbols:rectangle-outline" width={16} />}>黒カット</DropdownItem>
                            <DropdownItem key="keyframe" startContent={<Icon icon="material-symbols:add-diamond-outline" width={16} />}>現在位置にキーフレーム</DropdownItem>
                            <DropdownItem key="bgm" startContent={<Icon icon="solar:music-note-2-linear" width={16} />}>BGM・音声トラック</DropdownItem>
                        </DropdownMenu>
                    </Dropdown>

                    <Tooltip content="BPM ビートグリッド設定">
                        <button
                            type="button"
                            className={[styles['timeline__btn'], bpm !== null ? styles['timeline__btn--on'] : ''].join(' ')}
                            onClick={() => { isBpmEditorOpen.value = !isBpmEditorOpen.value; isAudioPickerOpen.value = false; }}
                        >
                            <Icon icon="solar:stopwatch-linear" width={15} />
                            <span>{bpm !== null ? `BPM ${bpm}` : 'BPM'}</span>
                        </button>
                    </Tooltip>

                    {rangeCutIds.length > 0 && (() => {
                        const isRangeDurationValid = rangeDurationSec >= 2 && rangeDurationSec <= 15;
                        const tooltipText = isRangeDurationValid === true
                            ? `選択した ${rangeCutIds.length} カット (${rangeDurationSec.toFixed(1)}s) をプリビズ MP4 にして生成セッションへ送る`
                            : `生成へ送るには合計 2〜15 秒の範囲を選んでください (現在 ${rangeDurationSec.toFixed(1)}s)`;
                        return (
                            <Tooltip content={tooltipText}>
                                <span>
                                    <Button
                                        size="sm"
                                        variant="flat"
                                        color="warning"
                                        isLoading={isExporting}
                                        isDisabled={isRangeDurationValid === false}
                                        className={styles['timeline__send-btn']}
                                        startContent={isExporting === false ? <Icon icon="solar:clapperboard-play-linear" width={15} /> : undefined}
                                        onPress={onSendRangeToSession}
                                    >
                                        {`生成へ (${rangeDurationSec.toFixed(1)}s)`}
                                    </Button>
                                </span>
                            </Tooltip>
                        );
                    })()}
                </div>
            </div>

            {isAudioPickerOpen.value === true && (
                <div ref={popoverRef} className={styles['timeline__popover']}>
                    <div className={styles['timeline__popover-head']}>
                        <strong>04_Media/Music 等から BGM を追加</strong>
                        <button type="button" className={styles['timeline__icon-btn']} aria-label="閉じる" onClick={() => { isAudioPickerOpen.value = false; }}>
                            <Icon icon="material-symbols:close" width={15} />
                        </button>
                    </div>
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
                <div ref={popoverRef} className={styles['timeline__popover']}>
                    <div className={styles['timeline__popover-head']}>
                        <strong>BPM グリッド設定 (有効時は 0.5 拍へスナップ / Alt で自由移動)</strong>
                        <button type="button" className={styles['timeline__icon-btn']} aria-label="閉じる" onClick={() => { isBpmEditorOpen.value = false; }}>
                            <Icon icon="material-symbols:close" width={15} />
                        </button>
                    </div>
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
                            <Icon icon="material-symbols:close" width={15} /><span>解除</span>
                        </button>
                    </div>
                </div>
            )}

            <div
                ref={scrollRef}
                className={[styles['timeline__scroll'], 'scrollbar-thin'].join(' ')}
                onContextMenu={openLaneContextMenu}
            >
                <div ref={canvasRef} className={styles['timeline__canvas']} style={{ width: `${trackWidthPx}px` }}>
                    {/* BPM グリッド縦線 */}
                    {beatLines.map((line, index) => (
                        <div
                            key={`beat-${index}`}
                            className={[styles['timeline__beat'], line.isBar === true ? styles['timeline__beat--bar'] : ''].join(' ')}
                            style={{ left: `${line.sec * pxPerSec.value}px` }}
                        />
                    ))}

                    {/* ルーラー (ドラッグで再生位置をスクラブ) */}
                    <div className={styles['timeline__ruler']} onPointerDown={handleScrubPointerDown}>
                        {secMarks.map((sec) => (
                            <div key={sec} className={styles['timeline__sec-mark']} style={{ left: `${sec * pxPerSec.value}px` }}>
                                <span>{sec}s</span>
                            </div>
                        ))}
                    </div>

                    {/* 上段: BGM・音声トラック (絶対時間配置 + REAPER 風視覚フェード) */}
                    <div className={styles['timeline__audio-lane']}>
                        <div className={styles['timeline__lane-tag']}>BGM / 音声</div>
                        {effectiveAudioTracks.length === 0 && (
                            <button
                                type="button"
                                className={styles['timeline__audio-empty']}
                                onClick={() => {
                                    isAudioPickerOpen.value = true;
                                    isBpmEditorOpen.value = false;
                                }}
                            >
                                <Icon icon="solar:music-note-2-linear" width={14} />
                                <span>クリックして BGM・音声を追加</span>
                            </button>
                        )}
                        {effectiveAudioTracks.map((track) => {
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
                                    onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        contextMenu.value = {
                                            position: { x: e.clientX, y: e.clientY },
                                            ariaLabel: `${track.label} の操作`,
                                            items: [
                                                {
                                                    key: 'mute',
                                                    label: track.muted === true ? 'ミュートを解除' : 'ミュートにする',
                                                    icon: track.muted === true ? 'material-symbols:volume-up' : 'material-symbols:volume-off',
                                                    onAction: () => onUpdateAudioTrack(track.id, { muted: !track.muted }),
                                                },
                                                {
                                                    key: 'delete',
                                                    label: 'BGM トラックを削除',
                                                    icon: 'solar:trash-bin-trash-linear',
                                                    isDanger: true,
                                                    onAction: () => onDeleteAudioTrack(track.id),
                                                },
                                            ],
                                        };
                                    }}
                                >
                                    <svg className={styles['timeline__fade-svg']} viewBox={`0 0 ${widthPx} 36`} preserveAspectRatio="none" aria-hidden="true">
                                        {fadeInPx > 1 && <polygon points={`0,0 ${fadeInPx},0 0,36`} fill="rgb(var(--background-deep) / 0.55)" />}
                                        {fadeInPx > 1 && <line x1={0} y1={36} x2={fadeInPx} y2={0} stroke="rgb(var(--color-primary-light) / 0.9)" strokeWidth={1.6} />}
                                        {fadeOutPx > 1 && <polygon points={`${widthPx - fadeOutPx},0 ${widthPx},0 ${widthPx},36`} fill="rgb(var(--background-deep) / 0.55)" />}
                                        {fadeOutPx > 1 && <line x1={widthPx - fadeOutPx} y1={0} x2={widthPx} y2={36} stroke="rgb(var(--color-primary-light) / 0.9)" strokeWidth={1.6} />}
                                    </svg>
                                    <Tooltip content={`フェードイン: ${track.fadeInSec.toFixed(2)}s (左右ドラッグで調整)`}>
                                        <div
                                            className={[styles['timeline__fade-handle'], styles['timeline__fade-handle--in']].join(' ')}
                                            style={{ left: `${Math.max(fadeInPx - 5, 0)}px` }}
                                            onPointerDown={(e) => handleFadeDragDown(e, track, 'in')}
                                        />
                                    </Tooltip>
                                    <Tooltip content={`フェードアウト: ${track.fadeOutSec.toFixed(2)}s (左右ドラッグで調整)`}>
                                        <div
                                            className={[styles['timeline__fade-handle'], styles['timeline__fade-handle--out']].join(' ')}
                                            style={{ right: `${Math.max(fadeOutPx - 5, 0)}px` }}
                                            onPointerDown={(e) => handleFadeDragDown(e, track, 'out')}
                                        />
                                    </Tooltip>
                                    <span className={styles['timeline__audio-label']}>{track.label}</span>
                                </div>
                            );
                        })}
                    </div>

                    {/* 下段: 隙間なし Flexbox カット列 + キーフレーム (横ドラッグで順番並び替え・右クリックで全編集操作) */}
                    <div className={styles['timeline__cut-lane']}>
                        <div className={styles['timeline__lane-tag']}>カット列</div>
                        <div className={styles['timeline__cut-flex']}>
                            {cutOffsets.map(({ cut, startSec }, index) => {
                                const widthPx = Math.max(cut.durationSec * pxPerSec.value, 2);
                                const isSelected = selectedCutId === cut.id;
                                const isInRange = rangeCutIds.includes(cut.id);
                                const isDraggingThis = dragPreview.value?.kind === 'reorder' && dragPreview.value.cutId === cut.id;
                                const badge = MODE_BADGE[cut.mode];
                                return (
                                    <div
                                        key={cut.id}
                                        className={[
                                            styles['timeline__cut'],
                                            styles[`timeline__cut--${cut.mode}`],
                                            isSelected === true ? styles['timeline__cut--selected'] : '',
                                            isInRange === true ? styles['timeline__cut--range'] : '',
                                            isDraggingThis === true ? styles['timeline__cut--dragging'] : '',
                                        ].join(' ')}
                                        style={{ width: `${widthPx}px` }}
                                        onPointerDown={(e) => handleCutDragDown(e, cut, index)}
                                        onClick={(event: MouseEvent<HTMLDivElement>) => {
                                            if (suppressNextClickRef.current === true) return;
                                            onSelectCut(cut.id, event.shiftKey);
                                            onSeek(startSec);
                                        }}
                                        onDoubleClick={(e) => {
                                            e.stopPropagation();
                                            if ((cut.mode === '3d' || cut.mode === '2d') && onEnterEditMode !== undefined) {
                                                onEnterEditMode(cut.id);
                                            }
                                        }}
                                        onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            onSelectCut(cut.id, false);
                                            // 再生位置依存の操作は、現在の再生ヘッドがこのカット上にあるときだけ有効にして別カット誤爆を防ぐ
                                            const isPlayheadInsideCut = currentSec >= startSec - 0.001
                                                && currentSec <= startSec + cut.durationSec + 0.001;
                                            contextMenu.value = {
                                                position: { x: e.clientX, y: e.clientY },
                                                ariaLabel: `C${String(index + 1).padStart(2, '0')} ${cut.title || 'カット'} の操作`,
                                                items: [
                                                    ...((cut.mode === '3d' || cut.mode === '2d') && onEnterEditMode !== undefined ? [{
                                                        key: 'edit-stage',
                                                        label: cut.mode === '3d' ? '3D 編集モードを開く' : '2D 配置を編集',
                                                        icon: cut.mode === '3d' ? 'material-symbols:view-in-ar' : 'solar:gallery-edit-linear',
                                                        onAction: () => onEnterEditMode(cut.id),
                                                    }] : []),
                                                    {
                                                        key: 'split',
                                                        label: '再生位置でカットを分割',
                                                        icon: 'material-symbols:call-split',
                                                        isDisabled: isPlayheadInsideCut === false,
                                                        onAction: onSplitCutAtPlayhead,
                                                    },
                                                    {
                                                        key: 'trim',
                                                        label: '再生位置まで尺を切り詰める',
                                                        icon: 'material-symbols:content-cut',
                                                        isDisabled: isPlayheadInsideCut === false,
                                                        onAction: onTrimCutToPlayhead,
                                                    },
                                                    {
                                                        key: 'add-frame',
                                                        label: '現在位置にキーフレームを追加',
                                                        icon: 'material-symbols:add-diamond-outline',
                                                        isDisabled: isPlayheadInsideCut === false,
                                                        onAction: onAddFrameAtPlayhead,
                                                    },
                                                    {
                                                        key: 'duplicate',
                                                        label: 'カットを複製',
                                                        icon: 'material-symbols:content-copy-outline',
                                                        onAction: () => onDuplicateCut(cut.id),
                                                    },
                                                    {
                                                        key: 'delete',
                                                        label: 'カットを削除',
                                                        icon: 'solar:trash-bin-trash-linear',
                                                        isDanger: true,
                                                        isDisabled: cuts.length <= 1,
                                                        onAction: () => onDeleteCut(cut.id),
                                                    },
                                                ],
                                            };
                                        }}
                                    >
                                        <div className={styles['timeline__cut-head']}>
                                            <span className={styles['timeline__cut-num']}>C{String(index + 1).padStart(2, '0')}</span>
                                            <span className={styles['timeline__cut-badge']}>
                                                <Icon icon={badge.icon} width={12} />
                                                <span>{badge.label}</span>
                                            </span>
                                            <span className={styles['timeline__cut-dur']}>
                                                {bpm !== null && bpm > 0
                                                    ? `${cut.durationSec.toFixed(1)}s · ${((cut.durationSec * bpm) / 60).toFixed(1)}拍`
                                                    : `${cut.durationSec.toFixed(1)}s`}
                                            </span>
                                        </div>
                                        <p className={styles['timeline__cut-desc']}>
                                            {cut.title || cut.sceneDescription || '未記入のカット'}
                                        </p>

                                        {/* キーフレーム縦線 (先頭は固定、途中・末尾は左右ドラッグ可能、右クリックで補間・削除) */}
                                        {cut.frames.map((frame) => {
                                            const isFirst = frame.offsetSec <= 0.001;
                                            const isFrameActive = selectedFrameId === frame.id && isSelected === true;
                                            const leftPx = Math.max(0, Math.min(frame.offsetSec * pxPerSec.value, Math.max(widthPx - 6, 0)));
                                            const frameLabel = isFirst === true
                                                ? '開始フレーム (固定)'
                                                : `キーフレーム ${frame.offsetSec.toFixed(2)}s (${EASING_LABELS[frame.easing]})`;
                                            return (
                                                <Tooltip key={frame.id} content={frameLabel}>
                                                    <button
                                                        type="button"
                                                        className={[
                                                            styles['timeline__wedge'],
                                                            isFirst === true ? styles['timeline__wedge--start'] : '',
                                                            isFrameActive === true ? styles['timeline__wedge--active'] : '',
                                                        ].join(' ')}
                                                        style={{ left: `${leftPx}px` }}
                                                        aria-label={frameLabel}
                                                        onPointerDown={(e) => handleFrameDragDown(e, cut, frame, startSec)}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            onSelectFrame(cut.id, frame.id);
                                                            onSeek(startSec + frame.offsetSec);
                                                        }}
                                                        onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            onSelectFrame(cut.id, frame.id);
                                                            if (isFirst === true) return;
                                                            contextMenu.value = {
                                                                position: { x: e.clientX, y: e.clientY },
                                                                ariaLabel: `${frameLabel} の操作`,
                                                                items: [
                                                                    ...(Object.entries(EASING_LABELS) as [FrameEasing, string][]).map(([key, label]) => ({
                                                                        key: `easing:${key}`,
                                                                        label: `補間: ${label}${frame.easing === key ? ' ✓' : ''}`,
                                                                        icon: 'material-symbols:timeline',
                                                                        onAction: () => onChangeFrameEasing(cut.id, frame.id, key),
                                                                    })),
                                                                    {
                                                                        key: 'delete-frame',
                                                                        label: 'このキーフレームを削除',
                                                                        icon: 'solar:trash-bin-trash-linear',
                                                                        isDanger: true,
                                                                        onAction: () => onDeleteFrame(cut.id, frame.id),
                                                                    },
                                                                ],
                                                            };
                                                        }}
                                                    />
                                                </Tooltip>
                                            );
                                        })}

                                        {/* 右端の尺調整ハンドル (伸縮操作のためここだけ ew-resize カーソル) */}
                                        <Tooltip content={bpm !== null && bpm > 0 ? 'ドラッグで拍スナップ尺変更 (Altで自由 / Shiftで隣と尺分け)' : 'ドラッグで尺変更 (押し出し) / Shift+ドラッグで隣と尺分け'}>
                                            <div
                                                className={styles['timeline__resize']}
                                                onPointerDown={(e) => handleResizeHandleDown(e, cut, startSec)}
                                            />
                                        </Tooltip>
                                    </div>
                                );
                            })}
                        </div>
                        {/* カット並び替えドラッグ中の挿入位置ガイド縦線 */}
                        {dropIndicatorPx !== null && (
                            <div className={styles['timeline__drop-line']} style={{ left: `${dropIndicatorPx}px` }} />
                        )}
                    </div>

                    {/* プレイヘッド (頭のつまみは grab カーソルで直接掴んでスクラブ可能) */}
                    <div
                        className={styles['timeline__playhead']}
                        style={{ left: `${currentSec * pxPerSec.value}px` }}
                    >
                        <Tooltip content="ドラッグで再生位置を移動">
                            <div
                                className={styles['timeline__playhead-head']}
                                onPointerDown={handleScrubPointerDown}
                            />
                        </Tooltip>
                    </div>
                </div>
            </div>

            {/* フッターバー: 選択カットの要約と、右下に常時固定の縮尺スライダー */}
            <footer className={styles['timeline__footer']}>
                <span className={styles['timeline__footer-info']}>
                    {activeCutEntry !== null
                        ? `C${String(activeCutIndex + 1).padStart(2, '0')} ${activeCutEntry.cut.title || '無題カット'} · ${activeCutEntry.cut.durationSec.toFixed(1)}s — ドラッグで順番入替・右クリックで分割や削除`
                        : '右クリックでカットや BGM を追加できます'}
                </span>
                <div className={styles['timeline__zoom']}>
                    <Tooltip content="タイムラインを縮小">
                        <button
                            type="button"
                            className={styles['timeline__zoom-btn']}
                            aria-label="タイムラインを縮小"
                            onClick={() => { pxPerSec.value = Math.max(24, pxPerSec.value - 12); }}
                        >
                            <Icon icon="material-symbols:zoom-out" width={15} />
                        </button>
                    </Tooltip>
                    <input
                        type="range"
                        min={24}
                        max={140}
                        step={4}
                        value={pxPerSec.value}
                        aria-label="タイムライン拡大率"
                        onChange={(e) => { pxPerSec.value = Number(e.target.value); }}
                    />
                    <Tooltip content="タイムラインを拡大">
                        <button
                            type="button"
                            className={styles['timeline__zoom-btn']}
                            aria-label="タイムラインを拡大"
                            onClick={() => { pxPerSec.value = Math.min(140, pxPerSec.value + 12); }}
                        >
                            <Icon icon="material-symbols:zoom-in" width={15} />
                        </button>
                    </Tooltip>
                    <Tooltip content="全体を画面幅へ合わせる">
                        <button
                            type="button"
                            className={styles['timeline__zoom-btn']}
                            aria-label="全体を画面幅へ合わせる"
                            onClick={fitTimelineToWidth}
                        >
                            <Icon icon="material-symbols:fit-screen-outline" width={15} />
                        </button>
                    </Tooltip>
                </div>
            </footer>

            <ContextMenu
                position={contextMenu.value?.position ?? null}
                ariaLabel={contextMenu.value?.ariaLabel ?? 'タイムラインの操作'}
                items={contextMenu.value?.items ?? []}
                onClose={() => { contextMenu.value = null; }}
            />
        </section>
    );
});
