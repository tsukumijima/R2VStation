import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';
import {
    MIN_VIDEO_ITEM_DURATION_SEC,
    accommodateCutsForVideoItems,
    trimVideoItemLeft,
    trimVideoItemRight,
} from '~/utils/vconVideoItems';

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

/** タイムライン上の完成動画アイテム (必ずいずれかのカットへ属し、切り出し範囲と配置位置を持つ) */
export interface VConVideoItem {
    id: string;
    cutId: string;
    offsetInCutSec: number;
    filePath: string;
    inSec: number;
    outSec: number;
    sourceDurationSec?: number;
    muted: boolean;
    volume: number;
    label?: string;
    takeRef?: { sessionId: string; takeId: string };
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

/** タイムライン縮尺の下限・上限 (px/sec)。1200 px/sec で 24fps 時に 1 フレーム 50px 相当まで拡大できる */
const MIN_PX_PER_SEC = 16;
const MAX_PX_PER_SEC = 1200;
const ZOOM_RATIO = MAX_PX_PER_SEC / MIN_PX_PER_SEC;

/**
 * 対数スライダー値 (0〜100) をタイムライン縮尺 (px/sec) へ変換する。
 * @param sliderValue スライダー値 (0〜100)
 * @returns 1秒あたりのピクセル数
 */
function sliderToPxPerSec(sliderValue: number): number {
    const ratio = Math.min(1, Math.max(0, sliderValue / 100));
    return Math.round(MIN_PX_PER_SEC * Math.pow(ZOOM_RATIO, ratio) * 10) / 10;
}

/**
 * タイムライン縮尺 (px/sec) を対数スライダー値 (0〜100) へ変換する。
 * @param pxPerSec 1秒あたりのピクセル数
 * @returns スライダー値 (0〜100)
 */
function pxPerSecToSlider(pxPerSec: number): number {
    const clamped = Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, pxPerSec));
    return (Math.log(clamped / MIN_PX_PER_SEC) / Math.log(ZOOM_RATIO)) * 100;
}

/**
 * 秒数を HH:MM:SS.cc 形式へ整形する。
 * @param sec 秒数
 * @returns 時刻文字列
 */
function formatClockTime(sec: number): string {
    const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const totalCentis = Math.round(safe * 100);
    const centis = totalCentis % 100;
    const totalSeconds = Math.floor(totalCentis / 100);
    const seconds = totalSeconds % 60;
    const minutes = Math.floor(totalSeconds / 60) % 60;
    const hours = Math.floor(totalSeconds / 3600);
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis).padStart(2, '0')}`;
}

/**
 * 完成動画アイテムの短縮表示名を作る。
 * @param item 完成動画アイテム
 * @returns 表示ラベル
 */
function videoItemDisplayLabel(item: VConVideoItem): string {
    if (item.label !== undefined && item.label.trim() !== '') return item.label;
    return item.filePath.split('/').pop() ?? item.filePath;
}

/** ドラッグ中のみ保持する軽量プレビュー状態 (pointerup 時に1回だけ親へ確定する) */
type DragPreview =
    | { kind: 'resize'; cutId: string; durationSec: number; isRollEdit: boolean }
    | { kind: 'frame'; cutId: string; frameId: string; offsetSec: number }
    | { kind: 'audio-move'; trackId: string; startSec: number }
    | { kind: 'audio-fade'; trackId: string; edge: 'in' | 'out'; valueSec: number }
    | { kind: 'reorder'; cutId: string; targetIndex: number }
    | { kind: 'video-trim-left'; itemId: string; offsetInCutSec: number; inSec: number }
    | { kind: 'video-trim-right'; itemId: string; outSec: number }
    | { kind: 'video-move'; itemId: string; cutId: string; offsetInCutSec: number }
    | null;

interface VConTimelineProps {
    cuts: VConCutItem[];
    videoItems: VConVideoItem[];
    audioTracks: VConAudioTrackItem[];
    availableAudios: AudioFileOption[];
    fps: number;
    resolution: { width: number; height: number };
    bpm: number | null;
    bpmOffsetSec: number;
    currentSec: number;
    isExporting?: boolean;
    heightPx?: number;
    selectedCutId: string | null;
    selectedVideoItemId: string | null;
    rangeCutIds: string[];
    selectedFrameId: string | null;
    onSeek: (sec: number) => void;
    onSelectCut: (cutId: string, isRangeSelect: boolean) => void;
    onSelectVideoItem: (itemId: string | null) => void;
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
    onSplitSelectedAtPlayhead: () => void;
    onDeleteSelected: () => void;
    onTrimCutToPlayhead: () => void;
    onAddCut: (mode: VConCutItem['mode']) => void;
    onUpdateVideoItem: (itemId: string, patch: Partial<VConVideoItem>) => void;
    onDeleteVideoItem: (itemId: string) => void;
    onFitCutToVideoItem: (itemId: string) => void;
    onOpenQuickMaterial?: (filePath: string, sec: number) => void;
    onOpenVideoDrawer?: () => void;
    onAddAudioTrack: (audio: AudioFileOption) => void;
    onUpdateAudioTrack: (id: string, patch: Partial<VConAudioTrackItem>) => void;
    onDeleteAudioTrack: (id: string) => void;
    onUpdateBpm: (bpm: number | null, offsetSec: number) => void;
    onSendRangeToSession: () => void;
}

/**
 * 3層タイムライン (BGM・音声トラック / 完成動画アイテム層 / Flexbox カット列＋キーフレーム)
 *
 * 上部ツールバーには高倍率ズーム (最大 1200 px/sec)・分割・削除・追加・BPM・生成への操作を集約し、
 * 下部ステータスバーに現在時刻・総尺・現在フレーム/総フレーム・解像度/fps を等幅表示する。
 */
export const VConTimeline = memo(function VConTimeline({
    cuts,
    videoItems,
    audioTracks,
    availableAudios,
    fps,
    resolution,
    bpm,
    bpmOffsetSec,
    currentSec,
    isExporting = false,
    heightPx = 286,
    selectedCutId,
    selectedVideoItemId,
    rangeCutIds,
    selectedFrameId,
    onSeek,
    onSelectCut,
    onSelectVideoItem,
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
    onSplitSelectedAtPlayhead,
    onDeleteSelected,
    onTrimCutToPlayhead,
    onAddCut,
    onUpdateVideoItem,
    onDeleteVideoItem,
    onFitCutToVideoItem,
    onOpenQuickMaterial,
    onOpenVideoDrawer,
    onAddAudioTrack,
    onUpdateAudioTrack,
    onDeleteAudioTrack,
    onUpdateBpm,
    onSendRangeToSession,
}: VConTimelineProps) {
    const safeFps = Math.max(1, fps || 24);
    const pxPerSec = useSignal(64);
    const viewportScrollLeft = useSignal(0);
    const viewportWidth = useSignal(1280);
    const isAudioPickerOpen = useSignal(false);
    const isBpmEditorOpen = useSignal(false);
    const dragPreview = useSignal<DragPreview>(null);
    const contextMenu = useSignal<{ position: ContextMenuPosition; ariaLabel: string; items: ContextMenuItem[] } | null>(null);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLDivElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const activeDragCleanupRef = useRef<(() => void) | null>(null);
    const suppressNextClickRef = useRef(false);

    // プロジェクト fps 基準のフレーム丸め (BPM 有効時は 0.5 拍へスナップ、Alt 押下でフレーム単位自由移動)
    const snapSecToGrid = (rawSec: number, isFreeDrag: boolean): number => {
        if (isFreeDrag === false && bpm !== null && bpm > 0) {
            const halfBeatSec = 30 / bpm;
            const snapped = bpmOffsetSec + Math.round((rawSec - bpmOffsetSec) / halfBeatSec) * halfBeatSec;
            return Math.max(0, Math.round(snapped * 240) / 240);
        }
        return Math.max(0, Math.round(rawSec * safeFps) / safeFps);
    };

    // Ctrl + ホイールでカーソル位置を基準にタイムラインを拡大・縮小する
    useEffect(() => {
        const scroller = scrollRef.current;
        if (scroller === null) return;
        const updateViewport = () => {
            viewportScrollLeft.value = scroller.scrollLeft;
            viewportWidth.value = Math.max(320, scroller.clientWidth);
        };
        updateViewport();
        const resizeObserver = new ResizeObserver(updateViewport);
        resizeObserver.observe(scroller);
        scroller.addEventListener('scroll', updateViewport, { passive: true });

        const handleWheel = (event: WheelEvent) => {
            if (event.ctrlKey === false && event.metaKey === false) return;
            event.preventDefault();
            const oldPx = pxPerSec.peek();
            const rect = scroller.getBoundingClientRect();
            const pointerOffsetX = event.clientX - rect.left;
            const anchorSec = (scroller.scrollLeft + pointerOffsetX) / oldPx;
            const zoomFactor = event.deltaY < 0 ? 1.22 : 1 / 1.22;
            const nextPx = Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, Math.round(oldPx * zoomFactor * 10) / 10));
            if (Math.abs(nextPx - oldPx) < 0.05) return;
            pxPerSec.value = nextPx;
            const nextScrollLeft = Math.max(0, anchorSec * nextPx - pointerOffsetX);
            window.requestAnimationFrame(() => {
                scroller.scrollLeft = nextScrollLeft;
                viewportScrollLeft.value = scroller.scrollLeft;
            });
        };
        scroller.addEventListener('wheel', handleWheel, { passive: false });
        return () => {
            resizeObserver.disconnect();
            scroller.removeEventListener('scroll', updateViewport);
            scroller.removeEventListener('wheel', handleWheel);
        };
    }, [pxPerSec, viewportScrollLeft, viewportWidth]);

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

    // ドラッグ中のプレビュー値を合成した表示用の完成動画アイテム配列
    const effectiveVideoItems: VConVideoItem[] = (() => {
        const preview = dragPreview.value;
        if (preview === null) return videoItems;
        if (preview.kind === 'video-trim-left') {
            return videoItems.map((item) => (
                item.id === preview.itemId
                    ? { ...item, offsetInCutSec: preview.offsetInCutSec, inSec: preview.inSec }
                    : item
            ));
        }
        if (preview.kind === 'video-trim-right') {
            return videoItems.map((item) => (
                item.id === preview.itemId ? { ...item, outSec: preview.outSec } : item
            ));
        }
        if (preview.kind === 'video-move') {
            return videoItems.map((item) => (
                item.id === preview.itemId
                    ? { ...item, cutId: preview.cutId, offsetInCutSec: preview.offsetInCutSec }
                    : item
            ));
        }
        return videoItems;
    })();

    // ドラッグ中のプレビュー値を合成した表示用カット配列 (動画アイテムの伸長・移動中も所属カットの伸びをリアルタイム反映する)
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
        if (preview.kind === 'video-trim-right' || preview.kind === 'video-move') {
            return accommodateCutsForVideoItems(cuts, effectiveVideoItems).cuts;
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
    const cutOffsets: { cut: VConCutItem; startSec: number; endSec: number; index: number }[] = [];
    const cutOffsetById = new Map<string, { cut: VConCutItem; startSec: number; endSec: number; index: number }>();
    let cursor = 0;
    effectiveCuts.forEach((cut, index) => {
        const startSec = cursor;
        cursor += Math.max(cut.durationSec, 0.2);
        const entry = { cut, startSec, endSec: cursor, index };
        cutOffsets.push(entry);
        cutOffsetById.set(cut.id, entry);
    });

    // カットごとの完成動画アイテム件数 (カットカードの動画バッジ表示に使う)
    const videoItemCountByCutId = new Map<string, number>();
    for (const item of effectiveVideoItems) {
        videoItemCountByCutId.set(item.cutId, (videoItemCountByCutId.get(item.cutId) ?? 0) + 1);
    }

    const maxAudioEnd = effectiveAudioTracks.reduce((acc, item) => Math.max(acc, item.startSec + Math.max(item.outSec - item.inSec, 0.5)), 0);
    const totalSec = Math.max(cursor, maxAudioEnd, 15);
    const currentPxPerSec = pxPerSec.value;
    const trackWidthPx = Math.max(Math.ceil((totalSec + 4) * currentPxPerSec), 960);

    // 選択範囲の合計秒数
    const rangeCuts = cutOffsets.filter((entry) => rangeCutIds.includes(entry.cut.id));
    const rangeDurationSec = rangeCuts.reduce((acc, entry) => acc + entry.cut.durationSec, 0);
    const activeCutEntry = cutOffsets.find((entry) => entry.cut.id === selectedCutId) ?? null;
    const selectedVideoItem = effectiveVideoItems.find((item) => item.id === selectedVideoItemId) ?? null;
    const selectedVideoCutEntry = selectedVideoItem !== null ? (cutOffsetById.get(selectedVideoItem.cutId) ?? null) : null;

    // ステータスバー用のフレーム番号
    const currentFrame = Math.max(0, Math.round(currentSec * safeFps));
    const totalFrames = Math.max(0, Math.round(cursor * safeFps));

    // アンマウント時に未終了のドラッグリスナーが残らないよう確実に解除する
    useEffect(() => () => {
        activeDragCleanupRef.current?.();
        activeDragCleanupRef.current = null;
    }, []);

    /**
     * ウィンドウレベルのポインタドラッグを開始し、pointerup・pointercancel・unmount で確実に後始末する。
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
     * ルーラーまたはプレイヘッド頭のドラッグで再生位置を移動する。
     * @param event ポインタ押下イベント
     */
    const handleScrubPointerDown = (event: PointerEvent<HTMLElement>) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const canvas = canvasRef.current;
        if (canvas === null) return;
        const rect = canvas.getBoundingClientRect();
        const update = (clientX: number) => {
            const nextSec = Math.max(0, (clientX - rect.left) / pxPerSec.peek());
            onSeek(Math.round(nextSec * safeFps) / safeFps);
        };
        update(event.clientX);
        startWindowDrag(event.pointerId, (moveEvent) => update(moveEvent.clientX));
    };

    /**
     * 完成動画アイテムの左端ドラッグで切り出し開始位置 (inSec) とカット内開始位置を調整する。
     * @param event ポインタ押下イベント
     * @param item 対象の完成動画アイテム
     * @param cutStartSec 所属カットの開始秒
     */
    const handleVideoTrimLeftDown = (event: PointerEvent<HTMLDivElement>, item: VConVideoItem, cutStartSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelectVideoItem(item.id);
        const startX = event.clientX;
        const origStartAbs = cutStartSec + item.offsetInCutSec;
        let latest = { offsetInCutSec: item.offsetInCutSec, inSec: item.inSec };
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const rawDeltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                const snappedAbs = snapSecToGrid(origStartAbs + rawDeltaSec, moveEvent.altKey);
                const snappedDelta = snappedAbs - origStartAbs;
                latest = trimVideoItemLeft(item, snappedDelta, Math.max(MIN_VIDEO_ITEM_DURATION_SEC, 1 / safeFps));
                dragPreview.value = { kind: 'video-trim-left', itemId: item.id, offsetInCutSec: latest.offsetInCutSec, inSec: latest.inSec };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latest.inSec - item.inSec) > 0.001 || Math.abs(latest.offsetInCutSec - item.offsetInCutSec) > 0.001) {
                    onUpdateVideoItem(item.id, { offsetInCutSec: latest.offsetInCutSec, inSec: latest.inSec });
                }
            },
        );
    };

    /**
     * 完成動画アイテムの右端ドラッグで切り出し終了位置 (outSec) を調整する。
     * アイテムが所属カットより長くなると所属カットの後ろも自動で引き伸ばされる。
     * @param event ポインタ押下イベント
     * @param item 対象の完成動画アイテム
     * @param cutStartSec 所属カットの開始秒
     */
    const handleVideoTrimRightDown = (event: PointerEvent<HTMLDivElement>, item: VConVideoItem, cutStartSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelectVideoItem(item.id);
        const startX = event.clientX;
        const origEndAbs = cutStartSec + item.offsetInCutSec + (item.outSec - item.inSec);
        let latestOutSec = item.outSec;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const rawDeltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                const snappedAbs = snapSecToGrid(origEndAbs + rawDeltaSec, moveEvent.altKey);
                const snappedDelta = snappedAbs - origEndAbs;
                latestOutSec = trimVideoItemRight(item, snappedDelta, Math.max(MIN_VIDEO_ITEM_DURATION_SEC, 1 / safeFps));
                dragPreview.value = { kind: 'video-trim-right', itemId: item.id, outSec: latestOutSec };
            },
            () => {
                dragPreview.value = null;
                if (Math.abs(latestOutSec - item.outSec) > 0.001) {
                    onUpdateVideoItem(item.id, { outSec: latestOutSec });
                }
            },
        );
    };

    /**
     * 完成動画アイテム本体をドラッグしてカット内の配置位置や所属カットを移動する。
     * @param event ポインタ押下イベント
     * @param item 対象の完成動画アイテム
     * @param cutStartSec 現在の所属カットの開始秒
     */
    const handleVideoMoveDown = (event: PointerEvent<HTMLDivElement>, item: VConVideoItem, cutStartSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const startX = event.clientX;
        const origAbsStart = cutStartSec + item.offsetInCutSec;
        // ドラッグ開始時点のカット境界を基準に所属カットの移動先を判定する
        const baseCutRanges = cuts.reduce<{ id: string; startSec: number; endSec: number }[]>((acc, cut) => {
            const startSec = acc.length > 0 ? acc[acc.length - 1].endSec : 0;
            acc.push({ id: cut.id, startSec, endSec: startSec + Math.max(cut.durationSec, 0.2) });
            return acc;
        }, []);
        let isDraggingMove = false;
        let latestCutId = item.cutId;
        let latestOffset = item.offsetInCutSec;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                if (isDraggingMove === false) {
                    if (Math.abs(moveEvent.clientX - startX) < 5) return;
                    isDraggingMove = true;
                    suppressNextClickRef.current = true;
                }
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                const snappedAbs = snapSecToGrid(origAbsStart + deltaSec, moveEvent.altKey);
                const targetCut = baseCutRanges.find((entry) => snappedAbs >= entry.startSec - 1e-4 && snappedAbs < entry.endSec - 1e-4)
                    ?? baseCutRanges[baseCutRanges.length - 1];
                if (targetCut === undefined) return;
                latestCutId = targetCut.id;
                latestOffset = Math.max(0, Math.round((snappedAbs - targetCut.startSec) * 240) / 240);
                dragPreview.value = { kind: 'video-move', itemId: item.id, cutId: latestCutId, offsetInCutSec: latestOffset };
            },
            () => {
                dragPreview.value = null;
                if (isDraggingMove === false) return;
                window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
                if (latestCutId !== item.cutId || Math.abs(latestOffset - item.offsetInCutSec) > 0.001) {
                    onUpdateVideoItem(item.id, { cutId: latestCutId, offsetInCutSec: latestOffset });
                }
            },
        );
    };

    /**
     * カット右端のドラッグで尺を変更する (ドラッグ中はローカルプレビュー、pointerup で1回確定)。
     * @param event ポインタ押下イベント
     * @param cut 対象カット
     * @param startSec このカットの開始秒数 (BPM 拍スナップの基準に使う)
     */
    const handleResizeHandleDown = (event: PointerEvent<HTMLDivElement>, cut: VConCutItem, startSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        const startX = event.clientX;
        const origDuration = cut.durationSec;
        // 所属する完成動画アイテムの末尾より短くは縮めない
        const minRequiredForVideo = videoItems
            .filter((item) => item.cutId === cut.id)
            .reduce((maxEnd, item) => Math.max(maxEnd, item.offsetInCutSec + (item.outSec - item.inSec)), 0);
        const minCutDuration = Math.max(0.25, Math.round(minRequiredForVideo * 240) / 240);
        let latest = origDuration;
        let latestRoll = false;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                const rawEndSec = startSec + origDuration + deltaSec;
                const snappedEndSec = snapSecToGrid(rawEndSec, moveEvent.altKey);
                latest = Math.max(minCutDuration, Math.round((snappedEndSec - startSec) * 240) / 240);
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
     * カット本体の横ドラッグで順番を並び替える (8px 以上動かすと並び替え開始)。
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
                let nextIdx = cutOffsets.length;
                for (let i = 0; i < cutOffsets.length; i++) {
                    const midX = ((cutOffsets[i].startSec + cutOffsets[i].endSec) / 2) * pxPerSec.peek();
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
     * キーフレームの縦線をドラッグしてカット内オフセット時刻を変更する (pointerup で確定)。
     * @param event ポインタ押下イベント
     * @param cut 親カット
     * @param frame 移動対象のキーフレーム
     * @param startSec 親カットの開始秒数 (BPM 拍スナップの基準に使う)
     */
    const handleFrameDragDown = (event: PointerEvent<HTMLButtonElement>, cut: VConCutItem, frame: VConFrameData, startSec: number) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        onSelectFrame(cut.id, frame.id);
        if (frame.offsetSec <= 0.001) return;
        const startX = event.clientX;
        const origOffset = frame.offsetSec;
        let latest = origOffset;
        startWindowDrag(
            event.pointerId,
            (moveEvent) => {
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                const snappedAbsSec = snapSecToGrid(startSec + origOffset + deltaSec, moveEvent.altKey);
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
     * BGM アイテム本体をドラッグして開始時刻を移動する (pointerup で確定)。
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
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
                latest = snapSecToGrid(origStart + deltaSec, moveEvent.altKey);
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
     * REAPER 風の左上・右上フェードハンドルをドラッグしてフェード秒数を調整する (pointerup で確定)。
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
                const deltaSec = (moveEvent.clientX - startX) / pxPerSec.peek();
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
     * タイムライン全体を現在の表示幅へぴったり収める拡大率へ調整する。
     */
    const fitTimelineToWidth = () => {
        const scroller = scrollRef.current;
        if (scroller === null) return;
        const fitted = Math.floor((scroller.clientWidth - 32) / Math.max(cursor, 5));
        pxPerSec.value = Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, fitted));
    };

    /**
     * 再生ヘッドを中心に保ったままタイムラインを段階的に拡大・縮小する。
     * @param factor 倍率係数 (1 より大で拡大、未満で縮小)
     */
    const stepZoom = (factor: number) => {
        const scroller = scrollRef.current;
        const oldPx = pxPerSec.peek();
        const nextPx = Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, Math.round(oldPx * factor * 10) / 10));
        pxPerSec.value = nextPx;
        if (scroller !== null) {
            const centerOffset = scroller.clientWidth / 2;
            const targetScroll = Math.max(0, currentSec * nextPx - centerOffset);
            window.requestAnimationFrame(() => {
                scroller.scrollLeft = targetScroll;
                viewportScrollLeft.value = scroller.scrollLeft;
            });
        }
    };

    // 並び替えドラッグ中の挿入インジケーター横座標 (px)
    const dropIndicatorPx = (() => {
        const preview = dragPreview.value;
        if (preview?.kind !== 'reorder') return null;
        if (preview.targetIndex <= 0) return 0;
        if (preview.targetIndex >= cutOffsets.length) return cursor * currentPxPerSec;
        return cutOffsets[preview.targetIndex].startSec * currentPxPerSec;
    })();

    // 表示範囲 (前後 320px バッファ込み) の時間範囲を算出して高倍率ズーム時も描画負荷を抑える
    const visibleStartSec = Math.max(0, (viewportScrollLeft.value - 320) / currentPxPerSec);
    const visibleEndSec = Math.min(totalSec + 2, (viewportScrollLeft.value + viewportWidth.value + 320) / currentPxPerSec);

    // 縮尺に応じた適応的ルーラー目盛り (高倍率時は 1 フレーム単位まで表示)
    const rulerTicks: { key: string; sec: number; label: string | null; isMajor: boolean }[] = (() => {
        const list: { key: string; sec: number; label: string | null; isMajor: boolean }[] = [];
        const frameSec = 1 / safeFps;
        if (currentPxPerSec >= 540) {
            // 1フレーム単位の精密目盛り
            const startFrame = Math.max(0, Math.floor(visibleStartSec * safeFps));
            const endFrame = Math.ceil(visibleEndSec * safeFps);
            const labelStep = currentPxPerSec >= 900 ? 1 : 2;
            for (let frame = startFrame; frame <= endFrame; frame += 1) {
                const sec = frame * frameSec;
                const isSecond = frame % safeFps === 0;
                const frameInSec = frame % safeFps;
                const label = isSecond === true
                    ? `${Math.floor(frame / safeFps)}s`
                    : (frame % labelStep === 0 ? `+${String(frameInSec).padStart(2, '0')}f` : null);
                list.push({ key: `f-${frame}`, sec, label, isMajor: isSecond });
            }
            return list;
        }
        const majorStep = currentPxPerSec >= 180 ? 0.5 : currentPxPerSec >= 60 ? 1 : currentPxPerSec >= 28 ? 2 : 5;
        const subDivisions = currentPxPerSec >= 180 ? 5 : currentPxPerSec >= 60 ? 4 : 2;
        const minorStep = majorStep / subDivisions;
        const startIdx = Math.max(0, Math.floor(visibleStartSec / minorStep));
        const endIdx = Math.ceil(visibleEndSec / minorStep);
        for (let idx = startIdx; idx <= endIdx; idx += 1) {
            const sec = idx * minorStep;
            const isMajor = idx % subDivisions === 0;
            const label = isMajor === true ? (Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`) : null;
            list.push({ key: `t-${idx}`, sec, label, isMajor });
        }
        return list;
    })();

    // BPM ビートグリッドの縦線位置を生成する (表示範囲のみ)
    const beatLines: { sec: number; isBar: boolean }[] = [];
    if (bpm !== null && bpm >= 40 && bpm <= 260) {
        const beatSec = 60 / bpm;
        const base = Math.max(0, bpmOffsetSec);
        const firstIdx = Math.max(0, Math.floor((visibleStartSec - base) / beatSec));
        const lastIdx = Math.ceil((visibleEndSec - base) / beatSec);
        for (let idx = firstIdx; idx <= lastIdx; idx += 1) {
            const t = base + idx * beatSec;
            if (t < 0) continue;
            beatLines.push({ sec: t, isBar: idx % 4 === 0 });
        }
    }

    /**
     * タイムライン余白の右クリックメニューを開く。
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

    const canDeleteCurrentSelection = selectedVideoItem !== null || cuts.length > 1;

    return (
        <section className={styles['timeline']} style={{ height: heightPx }} aria-label="Vコンテ タイムライン">
            {/* 上部ツールバー (YMM4 準拠: 左に高倍率ズーム、右に分割・削除・追加・BPM・生成へ) */}
            <div className={styles['timeline__toolbar']}>
                <div className={styles['timeline__group']}>
                    <Tooltip content="タイムラインを縮小 (Ctrl + 下ホイール)">
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            aria-label="タイムラインを縮小"
                            onClick={() => stepZoom(1 / 1.35)}
                        >
                            <Icon icon="material-symbols:zoom-out" width={16} />
                        </button>
                    </Tooltip>
                    <span className={[styles['timeline__zoom-readout'], 'tabular-nums'].join(' ')}>
                        {currentPxPerSec >= 100 ? Math.round(currentPxPerSec) : currentPxPerSec.toFixed(1)}
                    </span>
                    <input
                        type="range"
                        min={0}
                        max={100}
                        step={0.5}
                        value={pxPerSecToSlider(currentPxPerSec)}
                        aria-label="タイムライン拡大率 (Ctrl + ホイール)"
                        className={styles['timeline__zoom-slider']}
                        onChange={(e) => { pxPerSec.value = sliderToPxPerSec(Number(e.target.value)); }}
                    />
                    <Tooltip content="タイムラインを拡大 (Ctrl + 上ホイール / 最大 1200 px/s)">
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            aria-label="タイムラインを拡大"
                            onClick={() => stepZoom(1.35)}
                        >
                            <Icon icon="material-symbols:zoom-in" width={16} />
                        </button>
                    </Tooltip>
                    <Tooltip content="全体を画面幅へ合わせる">
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            aria-label="全体を画面幅へ合わせる"
                            onClick={fitTimelineToWidth}
                        >
                            <Icon icon="material-symbols:fit-screen-outline" width={15} />
                        </button>
                    </Tooltip>

                    <span className={styles['timeline__divider']} aria-hidden="true" />

                    <Tooltip content="再生位置で分割 (S)">
                        <button
                            type="button"
                            className={styles['timeline__btn']}
                            disabled={cuts.length === 0}
                            onClick={onSplitSelectedAtPlayhead}
                        >
                            <Icon icon="material-symbols:call-split" width={15} />
                            <span>分割</span>
                        </button>
                    </Tooltip>
                    <Tooltip content={selectedVideoItem !== null ? '選択中の完成動画アイテムを削除 (Delete)' : '選択中のカットを削除 (Delete)'}>
                        <button
                            type="button"
                            className={styles['timeline__icon-btn']}
                            disabled={canDeleteCurrentSelection === false}
                            aria-label="選択対象を削除"
                            onClick={onDeleteSelected}
                        >
                            <Icon icon="solar:trash-bin-trash-linear" width={15} />
                        </button>
                    </Tooltip>
                </div>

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
                        <strong>BPM グリッド設定 (有効時は 0.5 拍へスナップ / Alt でフレーム自由移動)</strong>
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
                            style={{ left: `${line.sec * currentPxPerSec}px` }}
                        />
                    ))}

                    {/* ルーラー (ドラッグで再生位置をスクラブ・高倍率時はフレーム目盛り表示) */}
                    <div className={styles['timeline__ruler']} onPointerDown={handleScrubPointerDown}>
                        {rulerTicks.map((tick) => (
                            <div
                                key={tick.key}
                                className={[
                                    styles['timeline__sec-mark'],
                                    tick.isMajor === false ? styles['timeline__sec-mark--minor'] : '',
                                ].join(' ')}
                                style={{ left: `${tick.sec * currentPxPerSec}px` }}
                            >
                                {tick.label !== null && <span>{tick.label}</span>}
                            </div>
                        ))}
                    </div>

                    {/* 1段目: BGM・音声トラック (絶対時間配置 + REAPER 風視覚フェード) */}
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
                            const widthPx = Math.max(lenSec * currentPxPerSec, 28);
                            const leftPx = track.startSec * currentPxPerSec;
                            const fadeInPx = Math.min(track.fadeInSec * currentPxPerSec, widthPx * 0.8);
                            const fadeOutPx = Math.min(track.fadeOutSec * currentPxPerSec, widthPx * 0.8);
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

                    {/* 2段目: 完成動画アイテム層 (所属カット基準配置・左右端ドラッグで切り出し調整・伸長時はカット自動延長) */}
                    <div
                        className={styles['timeline__video-lane']}
                        onClick={() => onSelectVideoItem(null)}
                    >
                        <div className={styles['timeline__lane-tag']}>完成動画</div>
                        {effectiveVideoItems.length === 0 && (
                            <button
                                type="button"
                                className={styles['timeline__video-empty']}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenVideoDrawer?.();
                                }}
                            >
                                <Icon icon="solar:videocamera-record-linear" width={14} />
                                <span>右の「動画当て込み」から完成動画を挿入 (両端ドラッグで切り出し調整)</span>
                            </button>
                        )}
                        {effectiveVideoItems.map((item) => {
                            const parentCut = cutOffsetById.get(item.cutId);
                            if (parentCut === undefined) return null;
                            const itemDuration = Math.max(MIN_VIDEO_ITEM_DURATION_SEC, item.outSec - item.inSec);
                            const absStartSec = parentCut.startSec + item.offsetInCutSec;
                            const leftPx = absStartSec * currentPxPerSec;
                            const widthPx = Math.max(itemDuration * currentPxPerSec, 14);
                            const isSelected = selectedVideoItemId === item.id;
                            const cutTag = `C${String(parentCut.index + 1).padStart(2, '0')}`;
                            const displayName = videoItemDisplayLabel(item);
                            const isPlayheadInsideItem = currentSec > absStartSec + 0.04 && currentSec < absStartSec + itemDuration - 0.04;
                            return (
                                <div
                                    key={item.id}
                                    data-video-item-id={item.id}
                                    className={[
                                        styles['timeline__video-item'],
                                        isSelected === true ? styles['timeline__video-item--selected'] : '',
                                        item.muted === true ? styles['timeline__video-item--muted'] : '',
                                    ].join(' ')}
                                    style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                                    onPointerDown={(e) => handleVideoMoveDown(e, item, parentCut.startSec)}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        if (suppressNextClickRef.current === true) return;
                                        onSelectVideoItem(item.id);
                                        onSelectCut(parentCut.cut.id, false);
                                    }}
                                    onContextMenu={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        onSelectVideoItem(item.id);
                                        onSelectCut(parentCut.cut.id, false);
                                        const canResetRange = item.sourceDurationSec !== undefined
                                            && (item.inSec > 0.01 || Math.abs(item.outSec - item.sourceDurationSec) > 0.01);
                                        contextMenu.value = {
                                            position: { x: e.clientX, y: e.clientY },
                                            ariaLabel: `${displayName} の操作`,
                                            items: [
                                                {
                                                    key: 'split-video',
                                                    label: '再生位置で動画アイテムを分割 (S)',
                                                    icon: 'material-symbols:call-split',
                                                    isDisabled: isPlayheadInsideItem === false,
                                                    onAction: onSplitSelectedAtPlayhead,
                                                },
                                                {
                                                    key: 'fit-cut',
                                                    label: `所属カット (${cutTag}) の末尾をこの動画に合わせる`,
                                                    icon: 'material-symbols:content-cut',
                                                    onAction: () => onFitCutToVideoItem(item.id),
                                                },
                                                ...(canResetRange === true ? [{
                                                    key: 'reset-trim',
                                                    label: '切り出し範囲を元動画全体へ戻す',
                                                    icon: 'material-symbols:restart-alt',
                                                    onAction: () => onUpdateVideoItem(item.id, {
                                                        inSec: 0,
                                                        outSec: item.sourceDurationSec!,
                                                    }),
                                                }] : []),
                                                ...(onOpenQuickMaterial !== undefined ? [{
                                                    key: 'quick-material',
                                                    label: 'このフレームを切り出し・加工',
                                                    icon: 'solar:magic-stick-3-linear',
                                                    onAction: () => {
                                                        const relSec = Math.min(Math.max(currentSec - absStartSec, 0), itemDuration);
                                                        onOpenQuickMaterial(item.filePath, item.inSec + relSec);
                                                    },
                                                }] : []),
                                                {
                                                    key: 'mute-video',
                                                    label: item.muted === true ? '音声ミュートを解除' : '音声をミュートにする',
                                                    icon: item.muted === true ? 'material-symbols:volume-up' : 'material-symbols:volume-off',
                                                    onAction: () => onUpdateVideoItem(item.id, { muted: !item.muted }),
                                                },
                                                {
                                                    key: 'delete-video',
                                                    label: '完成動画アイテムを削除 (Delete)',
                                                    icon: 'solar:trash-bin-trash-linear',
                                                    isDanger: true,
                                                    onAction: () => onDeleteVideoItem(item.id),
                                                },
                                            ],
                                        };
                                    }}
                                >
                                    <Tooltip content={`左トリム (現在 ${item.inSec.toFixed(2)}s から切り出し)`}>
                                        <div
                                            className={[styles['timeline__video-trim'], styles['timeline__video-trim--left']].join(' ')}
                                            onPointerDown={(e) => handleVideoTrimLeftDown(e, item, parentCut.startSec)}
                                        />
                                    </Tooltip>

                                    <div className={styles['timeline__video-content']}>
                                        <span className={styles['timeline__video-cut-badge']}>{cutTag}</span>
                                        {item.muted === true && <Icon icon="material-symbols:volume-off" width={12} className="shrink-0" />}
                                        <span className={styles['timeline__video-label']}>{displayName}</span>
                                        <span className={[styles['timeline__video-range'], 'tabular-nums'].join(' ')}>
                                            {item.inSec.toFixed(1)}–{item.outSec.toFixed(1)}s
                                        </span>
                                    </div>

                                    <Tooltip content={`右トリム (現在 ${item.outSec.toFixed(2)}s まで / 伸ばすと所属カットも延長)`}>
                                        <div
                                            className={[styles['timeline__video-trim'], styles['timeline__video-trim--right']].join(' ')}
                                            onPointerDown={(e) => handleVideoTrimRightDown(e, item, parentCut.startSec)}
                                        />
                                    </Tooltip>
                                </div>
                            );
                        })}
                    </div>

                    {/* 3段目: 隙間なし Flexbox カット列 + キーフレーム (横ドラッグで順番並び替え・右クリックで全編集操作) */}
                    <div className={styles['timeline__cut-lane']}>
                        <div className={styles['timeline__lane-tag']}>カット列</div>
                        <div className={styles['timeline__cut-flex']}>
                            {cutOffsets.map(({ cut, startSec }, index) => {
                                const widthPx = Math.max(cut.durationSec * currentPxPerSec, 2);
                                const isSelected = selectedCutId === cut.id && selectedVideoItemId === null;
                                const isCutOwnedSelected = selectedCutId === cut.id;
                                const isInRange = rangeCutIds.includes(cut.id);
                                const isDraggingThis = dragPreview.value?.kind === 'reorder' && dragPreview.value.cutId === cut.id;
                                const badge = MODE_BADGE[cut.mode];
                                const attachedVideoCount = videoItemCountByCutId.get(cut.id) ?? 0;
                                return (
                                    <div
                                        key={cut.id}
                                        className={[
                                            styles['timeline__cut'],
                                            styles[`timeline__cut--${cut.mode}`],
                                            isSelected === true ? styles['timeline__cut--selected'] : '',
                                            isCutOwnedSelected === true && selectedVideoItemId !== null ? styles['timeline__cut--parent'] : '',
                                            isInRange === true ? styles['timeline__cut--range'] : '',
                                            isDraggingThis === true ? styles['timeline__cut--dragging'] : '',
                                        ].join(' ')}
                                        style={{ width: `${widthPx}px` }}
                                        onPointerDown={(e) => handleCutDragDown(e, cut, index)}
                                        onClick={(event: MouseEvent<HTMLDivElement>) => {
                                            if (suppressNextClickRef.current === true) return;
                                            onSelectVideoItem(null);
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
                                            onSelectVideoItem(null);
                                            onSelectCut(cut.id, false);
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
                                                        label: '再生位置でカットを分割 (S)',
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
                                                        label: 'カットを削除 (Delete)',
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
                                            {attachedVideoCount > 0 && (
                                                <span className={styles['timeline__cut-video-pill']}>
                                                    <Icon icon="solar:videocamera-record-linear" width={11} />
                                                    <span>{attachedVideoCount}</span>
                                                </span>
                                            )}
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
                                            const leftPx = Math.max(0, Math.min(frame.offsetSec * currentPxPerSec, Math.max(widthPx - 6, 0)));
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
                                                            onSelectVideoItem(null);
                                                            onSelectFrame(cut.id, frame.id);
                                                            onSeek(startSec + frame.offsetSec);
                                                        }}
                                                        onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            e.stopPropagation();
                                                            onSelectVideoItem(null);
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
                        style={{ left: `${currentSec * currentPxPerSec}px` }}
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

            {/* 下部ステータスバー (YMM4 準拠: 現在時刻/総尺・現在フレーム/総フレーム・解像度/fps・選択要約) */}
            <footer className={styles['timeline__footer']}>
                <div className={[styles['timeline__status-left'], 'tabular-nums'].join(' ')}>
                    <span className={styles['timeline__status-item']}>
                        {formatClockTime(currentSec)} / {formatClockTime(cursor)}
                    </span>
                    <span className={styles['timeline__status-sep']} aria-hidden="true">|</span>
                    <span className={styles['timeline__status-item']}>
                        {currentFrame} / {totalFrames}
                    </span>
                    <span className={styles['timeline__status-sep']} aria-hidden="true">|</span>
                    <span className={styles['timeline__status-item']}>
                        {resolution.width}x{resolution.height} {safeFps}fps 44100Hz
                    </span>
                </div>
                <span className={styles['timeline__footer-info']}>
                    {selectedVideoItem !== null && selectedVideoCutEntry !== null
                        ? `完成動画: ${videoItemDisplayLabel(selectedVideoItem)} · 切り出し ${selectedVideoItem.inSec.toFixed(2)}s–${selectedVideoItem.outSec.toFixed(2)}s (${(selectedVideoItem.outSec - selectedVideoItem.inSec).toFixed(2)}s) · 所属 C${String(selectedVideoCutEntry.index + 1).padStart(2, '0')}`
                        : activeCutEntry !== null
                            ? `C${String(activeCutEntry.index + 1).padStart(2, '0')} ${activeCutEntry.cut.title || '無題カット'} · ${activeCutEntry.cut.durationSec.toFixed(1)}s — S で分割・Ctrl+ホイールで拡大`
                            : '右クリックでカットや BGM を追加できます'}
                </span>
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
