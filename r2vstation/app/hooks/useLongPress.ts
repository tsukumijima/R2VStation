import { useCallback, useEffect, useRef } from 'react';

import type { PointerEvent as ReactPointerEvent } from 'react';


/** 長押しと見なすまでの時間 (ミリ秒) */
const LONG_PRESS_MS = 500;

/** 長押しの間に指が動いてよい距離 (px)。これより動いたらスクロールと見なして取り消す */
const LONG_PRESS_TOLERANCE_PX = 10;


/**
 * タッチの長押しを検出するイベントハンドラーを返す
 *
 * スマホで右クリックの代わりにメニューやプレビューを開くために使う。
 * マウスとペンでは何もしない (右クリックとホバーで足りるため)。
 *
 * @param onLongPress 長押しが成立したときに呼ぶ関数 (指の位置を受け取る)
 * @returns 対象の要素に渡すハンドラー
 */
export function useLongPress(onLongPress: (position: { x: number; y: number }) => void) {
    const timerRef = useRef<number | null>(null);
    const startRef = useRef<{ x: number; y: number } | null>(null);
    const onLongPressRef = useRef(onLongPress);

    useEffect(() => {
        onLongPressRef.current = onLongPress;
    }, [onLongPress]);

    /**
     * 待っている長押しを取り消す
     */
    const cancel = useCallback(() => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        startRef.current = null;
    }, []);

    useEffect(() => cancel, [cancel]);

    const onPointerDown = useCallback((event: ReactPointerEvent) => {
        // タッチだけを長押しの対象にする
        if (event.pointerType !== 'touch') {
            return;
        }
        cancel();
        const position = { x: event.clientX, y: event.clientY };
        startRef.current = position;
        timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            onLongPressRef.current(position);
        }, LONG_PRESS_MS);
    }, [cancel]);

    const onPointerMove = useCallback((event: ReactPointerEvent) => {
        const start = startRef.current;
        // 指が大きく動いたらスクロールなので長押しを取り消す
        if (start !== null && Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_TOLERANCE_PX) {
            cancel();
        }
    }, [cancel]);

    return {
        onPointerDown,
        onPointerMove,
        onPointerUp: cancel,
        onPointerCancel: cancel,
        onPointerLeave: cancel,
    };
}
