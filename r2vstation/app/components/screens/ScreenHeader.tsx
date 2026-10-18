import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import type { ReactNode } from 'react';


interface ScreenHeaderProps {
    icon: string;
    title: string;
    /** 戻る先がある画面では、戻るボタンを出す */
    onBack?: () => void;
    /** 右端に並べる操作 */
    actions?: ReactNode;
}


/**
 * 一覧の画面 (作品・ライブラリ・承認待ち) の上端の1行
 */
export function ScreenHeader({ icon, title, onBack, actions }: ScreenHeaderProps) {
    return (
        <header className="flex shrink-0 items-center gap-2 border-b border-app px-3 py-2">
            {onBack !== undefined && (
                <Button size="sm" variant="light" isIconOnly aria-label="前の画面に戻る" onPress={onBack}>
                    <Icon icon="solar:alt-arrow-left-linear" width="20" />
                </Button>
            )}
            <Icon icon={icon} width="20" className="shrink-0 text-app-primary-light" />
            <h1 className="min-w-0 flex-1 truncate font-bold">{title}</h1>
            {actions !== undefined && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </header>
    );
}
