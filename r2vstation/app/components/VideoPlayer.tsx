import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import styles from './VideoPlayer.module.scss';

import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';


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
}: VideoPlayerProps) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const internalVideoRef = useRef<HTMLVideoElement | null>(null);
    const trackRef = useRef<HTMLDivElement | null>(null);
    const onLoadedMetadataRef = useRef(onLoadedMetadata);
    onLoadedMetadataRef.current = onLoadedMetadata;
    const onPlayRef = useRef(onPlay);
    onPlayRef.current = onPlay;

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

    const progressPercent = duration.value > 0
        ? Math.max(0, Math.min(100, (currentTime.value / duration.value) * 100))
        : 0;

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
                    loop={loop}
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
                        isPlaying.value = false;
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
