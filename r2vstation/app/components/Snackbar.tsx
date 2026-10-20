import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect } from 'react';

import { useSnackbar } from '~/contexts/snackbar';

import styles from './Snackbar.module.scss';


/**
 * 画面の下端の中央に、下から上へ積み上げて表示するスナックバー
 *
 * スマホでは、下端にある下のナビゲーションやフォームのシート (data-snackbar-anchor の印を付けた要素) の上に出す。
 */
export default function Snackbar() {
    const { snackbars } = useSnackbar();
    const bottomOffset = useSignal(0);
    // 出す範囲の左右の余白 (data-snackbar-area の印を付けた列があれば、その列の中で中央に出す)
    const sideInsets = useSignal({ left: 0, right: 0 });

    // 下端にある要素の高さや列の幅が変わる (シートの開閉・画面の回転・列の幅の変更) たびに、重ならない位置を測り直す
    useEffect(() => {
        /**
         * 印の付いた要素のうち最も高い位置にある上端までの高さと、出す列の左右の余白を求める
         */
        const measure = () => {
            let offset = 0;
            for (const element of document.querySelectorAll<HTMLElement>('[data-snackbar-anchor]')) {
                const rect = element.getBoundingClientRect();
                // 隠れている要素 (畳んだシートの中のフォームなど) は高さが 0 になるので数えない
                if (rect.height > 0) {
                    offset = Math.max(offset, window.innerHeight - rect.top);
                }
            }
            bottomOffset.value = offset;
            const area = document.querySelector<HTMLElement>('[data-snackbar-area]')?.getBoundingClientRect();
            sideInsets.value = area !== undefined && area.width > 0
                ? { left: area.left, right: window.innerWidth - area.right }
                : { left: 0, right: 0 };
        };
        const resizeObserver = new ResizeObserver(measure);
        /**
         * 印の付いた要素を見張り直す (画面を移ると要素が入れ替わるため)
         */
        const observeAnchors = () => {
            resizeObserver.disconnect();
            for (const element of document.querySelectorAll<HTMLElement>('[data-snackbar-anchor], [data-snackbar-area]')) {
                resizeObserver.observe(element);
            }
            measure();
        };
        observeAnchors();
        const mutationObserver = new MutationObserver(observeAnchors);
        mutationObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-snackbar-anchor', 'data-snackbar-area', 'hidden'] });
        window.addEventListener('resize', measure);
        return () => {
            resizeObserver.disconnect();
            mutationObserver.disconnect();
            window.removeEventListener('resize', measure);
        };
    }, [bottomOffset, sideInsets]);

    const renderSnackbar = (snackbar: (typeof snackbars)[number]) => (
        <div
            key={snackbar.id}
            aria-atomic="true"
            className={[
                styles['snackbar'],
                styles[`snackbar--${snackbar.level}`],
                snackbar.showing === true ? styles['snackbar--showing'] : '',
                snackbar.destroying === true ? styles['snackbar--destroying'] : '',
            ].join(' ')}
        >
            <div className={styles['snackbar__content']}>
                {/* level に応じたアイコンを表示する */}
                {snackbar.level === 'success' && (
                    <Icon icon="material-symbols:check-circle" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'warning' && (
                    <Icon icon="material-symbols:warning" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'error' && (
                    <Icon icon="material-symbols:error" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'info' && (
                    <Icon icon="material-symbols:info" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                <div className={styles['snackbar__body']}>
                    <div className={styles['snackbar__text']}>
                        {snackbar.text.split('\n').map((line, index) => (
                            <p key={index}>{line}</p>
                        ))}
                    </div>
                    {/* その場で選べる操作は本文の下に並べ、閉じるボタンの位置を動かさない */}
                    {snackbar.actions.length > 0 && (
                        <div className={styles['snackbar__actions']}>
                            {snackbar.actions.map(action => (
                                <Button
                                    key={action.label}
                                    variant="flat"
                                    size="sm"
                                    className={styles['snackbar__action']}
                                    startContent={<Icon icon={action.icon} width={18} height={18} noobserver />}
                                    onPress={() => {
                                        void (async () => {
                                            await action.onPress();
                                            await snackbar.hide();
                                        })();
                                    }}
                                >
                                    {action.label}
                                </Button>
                            ))}
                        </div>
                    )}
                </div>
            </div>
            <Button
                className={styles['snackbar__close']}
                variant="light"
                startContent={<Icon icon="material-symbols:close" width={20} height={20} noobserver />}
                onPress={() => snackbar.hide()}
            >
                閉じる
            </Button>
        </div>
    );

    return (
        <div
            className={styles['snackbar-container']}
            style={{ '--snackbar-bottom-offset': `${bottomOffset.value}px`, left: sideInsets.value.left, right: sideInsets.value.right } as React.CSSProperties}
        >
            <div className={styles['snackbar-region']} aria-live="assertive">
                {snackbars.filter((snackbar) => snackbar.level === 'error').map(renderSnackbar)}
            </div>
            <div className={styles['snackbar-region']} aria-live="polite">
                {snackbars.filter((snackbar) => snackbar.level !== 'error').map(renderSnackbar)}
            </div>
        </div>
    );
}
