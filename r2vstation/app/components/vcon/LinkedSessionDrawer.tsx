import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect } from 'react';
import { Link, useNavigate } from 'react-router';

import { ContextMenu } from '~/components/ContextMenu';
import { computeGenerationDurationSeconds, formatGenerationDuration, formatJstDateTime } from '~/utils/dateTime';

import styles from './LinkedSessionDrawer.module.scss';

import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { VConCutItem, VConVideoItem } from '~/components/vcon/VConTimeline';

/**
 * テイクのファイル名から短い表示ラベル (Take01 など) を作る
 *
 * @param fileName テイクのファイル名
 * @returns 表示用の短いラベル
 */
function formatTakeShortLabel(fileName: string): string {
    const match = /^(Take\d+)/i.exec(fileName);
    if (match !== null) return match[1];
    const withoutExt = fileName.replace(/\.[^.]+$/, '');
    return withoutExt.length > 14 ? `${withoutExt.slice(0, 13)}…` : withoutExt;
}

/**
 * ドロワーのテイクの、生成または追加した時刻 (日本時間) と生成にかかった時間
 *
 * @param props.take テイクの要約
 */
function DrawerTakeTime({ take }: { take: DrawerTakeSummary }) {
    const timestamp = formatJstDateTime(take.submittedAt ?? take.createdAt ?? null);
    // 日時の記録が読めるテイクだけ、時刻の行を表示する
    if (timestamp === null) {
        return null;
    }
    const seconds = take.isManual === false && take.createdAt !== undefined
        ? computeGenerationDurationSeconds({ origin: 'generated', createdAt: take.createdAt, submittedAt: take.submittedAt ?? null, providerCompletedAt: null, completedAt: take.completedAt ?? null })
        : null;
    return (
        <p className={styles['session-drawer__take-time']}>
            <span aria-label={`${take.isManual ? '追加した時刻' : '生成した時刻'} ${timestamp}`}>
                <Icon icon="solar:clock-circle-linear" width={11} />
                {timestamp}
            </span>
            {seconds !== null && (
                <span>
                    <Icon icon="solar:stopwatch-linear" width={11} />
                    {formatGenerationDuration(seconds)}
                </span>
            )}
        </p>
    );
}

/** ドロワーに表示するテイクの要約 */
interface DrawerTakeSummary {
    id: string;
    fileName: string;
    filePath: string;
    thumbnailUrl?: string;
    durationSec?: number;
    visualRating?: number;
    isRejected: boolean;
    isManual: boolean;
    /** テイクを作った時刻 (古い loader の応答では無い) */
    createdAt?: string;
    /** 投入した時刻と、取り込みを終えた時刻 */
    submittedAt?: string | null;
    completedAt?: string | null;
}

/** ドロワーに表示するセッションの要約 */
export interface DrawerSessionSummary {
    id: string;
    name: string;
    kind: 'video' | 'image';
    linkedCutIds: string[];
    isAutoPolicyEnabled: boolean;
    takes: DrawerTakeSummary[];
}

/** 作品内の一般動画アセット (ダンス動画や実写素材等) */
export interface GeneralVideoOption {
    filePath: string;
    label: string;
    durationSec?: number;
}

interface LinkedSessionDrawerProps {
    projectId: string;
    selectedCut: VConCutItem | null;
    videoItems: VConVideoItem[];
    selectedVideoItem: VConVideoItem | null;
    sessions: DrawerSessionSummary[];
    generalVideos: GeneralVideoOption[];
    onClose: () => void;
    onLinkSession: (cutId: string, sessionId: string) => void | Promise<void>;
    onUnlinkSession: (cutId: string, sessionId: string) => void | Promise<void>;
    onInsertVideoItem: (
        cutId: string,
        source: {
            filePath: string;
            inSec: number;
            outSec: number;
            sourceDurationSec?: number;
            label?: string;
            takeRef?: { sessionId: string; takeId: string };
        },
        mode: 'replace' | 'append',
    ) => void;
    onUpdateVideoItem: (itemId: string, patch: Partial<VConVideoItem>) => void;
    onDeleteVideoItem: (itemId: string) => void;
    onOpenQuickMaterial: (filePath: string, currentSec: number) => void;
}

/**
 * Vコンテ画面右側の開閉式「紐づけセッション＆動画当て込みドロワー」
 *
 * 選択中のカットに紐づく生成セッションの候補テイクと、作品内の一般動画 (02_Reference / 04_Media 等) から
 * 任意の区間を指定してワンクリックでカットへ当て込める。二次的な操作は独自 ContextMenu へ集約する。
 */
export const LinkedSessionDrawer = memo(function LinkedSessionDrawer({
    projectId,
    selectedCut,
    videoItems,
    selectedVideoItem,
    sessions,
    generalVideos,
    onClose,
    onLinkSession,
    onUnlinkSession,
    onInsertVideoItem,
    onUpdateVideoItem,
    onDeleteVideoItem,
    onOpenQuickMaterial,
}: LinkedSessionDrawerProps) {
    const navigate = useNavigate();
    const activeTab = useSignal<'linked' | 'all' | 'general'>('linked');
    const trimInSec = useSignal(0);
    const trimOutText = useSignal('');
    const busySessionId = useSignal<string | null>(null);
    const expandedSessionIds = useSignal<ReadonlySet<string>>(new Set());
    const showAllTakesSessionIds = useSignal<ReadonlySet<string>>(new Set());
    const contextMenu = useSignal<{ position: ContextMenuPosition; ariaLabel: string; items: ContextMenuItem[] } | null>(null);

    // 選択中カットへ属する完成動画アイテム (選択中アイテムがあればそれを優先して編集対象にする)
    const cutVideoItems = selectedCut !== null ? videoItems.filter((item) => item.cutId === selectedCut.id) : [];
    const focusedVideoItem = (selectedVideoItem !== null && selectedCut !== null && selectedVideoItem.cutId === selectedCut.id)
        ? selectedVideoItem
        : (cutVideoItems[0] ?? null);

    // 選択中カットが切り替わったら挿入用トリム入力欄を初期化する
    const focusedInSec = focusedVideoItem?.inSec ?? selectedCut?.videoSource?.inSec ?? 0;
    useEffect(() => {
        trimInSec.value = Math.round(focusedInSec * 100) / 100;
        trimOutText.value = '';
    }, [selectedCut?.id, focusedInSec, trimInSec, trimOutText]);

    const linkedIds = new Set(selectedCut?.linkedSessionIds ?? []);
    const linkedSessions = sessions.filter((session) => (
        linkedIds.has(session.id) || (selectedCut !== null && session.linkedCutIds.includes(selectedCut.id))
    ));
    // 現在カットへ配置中の動画アイテム (なければレガシー videoSource) がどのセッションのテイクかを特定する
    const assignedMatch = (() => {
        const refTake = focusedVideoItem?.takeRef ?? (selectedCut?.mode === 'video' ? selectedCut.selectedTakeRef : undefined);
        if (refTake !== undefined) {
            const matchedSession = sessions.find((item) => item.id === refTake.sessionId);
            const matchedTake = matchedSession?.takes.find((item) => item.id === refTake.takeId);
            if (matchedSession !== undefined && matchedTake !== undefined) {
                return { session: matchedSession, take: matchedTake };
            }
        }
        const sourcePath = focusedVideoItem?.filePath ?? (selectedCut?.mode === 'video' ? selectedCut.videoSource?.filePath : undefined);
        if (sourcePath !== undefined) {
            for (const session of sessions) {
                const matchedTake = session.takes.find((item) => item.filePath === sourcePath);
                if (matchedTake !== undefined) {
                    return { session, take: matchedTake };
                }
            }
        }
        return null;
    })();
    const assignedSessionId = assignedMatch?.session.id ?? null;
    const displaySessions = activeTab.value === 'linked' ? linkedSessions : sessions;
    // 「挿入時の切り出し範囲」は候補があるときだけ表示する
    const hasAssignableCandidates = (activeTab.value === 'general' && generalVideos.length > 0)
        || (activeTab.value === 'linked' && linkedSessions.length > 0)
        || (activeTab.value === 'all' && sessions.length > 0);
    const shouldShowTrimBar = selectedCut !== null && (focusedVideoItem !== null || hasAssignableCandidates === true);

    /**
     * 「すべて」タブでセッションを展開しているか判定する (明示開閉がなければ当て込み中・紐づけ済み・先頭1件を開く)
     *
     * @param sessionId セッション ID
     * @param index 一覧内の位置
     * @param isLinked 選択カットへ紐づいているか
     * @returns 展開していれば true
     */
    const isSessionExpanded = (sessionId: string, index: number, isLinked: boolean): boolean => {
        if (activeTab.value === 'linked') return true;
        if (expandedSessionIds.value.size > 0) {
            return expandedSessionIds.value.has(sessionId);
        }
        return assignedSessionId === sessionId
            || isLinked === true
            || (assignedSessionId === null && linkedSessions.length === 0 && index === 0);
    };

    /**
     * 「すべて」タブでセッションのアコーディオンを開閉する
     *
     * @param sessionId 対象セッション ID
     */
    const toggleSessionExpand = (sessionId: string): void => {
        const next = new Set(expandedSessionIds.peek());
        // 初回クリック時は既定で開いていた項目も引き継いでから対象だけ反転する
        if (next.size === 0) {
            sessions.forEach((item, idx) => {
                const itemLinked = selectedCut !== null && (linkedIds.has(item.id) || item.linkedCutIds.includes(selectedCut.id));
                if (
                    assignedSessionId === item.id
                    || itemLinked === true
                    || (assignedSessionId === null && linkedSessions.length === 0 && idx === 0)
                ) {
                    next.add(item.id);
                }
            });
        }
        if (next.has(sessionId) === true) {
            next.delete(sessionId);
        } else {
            next.add(sessionId);
        }
        expandedSessionIds.value = next;
    };

    /**
     * テイクまたは一般動画を現在のカットへ完成動画アイテムとして挿入する。
     * 終了秒が未指定なら元動画の末尾までを挿入し、カット尺より長い場合は所属カットを自動伸長する。
     * @param filePath 作品相対パス
     * @param sourceDuration 元動画の長さ (秒)
     * @param label 表示用ラベル
     * @param takeRef 生成テイク参照 (一般動画なら undefined)
     * @param mode replace で既存アイテムを差し替え、append で末尾へ追加配置
     */
    const insertWithCurrentRange = (
        filePath: string,
        sourceDuration?: number,
        label?: string,
        takeRef?: { sessionId: string; takeId: string },
        mode: 'replace' | 'append' = 'replace',
    ) => {
        if (selectedCut === null) return;
        const rawStart = Math.max(0, trimInSec.value);
        const safeStart = sourceDuration !== undefined && sourceDuration > 0 && rawStart >= Math.max(0, sourceDuration - 0.1)
            ? 0
            : rawStart;
        const parsedOut = trimOutText.value.trim() !== '' ? Number(trimOutText.value) : Number.NaN;
        const defaultEnd = sourceDuration !== undefined && sourceDuration > safeStart + 0.05
            ? sourceDuration
            : safeStart + Math.max(selectedCut.durationSec, 1);
        const desiredOut = Number.isFinite(parsedOut) && parsedOut > safeStart + 0.05 ? parsedOut : defaultEnd;
        const clampedOut = sourceDuration !== undefined && sourceDuration > 0
            ? Math.max(safeStart + 0.05, Math.min(desiredOut, sourceDuration))
            : Math.max(safeStart + 0.05, desiredOut);
        onInsertVideoItem(
            selectedCut.id,
            {
                filePath,
                inSec: Math.round(safeStart * 240) / 240,
                outSec: Math.round(clampedOut * 240) / 240,
                sourceDurationSec: sourceDuration !== undefined && sourceDuration > 0 ? sourceDuration : undefined,
                label,
                takeRef,
            },
            mode,
        );
    };

    /**
     * セッションの紐づけ・解除を loading 表示付きで実行する
     *
     * @param sessionId セッション ID
     * @param isCurrentlyLinked 現在紐づいているか
     */
    const toggleLink = async (sessionId: string, isCurrentlyLinked: boolean) => {
        if (selectedCut === null || busySessionId.value !== null) return;
        busySessionId.value = sessionId;
        try {
            if (isCurrentlyLinked === true) {
                await onUnlinkSession(selectedCut.id, sessionId);
            } else {
                await onLinkSession(selectedCut.id, sessionId);
            }
        } finally {
            busySessionId.value = null;
        }
    };

    /**
     * テイク操作の独自右クリックメニューを開く
     *
     * @param position 表示座標
     * @param session 親セッション
     * @param take 対象テイク
     * @param isLinked 選択中カットへ紐づいているか
     */
    const openTakeMenu = (position: ContextMenuPosition, session: DrawerSessionSummary, take: DrawerTakeSummary, isLinked: boolean) => {
        const isVideoTake = session.kind === 'video' && /\.(mp4|mov|webm|mkv|avi)$/i.test(take.filePath);
        const sessionUrl = `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(session.id)}/takes/${encodeURIComponent(take.id)}`;
        const takeLabel = `${session.name} · ${formatTakeShortLabel(take.fileName)}`;
        const items: ContextMenuItem[] = [
            ...(isVideoTake === true ? [
                {
                    key: 'assign-replace',
                    label: cutVideoItems.length > 0 ? '選択中カットの完成動画を差し替え' : '選択中カットへ完成動画として挿入',
                    icon: 'material-symbols:check',
                    isDisabled: selectedCut === null,
                    onAction: () => insertWithCurrentRange(take.filePath, take.durationSec, takeLabel, { sessionId: session.id, takeId: take.id }, 'replace'),
                },
                ...(cutVideoItems.length > 0 ? [{
                    key: 'assign-append',
                    label: '選択中カットへ追加配置',
                    icon: 'material-symbols:add',
                    isDisabled: selectedCut === null,
                    onAction: () => insertWithCurrentRange(take.filePath, take.durationSec, takeLabel, { sessionId: session.id, takeId: take.id }, 'append'),
                }] : []),
            ] : []),
            {
                key: 'quick-material',
                label: 'フレーム切り出し・背景除去',
                icon: 'solar:magic-stick-3-linear',
                onAction: () => onOpenQuickMaterial(take.filePath, trimInSec.value),
            },
            {
                key: 'open-session',
                label: 'セッション画面で開く',
                icon: 'solar:clapperboard-play-linear',
                onAction: () => navigate(sessionUrl),
            },
            {
                key: 'open-new-tab',
                label: '新しいタブで開く',
                icon: 'solar:square-top-down-linear',
                onAction: () => { window.open(sessionUrl, '_blank', 'noopener'); },
            },
            ...(selectedCut !== null ? [{
                key: 'toggle-link',
                label: isLinked === true ? 'このカットとの紐づけを解除' : 'このカットに紐づける',
                icon: 'solar:link-round-linear',
                isDanger: isLinked === true,
                onAction: () => { void toggleLink(session.id, isLinked); },
            }] : []),
        ];
        contextMenu.value = { position, ariaLabel: `${take.fileName} の操作`, items };
    };

    return (
        <aside className={styles['session-drawer']} aria-label="動画当て込みと紐づけセッション">
            <header className={styles['session-drawer__header']}>
                <div className={styles['session-drawer__title']}>
                    <Icon icon="solar:clapperboard-play-linear" width={18} />
                    <span>動画当て込み</span>
                </div>
                <Tooltip content="動画当て込みペインを閉じる">
                    <button type="button" className={styles['session-drawer__icon-btn']} aria-label="閉じる" onClick={onClose}>
                        <Icon icon="material-symbols:right-panel-close" width={18} />
                    </button>
                </Tooltip>
            </header>

            <div className={styles['session-drawer__tabs']}>
                <button
                    type="button"
                    className={[styles['session-drawer__tab'], activeTab.value === 'linked' ? styles['session-drawer__tab--on'] : ''].join(' ')}
                    onClick={() => { activeTab.value = 'linked'; }}
                >
                    <Icon icon="solar:link-round-linear" width={13} />
                    <span>紐づけ ({linkedSessions.length})</span>
                </button>
                <button
                    type="button"
                    className={[styles['session-drawer__tab'], activeTab.value === 'all' ? styles['session-drawer__tab--on'] : ''].join(' ')}
                    onClick={() => { activeTab.value = 'all'; }}
                >
                    <Icon icon="solar:clapperboard-play-linear" width={13} />
                    <span>すべて ({sessions.length})</span>
                </button>
                <button
                    type="button"
                    className={[styles['session-drawer__tab'], activeTab.value === 'general' ? styles['session-drawer__tab--on'] : ''].join(' ')}
                    onClick={() => { activeTab.value = 'general'; }}
                >
                    <Icon icon="solar:videocamera-record-linear" width={13} />
                    <span>動画 ({generalVideos.length})</span>
                </button>
            </div>

            {shouldShowTrimBar === true && selectedCut !== null && (
                <div className={styles['session-drawer__trim-bar']}>
                    <span>挿入範囲</span>
                    <input
                        type="number"
                        min={0}
                        max={600}
                        step={0.1}
                        aria-label="挿入開始秒"
                        value={trimInSec.value}
                        onChange={(e) => { trimInSec.value = Math.max(0, Number(e.target.value) || 0); }}
                    />
                    <span>〜</span>
                    <input
                        type="number"
                        min={0}
                        max={600}
                        step={0.1}
                        aria-label="挿入終了秒 (空欄で末尾まで)"
                        placeholder="末尾"
                        value={trimOutText.value}
                        onChange={(e) => { trimOutText.value = e.target.value; }}
                    />
                    <span>s</span>
                </div>
            )}
            {focusedVideoItem !== null && (
                <div className={styles['session-drawer__current-card']}>
                    <div className={styles['session-drawer__current-head']}>
                        <Icon icon="solar:videocamera-record-linear" width={14} className="shrink-0 text-success" />
                        <Tooltip content={focusedVideoItem.filePath} delay={350}>
                            <span className="min-w-0 flex-1 truncate font-bold">
                                {focusedVideoItem.label
                                    ?? (assignedMatch !== null
                                        ? `${assignedMatch.session.name} · ${formatTakeShortLabel(assignedMatch.take.fileName)}`
                                        : (focusedVideoItem.filePath.split('/').pop() ?? focusedVideoItem.filePath))}
                            </span>
                        </Tooltip>
                        <Tooltip content={focusedVideoItem.muted === true ? '音声ミュート解除' : '音声ミュート'}>
                            <button
                                type="button"
                                className={styles['session-drawer__mini-btn']}
                                aria-label={focusedVideoItem.muted === true ? '音声ミュート解除' : '音声ミュート'}
                                onClick={() => onUpdateVideoItem(focusedVideoItem.id, { muted: !focusedVideoItem.muted })}
                            >
                                <Icon icon={focusedVideoItem.muted === true ? 'material-symbols:volume-off' : 'material-symbols:volume-up'} width={13} />
                            </button>
                        </Tooltip>
                        <Tooltip content="この完成動画アイテムを削除">
                            <button
                                type="button"
                                className={styles['session-drawer__mini-btn']}
                                aria-label="完成動画アイテムを削除"
                                onClick={() => onDeleteVideoItem(focusedVideoItem.id)}
                            >
                                <Icon icon="solar:trash-bin-trash-linear" width={13} />
                            </button>
                        </Tooltip>
                    </div>
                    <div className={styles['session-drawer__current-inputs']}>
                        <label>
                            <span>開始</span>
                            <input
                                type="number"
                                min={0}
                                max={Math.max(0, focusedVideoItem.outSec - 0.05)}
                                step={0.05}
                                value={Math.round(focusedVideoItem.inSec * 100) / 100}
                                onChange={(e) => {
                                    const nextIn = Math.max(0, Math.min(focusedVideoItem.outSec - 0.05, Number(e.target.value) || 0));
                                    onUpdateVideoItem(focusedVideoItem.id, { inSec: Math.round(nextIn * 240) / 240 });
                                }}
                            />
                        </label>
                        <label>
                            <span>終了</span>
                            <input
                                type="number"
                                min={focusedVideoItem.inSec + 0.05}
                                max={focusedVideoItem.sourceDurationSec ?? 600}
                                step={0.05}
                                value={Math.round(focusedVideoItem.outSec * 100) / 100}
                                onChange={(e) => {
                                    const rawOut = Number(e.target.value) || (focusedVideoItem.inSec + 0.5);
                                    const capped = focusedVideoItem.sourceDurationSec !== undefined
                                        ? Math.min(focusedVideoItem.sourceDurationSec, rawOut)
                                        : rawOut;
                                    const nextOut = Math.max(focusedVideoItem.inSec + 0.05, capped);
                                    onUpdateVideoItem(focusedVideoItem.id, { outSec: Math.round(nextOut * 240) / 240 });
                                }}
                            />
                        </label>
                        <label>
                            <span>位置</span>
                            <input
                                type="number"
                                min={0}
                                max={600}
                                step={0.05}
                                value={Math.round(focusedVideoItem.offsetInCutSec * 100) / 100}
                                onChange={(e) => {
                                    const nextOffset = Math.max(0, Number(e.target.value) || 0);
                                    onUpdateVideoItem(focusedVideoItem.id, { offsetInCutSec: Math.round(nextOffset * 240) / 240 });
                                }}
                            />
                        </label>
                    </div>
                </div>
            )}

            <div className={[styles['session-drawer__body'], 'scrollbar-thin'].join(' ')}>
                {activeTab.value === 'general' ? (
                    <div className={styles['session-drawer__list']}>
                        {generalVideos.length === 0 && (
                            <p className={styles['session-drawer__empty']}>
                                02_Reference/Motion や 04_Media/Camera に動画ファイルがありません
                            </p>
                        )}
                        {generalVideos.map((video) => (
                            <div
                                key={video.filePath}
                                className={styles['session-drawer__general-item']}
                                onContextMenu={(e) => {
                                    e.preventDefault();
                                    contextMenu.value = {
                                        position: { x: e.clientX, y: e.clientY },
                                        ariaLabel: `${video.label} の操作`,
                                        items: [
                                            {
                                                key: 'assign',
                                                label: cutVideoItems.length > 0 ? '選択中カットの完成動画を差し替え' : '選択中カットへ完成動画として挿入',
                                                icon: 'material-symbols:check',
                                                isDisabled: selectedCut === null,
                                                onAction: () => insertWithCurrentRange(video.filePath, video.durationSec, video.label, undefined, 'replace'),
                                            },
                                            ...(cutVideoItems.length > 0 ? [{
                                                key: 'assign-append',
                                                label: '選択中カットへ追加配置',
                                                icon: 'material-symbols:add',
                                                isDisabled: selectedCut === null,
                                                onAction: () => insertWithCurrentRange(video.filePath, video.durationSec, video.label, undefined, 'append'),
                                            }] : []),
                                            {
                                                key: 'quick-material',
                                                label: 'フレーム切り出し・背景除去',
                                                icon: 'solar:magic-stick-3-linear',
                                                onAction: () => onOpenQuickMaterial(video.filePath, trimInSec.value),
                                            },
                                        ],
                                    };
                                }}
                            >
                                <div className={styles['session-drawer__general-info']}>
                                    <Icon icon="solar:videocamera-record-linear" width={16} />
                                    <Tooltip content={video.filePath} delay={400}>
                                        <span>{video.label}</span>
                                    </Tooltip>
                                </div>
                                <div className={styles['session-drawer__general-actions']}>
                                    <button
                                        type="button"
                                        className={styles['session-drawer__btn']}
                                        disabled={selectedCut === null}
                                        onClick={() => insertWithCurrentRange(video.filePath, video.durationSec, video.label, undefined, 'replace')}
                                    >
                                        <Icon icon="material-symbols:check" width={14} />
                                        <span>{cutVideoItems.length > 0 ? '差し替え' : 'カットへ挿入'}</span>
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className={styles['session-drawer__list']}>
                        {displaySessions.length === 0 && (
                            <p className={styles['session-drawer__empty']}>
                                {activeTab.value === 'linked'
                                    ? 'このカットに紐づいたセッションはまだありません。「すべて」から紐づけるか、タイムラインの「生成へ」から作れます。'
                                    : 'セッションがまだありません。'}
                            </p>
                        )}
                        {displaySessions.map((session, index) => {
                            const isLinked = selectedCut !== null
                                && (linkedIds.has(session.id) || session.linkedCutIds.includes(selectedCut.id));
                            // 評価が高い順 → 同評価なら新しい (後ろの) テイクを優先して先頭へ並べ、最新のリテイクを見逃さないようにする
                            const activeTakes = [...session.takes]
                                .reverse()
                                .filter((take) => take.isRejected === false)
                                .sort((a, b) => (b.visualRating ?? 0) - (a.visualRating ?? 0));
                            const sessionHref = `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(session.id)}`;
                            const isExpanded = isSessionExpanded(session.id, index, isLinked);
                            const isShowingAll = showAllTakesSessionIds.value.has(session.id);
                            const visibleTakes = isShowingAll === true ? activeTakes : activeTakes.slice(0, 12);
                            const hiddenCount = Math.max(0, activeTakes.length - visibleTakes.length);
                            return (
                                <section key={session.id} className={styles['session-drawer__session']}>
                                    <div className={styles['session-drawer__session-head']}>
                                        {activeTab.value === 'all' && (
                                            <button
                                                type="button"
                                                className={styles['session-drawer__fold-btn']}
                                                aria-expanded={isExpanded}
                                                aria-label={isExpanded === true ? `${session.name} を畳む` : `${session.name} を開く`}
                                                onClick={() => toggleSessionExpand(session.id)}
                                            >
                                                <Icon icon={isExpanded === true ? 'material-symbols:keyboard-arrow-down' : 'material-symbols:keyboard-arrow-right'} width={16} />
                                            </button>
                                        )}
                                        <Tooltip content={`${session.name} をセッション画面で開く`} delay={450}>
                                            <Link to={sessionHref} className={styles['session-drawer__session-link']}>
                                                {session.name}
                                            </Link>
                                        </Tooltip>
                                        <div className={styles['session-drawer__session-btns']}>
                                            {selectedCut !== null && (
                                                <Tooltip content={isLinked === true ? 'このカットとの紐づけを外す' : 'このカットに紐づける'}>
                                                    <button
                                                        type="button"
                                                        className={[styles['session-drawer__mini-btn'], isLinked === true ? styles['session-drawer__mini-btn--on'] : ''].join(' ')}
                                                        disabled={busySessionId.value === session.id}
                                                        aria-label={isLinked === true ? '紐づけを外す' : '紐づける'}
                                                        onClick={() => { void toggleLink(session.id, isLinked); }}
                                                    >
                                                        <Icon icon={busySessionId.value === session.id ? 'svg-spinners:ring-resize' : 'solar:link-round-linear'} width={14} />
                                                    </button>
                                                </Tooltip>
                                            )}
                                        </div>
                                    </div>
                                    <div className={styles['session-drawer__meta']}>
                                        <span>採用候補 {activeTakes.length} 件</span>
                                        {session.isAutoPolicyEnabled === true && (
                                            <span className={styles['session-drawer__policy-pill']}>自律枠 ON</span>
                                        )}
                                    </div>
                                    {isExpanded === true && (
                                        <>
                                            <div className={styles['session-drawer__takes']}>
                                                {visibleTakes.map((take) => {
                                                    const isCurrentAssigned = cutVideoItems.some((item) => item.takeRef?.takeId === take.id || item.filePath === take.filePath)
                                                        || selectedCut?.selectedTakeRef?.takeId === take.id
                                                        || (selectedCut?.mode === 'video' && selectedCut.videoSource?.filePath === take.filePath);
                                                    const isVideoTake = session.kind === 'video' && /\.(mp4|mov|webm|mkv|avi)$/i.test(take.filePath);
                                                    const takeLabel = `${session.name} · ${formatTakeShortLabel(take.fileName)}`;
                                                    return (
                                                        <div
                                                            key={take.id}
                                                            className={[styles['session-drawer__take'], isCurrentAssigned === true ? styles['session-drawer__take--assigned'] : ''].join(' ')}
                                                            onContextMenu={(e) => {
                                                                e.preventDefault();
                                                                openTakeMenu({ x: e.clientX, y: e.clientY }, session, take, isLinked);
                                                            }}
                                                        >
                                                            <div className={styles['session-drawer__take-thumb']}>
                                                                {take.thumbnailUrl ? (
                                                                    <img src={take.thumbnailUrl} alt={take.fileName} loading="lazy" decoding="async" />
                                                                ) : (
                                                                    <Icon icon="solar:videocamera-record-linear" width={20} />
                                                                )}
                                                                {take.visualRating !== undefined && take.visualRating > 0 && (
                                                                    <span className={styles['session-drawer__rating']}>★{take.visualRating}</span>
                                                                )}
                                                                <span className={styles['session-drawer__take-label']}>{formatTakeShortLabel(take.fileName)}</span>
                                                                <button
                                                                    type="button"
                                                                    className={styles['session-drawer__take-menu']}
                                                                    aria-label={`${take.fileName} の操作`}
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        const rect = e.currentTarget.getBoundingClientRect();
                                                                        openTakeMenu({ x: rect.left, y: rect.bottom }, session, take, isLinked);
                                                                    }}
                                                                >
                                                                    <Icon icon="solar:menu-dots-bold" width={13} rotate={1} />
                                                                </button>
                                                            </div>
                                                            <DrawerTakeTime take={take} />
                                                            <div className={styles['session-drawer__take-actions']}>
                                                                {isVideoTake === true ? (
                                                                    <button
                                                                        type="button"
                                                                        className={styles['session-drawer__btn']}
                                                                        disabled={selectedCut === null}
                                                                        onClick={() => insertWithCurrentRange(take.filePath, take.durationSec, takeLabel, { sessionId: session.id, takeId: take.id }, 'replace')}
                                                                    >
                                                                        <Icon icon="material-symbols:check" width={13} />
                                                                        <span>{isCurrentAssigned === true ? '挿入中' : 'カットへ挿入'}</span>
                                                                    </button>
                                                                ) : (
                                                                    <span className={styles['session-drawer__meta']}>画像テイク</span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                            {hiddenCount > 0 && (
                                                <button
                                                    type="button"
                                                    className={[styles['session-drawer__btn'], 'mt-2'].join(' ')}
                                                    onClick={() => {
                                                        const next = new Set(showAllTakesSessionIds.peek());
                                                        next.add(session.id);
                                                        showAllTakesSessionIds.value = next;
                                                    }}
                                                >
                                                    <Icon icon="material-symbols:expand-more" width={15} />
                                                    <span>残り {hiddenCount} 件をすべて表示</span>
                                                </button>
                                            )}
                                        </>
                                    )}
                                </section>
                            );
                        })}
                    </div>
                )}
            </div>

            <ContextMenu
                position={contextMenu.value?.position ?? null}
                ariaLabel={contextMenu.value?.ariaLabel ?? '操作'}
                items={contextMenu.value?.items ?? []}
                onClose={() => { contextMenu.value = null; }}
            />
        </aside>
    );
});
