import { useSignal } from '@preact/signals-react';
import { useRef } from 'react';

import Utils from '~/utils';

import styles from './VerticalResizeHandle.module.scss';


interface VerticalResizeHandleProps {
    /** 現在の対象ペインの高さ (px) */
    heightPx: number;
    /** 最小高さ (px) */
    minHeightPx: number;
    /** 最大高さ (px) */
    maxHeightPx: number;
    /** 上側のペインの高さを変えるなら 'bottom' (下端ハンドル)、下側のペインの高さを変えるなら 'top' (上端ハンドル) */
    edge: 'top' | 'bottom';
    /** 支援技術に伝える説明 */
    ariaLabel: string;
    /** ドラッグ中とキーボード操作中に新しい高さを通知する */
    onHeightChange: (heightPx: number) => void;
    /** ドラッグ終了時とキーボード操作後に確定した高さを通知する (UI ステート保存用) */
    onHeightCommit: (heightPx: number) => void;
    /** ドラッグ中かどうかの状態変化を通知する (トランジションの一時無効化用) */
    onDraggingChange?: (isDragging: boolean) => void;
}


/**
 * 上下ペインの境界をドラッグして高さを調整し、確定時に永続化する共通ハンドル
 *
 * @param props ハンドルの設定とコールバック
 * @returns リサイズハンドル要素
 */
export function VerticalResizeHandle({
    heightPx,
    minHeightPx,
    maxHeightPx,
    edge,
    ariaLabel,
    onHeightChange,
    onHeightCommit,
    onDraggingChange,
}: VerticalResizeHandleProps) {
    const isDragging = useSignal(false);
    const dragRef = useRef<{ startY: number; startHeight: number; latestHeight: number } | null>(null);

    const clampHeight = (nextHeight: number) => Math.round(Utils.clamp(nextHeight, minHeightPx, Math.max(minHeightPx, maxHeightPx)));

    return (
        <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={ariaLabel}
            aria-valuemin={minHeightPx}
            aria-valuemax={Math.max(minHeightPx, maxHeightPx)}
            aria-valuenow={Math.round(heightPx)}
            tabIndex={0}
            className={[
                styles['vertical-resize-handle'],
                edge === 'top' ? styles['vertical-resize-handle--top'] : styles['vertical-resize-handle--bottom'],
                isDragging.value === true ? styles['vertical-resize-handle--dragging'] : '',
            ].join(' ')}
            onPointerDown={(event) => {
                if (event.button !== 0) {
                    return;
                }
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                isDragging.value = true;
                onDraggingChange?.(true);
                dragRef.current = { startY: event.clientY, startHeight: heightPx, latestHeight: heightPx };
            }}
            onPointerMove={(event) => {
                const drag = dragRef.current;
                if (drag === null) {
                    return;
                }
                const delta = event.clientY - drag.startY;
                // 下側ペインの上端ハンドルなら、上へ動かす (delta < 0) と高さが増える
                const next = clampHeight(drag.startHeight + (edge === 'top' ? -delta : delta));
                drag.latestHeight = next;
                onHeightChange(next);
            }}
            onPointerUp={(event) => {
                const drag = dragRef.current;
                if (drag === null) {
                    return;
                }
                dragRef.current = null;
                isDragging.value = false;
                onDraggingChange?.(false);
                if (event.currentTarget.hasPointerCapture(event.pointerId) === true) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                }
                onHeightCommit(drag.latestHeight);
            }}
            onPointerCancel={() => {
                if (dragRef.current === null) {
                    return;
                }
                const latest = dragRef.current.latestHeight;
                dragRef.current = null;
                isDragging.value = false;
                onDraggingChange?.(false);
                onHeightCommit(latest);
            }}
            onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
                    return;
                }
                event.preventDefault();
                const step = event.shiftKey === true ? 48 : 16;
                const direction = event.key === 'ArrowDown' ? 1 : -1;
                const next = clampHeight(heightPx + (edge === 'top' ? -direction : direction) * step);
                onHeightChange(next);
                onHeightCommit(next);
            }}
        />
    );
}
