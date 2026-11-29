import { useSignal } from '@preact/signals-react';
import { useEffect, useSyncExternalStore } from 'react';

import { APP_FRAME_RAIL_PX } from '~/components/AppFrame';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import Utils from '~/utils';

import styles from './AppShell.module.scss';

import type { ReactNode } from 'react';


/** 左のセッション一覧の幅の最小値・既定値・最大値 (px) */
export const SESSION_PANE_MIN_PX = 180;
export const SESSION_PANE_PX = 240;
export const SESSION_PANE_MAX_PX = 420;

/** フォーム (参照・プロンプト・生成バー) の最小幅と既定値 (px)。プロンプトが読める幅を残す */
const FORM_PANE_MIN_PX = 360;
export const FORM_PANE_DEFAULT_PX = 520;

/** 結果の流れと地図に必ず残す幅 (px)。結果の流れを最も広く取るため、フォームより先に確保する */
const MAIN_PANE_MIN_PX = 620;

/** セッションの一覧を既定で開いておく画面の幅 (px)。これより狭いと、結果の流れの幅を優先して畳む */
const SESSION_PANE_AUTO_OPEN_MIN_PX = 1440;


interface AppShellProps {
    /** 左のセッションの一覧 */
    sessionPane: ReactNode;
    /** セッションの一覧を畳むか (null は画面の幅に任せる) */
    isSessionPaneCollapsed: boolean | null;
    /** 中央のフォーム (参照・プロンプト・生成バー)。null ならセッションを開いていない作品のホーム */
    formPane: ReactNode | null;
    /** 右の結果の流れと地図 (作品のホームでは案内) */
    mainPane: ReactNode;
    /** スマホで出す中身 (作品のホームならセッションの一覧、セッションなら見出しと結果の流れとフォームのシート) */
    mobileContent: ReactNode;
    /** 保存されているセッション一覧の幅 (px) */
    sessionPaneWidthPx?: number;
    /** ドラッグで確定したセッション一覧の幅を通知する (UI ステートへの保存用) */
    onSessionWidthCommit?: (widthPx: number) => void;
    /** 保存されているフォームの幅 (px) */
    formPaneWidthPx?: number;
    /** ドラッグで確定したフォームの幅を通知する (UI ステートへの保存用) */
    onFormWidthCommit: (widthPx: number) => void;
}


/**
 * ウィンドウの幅を購読する
 *
 * @param onChange 幅が変わったときに呼ぶ関数
 * @returns 購読の解除
 */
function subscribeWindowWidth(onChange: () => void): () => void {
    window.addEventListener('resize', onChange);
    return () => window.removeEventListener('resize', onChange);
}

/**
 * セッションの一覧を畳むかを決める (利用者が選んでいなければ画面の幅で決める)
 *
 * @param choice 利用者の選択 (null は未選択)
 * @param windowWidth ウィンドウの幅 (px)
 * @returns 畳むなら true
 */
export function resolveSessionPaneCollapsed(choice: boolean | null, windowWidth: number): boolean {
    return choice ?? windowWidth < SESSION_PANE_AUTO_OPEN_MIN_PX;
}

/**
 * ウィンドウの幅を返し、変化に追随する
 *
 * @returns ウィンドウの幅 (px)
 */
export function useWindowWidth(): number {
    return useSyncExternalStore(subscribeWindowWidth, () => window.innerWidth, () => 1680);
}


/**
 * 生成画面の配置
 *
 * PC は左から、セッションの一覧 (畳める) | フォーム | 結果の流れと地図、の順に並べ、結果の流れを最も広く取る。
 * フォームの右端をドラッグして幅を変えられる。スマホは渡された中身をそのまま出す。
 * 部品はどちらの配置でも1回だけ描く。
 */
export function AppShell({
    sessionPane,
    isSessionPaneCollapsed,
    formPane,
    mainPane,
    mobileContent,
    sessionPaneWidthPx = SESSION_PANE_PX,
    onSessionWidthCommit,
    formPaneWidthPx = FORM_PANE_DEFAULT_PX,
    onFormWidthCommit,
}: AppShellProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const windowWidth = useWindowWidth();
    const sessionWidth = useSignal(sessionPaneWidthPx);
    const formWidth = useSignal(formPaneWidthPx);
    const isResizing = useSignal(false);

    // 保存されていた幅が後から届いたとき (loader の読み直し) に追随する
    useEffect(() => {
        sessionWidth.value = sessionPaneWidthPx;
    }, [sessionPaneWidthPx, sessionWidth]);
    useEffect(() => {
        formWidth.value = formPaneWidthPx;
    }, [formPaneWidthPx, formWidth]);

    if (isDesktop === false) {
        return <div className={styles['app-shell-mobile']}>{mobileContent}</div>;
    }

    // 左端の全体のナビゲーションを除いた幅を、セッション一覧・フォーム・結果の流れで分け合う
    const isCollapsed = resolveSessionPaneCollapsed(isSessionPaneCollapsed, windowWidth);
    const sessionMax = Math.min(SESSION_PANE_MAX_PX, Math.max(SESSION_PANE_MIN_PX, windowWidth - APP_FRAME_RAIL_PX - (formPane !== null ? FORM_PANE_MIN_PX : 0) - MAIN_PANE_MIN_PX));
    const effectiveSessionWidth = Utils.clamp(sessionWidth.value, SESSION_PANE_MIN_PX, sessionMax);
    const restWidth = windowWidth - APP_FRAME_RAIL_PX - (isCollapsed === true ? 0 : effectiveSessionWidth);
    const formMaximum = Math.max(FORM_PANE_MIN_PX, restWidth - MAIN_PANE_MIN_PX);
    const effectiveFormWidth = Utils.clamp(formWidth.value, FORM_PANE_MIN_PX, formMaximum);

    return (
        <div className={styles['app-shell']}>
            <aside
                className={[
                    styles['app-shell__pane'],
                    styles['app-shell__pane--session'],
                    isCollapsed === true ? styles['app-shell__pane--collapsed'] : '',
                    isResizing.value === true ? styles['app-shell__pane--resizing'] : '',
                ].join(' ')}
                style={{ width: isCollapsed === true ? 0 : effectiveSessionWidth }}
                aria-hidden={isCollapsed === true ? true : undefined}
            >
                <div className={styles['app-shell__pane-inner']} style={{ width: effectiveSessionWidth }}>
                    {sessionPane}
                </div>
                {isCollapsed === false && (
                    <ListPaneResizeHandle
                        widthPx={effectiveSessionWidth}
                        minWidthPx={SESSION_PANE_MIN_PX}
                        maxWidthPx={sessionMax}
                        restMinWidthPx={(formPane !== null ? FORM_PANE_MIN_PX : 0) + MAIN_PANE_MIN_PX}
                        ariaLabel="セッション一覧の幅を調整"
                        onDraggingChange={(dragging) => {
                            isResizing.value = dragging;
                        }}
                        onWidthChange={(widthPx) => {
                            sessionWidth.value = widthPx;
                        }}
                        onWidthCommit={(widthPx) => {
                            onSessionWidthCommit?.(widthPx);
                        }}
                    />
                )}
            </aside>
            {formPane !== null && (
                <section className={[styles['app-shell__pane'], styles['app-shell__pane--form']].join(' ')} style={{ width: effectiveFormWidth }}>
                    {formPane}
                    <ListPaneResizeHandle
                        widthPx={effectiveFormWidth}
                        minWidthPx={FORM_PANE_MIN_PX}
                        restMinWidthPx={MAIN_PANE_MIN_PX}
                        ariaLabel="フォームと結果の流れの幅を調整"
                        onDraggingChange={(dragging) => {
                            isResizing.value = dragging;
                        }}
                        onWidthChange={(widthPx) => {
                            formWidth.value = widthPx;
                        }}
                        onWidthCommit={onFormWidthCommit}
                    />
                </section>
            )}
            {/* スナックバーは結果の流れの列の中で中央に出し、左のフォームの生成ボタンを隠さない */}
            <main className={[styles['app-shell__pane'], styles['app-shell__pane--main']].join(' ')} data-snackbar-area="">
                {mainPane}
            </main>
        </div>
    );
}
