import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useRouteLoaderData } from 'react-router';

import { openProjectManager } from '~/stores/projectManager';

import styles from './ProjectSwitcherButton.module.scss';

import type { RootLoaderData } from '~/.server/route-handlers';


interface ProjectSwitcherButtonProps {
    /** 表示する作品 ID (省略時は名称だけ表示) */
    projectId?: string;
    /** 表示する作品名 */
    projectName: string;
    /** 狭いヘッダーやツールバーに収めるコンパクト表示にするか */
    compact?: boolean;
    /** 左ペイン幅いっぱいに広げるか */
    fullWidth?: boolean;
    /** 追加クラス */
    className?: string;
}


/**
 * 作品に紐づく各画面の左上に配置する、現在の作品表示 兼 作品切り替えボタン
 *
 * 押すと作品の作成・切り替え・管理を行う
 * 共通の ProjectManagerModal を開く。標準フォルダが不足している場合は警告アイコンを添える。
 */
export function ProjectSwitcherButton({
    projectId,
    projectName,
    compact = false,
    fullWidth = false,
    className,
}: ProjectSwitcherButtonProps) {
    const rootData = useRouteLoaderData<RootLoaderData>('root');
    const matched = projectId !== undefined
        ? rootData?.projects.find(project => project.id === projectId)
        : undefined;
    const missingCount = matched?.missingFolders.length ?? 0;

    return (
        <Tooltip
            content={missingCount > 0
                ? `${projectName} (標準フォルダが ${missingCount} 件不足しています) — クリックして作品の切り替え・管理を開く`
                : `${projectName} — クリックして作品の切り替え・管理を開く`}
            placement="bottom-start"
            delay={400}
            closeDelay={0}
        >
            <button
                type="button"
                className={[
                    styles['project-switcher'],
                    compact === true ? styles['project-switcher--compact'] : '',
                    fullWidth === true ? styles['project-switcher--full'] : '',
                    className ?? '',
                ].join(' ')}
                aria-label={`作品: ${projectName}${missingCount > 0 ? ` (標準フォルダ ${missingCount} 件不足)` : ''}。押すと作品の切り替えと管理を開きます`}
                onClick={openProjectManager}
            >
                <Icon icon="solar:folder-with-files-linear" width={compact === true ? 16 : 18} className={styles['project-switcher__icon']} />
                <span className={styles['project-switcher__name']}>{projectName}</span>
                <span className={styles['project-switcher__tail']}>
                    {missingCount > 0 && (
                        <Icon icon="solar:danger-triangle-bold" width={15} className="shrink-0 text-warning" />
                    )}
                    <Icon icon="solar:alt-arrow-down-linear" width={compact === true ? 14 : 16} className={styles['project-switcher__arrow']} />
                </span>
            </button>
        </Tooltip>
    );
}
