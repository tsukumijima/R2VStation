import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import type { MouseEvent, PointerEvent } from 'react';


// わずかな指のずれはタップとして扱い、短いフリックでも最低限の移動量を求める
const TAP_SLOP_PX = 6;
const MIN_FLICK_DISTANCE_PX = 12;
const DRAG_DISTANCE_PX = 40;
const FLICK_SPEED_PX_PER_MS = 0.65;
const VELOCITY_WINDOW_MS = 100;

interface SheetDragOptions {
    direction: 'down' | 'up';
    isEnabled: boolean;
    onCommit: (distancePx: number) => void;
    onTap?: () => void;
}

/**
 * シートのつまみを追従させ、指定した向きへのドラッグやフリックで開閉を確定する。
 * @param options 開閉する向きと、確定時の処理
 * @returns 指の移動量を持つシグナルと、つまみに付けるポインターイベントのハンドラー
 */
export function useSheetDrag({ direction, isEnabled, onCommit, onTap }: SheetDragOptions) {
    const distancePx = useSignal<number | null>(null);
    const dragRef = useRef<{
        pointerID: number;
        startX: number;
        startY: number;
        samples: { y: number; time: number }[];
    } | null>(null);
    const didDrag = useRef(false);
    const directionSign = direction === 'down' ? 1 : -1;

    // 開閉状態や実行中の制約が外から変わった場合も、次の操作は新しい状態から始める
    useEffect(() => {
        dragRef.current = null;
        distancePx.value = null;
    }, [direction, isEnabled, distancePx]);

    /**
     * 移動量と、指を離す直前の速度を求める。
     * @param event 移動または終了のポインターイベント
     * @returns 縦横の移動量と速度。追跡中のポインター以外では null
     */
    function trackPointer(event: PointerEvent<HTMLElement>) {
        const drag = dragRef.current;
        if (isEnabled === false || drag === null || drag.pointerID !== event.pointerId) {
            return null;
        }

        const horizontalPx = Math.abs(event.clientX - drag.startX);
        const verticalPx = (event.clientY - drag.startY) * directionSign;
        // 一度つまみを動かしたら、元の位置まで戻してもクリックによる開閉は行わない
        if (Math.max(horizontalPx, Math.abs(verticalPx)) >= TAP_SLOP_PX) {
            didDrag.current = true;
        }

        // 指を止めたあとに離した場合は、止める前の速度をフリックの判定から外す
        drag.samples = drag.samples.filter(sample => event.timeStamp - sample.time <= VELOCITY_WINDOW_MS);
        const oldest = drag.samples[0];
        drag.samples.push({ y: event.clientY, time: event.timeStamp });
        const elapsedMs = oldest === undefined ? 0 : event.timeStamp - oldest.time;
        const velocity = oldest !== undefined && elapsedMs > 0
            ? (event.clientY - oldest.y) * directionSign / elapsedMs
            : 0;
        return { horizontalPx, verticalPx, velocity };
    }

    /**
     * ポインターの追跡を取り消して、シートを元の位置へ戻す。
     * @param event ポインターの追跡が中断されたイベント
     */
    function cancelDrag(event: PointerEvent<HTMLElement>) {
        if (dragRef.current?.pointerID === event.pointerId) {
            dragRef.current = null;
            distancePx.value = null;
        }
    }

    return {
        distancePx,
        dragHandlers: {
            onPointerDown(event: PointerEvent<HTMLElement>) {
                // 最初の指またはマウスの主ボタンで始めた操作を、つまみの外でも追跡する
                if (isEnabled === false || event.isPrimary === false || event.button !== 0 || dragRef.current !== null) {
                    return;
                }
                event.currentTarget.setPointerCapture(event.pointerId);
                dragRef.current = {
                    pointerID: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    samples: [{ y: event.clientY, time: event.timeStamp }],
                };
                didDrag.current = false;
                distancePx.value = 0;
            },
            onPointerMove(event: PointerEvent<HTMLElement>) {
                const movement = trackPointer(event);
                if (movement !== null) {
                    distancePx.value = Math.max(0, movement.verticalPx);
                }
            },
            onPointerUp(event: PointerEvent<HTMLElement>) {
                const movement = trackPointer(event);
                if (movement === null) {
                    return;
                }
                dragRef.current = null;
                distancePx.value = null;

                // 横方向に手が滑った場合は戻し、縦に十分引いた場合か短く速く引いた場合に開閉する
                const { horizontalPx, verticalPx, velocity } = movement;
                const isFlick = verticalPx >= MIN_FLICK_DISTANCE_PX && velocity >= FLICK_SPEED_PX_PER_MS;
                if (verticalPx >= horizontalPx && (verticalPx >= DRAG_DISTANCE_PX || isFlick)) {
                    onCommit(verticalPx);
                }
            },
            onPointerCancel: cancelDrag,
            onLostPointerCapture: cancelDrag,
        },
        onClick(event: MouseEvent<HTMLElement>) {
            // キーボードからのクリックと、指をほとんど動かさずに離したクリックで開閉する
            if (isEnabled === true && (event.detail === 0 || didDrag.current === false)) {
                onTap?.();
            }
        },
    };
}
