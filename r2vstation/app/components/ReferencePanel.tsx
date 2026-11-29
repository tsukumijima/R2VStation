import {
    DndContext,
    KeyboardSensor,
    MouseSensor,
    TouchSensor,
    closestCenter,
    useSensor,
    useSensors,
} from '@dnd-kit/core';
import {
    SortableContext,
    arrayMove,
    horizontalListSortingStrategy,
    rectSortingStrategy,
    sortableKeyboardCoordinates,
    useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Textarea, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useComputed, useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';
import { computeReferenceLabels, getReferenceLimitProblems } from '~/utils/PromptDoc';
import { sortableAccessibility } from '~/utils/sortableAccessibility';

import styles from './ReferencePanel.module.scss';

import type { DragEndEvent } from '@dnd-kit/core';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { ReferenceItem, ReferenceKind, ReferenceLimits } from '~/components/GenerateViewModels';


/** 種類ごとのアイコン (サムネイルのない音声と、動画の印に使う) */
export const REFERENCE_KIND_ICONS: Record<ReferenceKind, string> = {
    image: 'solar:gallery-linear',
    video: 'solar:videocamera-record-linear',
    audio: 'solar:soundwave-linear',
};

/** 種類の表示名 (追加のメニューで、選べる種類を伝える) */
const KIND_LABELS: Record<ReferenceKind, string> = {
    image: '画像',
    video: '動画',
    audio: '音声',
};

/** タッチでドラッグを始めるまでの長押しの時間 (ミリ秒)。動かさずに離すとメニューを開く */
const TOUCH_DRAG_DELAY_MS = 250;


interface ReferencePanelProps {
    references: ReferenceItem[];
    /** いまのエンジンとモデルの参照の上限 */
    limits: ReferenceLimits;
    /** 'grid' は PC の格子 (2行ぶんの高さ)、'row' はスマホの横スクロールの1行 */
    layout: 'grid' | 'row';
    /** PC 格子モードのカスタム高さ (px)。ドラッグリサイズで調整可能 */
    heightPx?: number;
    /** 並べ替えた後の refId の並びを通知する */
    onReorder: (refIds: string[]) => void;
    /** 選んだファイルや落としたファイルをアップロードする (保存先の種類の選択は呼び出し側) */
    onUploadFiles: (files: File[]) => void;
    /** 作品と Library のフォルダから選ぶ面を開く */
    onPickFromFolder: () => void;
    /** 参照のチップをプロンプトのカーソル位置へ入れる */
    onInsertIntoPrompt: (refId: string) => void;
    /** 説明文を保存する */
    onEditDescription: (refId: string, description: string) => void;
    /** 動画参照の音声を含めるかを切り替える (false なら映像のみ Remux 送信) */
    onToggleIncludeAudio?: (refId: string, includeAudio: boolean) => void;
    /** 参照欄から外す (ファイルは消さない) */
    onRemove: (refId: string) => void;
    /** 素材ツールで開く */
    onOpenInMaterials: (refId: string) => void;
}


/**
 * 参照欄: サムネイルの格子、種類ごとの番号、ドラッグでの並べ替え、追加と操作のメニュー、上限超過の表示
 *
 * 番号は並びから毎回計算するので、並べ替えるとプロンプトのチップの番号もその場で付き直る。
 */
export function ReferencePanel({
    references,
    limits,
    layout,
    heightPx,
    onReorder,
    onUploadFiles,
    onPickFromFolder,
    onInsertIntoPrompt,
    onEditDescription,
    onToggleIncludeAudio,
    onRemove,
    onOpenInMaterials,
}: ReferencePanelProps) {
    // 並べ替えを落とした瞬間に新しい並びを見せるため、props の並びを手元に写して先に動かす
    const orderedReferences = useSignal(references);
    const menu = useSignal<{ refId: string; position: ContextMenuPosition } | null>(null);
    const descriptionTarget = useSignal<ReferenceItem | null>(null);
    const descriptionDraft = useSignal('');
    const lightboxRefId = useSignal<string | null>(null);
    const isDropTarget = useSignal(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const lightboxVideoRef = useRef<HTMLVideoElement | null>(null);

    useEffect(() => {
        orderedReferences.value = references;
    }, [references, orderedReferences]);

    const labels = useComputed(() => computeReferenceLabels(orderedReferences.value));
    const problems = getReferenceLimitProblems(references, limits);
    // 参照を使わない作り方 (T2V) では追加を出さず、そのことを欄に出す
    const usesReferences = limits.total > 0;
    // 受け付ける種類だけを選べるようにし、1件だけの作り方 (I2V) では1件ずつ選ばせる
    const acceptedKinds = (['image', 'video', 'audio'] as const).filter(kind => limits[kind] > 0);
    const isSingleImage = limits.total === 1 && limits.image === 1;

    const sensors = useSensors(
        useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
        useSensor(TouchSensor, { activationConstraint: { delay: TOUCH_DRAG_DELAY_MS, tolerance: 8 } }),
        useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );

    /**
     * ドラッグを終えたときに並びを確定する
     *
     * タッチで持ち上げたまま動かさずに離した場合は、長押しとしてメニューを開く。
     *
     * @param event dnd-kit のドラッグ終了イベント
     */
    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over, delta } = event;
        const isTouch = typeof TouchEvent !== 'undefined' && event.activatorEvent instanceof TouchEvent;
        // 動かさずに離したタッチは長押しのメニューにする
        if (isTouch === true && Math.hypot(delta.x, delta.y) < 8) {
            const rect = active.rect.current.initial;
            if (rect !== null) {
                menu.value = { refId: String(active.id), position: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } };
            }
            return;
        }
        if (over === null || active.id === over.id) {
            return;
        }
        const ids = orderedReferences.value.map(reference => reference.refId);
        const moved = arrayMove(orderedReferences.value, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
        orderedReferences.value = moved;
        onReorder(moved.map(reference => reference.refId));
    };

    /**
     * 説明文の編集を閉じ、内容が変わっていれば保存する
     */
    const closeDescription = () => {
        const target = descriptionTarget.value;
        // 閉じた時点の内容を保存する (保存ボタンを押させない)
        if (target !== null && descriptionDraft.value !== (target.description ?? '')) {
            onEditDescription(target.refId, descriptionDraft.value);
        }
        descriptionTarget.value = null;
    };

    const menuReference = menu.value === null ? undefined : references.find(reference => reference.refId === menu.value?.refId);
    const previewableReferences = orderedReferences.value.filter(reference => reference.isMissing !== true);
    const lightboxIndex = lightboxRefId.value === null ? -1 : previewableReferences.findIndex(reference => reference.refId === lightboxRefId.value);
    const lightboxReference = lightboxIndex >= 0 ? previewableReferences[lightboxIndex] : undefined;
    const prevLightboxRef = lightboxIndex > 0 ? previewableReferences[lightboxIndex - 1] : null;
    const nextLightboxRef = lightboxIndex >= 0 && lightboxIndex < previewableReferences.length - 1
        ? previewableReferences[lightboxIndex + 1]
        : null;
    const lightboxLabel = lightboxReference !== undefined ? labels.value.get(lightboxReference.refId) ?? '' : '';

    // ライトボックス表示中は左右キーで前後の参照へ切り替えられるようにする
    const isLightboxOpen = lightboxReference !== undefined;
    const lightboxNavRef = useRef({
        goPrev: () => { if (prevLightboxRef !== null) lightboxRefId.value = prevLightboxRef.refId; },
        goNext: () => { if (nextLightboxRef !== null) lightboxRefId.value = nextLightboxRef.refId; },
    });
    lightboxNavRef.current = {
        goPrev: () => { if (prevLightboxRef !== null) lightboxRefId.value = prevLightboxRef.refId; },
        goNext: () => { if (nextLightboxRef !== null) lightboxRefId.value = nextLightboxRef.refId; },
    };
    useEffect(() => {
        if (isLightboxOpen === false) {
            return;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select') !== null) {
                return;
            }
            if (event.key === 'ArrowLeft') {
                event.preventDefault();
                lightboxNavRef.current.goPrev();
            } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                lightboxNavRef.current.goNext();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isLightboxOpen]);

    /**
     * ライトボックス内の動画を相対秒数だけシークする
     *
     * @param deltaSec 移動する秒数 (-5 や +5)
     */
    const seekLightboxVideo = (deltaSec: number) => {
        const video = lightboxVideoRef.current;
        if (video === null || Number.isFinite(video.duration) === false) {
            return;
        }
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + deltaSec));
    };

    return (
        <div
            className={[
                styles['reference-panel'],
                styles[`reference-panel--${layout}`],
                isDropTarget.value === true ? styles['reference-panel--drop-target'] : '',
            ].join(' ')}
            onDragOver={(event) => {
                // ファイルを持ってきたときだけ受け付ける (並べ替えのドラッグは dnd-kit が扱う)。参照を使わない作り方では受け付けない
                if (usesReferences === true && event.dataTransfer.types.includes('Files') === true) {
                    event.preventDefault();
                    isDropTarget.value = true;
                }
            }}
            onDragLeave={() => {
                isDropTarget.value = false;
            }}
            onDrop={(event) => {
                if (usesReferences === true && event.dataTransfer.files.length > 0) {
                    event.preventDefault();
                    onUploadFiles([...event.dataTransfer.files]);
                }
                isDropTarget.value = false;
            }}
        >
            {usesReferences === false && references.length === 0 ? (
                <div className={styles['reference-panel__unused']} role="note">
                    <Icon icon="solar:text-square-linear" width="26" />
                    <span>このモードでは参照を使いません。プロンプトの文だけから作ります。</span>
                </div>
            ) : (
                <div className={`${styles['reference-panel__items']} scrollbar-thin`} style={layout === 'grid' && heightPx !== undefined ? { height: heightPx } : undefined}>
                    {/* 参照が多くて欄がスクロールしても押せるように、追加は格子の先頭に置く */}
                    {usesReferences === true && (
                        <Dropdown placement="bottom-start">
                            <DropdownTrigger>
                                <Button
                                    variant="flat"
                                    className={`${styles['reference-panel__add']} h-full`}
                                    aria-label="参照を追加"
                                    startContent={<Icon icon="solar:add-square-linear" width="24" />}
                                >
                                    追加
                                </Button>
                            </DropdownTrigger>
                            <DropdownMenu
                                aria-label="参照の追加のしかた"
                                onAction={(key) => {
                                    if (key === 'upload') {
                                        fileInputRef.current?.click();
                                    } else {
                                        onPickFromFolder();
                                    }
                                }}
                            >
                                <DropdownItem key="upload" description={isSingleImage === true ? '動かす画像を1枚選んで作品に保存します' : `${acceptedKinds.map(kind => KIND_LABELS[kind]).join('・')}を選んで作品に保存します`} startContent={<Icon icon="solar:upload-linear" width="20" />}>
                                    ファイルをアップロード
                                </DropdownItem>
                                <DropdownItem key="folder" description="作品と Library にあるファイルから選びます" startContent={<Icon icon="solar:folder-open-linear" width="20" />}>
                                    フォルダから選ぶ
                                </DropdownItem>
                            </DropdownMenu>
                        </Dropdown>
                    )}
                    <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        accessibility={sortableAccessibility(id => references.find(reference => reference.refId === id)?.name ?? '参照')}
                        onDragEnd={handleDragEnd}
                    >
                        <SortableContext
                            items={orderedReferences.value.map(reference => reference.refId)}
                            strategy={layout === 'grid' ? rectSortingStrategy : horizontalListSortingStrategy}
                        >
                            {orderedReferences.value.map(reference => (
                                <ReferenceTile
                                    key={reference.refId}
                                    reference={reference}
                                    label={labels.value.get(reference.refId) ?? ''}
                                    onPreview={() => {
                                        if (reference.isMissing !== true) {
                                            lightboxRefId.value = reference.refId;
                                        }
                                    }}
                                    onToggleIncludeAudio={onToggleIncludeAudio !== undefined
                                        ? () => onToggleIncludeAudio(reference.refId, reference.includeAudio === false)
                                        : undefined}
                                    onOpenMenu={(position) => {
                                        menu.value = { refId: reference.refId, position };
                                    }}
                                />
                            ))}
                        </SortableContext>
                    </DndContext>
                    <input
                        ref={fileInputRef}
                        type="file"
                        multiple={limits.total > 1}
                        accept={acceptedKinds.map(kind => `${kind}/*`).join(',')}
                        className="hidden"
                        onChange={(event) => {
                            const files = [...(event.target.files ?? [])];
                            // 同じファイルを続けて選んでも change が起きるように空にする
                            event.target.value = '';
                            if (files.length > 0) {
                                onUploadFiles(files);
                            }
                        }}
                    />
                </div>
            )}

            {/* 1枚の画像を動かす作り方 (I2V) では、まだ画像がないときに何を足せばよいかを出す */}
            {isSingleImage === true && references.length === 0 && (
                <div className={styles['reference-panel__hint']} role="note">
                    <Icon icon="solar:info-circle-linear" width="16" className="mt-0.5 shrink-0" />
                    <span>このモードでは画像を1枚だけ使います。動かす画像を追加してください。</span>
                </div>
            )}

            {/* 上限を超えているときだけ、何が何件超えたかを出す */}
            {problems.length > 0 && (
                <div className={styles['reference-panel__problems']} role="alert">
                    <Icon icon="solar:danger-triangle-linear" width="16" className="mt-0.5 shrink-0" />
                    <span>{problems.join('。')}。参照を外すと生成できます。</span>
                </div>
            )}

            <ContextMenu
                position={menu.value?.position ?? null}
                ariaLabel={`${menuReference?.name ?? '参照'} の操作`}
                onClose={() => {
                    menu.value = null;
                }}
                items={menuReference === undefined ? [] : [
                    ...(menuReference.isMissing !== true ? [{
                        key: 'preview',
                        label: menuReference.kind === 'image' ? '拡大して見る' : 'その場で再生して確認',
                        icon: menuReference.kind === 'image' ? 'solar:magnifer-zoom-in-linear' : 'solar:play-circle-linear',
                        onAction: () => {
                            lightboxRefId.value = menuReference.refId;
                        },
                    }] : []),
                    { key: 'insert', label: 'プロンプトに挿入', icon: 'solar:arrow-to-down-left-linear', onAction: () => onInsertIntoPrompt(menuReference.refId) },
                    ...(menuReference.kind === 'video' && onToggleIncludeAudio !== undefined ? [{
                        key: 'toggle-audio',
                        label: menuReference.includeAudio === false ? '元の音声を含める' : '音声を除去して映像のみ送る',
                        icon: menuReference.includeAudio === false ? 'solar:volume-loud-linear' : 'solar:volume-cross-linear',
                        onAction: () => onToggleIncludeAudio(menuReference.refId, menuReference.includeAudio === false),
                    }] : []),
                    {
                        key: 'description',
                        label: '説明文を編集',
                        icon: 'solar:pen-linear',
                        onAction: () => {
                            descriptionDraft.value = menuReference.description ?? '';
                            descriptionTarget.value = menuReference;
                        },
                    },
                    { key: 'materials', label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', onAction: () => onOpenInMaterials(menuReference.refId) },
                    { key: 'remove', label: '参照から外す', icon: 'solar:minus-circle-linear', isDanger: true, onAction: () => onRemove(menuReference.refId) },
                ]}
            />

            <Modal isOpen={descriptionTarget.value !== null} onOpenChange={isOpen => isOpen === false && closeDescription()} size="lg">
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:pen-linear" width="22" />
                        説明文を編集
                    </ModalHeader>
                    <ModalBody>
                        <p className="text-sm text-app-light">
                            {descriptionTarget.value?.name}
                        </p>
                        <Textarea
                            autoFocus
                            minRows={3}
                            placeholder="この参照に何が写っているか (例: Character A の正面の全身)"
                            value={descriptionDraft.value}
                            onValueChange={(value) => {
                                descriptionDraft.value = value;
                            }}
                        />
                        <p className="text-xs text-app-placeholder">閉じると保存します。AI が参照を選ぶときや、参照の役割を書くときに使います。</p>
                    </ModalBody>
                    <ModalFooter>
                        <Button color="primary" startContent={<Icon icon="solar:check-circle-linear" width="18" />} onPress={closeDescription}>
                            完了
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </Modal>

            <Modal
                isOpen={lightboxReference !== undefined}
                onOpenChange={(isOpen) => {
                    if (isOpen === false) {
                        lightboxRefId.value = null;
                    }
                }}
                size="4xl"
                backdrop="blur"
                classNames={{ base: styles['reference-lightbox'] }}
            >
                <ModalContent>
                    {lightboxReference !== undefined && (
                        <>
                            <ModalHeader className="flex items-center gap-2 pr-10">
                                <Icon icon={REFERENCE_KIND_ICONS[lightboxReference.kind]} width="20" className="shrink-0 text-primary" />
                                <span className={styles['reference-lightbox__badge']}>{lightboxLabel}</span>
                                <span className="truncate text-sm font-bold">{lightboxReference.name}</span>
                                {lightboxReference.durationSec !== undefined && lightboxReference.durationSec !== null && (
                                    <span className="shrink-0 text-xs text-app-placeholder tabular-nums">{lightboxReference.durationSec.toFixed(1)}s</span>
                                )}
                            </ModalHeader>
                            <ModalBody className={styles['reference-lightbox__body']}>
                                <div className={styles['reference-lightbox__stage']}>
                                    {lightboxReference.kind === 'image' && (lightboxReference.previewUrl ?? lightboxReference.thumbnailUrl) !== null && (
                                        <img
                                            src={lightboxReference.previewUrl ?? lightboxReference.thumbnailUrl ?? ''}
                                            alt={lightboxReference.name}
                                            className={styles['reference-lightbox__media']}
                                        />
                                    )}
                                    {lightboxReference.kind === 'video' && lightboxReference.previewUrl !== null && lightboxReference.previewUrl !== undefined && (
                                        <video
                                            ref={lightboxVideoRef}
                                            key={lightboxReference.previewUrl}
                                            src={lightboxReference.previewUrl}
                                            poster={lightboxReference.thumbnailUrl ?? undefined}
                                            controls
                                            autoPlay
                                            loop
                                            playsInline
                                            className={styles['reference-lightbox__media']}
                                        />
                                    )}
                                    {lightboxReference.kind === 'audio' && lightboxReference.previewUrl !== null && lightboxReference.previewUrl !== undefined && (
                                        <div className={styles['reference-lightbox__audio']}>
                                            <Icon icon="solar:soundwave-linear" width="48" className="text-primary" />
                                            <audio src={lightboxReference.previewUrl} controls autoPlay className="w-full max-w-md" />
                                        </div>
                                    )}
                                </div>
                                {lightboxReference.description !== undefined && lightboxReference.description !== '' && (
                                    <p className="text-xs leading-[1.6] text-app-light">{lightboxReference.description}</p>
                                )}
                            </ModalBody>
                            <ModalFooter className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-1.5">
                                    {previewableReferences.length > 1 && (
                                        <div className="flex items-center gap-1">
                                            <Tooltip content="前の参照 (←)">
                                                <Button
                                                    size="sm"
                                                    variant="flat"
                                                    isIconOnly
                                                    isDisabled={prevLightboxRef === null}
                                                    aria-label="前の参照"
                                                    onPress={() => {
                                                        if (prevLightboxRef !== null) lightboxRefId.value = prevLightboxRef.refId;
                                                    }}
                                                >
                                                    <Icon icon="solar:alt-arrow-left-linear" width="16" />
                                                </Button>
                                            </Tooltip>
                                            <span className="px-1 text-xs text-app-placeholder tabular-nums">
                                                {lightboxIndex + 1} / {previewableReferences.length}
                                            </span>
                                            <Tooltip content="次の参照 (→)">
                                                <Button
                                                    size="sm"
                                                    variant="flat"
                                                    isIconOnly
                                                    isDisabled={nextLightboxRef === null}
                                                    aria-label="次の参照"
                                                    onPress={() => {
                                                        if (nextLightboxRef !== null) lightboxRefId.value = nextLightboxRef.refId;
                                                    }}
                                                >
                                                    <Icon icon="solar:alt-arrow-right-linear" width="16" />
                                                </Button>
                                            </Tooltip>
                                        </div>
                                    )}
                                    {lightboxReference.kind === 'video' && (
                                        <>
                                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:rewind-5-seconds-back-linear" width="16" />} onPress={() => seekLightboxVideo(-5)}>
                                                5秒戻す
                                            </Button>
                                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:rewind-5-seconds-forward-linear" width="16" />} onPress={() => seekLightboxVideo(5)}>
                                                5秒進む
                                            </Button>
                                        </>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                    <Button
                                        size="sm"
                                        variant="flat"
                                        color="primary"
                                        startContent={<Icon icon="solar:arrow-to-down-left-linear" width="16" />}
                                        onPress={() => {
                                            onInsertIntoPrompt(lightboxReference.refId);
                                            lightboxRefId.value = null;
                                        }}
                                    >
                                        プロンプトに挿入
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="flat"
                                        startContent={<Icon icon="solar:gallery-wide-linear" width="16" />}
                                        onPress={() => {
                                            const id = lightboxReference.refId;
                                            lightboxRefId.value = null;
                                            onOpenInMaterials(id);
                                        }}
                                    >
                                        素材で開く
                                    </Button>
                                </div>
                            </ModalFooter>
                        </>
                    )}
                </ModalContent>
            </Modal>
        </div>
    );
}


interface ReferenceTileProps {
    reference: ReferenceItem;
    label: string;
    onPreview: () => void;
    onToggleIncludeAudio?: () => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
}


/**
 * 参照欄の1件 (サムネイルと番号)。ドラッグで並べ替え、押すとその場で拡大・再生する
 */
function ReferenceTile({ reference, label, onPreview, onToggleIncludeAudio, onOpenMenu }: ReferenceTileProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: reference.refId });
    const lastTouchAt = useRef(0);

    return (
        <div
            ref={setNodeRef}
            className={[styles['reference-tile'], isDragging === true ? styles['reference-tile--dragging'] : ''].join(' ')}
            style={{ transform: CSS.Transform.toString(transform), transition }}
            {...attributes}
            {...listeners}
            aria-label={`${label} ${reference.name} (クリックで拡大・再生)`}
            onClick={onPreview}
            onPointerDown={(event) => {
                if (event.pointerType === 'touch') {
                    lastTouchAt.current = Date.now();
                }
            }}
            onContextMenu={(event) => {
                event.preventDefault();
                // タッチの長押しはドラッグの仕組みの側でメニューを開くので、ブラウザが続けて出す contextmenu は無視する
                if (Date.now() - lastTouchAt.current < 1500) {
                    return;
                }
                onOpenMenu({ x: event.clientX, y: event.clientY });
            }}
        >
            {/* ファイルが見つからない参照は、縮小画像を取りに行かずにそのことを出す */}
            {reference.isMissing === true ? (
                <div className={`${styles['reference-tile__placeholder']} text-warning`}>
                    <Icon icon="solar:link-broken-linear" width="26" />
                    <span className={styles['reference-tile__name']}>見つかりません</span>
                </div>
            ) : reference.thumbnailUrl !== null ? (
                <img src={reference.thumbnailUrl} alt="" draggable={false} className={styles['reference-tile__image']} />
            ) : (
                <div className={styles['reference-tile__placeholder']}>
                    <Icon icon={REFERENCE_KIND_ICONS[reference.kind]} width="26" />
                    <span className={styles['reference-tile__name']}>{reference.name}</span>
                </div>
            )}
            <span className={styles['reference-tile__label']}>
                {reference.kind !== 'image' && <Icon icon={REFERENCE_KIND_ICONS[reference.kind]} width="13" />}
                {label}
            </span>
            {/* 動画と音声は長さを出す (合計の上限があるため) */}
            {reference.durationSec !== undefined && reference.durationSec !== null && (
                <span className={styles['reference-tile__duration']}>{reference.durationSec.toFixed(1)}s</span>
            )}
            {/* 動画参照は元の音声を含めるか映像のみで送るかを1クリックで切り替えられる */}
            {reference.kind === 'video' && onToggleIncludeAudio !== undefined && (
                <Tooltip content={reference.includeAudio === false ? '映像のみ送信 (音声を Remux 除去)。クリックで音声ありに戻す' : '音声を含めて送信。クリックで音声を除去 (映像のみ)'}>
                    <button
                        type="button"
                        className={[
                            styles['reference-tile__audio'],
                            reference.includeAudio === false ? styles['reference-tile__audio--muted'] : '',
                        ].join(' ')}
                        aria-label={reference.includeAudio === false ? `${label} の音声を含める` : `${label} の音声を除去する`}
                        aria-pressed={reference.includeAudio === false}
                        onMouseDown={event => event.stopPropagation()}
                        onTouchStart={event => event.stopPropagation()}
                        onKeyDown={event => event.stopPropagation()}
                        onClick={(event) => {
                            event.stopPropagation();
                            onToggleIncludeAudio();
                        }}
                    >
                        <Icon icon={reference.includeAudio === false ? 'solar:volume-cross-bold' : 'solar:volume-loud-linear'} width="13" />
                    </button>
                </Tooltip>
            )}
            <button
                type="button"
                className={styles['reference-tile__menu']}
                aria-label={`${label} の操作`}
                // 三点のボタンを押したときは、タイルのドラッグを始めない
                onMouseDown={event => event.stopPropagation()}
                onTouchStart={event => event.stopPropagation()}
                onKeyDown={event => event.stopPropagation()}
                onClick={(event) => {
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    onOpenMenu({ x: rect.left, y: rect.bottom });
                }}
            >
                <Icon icon="solar:menu-dots-bold" width="16" rotate={1} />
            </button>
        </div>
    );
}
