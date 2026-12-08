import { Icon } from '@iconify-icon/react';
import { useEffect } from 'react';
import { Link, useLocation, useNavigate, useRouteLoaderData } from 'react-router';

import { AppLogo } from '~/components/AppLogo';
import { ProjectManagerModal } from '~/components/ProjectManagerModal';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { hasRestoredLastLocation, lastActiveProjectId, lastSessionPathByProject } from '~/stores/navigation';
import { isProjectManagerOpen } from '~/stores/projectManager';

import styles from './AppFrame.module.scss';

import type { ReactNode } from 'react';
import type { RootLoaderData } from '~/.server/route-handlers';


/** PC の左端の列の幅 (px)。AppFrame.module.scss の値と揃え、画面の列の幅の計算から差し引く */
export const APP_FRAME_RAIL_PX = 80;

/** 全体のナビゲーションの場所 */
// Vコンテ ('vcon') は当面の制作フローで使わないため封印している (routes.ts の ignoredRouteFiles と組で戻す)
type FrameSection = 'sessions' | 'previs' | 'materials' | 'library' | 'settings' | 'approvals';

interface NavEntry {
    key: FrameSection;
    label: string;
    icon: string;
}

/** 作品を開いているときに上部へ並べる制作セクション */
const PROJECT_SECTIONS: NavEntry[] = [
    { key: 'sessions', label: 'セッション', icon: 'solar:clapperboard-play-linear' },
    // { key: 'vcon', label: 'Vコンテ', icon: 'solar:clapperboard-edit-linear' },
    { key: 'previs', label: 'プリビズ', icon: 'solar:camera-linear' },
    { key: 'materials', label: '素材', icon: 'solar:magic-stick-3-linear' },
];

/** 作品をまたぐグローバルセクション (作品の切り替え・管理は各画面左上の作品ボタンとモーダルで行う) */
const GLOBAL_SECTIONS: NavEntry[] = [
    { key: 'library', label: 'ライブラリ', icon: 'solar:library-linear' },
    { key: 'settings', label: '設定', icon: 'solar:settings-linear' },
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
 * @returns 全体のナビゲーションの場所 (作品一覧ルートなど該当なしなら null)
 */
function sectionOf(pathname: string): FrameSection | null {
    if (pathname.startsWith('/approvals')) {
        return 'approvals';
    }
    if (pathname.startsWith('/settings')) {
        return 'settings';
    }
    if (pathname.startsWith('/library')) {
        return 'library';
    }
    // if (/^\/projects\/[^/]+\/vcon(\/|$)/.test(pathname)) {
    //     return 'vcon';
    // }
    if (/^\/projects\/[^/]+\/previs(\/|$)/.test(pathname)) {
        return 'previs';
    }
    if (/^\/projects\/[^/]+\/materials(\/|$)/.test(pathname)) {
        return 'materials';
    }
    if (/^\/projects\/[^/]+(\/|$)/.test(pathname)) {
        return 'sessions';
    }
    return null;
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
 * PC は左端の縦バーに「セッション」「プリビズ」「素材」を上段、「ライブラリ」(と予約があるときだけ「承認待ち」) を下段に並べる。
 * 作品はすべての制作画面を包含する概念のためタブには置かず、各画面左上の切替ボタンから共通の ProjectManagerModal を開く。
 * 起動時やルート (/) 訪問時は、前回または最新の作品のセッション一覧を自動で開く。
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
    const pendingApprovalCount = rootData?.pendingApprovalCount ?? 0;
    const projects = rootData?.projects ?? [];
    const candidates = rootData?.candidates ?? [];
    const current = sectionOf(location.pathname);
    const routeProjectId = projectIdOf(location.pathname);
    const latestProjectId = [...projects].sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0]?.id ?? null;
    const activeProjectId = routeProjectId ?? lastActiveProjectId.value ?? lastLocation?.projectID ?? latestProjectId;

    // ルート (/) を開いたときは、前回または最新の作品のセッション一覧へ移る (作品が0件なら作品管理モーダルを開く)
    useEffect(() => {
        if (location.pathname !== '/') {
            hasRestoredLastLocation.value = true;
            return;
        }
        const targetId = lastLocation?.projectID ?? latestProjectId;
        if (targetId !== null) {
            hasRestoredLastLocation.value = true;
            lastActiveProjectId.value = targetId;
            navigate(`/projects/${encodeURIComponent(targetId)}`, { replace: true });
        } else if (hasRestoredLastLocation.peek() === false) {
            hasRestoredLastLocation.value = true;
            isProjectManagerOpen.value = true;
        }
    }, [location.pathname, lastLocation, latestProjectId, navigate]);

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
     * 指定したナビゲーションセクションの遷移先 URL を返す
     *
     * @param section 移る先
     * @returns 遷移先のパス
     */
    const pathFor = (section: FrameSection): string => {
        if (section === 'library') {
            return '/library';
        }
        if (section === 'settings') {
            return '/settings';
        }
        if (section === 'approvals') {
            return '/approvals';
        }
        if (activeProjectId === null) {
            return '/';
        }
        const encodedProjectId = encodeURIComponent(activeProjectId);
        // if (section === 'vcon') {
        //     return `/projects/${encodedProjectId}/vcon`;
        // }
        if (section === 'previs') {
            return `/projects/${encodedProjectId}/previs`;
        }
        if (section === 'materials') {
            return `/projects/${encodedProjectId}/materials`;
        }
        const rememberedSessionPath = lastSessionPathByProject.value[activeProjectId];
        return rememberedSessionPath ?? `/projects/${encodedProjectId}`;
    };

    /**
     * 作品マネージャーで選んだ作品のセッションを開く。
     *
     * @param nextProjectId 切り替え先の作品 ID
     */
    const switchProject = (nextProjectId: string) => {
        rememberCurrentSession();
        lastActiveProjectId.value = nextProjectId;
        const remembered = lastSessionPathByProject.peek()[nextProjectId];
        navigate(remembered ?? `/projects/${encodeURIComponent(nextProjectId)}`);
    };

    /**
     * セッション画面から別セクションへ離れる直前の実際の URL (replaceState 済み) を記憶する
     */
    const rememberCurrentSession = () => {
        if (current === 'sessions' && routeProjectId !== null) {
            lastSessionPathByProject.value = {
                ...lastSessionPathByProject.peek(),
                [routeProjectId]: window.location.pathname + window.location.search,
            };
        }
    };

    /**
     * ナビゲーション項目を SPA リンクとして描画する (中クリックや右クリックで新規タブ展開も可能)
     *
     * @param section 項目定義
     * @returns リンク要素
     */
    const renderItem = (section: NavEntry) => {
        const to = pathFor(section.key);
        const isCurrentSection = section.key === current && (section.key !== 'sessions' || routeProjectId === activeProjectId);
        return (
            <Link
                key={section.key}
                to={to}
                viewTransition
                className={[styles['app-frame__item'], section.key === current ? styles['app-frame__item--active'] : ''].join(' ')}
                aria-current={section.key === current ? 'page' : undefined}
                onClick={(event) => {
                    // 通常左クリックで同じセクションを押したときだけ重複遷移を止める (修飾キーや中クリックは新規タブを許可)
                    if (isCurrentSection === true && event.metaKey === false && event.ctrlKey === false && event.shiftKey === false && event.altKey === false) {
                        event.preventDefault();
                        return;
                    }
                    rememberCurrentSession();
                }}
            >
                <Icon icon={section.icon} width="22" />
                <span className={styles['app-frame__label']}>{section.label}</span>
            </Link>
        );
    };

    const mobileSections: NavEntry[] = activeProjectId !== null
        ? [...PROJECT_SECTIONS, ...GLOBAL_SECTIONS]
        : GLOBAL_SECTIONS;

    /**
     * 承認待ちが1件以上あるときだけ出す件数バッジ付きリンク (PC 左縦バー・スマホ下端タブで共通)
     *
     * @returns 承認待ちリンク (0件なら null)
     */
    const renderApprovalItem = () => {
        if (pendingApprovalCount <= 0) {
            return null;
        }
        return (
            <Link
                to="/approvals"
                viewTransition
                className={[styles['app-frame__item'], current === 'approvals' ? styles['app-frame__item--active'] : ''].join(' ')}
                aria-current={current === 'approvals' ? 'page' : undefined}
                aria-label={`承認待ち (${pendingApprovalCount} 件)`}
                onClick={rememberCurrentSession}
            >
                <span className="relative inline-flex">
                    <Icon icon="solar:checklist-minimalistic-linear" width="22" />
                    <span className="absolute -right-2 -top-1.5 min-w-[16px] rounded-full bg-warning px-1 text-center text-[10px] font-bold leading-4 text-black tabular-nums">
                        {pendingApprovalCount}
                    </span>
                </span>
                <span className={styles['app-frame__label']}>承認待ち</span>
            </Link>
        );
    };

    const isTabsShown = isDesktop === false && isInSession(location.pathname) === false;

    // PC とスマホで画面の部分は同じ位置に置き、幅が境目をまたいでも作り直さない (保存待ちの入力を失わないため)
    return (
        <div className={isDesktop === true ? styles['app-frame'] : styles['app-frame-mobile']}>
            {isDesktop === true && (
                <nav className={styles['app-frame__rail']} aria-label="R2VStation のナビゲーション">
                    <Link
                        to={pathFor('sessions')}
                        viewTransition
                        className={styles['app-frame__brand']}
                        aria-label={activeProjectId !== null ? '現在の作品のセッションへ' : 'R2VStation'}
                        onClick={(event) => {
                            if (activeProjectId === null) {
                                event.preventDefault();
                                isProjectManagerOpen.value = true;
                                return;
                            }
                            if (current === 'sessions' && event.metaKey === false && event.ctrlKey === false && event.shiftKey === false && event.altKey === false) {
                                event.preventDefault();
                                return;
                            }
                            rememberCurrentSession();
                        }}
                    >
                        <AppLogo size={34} />
                        <span className={styles['app-frame__brand-name']}>R2VStation</span>
                    </Link>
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
                        {renderApprovalItem()}
                    </div>
                </nav>
            )}
            <div className={isDesktop === true ? styles['app-frame__content'] : styles['app-frame-mobile__content']}>{children}</div>
            {isTabsShown === true && (
                <nav className={styles['app-frame-mobile__tabs']} aria-label="R2VStation のナビゲーション" data-snackbar-anchor="">
                    {mobileSections.map(renderItem)}
                    {renderApprovalItem()}
                </nav>
            )}
            <ProjectManagerModal
                isOpen={isProjectManagerOpen.value}
                projects={projects}
                candidates={candidates}
                activeProjectId={activeProjectId}
                onOpenChange={(nextOpen) => {
                    isProjectManagerOpen.value = nextOpen;
                }}
                onSelectProject={switchProject}
                onOpenCreatedProject={(createdId) => {
                    lastActiveProjectId.value = createdId;
                    navigate(`/projects/${encodeURIComponent(createdId)}`);
                }}
            />
        </div>
    );
}
