import { useSignal } from '@preact/signals-react';
import { useEffect, useSyncExternalStore } from 'react';

import { APP_FRAME_RAIL_PX } from '~/components/AppFrame';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import Utils from '~/utils';

import styles from './AppShell.module.scss';

import type { ReactNode } from 'react';


/** 左のセッション一覧の幅の範囲と既定値 (px) */
const SESSION_PANE_MIN_PX = 200;
const SESSION_PANE_MAX_PX = 320;
export const SESSION_PANE_DEFAULT_PX = 240;

/** 中央の編集の最小幅と既定値 (px)。プロンプトが読める幅を残す */
const EDITOR_PANE_MIN_PX = 380;
export const EDITOR_PANE_DEFAULT_PX = 640;

/** 右のテイクに必ず残す幅 (px)。プレビューとテイクの列が並ぶ最小の幅 */
const TAKE_PANE_MIN_PX = 420;

/** スマホのセッションの面 */
export type MobileTab = 'editor' | 'takes';


interface AppShellProps {
    /** 左の列 (スマホは作品の画面として、この列だけを出す) */
    sessionPane: ReactNode;
    /** 中央の列 (スマホは「編集」の面) */
    editorPane: ReactNode;
    /** 右の列 (スマホは「テイク」の面) */
    takePane: ReactNode;
    /** スマホのセッションの上端 (作品名・セッション名・面の切り替え)。null なら作品の画面としてセッションの一覧を出す */
    mobileHeader: ReactNode | null;
    /** 保存されている左の列の幅 (px) */
    sessionPaneWidthPx?: number;
    /** 保存されている中央の列の幅 (px) */
    editorPaneWidthPx?: number;
    /** ドラッグで確定した列の幅を通知する (UI ステートへの保存用) */
    onPaneWidthsCommit: (widths: { sessionPaneWidthPx: number; editorPaneWidthPx: number }) => void;
    /** スマホで表示しているセッションの面 */
    mobileTab: MobileTab;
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
 * 生成画面の配置
 *
 * PC は左にセッション、中央にプロンプトと参照、右にテイクの3列で、列の境目をドラッグして幅を変えられる。
 * スマホは、セッションを開いていなければ作品の画面としてセッションの一覧を、開いていれば上端で切り替える編集かテイクの面を出す。
 * 部品はどちらの配置でも1回だけ描く。
 */
export function AppShell({
    sessionPane,
    editorPane,
    takePane,
    mobileHeader,
    sessionPaneWidthPx = SESSION_PANE_DEFAULT_PX,
    editorPaneWidthPx = EDITOR_PANE_DEFAULT_PX,
    onPaneWidthsCommit,
    mobileTab,
}: AppShellProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    // 左端の全体のナビゲーションの列を除いた、3列で分け合える幅
    const windowWidth = useSyncExternalStore(subscribeWindowWidth, () => window.innerWidth, () => 1680) - APP_FRAME_RAIL_PX;
    const sessionWidth = useSignal(sessionPaneWidthPx);
    const editorWidth = useSignal(editorPaneWidthPx);

    // 保存されていた幅が後から届いたとき (loader の読み直し) に追随する
    useEffect(() => {
        sessionWidth.value = sessionPaneWidthPx;
    }, [sessionPaneWidthPx, sessionWidth]);
    useEffect(() => {
        editorWidth.value = editorPaneWidthPx;
    }, [editorPaneWidthPx, editorWidth]);

    // 広い画面で保存した幅を狭い画面で開いても、右のテイクの最小幅を残す
    const effectiveSessionWidth = Utils.clamp(sessionWidth.value, SESSION_PANE_MIN_PX, SESSION_PANE_MAX_PX);
    const editorMaximum = Math.max(EDITOR_PANE_MIN_PX, windowWidth - effectiveSessionWidth - TAKE_PANE_MIN_PX);
    const effectiveEditorWidth = Utils.clamp(editorWidth.value, EDITOR_PANE_MIN_PX, editorMaximum);

    // スマホは表示中の面だけを描く (セッションの面の切り替えは上端、作品をまたぐ移動は全体のナビゲーション)
    if (isDesktop === false) {
        return (
            <div className={styles['app-shell-mobile']}>
                {mobileHeader}
                <main className={styles['app-shell-mobile__content']}>{mobileHeader === null ? sessionPane : mobileTab === 'editor' ? editorPane : takePane}</main>
            </div>
        );
    }

    return (
        <div className={styles['app-shell']}>
            <aside className={styles['app-shell__pane']} style={{ width: effectiveSessionWidth }}>
                {sessionPane}
                <ListPaneResizeHandle
                    widthPx={effectiveSessionWidth}
                    minWidthPx={SESSION_PANE_MIN_PX}
                    restMinWidthPx={Math.max(windowWidth - SESSION_PANE_MAX_PX, EDITOR_PANE_MIN_PX + TAKE_PANE_MIN_PX)}
                    ariaLabel="セッション一覧の幅を調整"
                    onWidthChange={(widthPx) => {
                        sessionWidth.value = widthPx;
                    }}
                    onWidthCommit={(widthPx) => onPaneWidthsCommit({ sessionPaneWidthPx: widthPx, editorPaneWidthPx: effectiveEditorWidth })}
                />
            </aside>
            <section className={[styles['app-shell__pane'], styles['app-shell__pane--editor']].join(' ')} style={{ width: effectiveEditorWidth }}>
                {editorPane}
                <ListPaneResizeHandle
                    widthPx={effectiveEditorWidth}
                    minWidthPx={EDITOR_PANE_MIN_PX}
                    restMinWidthPx={TAKE_PANE_MIN_PX}
                    ariaLabel="編集とテイクの幅を調整"
                    onWidthChange={(widthPx) => {
                        editorWidth.value = widthPx;
                    }}
                    onWidthCommit={(widthPx) => onPaneWidthsCommit({ sessionPaneWidthPx: effectiveSessionWidth, editorPaneWidthPx: widthPx })}
                />
            </section>
            <main className={[styles['app-shell__pane'], styles['app-shell__pane--takes']].join(' ')}>
                {takePane}
            </main>
        </div>
    );
}
