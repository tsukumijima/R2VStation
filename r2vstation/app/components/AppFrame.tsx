import { Icon } from '@iconify-icon/react';
import { useEffect } from 'react';
import { useLocation, useNavigate, useRouteLoaderData } from 'react-router';

import { AppLogo } from '~/components/AppLogo';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { hasRestoredLastLocation, lastProjectsPath } from '~/stores/navigation';

import styles from './AppFrame.module.scss';

import type { ReactNode } from 'react';
import type { RootLoaderData } from '~/.server/route-handlers';


/** PC の左端の列の幅 (px)。AppFrame.module.scss の値と揃え、画面の列の幅の計算から差し引く */
export const APP_FRAME_RAIL_PX = 80;

/** 全体のナビゲーションの場所 (利用者が実際に行き来する場所だけ) */
type FrameSection = 'projects' | 'library' | 'approvals';

/** 全体のナビゲーションの並び */
const SECTIONS: { key: Exclude<FrameSection, 'approvals'>; label: string; icon: string }[] = [
    { key: 'projects', label: '作品', icon: 'solar:folder-with-files-linear' },
    { key: 'library', label: 'ライブラリ', icon: 'solar:library-linear' },
];


/**
 * いまの URL がどの場所に属するかを返す
 *
 * @param pathname URL のパス
 * @returns 全体のナビゲーションの場所
 */
function sectionOf(pathname: string): FrameSection {
    if (pathname.startsWith('/approvals')) {
        return 'approvals';
    }
    if (pathname.startsWith('/library')) {
        return 'library';
    }
    return 'projects';
}

/**
 * セッションの中の URL かを返す (スマホではセッションの中で全体のナビゲーションを出さない)
 *
 * @param pathname URL のパス
 * @returns セッションの中なら true
 */
function isInSession(pathname: string): boolean {
    return /^\/projects\/[^/]+\/sessions\//.test(pathname);
}


/**
 * AI (MCP) の予約が届いていることを知らせる印。予約が1件以上あるときだけ出し、押すと全作品の承認待ちを開く
 *
 * @param props.variant 置き場所 (PC の左端の列・スマホの下端のタブ・スマホのセッションの見出し)
 */
export function ReservationBadge({ variant }: { variant: 'rail' | 'tab' | 'header' }) {
    const navigate = useNavigate();
    const location = useLocation();
    const rootData = useRouteLoaderData<RootLoaderData>('root');
    const count = rootData?.pendingApprovalCount ?? 0;
    if (count === 0) {
        return null;
    }
    const isCurrent = sectionOf(location.pathname) === 'approvals';
    return (
        <button
            type="button"
            className={[styles['reservation-badge'], styles[`reservation-badge--${variant}`], isCurrent === true ? styles['reservation-badge--current'] : ''].join(' ')}
            aria-current={isCurrent === true ? 'page' : undefined}
            aria-label={`AI の予約が ${count} 件あります。承認待ちを開く`}
            onClick={() => navigate('/approvals')}
        >
            <Icon icon="solar:checklist-minimalistic-linear" width={variant === 'header' ? 18 : 20} />
            {/* 細い列とタブでは「AI の予約」と件数を2行に分け、語の途中で折り返さない */}
            {variant === 'header'
                ? <span>AI の予約 {count} 件</span>
                : <span className={styles['reservation-badge__label']}><span>AI の予約</span><span>{count} 件</span></span>}
        </button>
    );
}


/**
 * 全画面に共通の枠
 *
 * PC は左端の縦の列に、スマホは下端のタブに、作品とライブラリへのナビゲーションを出す。
 * スマホのセッションの中では全体のナビゲーションを出さず、見出しの戻るから作品へ戻る。
 * 起動して最初に作品の一覧を開いたときは、前回の作品とセッションを開き直す。
 */
export function AppFrame({ children }: { children: ReactNode }) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const location = useLocation();
    const navigate = useNavigate();
    const rootData = useRouteLoaderData<RootLoaderData>('root');
    const lastLocation = rootData?.lastLocation ?? null;
    const current = sectionOf(location.pathname);

    // 起動して最初に開いた画面が作品の一覧なら、前回の作品とセッションへ移る (1回の起動につき1回だけ)
    useEffect(() => {
        if (hasRestoredLastLocation.peek() === true) {
            return;
        }
        hasRestoredLastLocation.value = true;
        if (window.location.pathname === '/' && lastLocation !== null) {
            const projectPath = `/projects/${lastLocation.projectID}`;
            navigate(lastLocation.sessionID !== null ? `${projectPath}/sessions/${lastLocation.sessionID}` : projectPath, { replace: true });
        }
    }, [lastLocation, navigate]);

    // 作品の中で見ていた場所を覚え、ライブラリから「作品」に戻ったときにそこへ戻す
    useEffect(() => {
        if (sectionOf(location.pathname) === 'projects') {
            lastProjectsPath.value = location.pathname + location.search;
        }
    }, [location.pathname, location.search]);

    /**
     * 全体のナビゲーションの場所へ移る
     *
     * @param section 移る先
     */
    const open = (section: typeof SECTIONS[number]['key']) => {
        if (section === current) {
            return;
        }
        // テイクの選択は replaceState で URL を変えるので、離れる直前の実際の URL を戻り先にする
        if (current === 'projects') {
            lastProjectsPath.value = window.location.pathname + window.location.search;
        }
        // 「作品」は、いつも直前に作業していた作品の場所へ戻る (作品の一覧は作品の名前の切り替えから開く)
        navigate(section === 'projects' ? lastProjectsPath.value : '/library');
    };

    const items = SECTIONS.map(section => (
        <button
            key={section.key}
            type="button"
            className={[styles['app-frame__item'], section.key === current ? styles['app-frame__item--active'] : ''].join(' ')}
            aria-current={section.key === current ? 'page' : undefined}
            onClick={() => open(section.key)}
        >
            <Icon icon={section.icon} width="24" />
            <span className={styles['app-frame__label']}>{section.label}</span>
        </button>
    ));

    const isTabsShown = isDesktop === false && isInSession(location.pathname) === false;

    // PC とスマホで画面の部分は同じ位置に置き、幅が境目をまたいでも作り直さない (保存待ちの入力を失わないため)
    return (
        <div className={isDesktop === true ? styles['app-frame'] : styles['app-frame-mobile']}>
            {isDesktop === true && (
                <nav className={styles['app-frame__rail']} aria-label="R2VStation のナビゲーション">
                    <button type="button" className={styles['app-frame__brand']} aria-label="直前に作業していた作品へ" onClick={() => open('projects')}>
                        <AppLogo size={36} />
                        <span className={styles['app-frame__brand-name']}>R2VStation</span>
                    </button>
                    <ReservationBadge variant="rail" />
                    {items}
                </nav>
            )}
            <div className={isDesktop === true ? styles['app-frame__content'] : styles['app-frame-mobile__content']}>{children}</div>
            {isTabsShown === true && (
                <nav className={styles['app-frame-mobile__tabs']} aria-label="R2VStation のナビゲーション" data-snackbar-anchor="">
                    {items}
                    <ReservationBadge variant="tab" />
                </nav>
            )}
        </div>
    );
}
