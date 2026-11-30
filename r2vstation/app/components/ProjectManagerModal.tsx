import { Button, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Textarea, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { useRevalidator } from 'react-router';

import { AppModal } from '~/components/AppModal';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { useOperation } from '~/hooks/useOperation';

import styles from './ProjectManagerModal.module.scss';

import type { RootLoaderData } from '~/.server/route-handlers';


export type ManagedProject = RootLoaderData['projects'][number];

interface ProjectManagerModalProps {
    /** モーダルの開閉状態 */
    isOpen: boolean;
    /** 登録済みの作品一覧 */
    projects: ManagedProject[];
    /** 作品として開ける未登録フォルダ (YYYYMM_*) */
    candidates: string[];
    /** 現在作業対象として開いている作品 ID */
    activeProjectId: string | null;
    /** モーダルの開閉を反映する */
    onOpenChange: (isOpen: boolean) => void;
    /** 作業対象の作品を切り替える (現在のセクションを保ったまま遷移する) */
    onSelectProject: (projectId: string) => void;
    /** 新しく作成・登録した作品へ遷移する */
    onOpenCreatedProject: (projectId: string) => void;
}

/** 作品名・説明の自動保存デバウンス待ち時間 (ミリ秒) */
const AUTO_SAVE_DEBOUNCE_MS = 500;


/**
 * 作品の作成・切り替え・情報管理を行う共通モーダル
 *
 * 左に件数・作成・絞り込み・作品一覧、
 * 右に選択中作品の名前・説明の自動保存とフォルダ情報・不足フォルダ作成を配置する。
 */
export function ProjectManagerModal({
    isOpen,
    projects,
    candidates,
    activeProjectId,
    onOpenChange,
    onSelectProject,
    onOpenCreatedProject,
}: ProjectManagerModalProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const operation = useOperation();
    const revalidator = useRevalidator();

    const searchQuery = useSignal('');
    const selectedProjectId = useSignal<string | null>(activeProjectId);
    // スマホではボトムシート内で「一覧 (即切替)」と「作品の詳細・編集」を1画面ずつ切り替える
    const mobileView = useSignal<'list' | 'detail'>('list');
    const editingName = useSignal('');
    const editingDescription = useSignal('');
    const saveState = useSignal<'idle' | 'saving' | 'saved'>('idle');
    const isCreateModalOpen = useSignal(false);
    const newProjectName = useSignal('');
    const runningKey = useSignal<string | null>(null);
    const saveTimerRef = useRef<number | null>(null);

    // 作成日時の新しい順に並べる
    const sortedProjects = [...projects].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const showSearch = sortedProjects.length >= 5 || searchQuery.value.trim() !== '';
    const normalizedQuery = searchQuery.value.trim().toLowerCase();
    const filteredProjects = normalizedQuery === ''
        ? sortedProjects
        : sortedProjects.filter(project => (
            project.name.toLowerCase().includes(normalizedQuery)
            || project.path.toLowerCase().includes(normalizedQuery)
            || (project.description ?? '').toLowerCase().includes(normalizedQuery)
        ));

    const selectedProject = sortedProjects.find(project => project.id === selectedProjectId.value)
        ?? sortedProjects.find(project => project.id === activeProjectId)
        ?? sortedProjects[0]
        ?? null;

    // モーダルを開いたときに現在の作品へ選択を合わせ、スマホは一覧面から開く
    useEffect(() => {
        if (isOpen === true) {
            selectedProjectId.value = activeProjectId ?? sortedProjects[0]?.id ?? null;
            mobileView.value = 'list';
            saveState.value = 'idle';
        }
    }, [isOpen, activeProjectId]); // eslint-disable-line react-hooks/exhaustive-deps

    // 選択中の作品が切り替わったら編集ドラフトを同期する
    useEffect(() => {
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        editingName.value = selectedProject?.name ?? '';
        editingDescription.value = selectedProject?.description ?? '';
        saveState.value = 'idle';
    }, [selectedProject?.id]); // eslint-disable-line react-hooks/exhaustive-deps

    // アンマウント時に未発火のタイマーを掃除する
    useEffect(() => () => {
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
        }
    }, []);

    /**
     * 選択中作品の名前と説明をサーバーへ保存する
     *
     * @param project 保存対象の作品
     * @param nextName 保存する名前
     * @param nextDescription 保存する説明
     */
    const persistProjectMeta = async (project: ManagedProject, nextName: string, nextDescription: string) => {
        const trimmedName = nextName.trim();
        const trimmedDesc = nextDescription.trim();
        if (trimmedName === '') {
            return;
        }
        if (trimmedName === project.name && trimmedDesc === (project.description ?? '')) {
            return;
        }
        saveState.value = 'saving';
        const result = await operation.run<ManagedProject>(
            { intent: 'updateProject', projectID: project.id, name: trimmedName, description: trimmedDesc },
            '/',
        );
        if (result.ok === false) {
            saveState.value = 'idle';
            void showSnackbar('error', result.error);
            return;
        }
        saveState.value = 'saved';
        revalidator.revalidate();
    };

    /**
     * 名前または説明の編集を受けて自動保存を予約する
     *
     * @param nextName 変更後の名前
     * @param nextDescription 変更後の説明
     */
    const scheduleAutoSave = (nextName: string, nextDescription: string) => {
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
        }
        const target = selectedProject;
        if (target === null) {
            return;
        }
        saveTimerRef.current = window.setTimeout(() => {
            saveTimerRef.current = null;
            void persistProjectMeta(target, nextName, nextDescription);
        }, AUTO_SAVE_DEBOUNCE_MS);
    };

    /**
     * 保留中の自動保存を即座に確定させる
     */
    const flushAutoSave = () => {
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (selectedProject !== null) {
            void persistProjectMeta(selectedProject, editingName.peek(), editingDescription.peek());
        }
    };

    /**
     * 新しい作品を作成し、そのまま開く
     */
    const handleCreateProject = async () => {
        const name = newProjectName.value.trim();
        if (name === '' || runningKey.value !== null) {
            return;
        }
        runningKey.value = 'create';
        try {
            const result = await operation.run<ManagedProject>({ intent: 'createProject', name }, '/');
            if (result.ok === false) {
                void showSnackbar('error', result.error);
                return;
            }
            newProjectName.value = '';
            isCreateModalOpen.value = false;
            onOpenChange(false);
            revalidator.revalidate();
            void showSnackbar('success', `作品「${result.result.name}」を作り、6つの標準フォルダを用意しました。`);
            onOpenCreatedProject(result.result.id);
        } finally {
            runningKey.value = null;
        }
    };

    /**
     * 既存の未登録フォルダを作品として登録して開く
     *
     * @param folderPath 作品ルートからのフォルダ名
     */
    const handleOpenFolder = async (folderPath: string) => {
        if (runningKey.value !== null) {
            return;
        }
        runningKey.value = `open:${folderPath}`;
        try {
            const result = await operation.run<ManagedProject>({ intent: 'openProjectFolder', path: folderPath }, '/');
            if (result.ok === false) {
                void showSnackbar('error', result.error);
                return;
            }
            onOpenChange(false);
            revalidator.revalidate();
            void showSnackbar('success', result.result.missingFolders.length > 0
                ? `${folderPath} を作品として開きました。足りないフォルダ (${result.result.missingFolders.join('・')}) は作品管理ダイアログから作成できます。`
                : `${folderPath} を作品として開きました。`);
            onOpenCreatedProject(result.result.id);
        } finally {
            runningKey.value = null;
        }
    };

    /**
     * 選択中作品に不足している標準フォルダを作成する
     *
     * @param project 対象の作品
     */
    const handleCreateMissingFolders = async (project: ManagedProject) => {
        if (runningKey.value !== null) {
            return;
        }
        runningKey.value = `folders:${project.id}`;
        try {
            const result = await operation.run({ intent: 'createMissingFolders', projectID: project.id }, '/');
            if (result.ok === false) {
                void showSnackbar('error', result.error);
                return;
            }
            revalidator.revalidate();
            void showSnackbar('success', `「${project.name}」に足りない標準フォルダを作成しました。`);
        } finally {
            runningKey.value = null;
        }
    };

    /**
     * クリップボードへ値をコピーして通知する
     *
     * @param label 項目名
     * @param text コピーする文字列
     */
    const copyText = async (label: string, text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            void showSnackbar('success', `${label}をコピーしました。`);
        } catch {
            void showSnackbar('error', `${label}のコピーに失敗しました。`);
        }
    };

    /**
     * 一覧から作品を選択する (PC は詳細を切り替えつつ裏の画面も即切替、スマホは即切替してシートを閉じる)
     *
     * @param projectId 選択した作品 ID
     */
    const handlePickProject = (projectId: string) => {
        flushAutoSave();
        selectedProjectId.value = projectId;
        if (projectId !== activeProjectId) {
            onSelectProject(projectId);
        }
        if (isDesktop === false) {
            onOpenChange(false);
        }
    };

    /**
     * スマホの一覧から指定作品の詳細・編集面へ移る
     *
     * @param projectId 編集する作品 ID
     */
    const handleOpenDetailMobile = (projectId: string) => {
        flushAutoSave();
        selectedProjectId.value = projectId;
        mobileView.value = 'detail';
    };

    const isMobileDetail = isDesktop === false && mobileView.value === 'detail' && selectedProject !== null;

    return (
        <>
            <AppModal
                isOpen={isOpen}
                onOpenChange={(nextOpen) => {
                    if (nextOpen === false) {
                        flushAutoSave();
                    }
                    onOpenChange(nextOpen);
                }}
                backdrop="blur"
                size={isDesktop === true ? '5xl' : 'lg'}
                scrollBehavior="inside"
                classNames={isDesktop === true ? {
                    base: 'h-[min(660px,calc(100dvh-48px))] max-h-[calc(100dvh-48px)]',
                } : undefined}
            >
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2 border-b border-app px-4 py-2.5">
                        {isMobileDetail === true ? (
                            <Button
                                size="sm"
                                variant="light"
                                isIconOnly
                                className="-ml-1 shrink-0"
                                aria-label="作品の一覧に戻る"
                                onPress={() => {
                                    flushAutoSave();
                                    mobileView.value = 'list';
                                }}
                            >
                                <Icon icon="solar:alt-arrow-left-linear" width="20" />
                            </Button>
                        ) : (
                            <Icon icon="solar:folder-with-files-bold-duotone" width="22" className="shrink-0 text-app-primary" />
                        )}
                        <span className="min-w-0 flex-1 truncate">
                            {isMobileDetail === true ? selectedProject.name : '作品'}
                        </span>
                    </ModalHeader>
                    <ModalBody className="min-h-0 p-0">
                        <div className={styles['project-manager']}>
                            {(isDesktop === true || isMobileDetail === false) && (
                                <aside className={styles['project-manager__list-pane']}>
                                    <div className={styles['project-manager__list-head']}>
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="whitespace-nowrap text-xs font-bold tabular-nums text-app-light">
                                                {sortedProjects.length.toLocaleString()} 件
                                            </span>
                                            <Button
                                                size="sm"
                                                color="primary"
                                                className="shrink-0 font-bold"
                                                startContent={<Icon icon="solar:add-circle-bold" width="17" />}
                                                onPress={() => {
                                                    newProjectName.value = '';
                                                    isCreateModalOpen.value = true;
                                                }}
                                            >
                                                新しく作成
                                            </Button>
                                        </div>
                                        {showSearch === true && (
                                            <Input
                                                size="sm"
                                                isClearable
                                                aria-label="作品を検索"
                                                placeholder="作品名・フォルダで絞り込み"
                                                startContent={<Icon icon="solar:magnifer-linear" width="15" className="text-app-placeholder" />}
                                                value={searchQuery.value}
                                                onValueChange={(value) => {
                                                    searchQuery.value = value;
                                                }}
                                            />
                                        )}
                                    </div>

                                    <div className={`${styles['project-manager__list']} scrollbar-thin`}>
                                        {filteredProjects.map((project) => {
                                            const isSelected = project.id === selectedProject?.id;
                                            const isActive = project.id === activeProjectId;
                                            return (
                                                <div
                                                    key={project.id}
                                                    className={[
                                                        styles['project-manager__row'],
                                                        isSelected === true ? styles['project-manager__row--selected'] : '',
                                                    ].join(' ')}
                                                >
                                                    {isSelected === true && <span className={styles['project-manager__indicator']} />}
                                                    <button
                                                        type="button"
                                                        className={styles['project-manager__row-main']}
                                                        onClick={() => handlePickProject(project.id)}
                                                    >
                                                        <div className="flex items-center gap-1.5">
                                                            <span className="min-w-0 flex-1 truncate font-bold text-app-normal">{project.name}</span>
                                                            {isActive === true && (
                                                                <span className={styles['project-manager__badge']}>表示中</span>
                                                            )}
                                                            {project.missingFolders.length > 0 && (
                                                                <Icon icon="solar:danger-triangle-bold" width="15" className="shrink-0 text-warning" />
                                                            )}
                                                        </div>
                                                        <p className="mt-0.5 truncate text-xs text-app-placeholder">
                                                            {project.path} · {dayjs(project.createdAt).format('YYYY/M/D')}
                                                        </p>
                                                        {project.description !== undefined && project.description !== '' && (
                                                            <p className="mt-1 line-clamp-2 text-xs text-app-light">{project.description}</p>
                                                        )}
                                                    </button>
                                                    {isDesktop === false && (
                                                        <Button
                                                            size="sm"
                                                            variant="light"
                                                            isIconOnly
                                                            className="shrink-0 text-app-light"
                                                            aria-label={`${project.name} の情報を編集`}
                                                            onPress={() => handleOpenDetailMobile(project.id)}
                                                        >
                                                            <Icon icon="solar:pen-linear" width="18" />
                                                        </Button>
                                                    )}
                                                </div>
                                            );
                                        })}

                                        {filteredProjects.length === 0 && (
                                            <div className={styles['project-manager__empty']}>
                                                <Icon icon="solar:folder-error-linear" width="28" />
                                                <p>{sortedProjects.length === 0 ? 'まだ作品がありません' : '一致する作品がありません'}</p>
                                                {sortedProjects.length === 0 && (
                                                    <Button
                                                        size="sm"
                                                        color="primary"
                                                        startContent={<Icon icon="solar:add-circle-bold" width="17" />}
                                                        onPress={() => {
                                                            newProjectName.value = '';
                                                            isCreateModalOpen.value = true;
                                                        }}
                                                    >
                                                        最初の作品を作成
                                                    </Button>
                                                )}
                                            </div>
                                        )}

                                        {candidates.length > 0 && (
                                            <div className={styles['project-manager__candidates']}>
                                                <p className="text-xs font-bold text-app-light">作品として開けるフォルダ</p>
                                                <p className="mt-0.5 text-[11px] leading-[1.5] text-app-placeholder">
                                                    中のファイルは動かさず、R2VStation.json だけを追加して登録します。
                                                </p>
                                                <ul className="mt-2 flex flex-col gap-1.5">
                                                    {candidates.map(folderPath => (
                                                        <li key={folderPath} className={styles['project-manager__candidate-row']}>
                                                            <Icon icon="solar:folder-open-linear" width="16" className="shrink-0 text-app-light" />
                                                            <span className="min-w-0 flex-1 truncate text-xs">{folderPath}</span>
                                                            <Button
                                                                size="sm"
                                                                variant="flat"
                                                                className="h-7 shrink-0 px-2 text-xs"
                                                                isLoading={runningKey.value === `open:${folderPath}`}
                                                                startContent={runningKey.value !== `open:${folderPath}` ? <Icon icon="solar:folder-check-linear" width="14" /> : undefined}
                                                                onPress={() => void handleOpenFolder(folderPath)}
                                                            >
                                                                開く
                                                            </Button>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        )}
                                    </div>
                                </aside>
                            )}

                            {(isDesktop === true || isMobileDetail === true) && (
                                <section className={`${styles['project-manager__detail-pane']} scrollbar-thin`}>
                                    {selectedProject === null ? (
                                        <div className={styles['project-manager__empty']}>
                                            <Icon icon="solar:folder-open-linear" width="36" />
                                            <p>左の一覧から作品を選択するか、新しく作成してください。</p>
                                        </div>
                                    ) : (
                                        <div className="flex min-h-full flex-col gap-3">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <Icon icon="solar:pen-new-square-linear" width="20" className="shrink-0 text-app-primary" />
                                                <h2 className="text-sm font-bold">作品の情報</h2>
                                                <span className="ml-auto flex h-6 items-center gap-1 text-xs text-app-light" aria-live="polite">
                                                    {saveState.value === 'saving' && (
                                                        <>
                                                            <Icon icon="svg-spinners:ring-resize" width="14" />
                                                            保存しています
                                                        </>
                                                    )}
                                                    {saveState.value === 'saved' && (
                                                        <>
                                                            <Icon icon="solar:check-circle-linear" width="15" className="text-success" />
                                                            保存しました
                                                        </>
                                                    )}
                                                </span>
                                            </div>

                                            <Input
                                                size={isDesktop === true ? 'md' : 'sm'}
                                                label="作品名"
                                                placeholder="例: Sample Project"
                                                value={editingName.value}
                                                isInvalid={editingName.value.trim() === ''}
                                                errorMessage={editingName.value.trim() === '' ? '作品名を入力してください。' : undefined}
                                                onValueChange={(value) => {
                                                    editingName.value = value;
                                                    scheduleAutoSave(value, editingDescription.peek());
                                                }}
                                                onBlur={flushAutoSave}
                                            />

                                            <Textarea
                                                size={isDesktop === true ? 'md' : 'sm'}
                                                label="メモ・概要"
                                                placeholder="作品のテーマ・曲・尺などのメモ (自動で保存します)"
                                                minRows={isDesktop === true ? 3 : 2}
                                                value={editingDescription.value}
                                                onValueChange={(value) => {
                                                    editingDescription.value = value;
                                                    scheduleAutoSave(editingName.peek(), value);
                                                }}
                                                onBlur={flushAutoSave}
                                            />

                                            {selectedProject.missingFolders.length > 0 && (
                                                <div className="flex flex-wrap items-center gap-2 rounded-medium border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-[1.6] text-app-normal">
                                                    <Icon icon="solar:danger-triangle-bold" width="17" className="shrink-0 text-warning" />
                                                    <span className="min-w-0 flex-1">
                                                        標準フォルダ ({selectedProject.missingFolders.join('・')}) が不足しています。
                                                    </span>
                                                    <Button
                                                        size="sm"
                                                        variant="flat"
                                                        color="warning"
                                                        isLoading={runningKey.value === `folders:${selectedProject.id}`}
                                                        startContent={runningKey.value !== `folders:${selectedProject.id}` ? <Icon icon="solar:add-folder-linear" width="16" /> : undefined}
                                                        onPress={() => void handleCreateMissingFolders(selectedProject)}
                                                    >
                                                        足りないフォルダを作る
                                                    </Button>
                                                </div>
                                            )}

                                            <dl className={styles['project-manager__meta']}>
                                                <dt>フォルダ</dt>
                                                <dd>
                                                    <code className="min-w-0 truncate text-xs">{selectedProject.path}</code>
                                                    <Tooltip content="フォルダ名をコピー">
                                                        <Button
                                                            size="sm"
                                                            variant="light"
                                                            isIconOnly
                                                            aria-label="フォルダ名をコピー"
                                                            onPress={() => void copyText('フォルダ名', selectedProject.path)}
                                                        >
                                                            <Icon icon="solar:copy-linear" width="16" />
                                                        </Button>
                                                    </Tooltip>
                                                </dd>
                                                <dt>作品 ID</dt>
                                                <dd>
                                                    <code className="min-w-0 truncate text-xs">{selectedProject.id}</code>
                                                    <Tooltip content="作品 ID をコピー">
                                                        <Button
                                                            size="sm"
                                                            variant="light"
                                                            isIconOnly
                                                            aria-label="作品 ID をコピー"
                                                            onPress={() => void copyText('作品 ID', selectedProject.id)}
                                                        >
                                                            <Icon icon="solar:copy-linear" width="16" />
                                                        </Button>
                                                    </Tooltip>
                                                </dd>
                                                <dt>作成日時</dt>
                                                <dd>{dayjs(selectedProject.createdAt).format('YYYY/MM/DD HH:mm')}</dd>
                                                <dt>フォルダ構成</dt>
                                                <dd>
                                                    {selectedProject.missingFolders.length === 0
                                                        ? '6つの標準フォルダが揃っています'
                                                        : `${selectedProject.missingFolders.length} 件の標準フォルダが不足`}
                                                </dd>
                                            </dl>

                                            <div className="mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-app pt-3">
                                                <Button
                                                    size={isDesktop === true ? 'md' : 'sm'}
                                                    variant="flat"
                                                    startContent={<Icon icon={isMobileDetail === true ? 'solar:alt-arrow-left-linear' : 'solar:close-circle-linear'} width="17" />}
                                                    onPress={() => {
                                                        flushAutoSave();
                                                        if (isMobileDetail === true) {
                                                            mobileView.value = 'list';
                                                        } else {
                                                            onOpenChange(false);
                                                        }
                                                    }}
                                                >
                                                    {isMobileDetail === true ? '一覧へ戻る' : '閉じる'}
                                                </Button>
                                                <Button
                                                    size={isDesktop === true ? 'md' : 'sm'}
                                                    color="primary"
                                                    startContent={<Icon icon="solar:folder-open-linear" width="17" />}
                                                    onPress={() => {
                                                        flushAutoSave();
                                                        if (selectedProject.id !== activeProjectId) {
                                                            onSelectProject(selectedProject.id);
                                                        }
                                                        onOpenChange(false);
                                                    }}
                                                >
                                                    {selectedProject.id === activeProjectId ? 'この作品で作業を続ける' : 'この作品へ切り替える'}
                                                </Button>
                                            </div>
                                        </div>
                                    )}
                                </section>
                            )}
                        </div>
                    </ModalBody>
                </ModalContent>
            </AppModal>

            <AppModal
                isOpen={isCreateModalOpen.value}
                onOpenChange={(nextOpen) => {
                    isCreateModalOpen.value = nextOpen;
                }}
                size="md"
            >
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:add-folder-linear" width="22" className="text-app-primary" />
                        <span>新しい作品を作成</span>
                    </ModalHeader>
                    <ModalBody>
                        <Input
                            autoFocus
                            label="作品名"
                            placeholder="例: Sample Project"
                            value={newProjectName.value}
                            onValueChange={(value) => {
                                newProjectName.value = value;
                            }}
                            onKeyDown={(event) => {
                                // 日本語入力の変換確定の Enter で作成を始めない
                                if (event.key === 'Enter' && event.nativeEvent.isComposing === false) {
                                    void handleCreateProject();
                                }
                            }}
                        />
                        <p className="text-xs leading-[1.6] text-app-placeholder">
                            フォルダは「年月_名前」で作成され、6つの標準フォルダを用意します。
                        </p>
                    </ModalBody>
                    <ModalFooter>
                        <Button
                            variant="flat"
                            isDisabled={runningKey.value === 'create'}
                            startContent={<Icon icon="solar:close-circle-linear" width="17" />}
                            onPress={() => {
                                isCreateModalOpen.value = false;
                            }}
                        >
                            キャンセル
                        </Button>
                        <Button
                            color="primary"
                            isLoading={runningKey.value === 'create'}
                            isDisabled={newProjectName.value.trim() === ''}
                            startContent={runningKey.value !== 'create' ? <Icon icon="solar:add-folder-linear" width="17" /> : undefined}
                            onPress={() => void handleCreateProject()}
                        >
                            作成して開く
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </AppModal>
        </>
    );
}
