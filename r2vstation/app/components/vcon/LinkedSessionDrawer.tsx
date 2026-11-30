import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect } from 'react';
import { Link, useNavigate } from 'react-router';

import { ContextMenu } from '~/components/ContextMenu';
import { computeGenerationDurationSeconds, formatGenerationDuration, formatJstDateTime } from '~/utils/dateTime';

import styles from './LinkedSessionDrawer.module.scss';

import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { VConCutItem } from '~/components/vcon/VConTimeline';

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
    sessions: DrawerSessionSummary[];
    generalVideos: GeneralVideoOption[];
    onClose: () => void;
    onLinkSession: (cutId: string, sessionId: string) => void | Promise<void>;
    onUnlinkSession: (cutId: string, sessionId: string) => void | Promise<void>;
    onAssignVideoToCut: (
        cutId: string,
        source: { filePath: string; inSec: number; outSec: number; muted: boolean },
        takeRef?: { sessionId: string; takeId: string },
    ) => void;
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
    sessions,
    generalVideos,
    onClose,
    onLinkSession,
    onUnlinkSession,
    onAssignVideoToCut,
    onOpenQuickMaterial,
}: LinkedSessionDrawerProps) {
    const navigate = useNavigate();
    const activeTab = useSignal<'linked' | 'all' | 'general'>('linked');
    const trimInSec = useSignal(selectedCut?.videoSource?.inSec ?? 0);
    const busySessionId = useSignal<string | null>(null);
    const expandedSessionIds = useSignal<ReadonlySet<string>>(new Set());
    const showAllTakesSessionIds = useSignal<ReadonlySet<string>>(new Set());
    const contextMenu = useSignal<{ position: ContextMenuPosition; ariaLabel: string; items: ContextMenuItem[] } | null>(null);

    // 選択中カットが動画を持つときは現在の当て込み開始秒を同期する
    const currentVideoInSec = selectedCut?.videoSource?.inSec ?? 0;
    useEffect(() => {
        trimInSec.value = Math.round(currentVideoInSec * 100) / 100;
    }, [selectedCut?.id, currentVideoInSec, trimInSec]);

    const linkedIds = new Set(selectedCut?.linkedSessionIds ?? []);
    const linkedSessions = sessions.filter((session) => (
        linkedIds.has(session.id) || (selectedCut !== null && session.linkedCutIds.includes(selectedCut.id))
    ));
    // 現在カットへ当て込まれている動画がどのセッションのどのテイクかを ID またはファイルパス一致で特定する
    const assignedMatch = (() => {
        if (selectedCut?.mode !== 'video') return null;
        if (selectedCut.selectedTakeRef !== undefined) {
            const matchedSession = sessions.find((item) => item.id === selectedCut.selectedTakeRef?.sessionId);
            const matchedTake = matchedSession?.takes.find((item) => item.id === selectedCut.selectedTakeRef?.takeId);
            if (matchedSession !== undefined && matchedTake !== undefined) {
                return { session: matchedSession, take: matchedTake };
            }
        }
        const sourcePath = selectedCut.videoSource?.filePath;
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
    // 「当て込み開始秒」は実際に動画を割り当て済みか、現在表示中のタブに候補があるときだけ見せる
    const hasAssignableCandidates = (activeTab.value === 'general' && generalVideos.length > 0)
        || (activeTab.value === 'linked' && linkedSessions.length > 0)
        || (activeTab.value === 'all' && sessions.length > 0);
    const shouldShowTrimBar = selectedCut !== null && (selectedCut.mode === 'video' || hasAssignableCandidates === true);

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
     * テイクまたは一般動画を現在のカットへ当て込む
     *
     * @param filePath 作品相対パス
     * @param sourceDuration 元動画の長さ (秒)
     * @param takeRef 生成テイク参照 (一般動画なら undefined)
     */
    const assignWithCurrentRange = (
        filePath: string,
        sourceDuration?: number,
        takeRef?: { sessionId: string; takeId: string },
    ) => {
        if (selectedCut === null) return;
        const rawStart = Math.max(0, trimInSec.value);
        // 短い素材に長い開始秒が残っていた場合は先頭へ戻し、終了秒も素材の尺へ収める
        const safeStart = sourceDuration !== undefined && sourceDuration > 0 && rawStart >= Math.max(0, sourceDuration - 0.2)
            ? 0
            : rawStart;
        const desiredOut = safeStart + Math.max(selectedCut.durationSec, 0.5);
        const clampedOut = sourceDuration !== undefined && sourceDuration > 0
            ? Math.max(safeStart + 0.05, Math.min(desiredOut, sourceDuration))
            : desiredOut;
        onAssignVideoToCut(
            selectedCut.id,
            { filePath, inSec: safeStart, outSec: clampedOut, muted: false },
            takeRef,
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
        const items: ContextMenuItem[] = [
            ...(isVideoTake === true ? [{
                key: 'assign',
                label: '選択中のカットへ当て込む',
                icon: 'material-symbols:check',
                isDisabled: selectedCut === null,
                onAction: () => assignWithCurrentRange(take.filePath, take.durationSec, { sessionId: session.id, takeId: take.id }),
            }] : []),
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
                    <span>当て込み開始秒</span>
                    <input
                        type="number"
                        min={0}
                        max={120}
                        step={0.1}
                        value={trimInSec.value}
                        onChange={(e) => { trimInSec.value = Math.max(0, Number(e.target.value) || 0); }}
                    />
                    <span>s 〜 (+{selectedCut.durationSec.toFixed(1)}s)</span>
                </div>
            )}
            {selectedCut?.mode === 'video' && selectedCut.videoSource !== undefined && (
                <div className={styles['session-drawer__current']}>
                    <Icon icon="solar:videocamera-record-linear" width={14} className="shrink-0 text-success" />
                    <Tooltip content={selectedCut.videoSource.filePath} delay={350}>
                        <span className="min-w-0 flex-1 truncate">
                            {assignedMatch !== null
                                ? `${assignedMatch.session.name} · ${formatTakeShortLabel(assignedMatch.take.fileName)}`
                                : (selectedCut.videoSource.filePath.split('/').pop() ?? selectedCut.videoSource.filePath)}
                        </span>
                    </Tooltip>
                    <span className="shrink-0 tabular-nums text-app-placeholder">
                        {selectedCut.videoSource.inSec.toFixed(1)}s–{selectedCut.videoSource.outSec.toFixed(1)}s
                    </span>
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
                                                label: '選択中のカットへ当て込む',
                                                icon: 'material-symbols:check',
                                                isDisabled: selectedCut === null,
                                                onAction: () => assignWithCurrentRange(video.filePath, video.durationSec),
                                            },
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
                                        onClick={() => assignWithCurrentRange(video.filePath, video.durationSec)}
                                    >
                                        <Icon icon="material-symbols:check" width={14} />
                                        <span>カットへ当て込む</span>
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
                                                    const isCurrentAssigned = selectedCut?.selectedTakeRef?.takeId === take.id
                                                        || (selectedCut?.mode === 'video' && selectedCut.videoSource?.filePath === take.filePath);
                                                    const isVideoTake = session.kind === 'video' && /\.(mp4|mov|webm|mkv|avi)$/i.test(take.filePath);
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
                                                                        onClick={() => assignWithCurrentRange(take.filePath, take.durationSec, { sessionId: session.id, takeId: take.id })}
                                                                    >
                                                                        <Icon icon="material-symbols:check" width={13} />
                                                                        <span>{isCurrentAssigned === true ? '当て込み中' : '当て込む'}</span>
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
