import { useCallback, useEffect, useRef } from 'react';

import Utils from '~/utils';


/** 左の一覧の幅として許容する最小値 (px) */
export const LIST_PANE_WIDTH_MIN_PX = 192;

/** 右の詳細に必ず残す最小の幅 (px) */
export const DETAIL_PANE_WIDTH_MIN_PX = 640;

/** 左の一覧の幅の既定値 (px) */
export const LIST_PANE_WIDTH_DEFAULT_PX = 240;

/** キーボード操作1回あたりの幅の変更量 (px) */
const KEYBOARD_STEP_PX = 16;


/**
 * 一覧の幅を、最小幅と右の詳細に残す最小幅の間に収める
 *
 * 広い画面で保存した幅を狭い画面で開いたときや、ウィンドウを縮めたときにも、詳細の最小幅を残した一覧の幅を返す。
 * ドラッグ中は一覧の左端からの距離で同じ上限を掛ける。
 *
 * @param widthPx 収めたい幅 (px)
 * @returns 収めた幅 (px)
 */
export function clampListPaneWidth(widthPx: number): number {
    const maximumWidth = Math.max(LIST_PANE_WIDTH_MIN_PX, window.innerWidth - DETAIL_PANE_WIDTH_MIN_PX);
    return Math.round(Utils.clamp(widthPx, LIST_PANE_WIDTH_MIN_PX, maximumWidth));
}


interface ListPaneResizeHandleProps {
    /** 現在の一覧の幅 (px) */
    widthPx: number;
    /** ドラッグ中の幅の変化を随時通知する */
    onWidthChange: (widthPx: number) => void;
    /** ドラッグ終了時に確定した幅を通知する (UI ステートへの保存用) */
    onWidthCommit: (widthPx: number) => void;
    /** この列の最小幅 (px)。省略時は一覧の最小幅 */
    minWidthPx?: number;
    /** 右側に必ず残す最小の幅 (px)。省略時は詳細の最小幅 */
    restMinWidthPx?: number;
    /** 読み上げ用の名前 */
    ariaLabel?: string;
}


/**
 * 左の一覧と右の詳細の境界をドラッグして、一覧の幅を変えるハンドル
 *
 * 一覧の右端に重ねて置き、掴める位置が分かるようにホバーとドラッグ中だけ細い縦線に色を付ける。
 * 幅は一覧の最小幅と、右の詳細に残す最小幅の間に収める。
 */
export function ListPaneResizeHandle({
    widthPx,
    onWidthChange,
    onWidthCommit,
    minWidthPx = LIST_PANE_WIDTH_MIN_PX,
    restMinWidthPx = DETAIL_PANE_WIDTH_MIN_PX,
    ariaLabel = '一覧の幅を調整',
}: ListPaneResizeHandleProps) {
    const handleRef = useRef<HTMLDivElement | null>(null);
    const activeDragListenersRef = useRef<{
        handlePointerMove: (moveEvent: PointerEvent) => void;
        handlePointerUp: () => void;
    } | null>(null);

    // ドラッグ中に走らせた後片付け (イベントの解除と、文字が選ばれないようにした指定の解除) をまとめて行う
    const clearDragListeners = useCallback(() => {
        const activeListeners = activeDragListenersRef.current;
        if (activeListeners === null) {
            return;
        }
        window.removeEventListener('pointermove', activeListeners.handlePointerMove);
        window.removeEventListener('pointerup', activeListeners.handlePointerUp);
        window.removeEventListener('pointercancel', activeListeners.handlePointerUp);
        document.body.style.removeProperty('user-select');
        document.body.style.removeProperty('cursor');
        activeDragListenersRef.current = null;
    }, []);

    // 画面を離れたときに、掴んだままのドラッグを残さない
    useEffect(() => {
        return () => clearDragListeners();
    }, [clearDragListeners]);

    /**
     * ポインターの位置から一覧の幅を求める
     *
     * @param clientX ポインターの横位置
     * @returns 最小幅と、右の詳細に残す最小幅の間に収めた一覧の幅 (px)
     */
    const computeWidth = useCallback((clientX: number): number => {
        // 一覧は左端が固定なので、一覧の左端からポインターまでの距離がそのまま幅になる
        const paneLeft = handleRef.current?.parentElement?.getBoundingClientRect().left ?? 0;
        const maximumWidth = Math.max(minWidthPx, window.innerWidth - paneLeft - restMinWidthPx);
        return Math.round(Utils.clamp(clientX - paneLeft, minWidthPx, maximumWidth));
    }, [minWidthPx, restMinWidthPx]);

    const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        clearDragListeners();
        let latestWidth = widthPx;
        // ドラッグ中は一覧の文字が選ばれないようにし、カーソルの見え方も境界のものへ固定する
        document.body.style.setProperty('user-select', 'none');
        document.body.style.setProperty('cursor', 'col-resize');

        const handlePointerMove = (moveEvent: PointerEvent) => {
            latestWidth = computeWidth(moveEvent.clientX);
            onWidthChange(latestWidth);
        };
        const handlePointerUp = () => {
            clearDragListeners();
            onWidthCommit(latestWidth);
        };

        activeDragListenersRef.current = { handlePointerMove, handlePointerUp };
        window.addEventListener('pointermove', handlePointerMove);
        window.addEventListener('pointerup', handlePointerUp);
        window.addEventListener('pointercancel', handlePointerUp);
    }, [clearDragListeners, computeWidth, onWidthChange, onWidthCommit, widthPx]);

    // 左右キーでは境界線そのものを動かし、ポインター操作と同じ幅を即時保存する
    const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
            return;
        }
        event.preventDefault();
        const paneLeft = handleRef.current?.parentElement?.getBoundingClientRect().left ?? 0;
        const nextWidth = computeWidth(paneLeft + widthPx + (event.key === 'ArrowRight' ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX));
        onWidthChange(nextWidth);
        onWidthCommit(nextWidth);
    }, [computeWidth, onWidthChange, onWidthCommit, widthPx]);

    return (
        <div
            ref={handleRef}
            role="separator"
            aria-orientation="vertical"
            aria-label={ariaLabel}
            aria-valuemin={minWidthPx}
            aria-valuemax={Math.max(minWidthPx, window.innerWidth - restMinWidthPx)}
            aria-valuenow={Math.round(widthPx)}
            aria-valuetext={`${Math.round(widthPx)}px`}
            tabIndex={0}
            className="group absolute inset-y-0 right-0 z-40 w-1.5 cursor-col-resize touch-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-app-primary"
            onKeyDown={handleKeyDown}
            onPointerDown={handlePointerDown}
        >
            {/* ホバー時とドラッグ中だけ縦線に色を付け、通常時は一覧と詳細の境界線に溶け込ませる */}
            <div className="ml-auto h-full w-0.5 bg-transparent transition-colors group-hover:bg-app-primary group-active:bg-app-primary" />
        </div>
    );
}
