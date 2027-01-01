import { Modal, useModalContext } from '@heroui/react';
import { useSignal } from '@preact/signals-react';

import { useMediaQuery } from '~/hooks/useMediaQuery';
import { useSheetDrag } from '~/hooks/useSheetDrag';

import styles from './AppModal.module.scss';
import handleStyles from './SheetDragHandle.module.scss';

import type { ModalProps } from '@heroui/react';
import type { ComponentPropsWithRef } from 'react';


/** モーダルを下端から出るボトムシートとして表示する幅 (スマホ) */
export const SHEET_MEDIA_QUERY = '(max-width: 767px)';

/** ボトムシートを下から滑り込ませ、下へ滑らせて閉じるアニメーション */
const SHEET_MOTION_PROPS: ModalProps['motionProps'] = {
    variants: {
        enter: {
            y: 0,
            opacity: 1,
            transition: { duration: 0.32, ease: [0.32, 0.72, 0, 1] },
        },
        exit: {
            y: '100%',
            opacity: 1,
            transition: { duration: 0.24, ease: [0.4, 0, 1, 1] },
        },
    },
};

interface AppModalProps extends Omit<ModalProps, 'backdrop'> {
    /**
     * ボトムシートの高さの決め方
     *
     * auto は中身に合わせて伸び、上限で本文がスクロールする。full は上端に背景を少し残して最大まで広げる (一覧や差分のように中身が主役の画面向け)。
     */
    sheetHeight?: 'auto' | 'full';
}


/**
 * PC では中央のダイアログ、スマホでは下端から出るボトムシートとして表示するモーダル
 *
 * スマホ幅では HeroUI の Modal を、上端に背景が少し透ける高さ・上端だけの角丸・つまみ・safe-area 分の下余白を持つシートへ揃え、
 * 本文は常にシートの中でスクロールさせる。どちらの幅でも背景はぼかさず、暗くするだけにする。
 */
export function AppModal({ sheetHeight = 'auto', classNames, ...props }: AppModalProps) {
    const isSheet = useMediaQuery(SHEET_MEDIA_QUERY);

    // PC 幅では従来どおり中央に出すダイアログのまま使う
    if (isSheet === false) {
        return <Modal {...props} backdrop="opaque" classNames={classNames} />;
    }

    return (
        <Modal
            {...props}
            backdrop="opaque"
            as={AppModalSheet}
            placement="bottom"
            radius="none"
            scrollBehavior="inside"
            motionProps={SHEET_MOTION_PROPS}
            classNames={{
                ...classNames,
                wrapper: [classNames?.wrapper ?? '', 'items-end overflow-hidden'].join(' '),
                base: [
                    classNames?.base ?? '',
                    styles['app-sheet'],
                    'm-0 sm:m-0 w-full max-w-none rounded-t-2xl border-t border-app shadow-large',
                    'max-h-[calc(100%_-_48px)] pb-[env(safe-area-inset-bottom)]',
                    sheetHeight === 'full' ? 'h-[calc(100%_-_48px)]' : '',
                ].join(' '),
                // 見出しは右上の閉じるボタンと重ならないよう右側を空ける
                header: [classNames?.header ?? '', styles['app-sheet__header'], 'px-4 pb-2.5 pt-1.5 pe-12'].join(' '),
                body: [classNames?.body ?? '', 'px-4'].join(' '),
                footer: [classNames?.footer ?? '', styles['app-sheet__footer'], 'px-4 pb-3 pt-2.5'].join(' '),
                closeButton: [classNames?.closeButton ?? '', 'top-2.5 end-2'].join(' '),
            }}
        />
    );
}

/**
 * HeroUI のダイアログに、スマホ用のつまみとドラッグによる移動を加える。
 * @param props HeroUI が生成したダイアログの属性と内容
 * @returns シートのダイアログ要素
 */
function AppModalSheet({ children, style, ...props }: ComponentPropsWithRef<'section'>) {
    const { isDismissable, isOpen, onClose } = useModalContext();
    const isEnabled = isOpen === true && isDismissable === true;
    const dismissDistancePx = useSignal(0);
    const { distancePx, dragHandlers } = useSheetDrag({
        direction: 'down',
        isEnabled,
        onCommit: (distance) => {
            // 指を離した位置から、HeroUI の閉じるアニメーションで下端より外へ移動する
            dismissDistancePx.value = distance;
            onClose();
        },
    });
    const offsetPx = distancePx.value ?? dismissDistancePx.value;
    const handleClassName = [
        handleStyles['sheet-drag-handle'],
        isEnabled === true ? handleStyles['sheet-drag-handle--enabled'] : '',
    ].join(' ');

    return (
        <section
            {...props}
            data-sheet-draggable={isEnabled === true ? '' : undefined}
            data-sheet-dragging={distancePx.value !== null ? '' : undefined}
            style={offsetPx > 0 ? { ...style, translate: `0 ${offsetPx}px` } : style}
            onPointerDownCapture={(event) => {
                props.onPointerDownCapture?.(event);
                const target = event.target;
                if (event.defaultPrevented === true || !(target instanceof Element)) {
                    return;
                }
                // シート上端のつまみと見出しをドラッグできる。見出し内のボタンなどはそのまま操作できる
                const area = target.closest(`.${handleStyles['sheet-drag-handle']}, .${styles['app-sheet__header']}`);
                if (area?.parentElement === event.currentTarget && target.closest('button, a, input, select, textarea, [role="button"]') === null) {
                    dragHandlers.onPointerDown(event);
                }
            }}
            onPointerMove={dragHandlers.onPointerMove}
            onPointerUp={dragHandlers.onPointerUp}
            onPointerCancel={dragHandlers.onPointerCancel}
            onLostPointerCapture={dragHandlers.onLostPointerCapture}
        >
            <div aria-hidden="true" className={handleClassName} />
            {children}
        </section>
    );
}
