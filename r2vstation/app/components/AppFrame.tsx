import { Icon } from '@iconify-icon/react';
import { useEffect } from 'react';
import { useLocation, useNavigate, useRouteLoaderData } from 'react-router';

import { AppLogo } from '~/components/AppLogo';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { lastProjectsPath } from '~/stores/navigation';

import styles from './AppFrame.module.scss';

import type { ReactNode } from 'react';
import type { RootLoaderData } from '~/.server/route-handlers';


/** PC の左端の列の幅 (px)。AppFrame.module.scss の値と揃え、画面の列の幅の計算から差し引く */
export const APP_FRAME_RAIL_PX = 80;

/** 全体のナビゲーションの場所 (どの画面からも1回で移れる、作品をまたぐ場所だけ) */
type FrameSection = 'projects' | 'approvals' | 'library';

/** 全体のナビゲーションの並び */
const SECTIONS: { key: FrameSection; label: string; icon: string; path: string }[] = [
    { key: 'projects', label: '作品', icon: 'solar:folder-with-files-linear', path: '/' },
    { key: 'approvals', label: '承認待ち', icon: 'solar:checklist-minimalistic-linear', path: '/approvals' },
    { key: 'library', label: 'ライブラリ', icon: 'solar:library-linear', path: '/library' },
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
 * 全画面に共通の枠
 *
 * PC は左端の縦の列に、スマホは下端のタブに、作品・承認待ち・ライブラリへのナビゲーションを出す。
 * 作品の中の場所 (セッション・素材ツール) はここに置かず、作品の画面からたどる。
 */
export function AppFrame({ children }: { children: ReactNode }) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const location = useLocation();
    const navigate = useNavigate();
    const rootData = useRouteLoaderData<RootLoaderData>('root');
    const approvalCount = rootData?.pendingApprovalCount ?? 0;
    const current = sectionOf(location.pathname);

    // 作品の中で見ていた場所を覚え、ほかの場所から「作品」に戻ったときにそこへ戻す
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
    const open = (section: typeof SECTIONS[number]) => {
        // テイクや素材の選択は replaceState で URL を変えるので、離れる直前の実際の URL を戻り先にする
        if (current === 'projects' && section.key !== 'projects') {
            lastProjectsPath.value = window.location.pathname + window.location.search;
        }
        // 作品の中にいるときの「作品」は一覧へ戻り、ほかの場所からは直前の作品の場所へ戻る
        if (section.key === 'projects' && current !== 'projects') {
            navigate(lastProjectsPath.value);
            return;
        }
        navigate(section.path);
    };

    const items = SECTIONS.map(section => (
        <button
            key={section.key}
            type="button"
            className={[styles['app-frame__item'], section.key === current ? styles['app-frame__item--active'] : ''].join(' ')}
            aria-current={section.key === current ? 'page' : undefined}
            onClick={() => open(section)}
        >
            <span className={styles['app-frame__icon']}>
                <Icon icon={section.icon} width="24" />
                {/* 承認待ちがあるときだけ件数を出す */}
                {section.key === 'approvals' && approvalCount > 0 && (
                    <span className={styles['app-frame__badge']}>{approvalCount}</span>
                )}
            </span>
            <span className={styles['app-frame__label']}>{section.label}</span>
        </button>
    ));

    // PC とスマホで画面の部分は同じ位置に置き、幅が境目をまたいでも作り直さない (保存待ちの入力を失わないため)
    return (
        <div className={isDesktop === true ? styles['app-frame'] : styles['app-frame-mobile']}>
            {isDesktop === true && (
                <nav className={styles['app-frame__rail']} aria-label="R2VStation のナビゲーション">
                    <button type="button" className={styles['app-frame__brand']} aria-label="R2VStation の作品の一覧へ" onClick={() => navigate('/')}>
                        <AppLogo size={36} />
                        <span className={styles['app-frame__brand-name']}>R2VStation</span>
                    </button>
                    {items}
                </nav>
            )}
            <div className={isDesktop === true ? styles['app-frame__content'] : styles['app-frame-mobile__content']}>{children}</div>
            {isDesktop === false && <nav className={styles['app-frame-mobile__tabs']} aria-label="R2VStation のナビゲーション">{items}</nav>}
        </div>
    );
}
