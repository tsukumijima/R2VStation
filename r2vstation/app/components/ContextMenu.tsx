import { Dropdown, DropdownItem, DropdownMenu, DropdownTrigger } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useRef } from 'react';


/** 右クリック・長押し・縦三点のメニューの1項目 */
export interface ContextMenuItem {
    key: string;
    label: string;
    icon: string;
    /** 取り消せない、または対象を外す操作は危険色にする */
    isDanger?: boolean;
    isDisabled?: boolean;
    onAction: () => void;
}

/** メニューを開く位置 (画面上の座標) */
export interface ContextMenuPosition {
    x: number;
    y: number;
}


interface ContextMenuProps {
    /** 開く位置。null なら閉じている */
    position: ContextMenuPosition | null;
    items: ContextMenuItem[];
    /** 読み上げ用の名前 (何に対するメニューか) */
    ariaLabel: string;
    onClose: () => void;
}


/**
 * 指定した座標に開く操作のメニュー
 *
 * 右クリック・スマホの長押し・縦三点のボタンのどれから開いても、同じ項目を同じ見た目で出す。
 * HeroUI の Dropdown は起点の要素が要るので、開く座標に大きさのない起点を置く。
 */
export function ContextMenu({ position, items, ariaLabel, onClose }: ContextMenuProps) {
    const lastPositionRef = useRef<ContextMenuPosition>({ x: 0, y: 0 });
    const lastItemsRef = useRef<ContextMenuItem[]>([]);
    if (position !== null) {
        lastPositionRef.current = position;
        lastItemsRef.current = items;
    }
    const anchor = position ?? lastPositionRef.current;
    const renderItems = position !== null ? items : lastItemsRef.current;

    if (position === null && renderItems.length === 0) {
        return null;
    }
    return (
        <Dropdown
            isOpen={position !== null}
            placement="bottom-start"
            onOpenChange={(isOpen) => {
                if (isOpen === false) {
                    onClose();
                }
            }}
        >
            <DropdownTrigger>
                <span aria-hidden="true" style={{ position: 'fixed', left: anchor.x, top: anchor.y, width: 1, height: 1, pointerEvents: 'none' }} />
            </DropdownTrigger>
            <DropdownMenu
                aria-label={ariaLabel}
                disabledKeys={renderItems.filter(item => item.isDisabled === true).map(item => item.key)}
                onAction={(key) => {
                    renderItems.find(item => item.key === key)?.onAction();
                    onClose();
                }}
            >
                {renderItems.map(item => (
                    <DropdownItem
                        key={item.key}
                        className={item.isDanger === true ? 'text-danger' : undefined}
                        color={item.isDanger === true ? 'danger' : 'default'}
                        startContent={<Icon icon={item.icon} width="18" />}
                    >
                        {item.label}
                    </DropdownItem>
                ))}
            </DropdownMenu>
        </Dropdown>
    );
}
