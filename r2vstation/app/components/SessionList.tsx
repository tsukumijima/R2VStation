import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { Link } from 'react-router';

import { AppModal } from '~/components/AppModal';
import { ContextMenu } from '~/components/ContextMenu';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { useLongPress } from '~/hooks/useLongPress';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';

import styles from './SessionList.module.scss';

import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { SessionKind } from '~/components/GenerateViewModels';
import type { SessionListItemView } from '~/components/screens/viewModels';


interface SessionListProps {
    currentProjectId: string;
    currentProjectName: string;
    /** 新しい順に並べたセッション */
    sessions: SessionListItemView[];
    currentSessionId: string | null;
    /** 新しいセッションを作る (作った後に開くのは呼び出し側) */
    onCreateSession: (kind: SessionKind) => void | Promise<void>;
    /** セッションの名前を変える。変えられたら true を返す */
    onRenameSession: (sessionId: string, name: string) => Promise<boolean>;
}

/** セッションの種類の印 */
const SESSION_KIND_ICONS: Record<SessionKind, { icon: string; label: string }> = {
    video: { icon: 'solar:videocamera-record-linear', label: '動画' },
    image: { icon: 'solar:gallery-linear', label: '画像' },
};


/**
 * 作品の画面: 左上の作品切替ボタンとセッションの一覧
 *
 * PC は左の列に、スマホは作品の画面として全幅で出す。作品の切り替え・作成・管理は左上のボタンから共通モーダルを開く。
 *
 * セッションは右クリック・長押し・三点のボタンから名前を変更できる。
 */
export function SessionList({
    currentProjectId,
    currentProjectName,
    sessions,
    currentSessionId,
    onCreateSession,
    onRenameSession,
}: SessionListProps) {
    const creatingKind = useSignal<SessionKind | null>(null);
    const menu = useSignal<{ sessionId: string; position: ContextMenuPosition } | null>(null);
    const renameTarget = useSignal<SessionListItemView | null>(null);
    const renameDraft = useSignal('');
    const isRenaming = useSignal(false);
    const listScrollRef = usePreservedScroll<HTMLUListElement>(`session-list:${currentProjectId}`);

    /**
     * 新しいセッションを作り、作り終わるまでボタンを読み込み中にする
     *
     * @param kind 作るセッションの種類
     */
    const handleCreate = async (kind: SessionKind) => {
        creatingKind.value = kind;
        try {
            await onCreateSession(kind);
        } finally {
            creatingKind.value = null;
        }
    };

    /**
     * 名前の変更を確定する (変えられたら面を閉じる)
     */
    const submitRename = async () => {
        const target = renameTarget.value;
        const name = renameDraft.value.trim();
        if (target === null || name === '' || isRenaming.value === true) {
            return;
        }
        // 名前が同じなら書き込まずに閉じる
        if (name === target.name) {
            renameTarget.value = null;
            return;
        }
        isRenaming.value = true;
        try {
            if (await onRenameSession(target.id, name) === true) {
                renameTarget.value = null;
            }
        } finally {
            isRenaming.value = false;
        }
    };

    return (
        <div className={styles['session-list']}>
            <div className={styles['session-list__header']}>
                <div className="flex items-center gap-1">
                    <ProjectSwitcherButton projectId={currentProjectId} projectName={currentProjectName} fullWidth />
                </div>
                {/* 動画・画像のセッション作成を「新しいセッション」ドロップダウン1つにまとめ、誤って即生成する不安をなくす */}
                <div className="mt-1">
                    <Dropdown placement="bottom-start">
                        <DropdownTrigger>
                            <Button
                                size="sm"
                                color="primary"
                                variant="flat"
                                fullWidth
                                isLoading={creatingKind.value !== null}
                                startContent={creatingKind.value === null ? <Icon icon="solar:add-circle-linear" width="17" /> : undefined}
                                endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="ml-auto shrink-0" />}
                            >
                                新しいセッション
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="新しいセッションを作成"
                            onAction={(key) => {
                                if (key === 'video' || key === 'image') {
                                    void handleCreate(key);
                                }
                            }}
                        >
                            <DropdownItem
                                key="video"
                                description="動画生成 AI でテイクを作るセッション"
                                startContent={<Icon icon="solar:videocamera-add-linear" width="18" />}
                            >
                                動画セッションを作成
                            </DropdownItem>
                            <DropdownItem
                                key="image"
                                description="画像生成 AI で参照・素材を作るセッション"
                                startContent={<Icon icon="solar:gallery-add-linear" width="18" />}
                            >
                                画像セッションを作成
                            </DropdownItem>
                        </DropdownMenu>
                    </Dropdown>
                </div>
            </div>

            <ul ref={listScrollRef} className={`${styles['session-list__items']} scrollbar-thin`} aria-label="セッション">
                {sessions.length === 0 && (
                    <li className={styles['session-list__empty']}>まだセッションはありません。「新しいセッション」から動画または画像のセッションを作れます。</li>
                )}
                {sessions.map(session => (
                    <SessionRow
                        key={session.id}
                        projectId={currentProjectId}
                        session={session}
                        isCurrent={session.id === currentSessionId}
                        onOpenMenu={(position) => {
                            menu.value = { sessionId: session.id, position };
                        }}
                    />
                ))}
            </ul>

            <ContextMenu
                position={menu.value?.position ?? null}
                ariaLabel="セッションの操作"
                onClose={() => {
                    menu.value = null;
                }}
                items={menu.value === null ? [] : [
                    {
                        key: 'open-new-tab',
                        label: '新しいタブで開く',
                        icon: 'solar:square-top-down-linear',
                        onAction: () => {
                            if (menu.value !== null) {
                                window.open(`/projects/${encodeURIComponent(currentProjectId)}/sessions/${encodeURIComponent(menu.value.sessionId)}`, '_blank', 'noopener');
                            }
                        },
                    },
                    {
                        key: 'rename',
                        label: '名前を変更',
                        icon: 'solar:pen-linear',
                        onAction: () => {
                            const target = sessions.find(session => session.id === menu.value?.sessionId) ?? null;
                            renameDraft.value = target?.name ?? '';
                            renameTarget.value = target;
                        },
                    },
                ]}
            />

            <AppModal isOpen={renameTarget.value !== null} onOpenChange={(isOpen) => {
                if (isOpen === false && isRenaming.value === false) {
                    renameTarget.value = null;
                }
            }}>
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:pen-linear" width="22" />
                        セッションの名前を変更
                    </ModalHeader>
                    <ModalBody>
                        <Input
                            autoFocus
                            label="セッションの名前"
                            description="セッションのフォルダの名前も同じ名前に変わります。"
                            value={renameDraft.value}
                            onValueChange={(value) => {
                                renameDraft.value = value;
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                    void submitRename();
                                    return;
                                }
                                // HeroUI の入力欄はキーの伝わりを止めるので、Esc などはモーダルへ渡す
                                if ('continuePropagation' in event) {
                                    event.continuePropagation();
                                }
                            }}
                        />
                    </ModalBody>
                    <ModalFooter>
                        <Button variant="flat" isDisabled={isRenaming.value} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={() => {
                            renameTarget.value = null;
                        }}>
                            やめる
                        </Button>
                        <Button
                            color="primary"
                            isDisabled={renameDraft.value.trim() === ''}
                            isLoading={isRenaming.value}
                            startContent={isRenaming.value === false ? <Icon icon="solar:check-circle-linear" width="18" /> : undefined}
                            onPress={() => void submitRename()}
                        >
                            名前を変更
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </AppModal>
        </div>
    );
}


interface SessionRowProps {
    projectId: string;
    session: SessionListItemView;
    isCurrent: boolean;
    onOpenMenu: (position: ContextMenuPosition) => void;
}


/**
 * セッションの一覧の1行 (リンクとして開き、中クリック等で新規タブ展開可。右クリック・長押し・三点で操作のメニュー)
 */
function SessionRow({ projectId, session, isCurrent, onOpenMenu }: SessionRowProps) {
    const longPressHandlers = useLongPress(onOpenMenu);
    return (
        <li className={styles['session-list__row']}>
            <Link
                to={`/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(session.id)}`}
                className={[styles['session-list__item'], isCurrent === true ? styles['session-list__item--current'] : ''].join(' ')}
                aria-current={isCurrent === true ? 'page' : undefined}
                onContextMenu={(event) => {
                    event.preventDefault();
                    onOpenMenu({ x: event.clientX, y: event.clientY });
                }}
                {...longPressHandlers}
            >
                <span className={styles['session-list__item-name']}>
                    {/* 動画と画像のセッションを同じ一覧に並べるので、名前の前に種類の印を付ける */}
                    <Icon icon={SESSION_KIND_ICONS[session.kind].icon} width="14" className={styles['session-list__item-kind']} aria-label={SESSION_KIND_ICONS[session.kind].label} />
                    <span className="truncate">{session.name}</span>
                </span>
                <span className={styles['session-list__item-meta']}>
                    <span>{dayjs(session.createdAt).format('M/D HH:mm')}</span>
                    <span>{session.takeCount} テイク</span>
                    {(session.activeTakeCount > 0 || session.unviewedTakeCount > 0) && (
                        <span className={styles['session-list__badges']}>
                            {/* 生成中・待ち行列・承認待ちのタスク件数を静止バッジで示す */}
                            {session.activeTakeCount > 0 && (
                                <Tooltip content={`生成中または待機中のタスクが ${session.activeTakeCount} 件あります`} placement="right">
                                    <span className={`${styles['session-list__badge']} ${styles['session-list__badge--active']}`}>
                                        {session.activeTakeCount}
                                        <span className="sr-only">生成中または待機中 {session.activeTakeCount} 件</span>
                                    </span>
                                </Tooltip>
                            )}
                            {/* 生成完了後に人間が一度も確認していないテイク件数を黄緑 (success 色) で隣に示す */}
                            {session.unviewedTakeCount > 0 && (
                                <Tooltip content={`生成完了後に未確認のテイクが ${session.unviewedTakeCount} 件あります`} placement="right">
                                    <span className={`${styles['session-list__badge']} ${styles['session-list__badge--unviewed']}`}>
                                        {session.unviewedTakeCount}
                                        <span className="sr-only">未確認の完成テイク {session.unviewedTakeCount} 件</span>
                                    </span>
                                </Tooltip>
                            )}
                        </span>
                    )}
                </span>
            </Link>
            <button
                type="button"
                className={styles['session-list__menu']}
                aria-label={`${session.name} の操作`}
                onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    onOpenMenu({ x: rect.left, y: rect.bottom });
                }}
            >
                <Icon icon="solar:menu-dots-bold" width="16" rotate={1} />
            </button>
        </li>
    );
}
