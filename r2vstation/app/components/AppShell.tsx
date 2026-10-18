import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useSyncExternalStore } from 'react';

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

/** スマホの面 */
export type MobileTab = 'sessions' | 'editor' | 'takes' | 'approvals';

/** スマホの下端タブの並び */
const MOBILE_TABS: { key: MobileTab; label: string; icon: string }[] = [
    { key: 'sessions', label: 'セッション', icon: 'solar:list-linear' },
    { key: 'editor', label: '編集', icon: 'solar:pen-new-square-linear' },
    { key: 'takes', label: 'テイク', icon: 'solar:clapperboard-play-linear' },
    { key: 'approvals', label: '承認', icon: 'solar:checklist-minimalistic-linear' },
];


interface AppShellProps {
    /** 左の列 (スマホは「セッション」の面) */
    sessionPane: ReactNode;
    /** 中央の列 (スマホは「編集」の面) */
    editorPane: ReactNode;
    /** 右の列 (スマホは「テイク」の面) */
    takePane: ReactNode;
    /** スマホの「承認」の面 (PC では左の列の入口から別の画面で開く) */
    approvalPane: ReactNode;
    /** 承認待ちの件数 (スマホのタブのバッジ) */
    approvalCount: number;
    /** 保存されている左の列の幅 (px) */
    sessionPaneWidthPx?: number;
    /** 保存されている中央の列の幅 (px) */
    editorPaneWidthPx?: number;
    /** ドラッグで確定した列の幅を通知する (UI ステートへの保存用) */
    onPaneWidthsCommit: (widths: { sessionPaneWidthPx: number; editorPaneWidthPx: number }) => void;
    /** スマホで表示している面 */
    mobileTab: MobileTab;
    /** スマホの面を切り替える */
    onMobileTabChange: (tab: MobileTab) => void;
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
 * スマホは下端のタブで4つの面を切り替える。部品はどちらの配置でも1回だけ描く。
 */
export function AppShell({
    sessionPane,
    editorPane,
    takePane,
    approvalPane,
    approvalCount,
    sessionPaneWidthPx = SESSION_PANE_DEFAULT_PX,
    editorPaneWidthPx = EDITOR_PANE_DEFAULT_PX,
    onPaneWidthsCommit,
    mobileTab,
    onMobileTabChange,
}: AppShellProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const windowWidth = useSyncExternalStore(subscribeWindowWidth, () => window.innerWidth, () => 1680);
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

    // スマホは表示中の面だけを描き、下端のタブで切り替える
    if (isDesktop === false) {
        const panes: Record<MobileTab, ReactNode> = {
            sessions: sessionPane,
            editor: editorPane,
            takes: takePane,
            approvals: approvalPane,
        };
        return (
            <div className={styles['app-shell-mobile']}>
                <main className={styles['app-shell-mobile__content']}>{panes[mobileTab]}</main>
                <nav className={styles['app-shell-mobile__tabs']} aria-label="画面の切り替え">
                    {MOBILE_TABS.map(tab => (
                        <button
                            key={tab.key}
                            type="button"
                            className={[
                                styles['app-shell-mobile__tab'],
                                tab.key === mobileTab ? styles['app-shell-mobile__tab--active'] : '',
                            ].join(' ')}
                            aria-current={tab.key === mobileTab ? 'page' : undefined}
                            onClick={() => onMobileTabChange(tab.key)}
                        >
                            <span className={styles['app-shell-mobile__tab-icon']}>
                                <Icon icon={tab.icon} width="24" />
                                {/* 承認待ちがあるときだけ件数を出す */}
                                {tab.key === 'approvals' && approvalCount > 0 && (
                                    <span className={styles['app-shell-mobile__badge']}>{approvalCount}</span>
                                )}
                            </span>
                            <span>{tab.label}</span>
                        </button>
                    ))}
                </nav>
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
