import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import styles from './VideoPlayer.module.scss';

import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';


/** シークバーの直下に並べる区間 (動画のカットなど) */
export interface VideoSegment {
    id: string;
    startSec: number;
    endSec: number;
    /** 帯の色の種類 (best は最も強調し、empty は枠線だけにする) */
    tone: 'best' | 'good' | 'neutral' | 'bad' | 'empty';
    /** 帯の下縁に出す点の印 (accent は注目の候補、warning は注意) */
    marker?: 'accent' | 'warning' | null;
    /** ツールチップと読み上げに使う説明 */
    label: string;
}

interface VideoPlayerProps {
    /** 動画ファイルの URL */
    src: string;
    /** 再生前に表示するポスター画像の URL */
    poster?: string;
    /** 親コンポーネントから現在の再生時刻や video 要素を参照するための ref */
    videoRef?: RefObject<HTMLVideoElement | null>;
    /** テイクカードから video 要素を特定するための data 属性 */
    dataTakeVideo?: string;
    /** ブラウザのプリロード方針 */
    preload?: 'none' | 'metadata' | 'auto';
    /** 開いた直後に自動再生するか */
    autoPlay?: boolean;
    /** 末尾に達したら先頭からループ再生するか */
    loop?: boolean;
    /** 初期状態でミュートにするか */
    defaultMuted?: boolean;
    /** グリッド内の小枠など、狭い表示用のスリムなコントロールバーにするか */
    compact?: boolean;
    /** 外枠へ付与する追加クラス */
    className?: string;
    /** メタデータ読み込み完了時のコールバック */
    onLoadedMetadata?: (video: HTMLVideoElement) => void;
    /** 再生開始時のコールバック */
    onPlay?: () => void;
    /** シークバーの直下に並べる区間 (押すとその区間の先頭へ移る) */
    segments?: VideoSegment[];
    /** いま強調する区間 */
    activeSegmentId?: string | null;
    /** 区間を押したときのコールバック (シークはプレイヤーが行う) */
    onSegmentSelect?: (segmentId: string) => void;
    /** 表示しているフレームの時刻 (秒) が変わるたびのコールバック。対応ブラウザでは描いたフレームごとに呼ぶ */
    onTimeChange?: (seconds: number) => void;
    /** ループ再生のときに繰り返す区間 (指定すると、動画の末尾ではなく区間の終端で区間の先頭へ戻る) */
    loopSegment?: { id: string; startSec: number; endSec: number } | null;
    /** 利用者が繰り返している区間の外へ移ったとき (シークバーや早送り) のコールバック */
    onLoopSegmentExit?: () => void;
}


/**
 * 秒数を m:ss.d の等幅向け表記へ整形する (10秒未満の生成動画でもフレーム位置を追いやすくするため 0.1 秒単位まで表示)
 *
 * @param seconds 秒数
 * @returns 整形済みタイムコード
 */
function formatTime(seconds: number): string {
    if (Number.isFinite(seconds) === false || seconds < 0) {
        return '0:00.0';
    }
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    const tenths = Math.floor((seconds - Math.floor(seconds)) * 10);
    return `${mins}:${String(secs).padStart(2, '0')}.${tenths}`;
}

/**
 * 映像へコントロールを重ねず、動画の直下にドッキングする共通の独自動画プレイヤー
 *
 * 映像全体が隅まで遮られずに見えるよう、シークバーと再生・5秒巻き戻し／早送り・ミュート・全画面操作を
 * 動画本体の直下に一体化したバーとして配置する。
 */
export function VideoPlayer({
    src,
    poster,
    videoRef: externalVideoRef,
    dataTakeVideo,
    preload = 'metadata',
    autoPlay = false,
    loop = true,
    defaultMuted = false,
    compact = false,
    className,
    onLoadedMetadata,
    onPlay,
    segments,
    activeSegmentId = null,
    onSegmentSelect,
    onTimeChange,
    loopSegment = null,
    onLoopSegmentExit,
}: VideoPlayerProps) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const internalVideoRef = useRef<HTMLVideoElement | null>(null);
    const trackRef = useRef<HTMLDivElement | null>(null);
    const onLoadedMetadataRef = useRef(onLoadedMetadata);
    onLoadedMetadataRef.current = onLoadedMetadata;
    const onPlayRef = useRef(onPlay);
    onPlayRef.current = onPlay;
    const onTimeChangeRef = useRef(onTimeChange);
    onTimeChangeRef.current = onTimeChange;
    const hasTimeChange = onTimeChange !== undefined;
    // ループ再生のときだけ区間を繰り返す (ループしないプレイヤーでは区間の終端で止めない)
    const activeLoopSegment = loop === true ? loopSegment : null;
    const loopSegmentRef = useRef(activeLoopSegment);
    loopSegmentRef.current = activeLoopSegment;
    const onLoopSegmentExitRef = useRef(onLoopSegmentExit);
    onLoopSegmentExitRef.current = onLoopSegmentExit;
    // プレイヤー自身が区間の先頭へ戻したシーク (利用者が区間の外へ移ったシークと見分ける)
    const isInternalSeekRef = useRef(false);
    const isLooping = activeLoopSegment !== null;

    const isPlaying = useSignal(autoPlay);
    const currentTime = useSignal(0);
    const duration = useSignal(0);
    const isMuted = useSignal(defaultMuted);
    const volume = useSignal(1);
    const isScrubbing = useSignal(false);
    const isFullscreen = useSignal(false);

    // 親へ渡す videoRef と内部の ref を同期する
    const setVideoElement = (element: HTMLVideoElement | null) => {
        internalVideoRef.current = element;
        if (externalVideoRef !== undefined) {
            externalVideoRef.current = element;
        }
    };

    // ソースが変わったときは再生状態を初期化する
    useEffect(() => {
        currentTime.value = 0;
        duration.value = 0;
        isPlaying.value = autoPlay;
    }, [src, autoPlay, currentTime, duration, isPlaying]);

    // 表示しているフレームの時刻を親へ伝える
    // timeupdate は 4Hz 前後でしか届かず、1秒未満のカットの切り替わりを取りこぼすため、対応ブラウザでは requestVideoFrameCallback で描いたフレームごとに伝える
    useEffect(() => {
        const video = internalVideoRef.current;
        if (video === null || hasTimeChange === false) {
            return;
        }
        let isActive = true;
        let handle: number | null = null;
        const notifyCurrentTime = () => onTimeChangeRef.current?.(video.currentTime);
        // 描いたフレームの時刻 (mediaTime) は currentTime より正確にカットの境界と一致する
        const handleFrame: VideoFrameRequestCallback = (_now, metadata) => {
            if (isActive === false) {
                return;
            }
            onTimeChangeRef.current?.(metadata.mediaTime);
            handle = video.requestVideoFrameCallback(handleFrame);
        };
        const canUseFrameCallback = typeof video.requestVideoFrameCallback === 'function';
        if (canUseFrameCallback === true) {
            handle = video.requestVideoFrameCallback(handleFrame);
        } else {
            video.addEventListener('timeupdate', notifyCurrentTime);
        }
        // 一時停止中のシークでは新しいフレームの通知が届かないことがあるため、シークの完了でも伝える
        video.addEventListener('seeked', notifyCurrentTime);
        return () => {
            isActive = false;
            if (handle !== null) {
                video.cancelVideoFrameCallback(handle);
            }
            video.removeEventListener('timeupdate', notifyCurrentTime);
            video.removeEventListener('seeked', notifyCurrentTime);
        };
    }, [src, hasTimeChange]);

    // 区間を繰り返す間は、区間の終端に達したら区間の先頭へ戻し、利用者が区間の外へ移ったら繰り返しをやめる
    useEffect(() => {
        const video = internalVideoRef.current;
        if (video === null || isLooping === false) {
            return;
        }
        let isActive = true;
        let handle: number | null = null;
        let previousTime: number | null = null;
        let frameInterval = 1 / 30;

        /**
         * 区間の先頭へ戻す (先頭の時刻ちょうどだと直前の区間の最後のフレームを表示することがあるので、0.01 秒だけ後ろへ移る)
         *
         * @param segment 繰り返す区間
         */
        const rewind = (segment: { startSec: number }) => {
            isInternalSeekRef.current = true;
            video.currentTime = segment.startSec + 0.01;
        };

        /**
         * 表示したフレームの時刻が区間の最後のフレームに達していれば、区間の先頭へ戻す
         *
         * @param seconds 表示したフレームの時刻 (秒)
         */
        const check = (seconds: number) => {
            const segment = loopSegmentRef.current;
            if (segment === null || isScrubbing.peek() === true || video.paused === true) {
                return;
            }
            // 次のフレームが区間の外になるなら、区間の最後のフレームを出したところで先頭へ戻す
            if (seconds + frameInterval >= segment.endSec - 0.0005) {
                rewind(segment);
            }
        };
        const handleFrame: VideoFrameRequestCallback = (_now, metadata) => {
            if (isActive === false) {
                return;
            }
            // 直前のフレームとの時刻の差から、フレームの間隔を見積もる (シーク直後の大きな差は使わない)
            if (previousTime !== null) {
                const delta = metadata.mediaTime - previousTime;
                if (delta > 0 && delta < 0.2) {
                    frameInterval = delta;
                }
            }
            previousTime = metadata.mediaTime;
            check(metadata.mediaTime);
            handle = video.requestVideoFrameCallback(handleFrame);
        };
        const handleTimeUpdate = () => check(video.currentTime);
        const canUseFrameCallback = typeof video.requestVideoFrameCallback === 'function';
        if (canUseFrameCallback === true) {
            handle = video.requestVideoFrameCallback(handleFrame);
        } else {
            video.addEventListener('timeupdate', handleTimeUpdate);
        }
        // 利用者がシークバーや早送りで区間の外へ移ったら、繰り返しをやめて動画全体の再生に戻す
        const handleSeeking = () => {
            const segment = loopSegmentRef.current;
            previousTime = null;
            if (isInternalSeekRef.current === true || segment === null) {
                return;
            }
            if (video.currentTime < segment.startSec - 0.02 || video.currentTime >= segment.endSec) {
                onLoopSegmentExitRef.current?.();
            }
        };
        const handleSeeked = () => {
            isInternalSeekRef.current = false;
        };
        // 最後の区間を繰り返すときは動画の末尾に達するので、区間の先頭へ戻して再生を続ける
        const handleEnded = () => {
            const segment = loopSegmentRef.current;
            if (segment !== null) {
                rewind(segment);
                void video.play().catch(() => undefined);
            }
        };
        video.addEventListener('seeking', handleSeeking);
        video.addEventListener('seeked', handleSeeked);
        video.addEventListener('ended', handleEnded);
        return () => {
            isActive = false;
            if (handle !== null) {
                video.cancelVideoFrameCallback(handle);
            }
            video.removeEventListener('timeupdate', handleTimeUpdate);
            video.removeEventListener('seeking', handleSeeking);
            video.removeEventListener('seeked', handleSeeked);
            video.removeEventListener('ended', handleEnded);
        };
    }, [src, isLooping, isScrubbing]);

    // フルスクリーン状態の切り替わりを追随する
    useEffect(() => {
        const handleFullscreenChange = () => {
            isFullscreen.value = document.fullscreenElement === containerRef.current;
        };
        document.addEventListener('fullscreenchange', handleFullscreenChange);
        return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
    }, [isFullscreen]);

    /**
     * 再生と一時停止を切り替える
     */
    const togglePlay = () => {
        const video = internalVideoRef.current;
        if (video === null) {
            return;
        }
        if (video.paused === true || video.ended === true) {
            void video.play().catch(() => {
                isPlaying.value = false;
            });
        } else {
            video.pause();
        }
    };

    /**
     * 現在の再生位置から指定秒数だけ移動する
     *
     * @param deltaSec 移動する秒数 (-5 や +5)
     */
    const seekBy = (deltaSec: number) => {
        const video = internalVideoRef.current;
        if (video === null) {
            return;
        }
        const total = Number.isFinite(video.duration) === true ? video.duration : duration.peek();
        const nextTime = total > 0
            ? Math.max(0, Math.min(total, video.currentTime + deltaSec))
            : Math.max(0, video.currentTime + deltaSec);
        video.currentTime = nextTime;
        currentTime.value = nextTime;
    };

    /**
     * ポインタ位置からシークバーの割合を計算し再生位置を更新する
     *
     * @param clientX ポインタの X 座標
     */
    const seekToClientX = (clientX: number) => {
        const track = trackRef.current;
        const video = internalVideoRef.current;
        if (track === null || video === null) {
            return;
        }
        const total = Number.isFinite(video.duration) === true ? video.duration : duration.peek();
        if (total <= 0) {
            return;
        }
        const rect = track.getBoundingClientRect();
        const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
        const nextTime = ratio * total;
        video.currentTime = nextTime;
        currentTime.value = nextTime;
    };

    /**
     * シークバーのポインタ押下でスクラブを開始する
     *
     * @param event ポインタイベント
     */
    const handleTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        isScrubbing.value = true;
        seekToClientX(event.clientX);
    };

    /**
     * スクラブ中のポインタ移動に追随して再生位置を動かす
     *
     * @param event ポインタイベント
     */
    const handleTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (isScrubbing.peek() === false) {
            return;
        }
        seekToClientX(event.clientX);
    };

    /**
     * スクラブを終了する
     *
     * @param event ポインタイベント
     */
    const handleTrackPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (isScrubbing.peek() === false) {
            return;
        }
        if (event.currentTarget.hasPointerCapture(event.pointerId) === true) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        isScrubbing.value = false;
    };

    /**
     * ミュートの有効・無効を切り替える
     */
    const toggleMute = () => {
        const video = internalVideoRef.current;
        if (video === null) {
            return;
        }
        const nextMuted = !video.muted;
        video.muted = nextMuted;
        if (nextMuted === false && video.volume === 0) {
            video.volume = 1;
            volume.value = 1;
        }
        isMuted.value = nextMuted;
    };

    /**
     * プレイヤー全体 (映像＋直下コントロールバー) の全画面表示を切り替える
     */
    const toggleFullscreen = () => {
        const container = containerRef.current;
        if (container === null) {
            return;
        }
        if (document.fullscreenElement === container) {
            void document.exitFullscreen().catch(() => undefined);
            return;
        }
        if (typeof container.requestFullscreen === 'function') {
            void container.requestFullscreen().catch(() => undefined);
        }
    };

    /**
     * 区間の先頭へ移る
     *
     * 先頭の時刻ちょうどへ移ると、丸めによって直前の区間の最後のフレームを表示することがあるため、0.01 秒だけ後ろへ移る。
     *
     * @param segment 移る区間
     */
    const seekToSegment = (segment: VideoSegment) => {
        const video = internalVideoRef.current;
        if (video !== null) {
            const total = Number.isFinite(video.duration) === true ? video.duration : duration.peek();
            const nextTime = total > 0 ? Math.min(total, segment.startSec + 0.01) : segment.startSec + 0.01;
            // 押した区間を繰り返す対象にするのは呼び出し側なので、この移動では繰り返しをやめない
            isInternalSeekRef.current = true;
            video.currentTime = nextTime;
            currentTime.value = nextTime;
        }
        onSegmentSelect?.(segment.id);
    };

    const progressPercent = duration.value > 0
        ? Math.max(0, Math.min(100, (currentTime.value / duration.value) * 100))
        : 0;
    // メタデータを読み込む前は、区間の終わりの最大値を動画の長さの代わりにする
    const segmentTotal = duration.value > 0 ? duration.value : Math.max(0, ...(segments ?? []).map(segment => segment.endSec));

    return (
        <div
            ref={containerRef}
            className={[
                styles['video-player'],
                compact === true ? styles['video-player--compact'] : '',
                isFullscreen.value === true ? styles['video-player--fullscreen'] : '',
                className ?? '',
            ].join(' ')}
            onClick={(event) => event.stopPropagation()}
        >
            <div
                className={styles['video-player__stage']}
                onClick={togglePlay}
                onDoubleClick={toggleFullscreen}
            >
                <video
                    ref={setVideoElement}
                    key={src}
                    data-take-video={dataTakeVideo}
                    src={src}
                    poster={poster}
                    preload={preload}
                    autoPlay={autoPlay}
                    // 区間を繰り返す間は動画の末尾で先頭へ戻さず、区間の先頭へ戻す
                    loop={loop === true && isLooping === false}
                    muted={defaultMuted}
                    playsInline
                    disableRemotePlayback
                    className={styles['video-player__video']}
                    onLoadedMetadata={(event) => {
                        const video = event.currentTarget;
                        if (Number.isFinite(video.duration) === true) {
                            duration.value = video.duration;
                        }
                        currentTime.value = video.currentTime;
                        isMuted.value = video.muted;
                        volume.value = video.volume;
                        onLoadedMetadataRef.current?.(video);
                    }}
                    onDurationChange={(event) => {
                        const nextDuration = event.currentTarget.duration;
                        if (Number.isFinite(nextDuration) === true) {
                            duration.value = nextDuration;
                        }
                    }}
                    onTimeUpdate={(event) => {
                        if (isScrubbing.peek() === false) {
                            currentTime.value = event.currentTarget.currentTime;
                        }
                    }}
                    onPlay={() => {
                        isPlaying.value = true;
                        onPlayRef.current?.();
                    }}
                    onPause={() => {
                        isPlaying.value = false;
                    }}
                    onEnded={() => {
                        // 区間を繰り返す間は末尾から区間の先頭へ戻して再生を続けるので、再生中の表示のままにする
                        if (loopSegmentRef.current === null) {
                            isPlaying.value = false;
                        }
                    }}
                    onVolumeChange={(event) => {
                        isMuted.value = event.currentTarget.muted || event.currentTarget.volume === 0;
                        volume.value = event.currentTarget.volume;
                    }}
                />
            </div>

            {/* 映像に被らず動画の直下に接着する独自コントロールバー (上辺フル幅シークバー＋操作ボタン行) */}
            <div className={styles['video-player__bar']}>
                <div
                    ref={trackRef}
                    role="slider"
                    tabIndex={0}
                    aria-label="再生位置"
                    aria-valuemin={0}
                    aria-valuemax={Math.round(duration.value * 10) / 10}
                    aria-valuenow={Math.round(currentTime.value * 10) / 10}
                    aria-valuetext={`${formatTime(currentTime.value)} / ${formatTime(duration.value)}`}
                    className={[
                        styles['video-player__seek'],
                        isScrubbing.value === true ? styles['video-player__seek--scrubbing'] : '',
                    ].join(' ')}
                    onPointerDown={handleTrackPointerDown}
                    onPointerMove={handleTrackPointerMove}
                    onPointerUp={handleTrackPointerUp}
                    onPointerCancel={handleTrackPointerUp}
                    onKeyDown={(event) => {
                        if (event.key === 'ArrowLeft') {
                            event.preventDefault();
                            seekBy(event.shiftKey === true ? -5 : -1);
                        } else if (event.key === 'ArrowRight') {
                            event.preventDefault();
                            seekBy(event.shiftKey === true ? 5 : 1);
                        } else if (event.key === 'Home') {
                            event.preventDefault();
                            seekBy(-Math.max(duration.peek(), 9999));
                        } else if (event.key === ' ') {
                            event.preventDefault();
                            togglePlay();
                        }
                    }}
                >
                    <div className={styles['video-player__track']}>
                        <div className={styles['video-player__fill']} style={{ width: `${progressPercent}%` }} />
                        <div className={styles['video-player__thumb']} style={{ left: `${progressPercent}%` }} />
                    </div>
                </div>

                {/* シークバーの直下に区間の帯を並べる (映像の上には何も重ねない) */}
                {segments !== undefined && segments.length > 0 && segmentTotal > 0 && (
                    <div className={styles['video-player__segments']} role="group" aria-label="区間">
                        {segments.map(segment => {
                            // 繰り返している区間は、もう一度押すと動画全体の再生に戻ることを添える
                            const label = segment.id === activeLoopSegment?.id ? `${segment.label} / 繰り返し再生中。もう一度押すと動画全体の再生に戻ります` : segment.label;
                            return (
                                <Tooltip key={segment.id} content={label} delay={300} closeDelay={0}>
                                    <button
                                        type="button"
                                        className={[
                                            styles['video-player__segment'],
                                            styles[`video-player__segment--${segment.tone}`],
                                            segment.id === activeSegmentId ? styles['video-player__segment--active'] : '',
                                            segment.id === activeLoopSegment?.id ? styles['video-player__segment--looping'] : '',
                                        ].join(' ')}
                                        style={{
                                            left: `${(segment.startSec / segmentTotal) * 100}%`,
                                            width: `${(Math.max(0, segment.endSec - segment.startSec) / segmentTotal) * 100}%`,
                                        }}
                                        aria-label={label}
                                        aria-current={segment.id === activeSegmentId ? 'true' : undefined}
                                        onClick={() => seekToSegment(segment)}
                                    >
                                        {segment.marker !== undefined && segment.marker !== null && (
                                            <span className={[styles['video-player__segment-marker'], styles[`video-player__segment-marker--${segment.marker}`]].join(' ')} />
                                        )}
                                    </button>
                                </Tooltip>
                            );
                        })}
                    </div>
                )}

                <div className={styles['video-player__controls']}>
                    <div className={styles['video-player__group']}>
                        <Tooltip content={isPlaying.value === true ? '一時停止' : '再生'} delay={400} closeDelay={0}>
                            <button
                                type="button"
                                className={[styles['video-player__btn'], styles['video-player__btn--primary']].join(' ')}
                                aria-label={isPlaying.value === true ? '一時停止' : '再生'}
                                onClick={togglePlay}
                            >
                                <Icon icon={isPlaying.value === true ? 'solar:pause-bold' : 'solar:play-bold'} width={compact === true ? 13 : 15} />
                            </button>
                        </Tooltip>
                        {compact === false && (
                            <>
                                <Tooltip content="1秒巻き戻し" delay={400} closeDelay={0}>
                                    <button
                                        type="button"
                                        className={[styles['video-player__btn'], styles['video-player__btn--step']].join(' ')}
                                        aria-label="1秒巻き戻し"
                                        onClick={() => seekBy(-1)}
                                    >
                                        <Icon icon="solar:rewind-back-linear" width={13} />
                                        <span className={styles['video-player__step-label']}>1s</span>
                                    </button>
                                </Tooltip>
                                <Tooltip content="1秒早送り" delay={400} closeDelay={0}>
                                    <button
                                        type="button"
                                        className={[styles['video-player__btn'], styles['video-player__btn--step']].join(' ')}
                                        aria-label="1秒早送り"
                                        onClick={() => seekBy(1)}
                                    >
                                        <Icon icon="solar:rewind-forward-linear" width={13} />
                                        <span className={styles['video-player__step-label']}>1s</span>
                                    </button>
                                </Tooltip>
                            </>
                        )}
                        <span className={[styles['video-player__time'], 'tabular-nums'].join(' ')}>
                            {formatTime(currentTime.value)}
                            <span className={styles['video-player__time-sep']}>/</span>
                            {formatTime(duration.value)}
                        </span>
                    </div>

                    <div className={styles['video-player__group']}>
                        <Tooltip content={isMuted.value === true ? 'ミュート解除' : 'ミュート'} delay={400} closeDelay={0}>
                            <button
                                type="button"
                                className={styles['video-player__btn']}
                                aria-label={isMuted.value === true ? 'ミュート解除' : 'ミュート'}
                                aria-pressed={isMuted.value}
                                onClick={toggleMute}
                            >
                                <Icon icon={isMuted.value === true ? 'solar:volume-cross-linear' : 'solar:volume-loud-linear'} width={compact === true ? 14 : 16} />
                            </button>
                        </Tooltip>
                        {compact === false && (
                            <input
                                type="range"
                                min={0}
                                max={1}
                                step={0.05}
                                value={isMuted.value === true ? 0 : volume.value}
                                aria-label="音量"
                                className={styles['video-player__volume']}
                                onChange={(event) => {
                                    const nextVolume = Number(event.target.value);
                                    const video = internalVideoRef.current;
                                    if (video !== null) {
                                        video.volume = nextVolume;
                                        video.muted = nextVolume === 0;
                                    }
                                    volume.value = nextVolume;
                                    isMuted.value = nextVolume === 0;
                                }}
                            />
                        )}
                        <Tooltip content={isFullscreen.value === true ? '全画面を終了' : '全画面表示'} delay={400} closeDelay={0}>
                            <button
                                type="button"
                                className={styles['video-player__btn']}
                                aria-label={isFullscreen.value === true ? '全画面を終了' : '全画面表示'}
                                onClick={toggleFullscreen}
                            >
                                <Icon icon={isFullscreen.value === true ? 'solar:quit-full-screen-linear' : 'solar:full-screen-linear'} width={compact === true ? 14 : 15} />
                            </button>
                        </Tooltip>
                    </div>
                </div>
            </div>
        </div>
    );
}
