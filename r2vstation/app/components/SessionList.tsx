import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownSection, DropdownTrigger, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { Link } from 'react-router';

import { ContextMenu } from '~/components/ContextMenu';
import { useLongPress } from '~/hooks/useLongPress';

import styles from './SessionList.module.scss';

import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { ProjectItem, SessionItem, SessionKind } from '~/components/GenerateViewModels';


interface SessionListProps {
    projects: ProjectItem[];
    currentProjectId: string;
    /** 作品を切り替える */
    onProjectChange: (projectId: string) => void;
    /** 作品の一覧 (作品を作る・フォルダを作品として開く画面) を開く */
    onOpenProjects: () => void;
    /** 新しい順に並べたセッション */
    sessions: SessionItem[];
    currentSessionId: string | null;
    /** セッションを開く */
    onSelectSession: (sessionId: string) => void;
    /** 新しいセッションを作る (作った後に開くのは呼び出し側) */
    onCreateSession: (kind: SessionKind) => void | Promise<void>;
    /** セッションの名前を変える。変えられたら true を返す */
    onRenameSession: (sessionId: string, name: string) => Promise<boolean>;
    /** この作品の Vコンテを開く */
    onOpenVCon?: () => void;
    /** この作品の素材ツールを開く */
    onOpenMaterials: () => void;
    /** 作品の一覧へ戻る (スマホの作品の画面だけ。PC は左端の全体のナビゲーションで戻る) */
    onBack?: () => void;
}

/** セッションの種類の印 */
const SESSION_KIND_ICONS: Record<SessionKind, { icon: string; label: string }> = {
    video: { icon: 'solar:videocamera-record-linear', label: '動画' },
    image: { icon: 'solar:gallery-linear', label: '画像' },
};


/**
 * 作品の画面: 作品の切り替え・セッションの一覧・この作品の素材ツールへの入口
 *
 * PC は左の列に、スマホは作品の画面として全幅で出す。作品をまたぐ場所 (承認待ち・ライブラリ) は全体のナビゲーションに置く。
 *
 * セッションは右クリック・長押し・三点のボタンから名前を変更できる。
 */
export function SessionList({
    projects,
    currentProjectId,
    onProjectChange,
    onOpenProjects,
    sessions,
    currentSessionId,
    onSelectSession,
    onCreateSession,
    onRenameSession,
    onOpenVCon,
    onOpenMaterials,
    onBack,
}: SessionListProps) {
    const creatingKind = useSignal<SessionKind | null>(null);
    const menu = useSignal<{ sessionId: string; position: ContextMenuPosition } | null>(null);
    const renameTarget = useSignal<SessionItem | null>(null);
    const renameDraft = useSignal('');
    const isRenaming = useSignal(false);
    const currentProject = projects.find(project => project.projectId === currentProjectId);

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
            if (await onRenameSession(target.sessionId, name) === true) {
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
                    {onBack !== undefined && (
                        <Button variant="light" isIconOnly className="shrink-0" aria-label="作品の一覧に戻る" onPress={onBack}>
                            <Icon icon="solar:alt-arrow-left-linear" width="22" />
                        </Button>
                    )}
                    <Dropdown placement="bottom-start">
                        <DropdownTrigger>
                            <Button
                                variant="light"
                                className={`${styles['session-list__project']} justify-start`}
                                startContent={<Icon icon="solar:folder-linear" width="20" />}
                                endContent={<Icon icon="solar:alt-arrow-down-linear" width="16" />}
                            >
                                <span className="truncate">{currentProject?.name ?? '作品を選ぶ'}</span>
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="作品を切り替える"
                            selectionMode="single"
                            selectedKeys={new Set([currentProjectId])}
                            onAction={(key) => {
                            // 一覧を開く項目だけは作品の切り替えではない
                                if (key === '__projects') {
                                    onOpenProjects();
                                } else {
                                    onProjectChange(String(key));
                                }
                            }}
                        >
                            <DropdownSection showDivider aria-label="作品">
                                {projects.map(project => (
                                    <DropdownItem key={project.projectId} startContent={<Icon icon="solar:folder-linear" width="18" />}>
                                        {project.name}
                                    </DropdownItem>
                                ))}
                            </DropdownSection>
                            <DropdownSection aria-label="作品の管理">
                                <DropdownItem key="__projects" startContent={<Icon icon="solar:add-folder-linear" width="18" />}>
                                作品の一覧 (新しい作品を作る)
                                </DropdownItem>
                            </DropdownSection>
                        </DropdownMenu>
                    </Dropdown>
                </div>
                {/* 動画と画像のセッションを、それぞれ1回で作る (狭い左ペインでも文字が切れないコンパクト表記) */}
                <div className="mt-1 flex gap-1">
                    <Tooltip content="新しい動画のセッションを作ります" placement="bottom">
                        <Button
                            size="sm"
                            color="primary"
                            variant="flat"
                            className="min-w-0 flex-1 px-2"
                            isLoading={creatingKind.value === 'video'}
                            isDisabled={creatingKind.value === 'image'}
                            startContent={creatingKind.value !== 'video' ? <Icon icon="solar:videocamera-add-linear" width="17" /> : undefined}
                            onPress={() => void handleCreate('video')}
                        >
                            動画を追加
                        </Button>
                    </Tooltip>
                    <Tooltip content="新しい画像のセッションを作ります" placement="bottom">
                        <Button
                            size="sm"
                            color="primary"
                            variant="flat"
                            className="min-w-0 flex-1 px-2"
                            isLoading={creatingKind.value === 'image'}
                            isDisabled={creatingKind.value === 'video'}
                            startContent={creatingKind.value !== 'image' ? <Icon icon="solar:gallery-add-linear" width="17" /> : undefined}
                            onPress={() => void handleCreate('image')}
                        >
                            画像を追加
                        </Button>
                    </Tooltip>
                </div>
            </div>

            <ul className={`${styles['session-list__items']} scrollbar-thin`} aria-label="セッション">
                {sessions.length === 0 && (
                    <li className={styles['session-list__empty']}>まだセッションはありません。「動画を作る」か「画像を作る」から作れます。</li>
                )}
                {sessions.map(session => (
                    <SessionRow
                        key={session.sessionId}
                        projectId={currentProjectId}
                        session={session}
                        isCurrent={session.sessionId === currentSessionId}
                        onSelect={() => onSelectSession(session.sessionId)}
                        onOpenMenu={(position) => {
                            menu.value = { sessionId: session.sessionId, position };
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
                            const target = sessions.find(session => session.sessionId === menu.value?.sessionId) ?? null;
                            renameDraft.value = target?.name ?? '';
                            renameTarget.value = target;
                        },
                    },
                ]}
            />

            <Modal isOpen={renameTarget.value !== null} onOpenChange={(isOpen) => {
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
            </Modal>
        </div>
    );
}


interface SessionRowProps {
    projectId: string;
    session: SessionItem;
    isCurrent: boolean;
    onSelect: () => void;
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
                to={`/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(session.sessionId)}`}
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
                    {/* 生成中・待ち行列・承認待ちのテイクがあるセッションに印を付ける */}
                    {/* 既定の列幅では文言まで入らず文字の途中で切れるため、印は動くアイコンだけにして文言は読み上げとツールチップで伝える */}
                    {session.hasActiveTakes === true && (
                        <Tooltip content="生成中または承認待ちのテイクがあります" placement="right">
                            <span className={styles['session-list__item-active']}>
                                <Icon icon="svg-spinners:pulse-2" width="14" />
                                <span className="sr-only">生成中または承認待ち</span>
                            </span>
                        </Tooltip>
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
