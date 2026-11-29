import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useNavigate } from 'react-router';

import styles from './LinkedSessionDrawer.module.scss';

import type { VConCutItem } from '~/components/vcon/VConTimeline';

/** ドロワーに表示するテイクの要約 */
export interface DrawerTakeSummary {
    id: string;
    fileName: string;
    filePath: string;
    thumbnailUrl?: string;
    durationSec?: number;
    visualRating?: number;
    status: string;
    isRejected: boolean;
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
    onLinkSession: (cutId: string, sessionId: string) => void;
    onUnlinkSession: (cutId: string, sessionId: string) => void;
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
 * 任意の区間を指定してワンクリックでカットへ当て込める。
 */
export function LinkedSessionDrawer({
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
    const trimInSec = useSignal(0);

    const linkedIds = new Set(selectedCut?.linkedSessionIds ?? []);
    const linkedSessions = sessions.filter((session) => (
        linkedIds.has(session.id) || (selectedCut !== null && session.linkedCutIds.includes(selectedCut.id))
    ));
    const displaySessions = activeTab.value === 'linked' ? linkedSessions : sessions;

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

    return (
        <aside className={styles['session-drawer']} aria-label="紐づけセッションと動画当て込み">
            <header className={styles['session-drawer__header']}>
                <div className={styles['session-drawer__title']}>
                    <Icon icon="solar:clapperboard-play-linear" width={18} />
                    <span>セッション・動画当て込み</span>
                </div>
                <button type="button" className={styles['session-drawer__icon-btn']} aria-label="閉じる" onClick={onClose}>
                    <Icon icon="material-symbols:right-panel-close" width={18} />
                </button>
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

            {selectedCut !== null && (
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

            <div className={[styles['session-drawer__body'], 'scrollbar-thin'].join(' ')}>
                {activeTab.value === 'general' ? (
                    <div className={styles['session-drawer__list']}>
                        {generalVideos.length === 0 && (
                            <p className={styles['session-drawer__empty']}>
                                02_Reference/Motion や 04_Media/Camera に動画ファイルがありません
                            </p>
                        )}
                        {generalVideos.map((video) => (
                            <div key={video.filePath} className={styles['session-drawer__general-item']}>
                                <div className={styles['session-drawer__general-info']}>
                                    <Icon icon="solar:videocamera-record-linear" width={16} />
                                    <span title={video.filePath}>{video.label}</span>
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
                                    ? 'このカットに紐づいたセッションはまだありません。「全セッション」から紐づけるか、タイムラインの「選択カットを生成へ」から作れます。'
                                    : 'セッションがまだありません。'}
                            </p>
                        )}
                        {displaySessions.map((session) => {
                            const isLinked = selectedCut !== null
                                && (linkedIds.has(session.id) || session.linkedCutIds.includes(selectedCut.id));
                            const activeTakes = session.takes.filter((take) => take.isRejected === false);
                            return (
                                <section key={session.id} className={styles['session-drawer__session']}>
                                    <div className={styles['session-drawer__session-head']}>
                                        <strong title={session.name}>{session.name}</strong>
                                        <div className={styles['session-drawer__session-btns']}>
                                            {selectedCut !== null && (
                                                <Tooltip content={isLinked === true ? 'このカットとの紐づけを外す' : 'このカットに紐づける'}>
                                                    <button
                                                        type="button"
                                                        className={[styles['session-drawer__mini-btn'], isLinked === true ? styles['session-drawer__mini-btn--on'] : ''].join(' ')}
                                                        onClick={() => (
                                                            isLinked === true
                                                                ? onUnlinkSession(selectedCut.id, session.id)
                                                                : onLinkSession(selectedCut.id, session.id)
                                                        )}
                                                    >
                                                        <Icon icon="solar:link-round-linear" width={14} />
                                                    </button>
                                                </Tooltip>
                                            )}
                                            <Tooltip content="セッション画面で大きく開いて選別する">
                                                <button
                                                    type="button"
                                                    className={styles['session-drawer__mini-btn']}
                                                    onClick={() => navigate(`/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(session.id)}`)}
                                                >
                                                    <Icon icon="material-symbols:open-in-new" width={14} />
                                                </button>
                                            </Tooltip>
                                        </div>
                                    </div>
                                    <div className={styles['session-drawer__meta']}>
                                        <span>採用候補 {activeTakes.length} 件</span>
                                        {session.isAutoPolicyEnabled === true && (
                                            <span className={styles['session-drawer__policy-pill']}>自律枠 ON</span>
                                        )}
                                    </div>
                                    <div className={styles['session-drawer__takes']}>
                                        {activeTakes.slice(0, 12).map((take) => {
                                            const isCurrentAssigned = selectedCut?.selectedTakeRef?.takeId === take.id;
                                            return (
                                                <div
                                                    key={take.id}
                                                    className={[styles['session-drawer__take'], isCurrentAssigned === true ? styles['session-drawer__take--assigned'] : ''].join(' ')}
                                                >
                                                    <div className={styles['session-drawer__take-thumb']}>
                                                        {take.thumbnailUrl ? (
                                                            <img src={take.thumbnailUrl} alt={take.fileName} loading="lazy" />
                                                        ) : (
                                                            <Icon icon="solar:videocamera-record-linear" width={20} />
                                                        )}
                                                        {take.visualRating !== undefined && take.visualRating > 0 && (
                                                            <span className={styles['session-drawer__rating']}>★{take.visualRating}</span>
                                                        )}
                                                    </div>
                                                    <div className={styles['session-drawer__take-actions']}>
                                                        {session.kind === 'video' && /\.(mp4|mov|webm|mkv|avi)$/i.test(take.filePath) ? (
                                                            <button
                                                                type="button"
                                                                className={styles['session-drawer__btn']}
                                                                disabled={selectedCut === null}
                                                                onClick={() => assignWithCurrentRange(take.filePath, take.durationSec, { sessionId: session.id, takeId: take.id })}
                                                            >
                                                                <Icon icon="material-symbols:check" width={13} />
                                                                <span>当て込む</span>
                                                            </button>
                                                        ) : (
                                                            <span className={styles['session-drawer__meta']}>画像テイク</span>
                                                        )}
                                                        <Tooltip content="コマ切り出し・背景抜きモーダルを開く">
                                                            <button
                                                                type="button"
                                                                className={styles['session-drawer__mini-btn']}
                                                                onClick={() => onOpenQuickMaterial(take.filePath, trimInSec.value)}
                                                            >
                                                                <Icon icon="solar:magic-stick-3-linear" width={13} />
                                                            </button>
                                                        </Tooltip>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </section>
                            );
                        })}
                    </div>
                )}
            </div>
        </aside>
    );
}
