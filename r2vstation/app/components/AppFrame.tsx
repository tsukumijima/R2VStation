import { Icon } from '@iconify-icon/react';
import { useEffect } from 'react';
import { useLocation, useNavigate, useRouteLoaderData } from 'react-router';

import { AppLogo } from '~/components/AppLogo';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { hasRestoredLastLocation, lastActiveProjectId, lastSessionPathByProject } from '~/stores/navigation';

import styles from './AppFrame.module.scss';

import type { ReactNode } from 'react';
import type { RootLoaderData } from '~/.server/route-handlers';


/** PC の左端の列の幅 (px)。AppFrame.module.scss の値と揃え、画面の列の幅の計算から差し引く */
export const APP_FRAME_RAIL_PX = 80;

/** 全体のナビゲーションの場所 */
type FrameSection = 'vcon' | 'sessions' | 'materials' | 'projects' | 'library';

interface NavEntry {
    key: FrameSection;
    label: string;
    icon: string;
}

/** 作品を開いているときに上部へ並べる制作セクション */
const PROJECT_SECTIONS: NavEntry[] = [
    { key: 'vcon', label: 'Vコンテ', icon: 'solar:clapperboard-edit-linear' },
    { key: 'sessions', label: 'セッション', icon: 'solar:clapperboard-play-linear' },
    { key: 'materials', label: '素材', icon: 'solar:magic-stick-3-linear' },
];

/** 作品をまたぐグローバルセクション */
const GLOBAL_SECTIONS: NavEntry[] = [
    { key: 'projects', label: '作品', icon: 'solar:folder-with-files-linear' },
    { key: 'library', label: 'ライブラリ', icon: 'solar:library-linear' },
];


/**
 * URL から開いている作品の識別子を取り出す
 *
 * @param pathname URL のパス
 * @returns 作品 ID (作品外の URL なら null)
 */
function projectIdOf(pathname: string): string | null {
    const match = /^\/projects\/([^/]+)/.exec(pathname);
    return match !== null ? decodeURIComponent(match[1]) : null;
}

/**
 * いまの URL がどのナビゲーション場所に属するかを返す
 *
 * @param pathname URL のパス
 * @returns 全体のナビゲーションの場所
 */
function sectionOf(pathname: string): FrameSection {
    if (pathname.startsWith('/library')) {
        return 'library';
    }
    if (/^\/projects\/[^/]+\/vcon(\/|$)/.test(pathname)) {
        return 'vcon';
    }
    if (/^\/projects\/[^/]+\/materials(\/|$)/.test(pathname)) {
        return 'materials';
    }
    if (/^\/projects\/[^/]+(\/|$)/.test(pathname)) {
        return 'sessions';
    }
    return 'projects';
}

/**
 * セッション詳細の URL かを返す (スマホではセッションの中で全体のナビゲーションを出さない)
 *
 * @param pathname URL のパス
 * @returns セッション詳細の中なら true
 */
function isInSession(pathname: string): boolean {
    return /^\/projects\/[^/]+\/sessions\//.test(pathname);
}


/**
 * 全画面に共通の枠
 *
 * PC は左端の縦バーに、作品を開いているときは「Vコンテ」「セッション」「素材」を上段、
 * 「作品」「ライブラリ」を下段に並べる。スマホは下端のタブで切り替える。
 * 起動して最初に作品の一覧を開いたときは、前回の作品の Vコンテ画面を開き直す。
 *
 * @param props.children 画面の本体
 * @returns 共通フレーム
 */
export function AppFrame({ children }: { children: ReactNode }) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const location = useLocation();
    const navigate = useNavigate();
    const rootData = useRouteLoaderData<RootLoaderData>('root');
    const lastLocation = rootData?.lastLocation ?? null;
    const current = sectionOf(location.pathname);
    const routeProjectId = projectIdOf(location.pathname);
    const activeProjectId = routeProjectId ?? lastActiveProjectId.value ?? lastLocation?.projectID ?? null;

    // 起動して最初に開いた画面が作品の一覧なら、前回の作品の Vコンテ画面へ移る (1回の起動につき1回だけ)
    useEffect(() => {
        if (hasRestoredLastLocation.peek() === true) {
            return;
        }
        hasRestoredLastLocation.value = true;
        if (window.location.pathname === '/' && lastLocation !== null) {
            lastActiveProjectId.value = lastLocation.projectID;
            navigate(`/projects/${encodeURIComponent(lastLocation.projectID)}/vcon`, { replace: true });
        }
    }, [lastLocation, navigate]);

    // 作品を開いたら直近の作品 ID とセッション URL を記憶する
    useEffect(() => {
        if (routeProjectId !== null) {
            lastActiveProjectId.value = routeProjectId;
            if (current === 'sessions') {
                lastSessionPathByProject.value = {
                    ...lastSessionPathByProject.peek(),
                    [routeProjectId]: location.pathname + location.search,
                };
            }
        }
    }, [routeProjectId, current, location.pathname, location.search]);

    /**
     * 指定したナビゲーションセクションへ遷移する
     *
     * @param section 移る先
     */
    const open = (section: FrameSection) => {
        if (section === current && (section !== 'sessions' || routeProjectId === activeProjectId)) {
            return;
        }
        // テイクの選択は replaceState で URL を変えるので、離れる直前の実際の URL を戻り先にする
        if (current === 'sessions' && routeProjectId !== null) {
            lastSessionPathByProject.value = {
                ...lastSessionPathByProject.peek(),
                [routeProjectId]: window.location.pathname + window.location.search,
            };
        }

        if (section === 'projects') {
            navigate('/');
            return;
        }
        if (section === 'library') {
            navigate('/library');
            return;
        }
        if (activeProjectId === null) {
            navigate('/');
            return;
        }
        const encodedProjectId = encodeURIComponent(activeProjectId);
        if (section === 'vcon') {
            navigate(`/projects/${encodedProjectId}/vcon`);
            return;
        }
        if (section === 'materials') {
            navigate(`/projects/${encodedProjectId}/materials`);
            return;
        }
        const rememberedSessionPath = lastSessionPathByProject.peek()[activeProjectId];
        navigate(rememberedSessionPath ?? `/projects/${encodedProjectId}`);
    };

    /**
     * ナビゲーションボタンを描画する
     *
     * @param section 項目定義
     * @returns ボタン要素
     */
    const renderItem = (section: NavEntry) => (
        <button
            key={section.key}
            type="button"
            className={[styles['app-frame__item'], section.key === current ? styles['app-frame__item--active'] : ''].join(' ')}
            aria-current={section.key === current ? 'page' : undefined}
            onClick={() => open(section.key)}
        >
            <Icon icon={section.icon} width="22" />
            <span className={styles['app-frame__label']}>{section.label}</span>
        </button>
    );

    const mobileSections: NavEntry[] = activeProjectId !== null
        ? [...PROJECT_SECTIONS, { key: 'library', label: 'ライブラリ', icon: 'solar:library-linear' }]
        : GLOBAL_SECTIONS;

    const isTabsShown = isDesktop === false && isInSession(location.pathname) === false;

    // PC とスマホで画面の部分は同じ位置に置き、幅が境目をまたいでも作り直さない (保存待ちの入力を失わないため)
    return (
        <div className={isDesktop === true ? styles['app-frame'] : styles['app-frame-mobile']}>
            {isDesktop === true && (
                <nav className={styles['app-frame__rail']} aria-label="R2VStation のナビゲーション">
                    <button
                        type="button"
                        className={styles['app-frame__brand']}
                        aria-label={activeProjectId !== null ? '現在の作品の Vコンテへ' : '作品の一覧へ'}
                        onClick={() => open(activeProjectId !== null ? 'vcon' : 'projects')}
                    >
                        <AppLogo size={34} />
                        <span className={styles['app-frame__brand-name']}>R2VStation</span>
                    </button>
                    {activeProjectId !== null && (
                        <>
                            <div className={styles['app-frame__group']}>
                                {PROJECT_SECTIONS.map(renderItem)}
                            </div>
                            <div className={styles['app-frame__divider']} role="separator" />
                        </>
                    )}
                    <div className={styles['app-frame__group']}>
                        {GLOBAL_SECTIONS.map(renderItem)}
                    </div>
                </nav>
            )}
            <div className={isDesktop === true ? styles['app-frame__content'] : styles['app-frame-mobile__content']}>{children}</div>
            {isTabsShown === true && (
                <nav className={styles['app-frame-mobile__tabs']} aria-label="R2VStation のナビゲーション" data-snackbar-anchor="">
                    {mobileSections.map(renderItem)}
                </nav>
            )}
        </div>
    );
}
