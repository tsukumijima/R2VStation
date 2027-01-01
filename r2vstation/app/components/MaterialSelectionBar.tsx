import { Button, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useRef } from 'react';
import { Link } from 'react-router';

import styles from './MaterialSelectionBar.module.scss';


/** 選択中の操作バーの1つの操作 */
interface SelectionAction {
    key: string;
    label: string;
    icon: string;
    /** ツールチップに添えるキー */
    shortcut?: string;
    /** 押せないときの理由 (ツールチップに出す) */
    disabledReason?: string | null;
    isPrimary?: boolean;
    isLoading?: boolean;
    /** 押すと移る先 (リンクとして描く) */
    href?: string;
    onPress?: () => void;
}

interface MaterialSelectionBarProps {
    count: number;
    /** 選んでいる素材に動画が含まれるか (並べて1枚にできない理由を出すため) */
    hasVideo: boolean;
    isDesktop: boolean;
    /** 直前のセッションの参照欄に追加できるか */
    canAppend: boolean;
    isAppending: boolean;
    /** 1件だけ選んでいて、それがプリビズの書き出しなら、撮影画面の URL */
    previsHref: string | null;
    onClear: () => void;
    onOpen: () => void;
    onProcess: () => void;
    onAppend: () => void;
    onCompose: () => void;
    onDownload: () => void;
}


/**
 * 素材を選んでいる間、一覧の下に浮かぶ操作バー
 *
 * 1件のときはその素材への操作 (拡大・加工・参照欄・ダウンロード)、2件以上のときは選んだ全件への操作を出す。
 */
export function MaterialSelectionBar({ count, hasVideo, isDesktop, canAppend, isAppending, previsHref, onClear, onOpen, onProcess, onAppend, onCompose, onDownload }: MaterialSelectionBarProps) {
    // 閉じるアニメーションの間も、消える直前の件数のまま見せる
    const lastCountRef = useRef(count);
    if (count > 0) {
        lastCountRef.current = count;
    }
    const shownCount = count > 0 ? count : lastCountRef.current;
    const isVisible = count > 0;

    const appendAction: SelectionAction | null = canAppend === true ? {
        key: 'append',
        label: '参照欄に追加',
        icon: 'solar:add-square-linear',
        isLoading: isAppending,
        onPress: onAppend,
    } : null;
    const downloadAction: SelectionAction = {
        key: 'download',
        label: 'ダウンロード',
        icon: 'solar:download-minimalistic-linear',
        shortcut: 'D',
        disabledReason: shownCount > 50 ? '一度にダウンロードできるのは 50 件までです。' : null,
        onPress: onDownload,
    };
    const actions: SelectionAction[] = shownCount === 1 ? [
        { key: 'open', label: '拡大', icon: 'solar:maximize-square-linear', shortcut: 'Space', onPress: onOpen },
        { key: 'process', label: '加工する', icon: 'solar:magic-stick-3-linear', isPrimary: true, onPress: onProcess },
        ...(appendAction !== null ? [appendAction] : []),
        ...(previsHref !== null ? [{ key: 'previs', label: 'プリビズで開く', icon: 'solar:camera-linear', href: previsHref }] : []),
        downloadAction,
    ] : [
        {
            key: 'compose',
            label: '並べて1枚に',
            icon: 'solar:widget-4-linear',
            isPrimary: true,
            disabledReason: hasVideo === true ? '並べて1枚にできるのは画像だけです。動画を選択から外すと並べられます。' : null,
            onPress: onCompose,
        },
        ...(appendAction !== null ? [appendAction] : []),
        downloadAction,
    ];

    return (
        <div
            className={[styles['material-selection-bar'], isVisible === true ? styles['material-selection-bar--visible'] : '', isDesktop === false ? styles['material-selection-bar--mobile'] : ''].join(' ')}
            role="toolbar"
            aria-label="選んだ素材の操作"
            aria-hidden={isVisible === false ? true : undefined}
        >
            <Tooltip content="選択を解除 (Esc)">
                <Button size="sm" variant="light" radius="full" isIconOnly aria-label="選択を解除" className="shrink-0" onPress={onClear}>
                    <Icon icon="solar:close-circle-linear" width="20" />
                </Button>
            </Tooltip>
            <span className={styles['material-selection-bar__count']}>{shownCount} 件を選択中</span>
            <div className={styles['material-selection-bar__actions']}>
                {actions.map((action) => {
                    const isDisabled = action.disabledReason !== null && action.disabledReason !== undefined;
                    // スマホは幅が足りないので、文字を省いてアイコンだけにし、名前はツールチップと読み上げで伝える
                    const isIconOnly = isDesktop === false;
                    const tooltip = isDisabled === true
                        ? action.disabledReason
                        : `${action.label}${action.shortcut !== undefined && isDesktop === true ? ` (${action.shortcut})` : ''}`;
                    const button = action.href !== undefined ? (
                        <Button
                            as={Link}
                            to={action.href}
                            size="sm"
                            radius="full"
                            variant="light"
                            isIconOnly={isIconOnly}
                            aria-label={action.label}
                            startContent={isIconOnly === false ? <Icon icon={action.icon} width="17" /> : undefined}
                        >
                            {isIconOnly === true ? <Icon icon={action.icon} width="19" /> : action.label}
                        </Button>
                    ) : (
                        <Button
                            size="sm"
                            radius="full"
                            variant={action.isPrimary === true ? 'solid' : 'light'}
                            color={action.isPrimary === true ? 'primary' : 'default'}
                            isIconOnly={isIconOnly}
                            isDisabled={isDisabled}
                            isLoading={action.isLoading === true}
                            aria-label={action.label}
                            startContent={isIconOnly === false && action.isLoading !== true ? <Icon icon={action.icon} width="17" /> : undefined}
                            onPress={action.onPress}
                        >
                            {isIconOnly === true ? (action.isLoading === true ? null : <Icon icon={action.icon} width="19" />) : action.label}
                        </Button>
                    );
                    return (
                        <Tooltip key={action.key} content={tooltip} isDisabled={isDesktop === true && isDisabled === false && action.shortcut === undefined}>
                            {/* 押せないボタンにもツールチップを出せるよう、外側の要素で受ける */}
                            <span className="inline-flex">{button}</span>
                        </Tooltip>
                    );
                })}
            </div>
        </div>
    );
}
