import { Button, Kbd, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { AgentConsensusBadge, CutStars, formatCutName, formatCutRange } from '~/components/TakeCuts';
import { VideoPlayer } from '~/components/VideoPlayer';

import styles from './CutQuickLookModal.module.scss';

import type { CSSProperties } from 'react';
import type { CutRatingValue, TakeCutItem, TakeItem } from '~/components/GenerateViewModels';


interface CutQuickLookModalProps {
    isOpen: boolean;
    /** いま見せるカット (カット一覧でフォーカスしている行)。一覧の操作でフォーカスが移ると差し替わる */
    entry: { key: string; take: TakeItem; cut: TakeCutItem } | null;
    /** カット一覧の中での位置 (1始まり) と件数 */
    position: { index: number; total: number } | null;
    onRate: (value: CutRatingValue) => void;
    /** 流れの表示に切り替えて、このカットをテイクのプレイヤーで開く */
    onOpenInFlow: () => void;
    /**
     * ダイアログの中で押したキーのうち、閉じる操作以外をカット一覧のキー操作へ渡す (前後のカットへの移動・評価・Enter)
     *
     * カット一覧で処理したキーは preventDefault される。
     */
    onListKeyDown: (event: KeyboardEvent) => void;
    onClose: () => void;
}


/**
 * カット一覧のカットを、macOS のクイックルックのように開いたまま次々に確かめるプレイヤーのダイアログ
 *
 * カットの区間の先頭から再生して区間だけを繰り返し、開いたまま上下のキーで一覧のフォーカスを動かすと、閉じずに表示するカットを差し替える。
 * Space と Esc で閉じる。数字の評価や Enter はカット一覧と同じ操作として受け付ける。
 */
export function CutQuickLookModal({ isOpen, entry, position, onRate, onOpenInFlow, onListKeyDown, onClose }: CutQuickLookModalProps) {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    // 利用者がシークバーで区間の外へ移ったら、カットが変わるまで区間の繰り返しをやめる
    const isCutLooping = useSignal(true);
    const onListKeyDownRef = useRef(onListKeyDown);
    onListKeyDownRef.current = onListKeyDown;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const cutKey = entry?.key ?? null;
    const startSec = entry?.cut.startSec ?? 0;

    // 表示するカットが変わったら、そのカットの先頭から再生する (テイクが変わったときは動画を読み込めてから移る)
    useEffect(() => {
        isCutLooping.value = true;
        const video = videoRef.current;
        if (isOpen === false || cutKey === null || video === null) {
            return;
        }
        const seek = () => {
            video.currentTime = startSec + 0.01;
            void video.play().catch(() => undefined);
        };
        if (video.readyState >= 1) {
            seek();
            return;
        }
        video.addEventListener('loadedmetadata', seek, { once: true });
        return () => video.removeEventListener('loadedmetadata', seek);
    }, [isOpen, cutKey, startSec, isCutLooping]);

    // 開いている間のキー操作 (ダイアログの中のボタンやプレイヤーより先に受け取る)
    // HeroUI のモーダルはフォーカスをダイアログの中へ閉じ込め、カット一覧のキー操作はダイアログの中のキーを無視するため、ここで受けて一覧の操作へ渡す
    useEffect(() => {
        if (isOpen === false) {
            return;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof HTMLElement ? event.target : null;
            const isOnSlider = (target?.closest('[role="slider"], input[type="range"]') ?? null) !== null;
            // 文字の入力中と修飾キー付きのキーは、その部品とブラウザに任せる
            if (target !== null && isOnSlider === false && (target.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) === true)) {
                return;
            }
            if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) {
                return;
            }
            // Esc は HeroUI のモーダルの閉じる操作に任せる
            if (event.key === 'Escape') {
                return;
            }
            // クイックルックと同じく、Space はダイアログの中のどこにフォーカスがあっても閉じる操作にする
            if (event.code === 'Space') {
                event.preventDefault();
                event.stopPropagation();
                onCloseRef.current();
                return;
            }
            // シークバーと音量のつまみの上の左右のキーは、再生位置と音量の調整に任せる
            if (isOnSlider === true && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) === true) {
                return;
            }
            // キーの一覧はダイアログを重ねないよう、開いている間は出さない
            if (event.key === '?') {
                return;
            }
            onListKeyDownRef.current(event);
            if (event.defaultPrevented === true) {
                event.stopPropagation();
            }
        };
        window.addEventListener('keydown', handleKeyDown, true);
        return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [isOpen]);

    // 動画の縦横比 (「16:9」の形)。読めないときは 16:9 とみなす
    const ratio = entry !== null ? /^(\d+):(\d+)$/.exec(entry.take.ratio) : null;
    const aspect = ratio !== null ? Number(ratio[1]) / Number(ratio[2]) : 16 / 9;

    return (
        <AppModal
            isOpen={isOpen && entry !== null}
            size="5xl"
            scrollBehavior="inside"
            onOpenChange={(open) => {
                if (open === false) {
                    onClose();
                }
            }}
        >
            <ModalContent aria-label="クイックルック">
                {entry !== null && (
                    <>
                        {/* 右上の閉じるボタンと右端の位置の表示が重ならないよう、HeroUI の左右の余白より後に効く pe-14 で右側を空ける */}
                        <ModalHeader className={`${styles['cut-quick-look__header']} pe-14`}>
                            <Icon icon="solar:eye-linear" width="20" className="shrink-0 text-app-light" />
                            <span className={styles['cut-quick-look__title']}>{formatCutName(entry.take, entry.cut)}</span>
                            <span className={styles['cut-quick-look__range']}>{formatCutRange(entry.cut)}</span>
                            <div className={styles['cut-quick-look__rating']}>
                                <CutStars cut={entry.cut} onRate={onRate} />
                                <AgentConsensusBadge cut={entry.cut} />
                            </div>
                            {position !== null && <span className={styles['cut-quick-look__position']}>{position.index} / {position.total}</span>}
                        </ModalHeader>
                        <ModalBody className={styles['cut-quick-look__body']}>
                            {entry.take.fileUrl !== null
                                ? (
                                    <div className={styles['cut-quick-look__player']} style={{ '--cut-quick-look-aspect': aspect } as CSSProperties}>
                                        <VideoPlayer
                                            src={entry.take.fileUrl}
                                            poster={entry.take.thumbnailUrl ?? undefined}
                                            videoRef={videoRef}
                                            preload="auto"
                                            loopSegment={isCutLooping.value === true ? { id: entry.cut.cutId, startSec: entry.cut.startSec, endSec: entry.cut.endSec } : null}
                                            onLoopSegmentExit={() => {
                                                isCutLooping.value = false;
                                            }}
                                        />
                                    </div>
                                )
                                : <p className={styles['cut-quick-look__empty']}>このテイクの動画ファイルが見つかりません。</p>}
                        </ModalBody>
                        <ModalFooter className={styles['cut-quick-look__footer']}>
                            <span className={styles['cut-quick-look__hint']}>
                                <span className={styles['cut-quick-look__hint-item']}><Kbd>↑</Kbd><Kbd>↓</Kbd>前後のカット</span>
                                <span className={styles['cut-quick-look__hint-item']}><Kbd>1〜4</Kbd>評価</span>
                                <span className={styles['cut-quick-look__hint-item']}><Kbd>Space</Kbd><Kbd>Esc</Kbd>閉じる</span>
                            </span>
                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:square-arrow-right-up-linear" width="16" />} onPress={onOpenInFlow}>
                                テイクのプレイヤーで開く
                            </Button>
                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:close-circle-linear" width="16" />} onPress={onClose}>
                                閉じる
                            </Button>
                        </ModalFooter>
                    </>
                )}
            </ModalContent>
        </AppModal>
    );
}
