import { Button, Tab, Tabs } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import type { ReactNode } from 'react';


interface ScreenHeaderProps {
    /** 題名の前の印 (アイコン名か、マークのような部品) */
    icon: string | ReactNode;
    title: string;
    /** 題名の上に小さく出す親の場所 (作品名など)。いまどこにいるかを示す */
    context?: string;
    /** 戻る先がある画面では、戻るボタンを出す */
    onBack?: () => void;
    /** 戻るボタンの読み上げ (戻る先の名前を入れる) */
    backLabel?: string;
    /** 同じ対象の面の切り替え (セッションの編集とテイクなど) */
    facets?: { items: { key: string; label: string; icon: string }[]; selectedKey: string; onChange: (key: string) => void; ariaLabel: string };
    /** 右端に並べる操作 */
    actions?: ReactNode;
}


/**
 * 画面の上端の1行 (いまいる場所の名前・戻る先・面の切り替え・操作)
 */
export function ScreenHeader({ icon, title, context, onBack, backLabel = '前の画面に戻る', facets, actions }: ScreenHeaderProps) {
    return (
        <header className="flex min-h-[52px] shrink-0 items-center gap-2 border-b border-app px-3 py-1.5">
            {onBack !== undefined && (
                <Button size="sm" variant="light" isIconOnly className="-ml-1 shrink-0" aria-label={backLabel} onPress={onBack}>
                    <Icon icon="solar:alt-arrow-left-linear" width="22" />
                </Button>
            )}
            {typeof icon === 'string' ? <Icon icon={icon} width="20" className="shrink-0 text-app-primary-light" /> : icon}
            <div className="min-w-0 flex-1">
                {context !== undefined && <p className="truncate text-xs leading-tight text-app-light">{context}</p>}
                <h1 className="truncate font-bold leading-snug">{title}</h1>
            </div>
            {facets !== undefined && (
                <Tabs
                    size="sm"
                    color="primary"
                    aria-label={facets.ariaLabel}
                    selectedKey={facets.selectedKey}
                    onSelectionChange={key => facets.onChange(String(key))}
                    classNames={{ base: 'shrink-0', tabList: 'gap-0.5 p-0.5', tab: 'h-8 px-2.5' }}
                >
                    {facets.items.map(item => (
                        <Tab
                            key={item.key}
                            title={(
                                <span className="flex items-center gap-1">
                                    <Icon icon={item.icon} width="16" />
                                    {item.label}
                                </span>
                            )}
                        />
                    ))}
                </Tabs>
            )}
            {actions !== undefined && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </header>
    );
}
