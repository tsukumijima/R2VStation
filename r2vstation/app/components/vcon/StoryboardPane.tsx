import {
    DndContext,
    KeyboardSensor,
    PointerSensor,
    closestCenter,
    useSensor,
    useSensors,
} from '@dnd-kit/core';
import {
    SortableContext,
    arrayMove,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';
import { mediaUrl } from '~/components/screens/viewModels';
import { sortableAccessibility } from '~/utils/sortableAccessibility';

import styles from './StoryboardPane.module.scss';

import type { DragEndEvent } from '@dnd-kit/core';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { VConCutItem, VConVideoItem } from '~/components/vcon/VConTimeline';
import type { PrevisWorldData } from '~/previs/previs-engine';

const CUT_MODES: { value: VConCutItem['mode']; label: string; icon: string }[] = [
    { value: 'text', label: '字', icon: 'material-symbols:notes' },
    { value: '2d', label: '2D', icon: 'solar:gallery-linear' },
    { value: '3d', label: '3D', icon: 'material-symbols:view-in-ar' },
    { value: 'video', label: '動画', icon: 'solar:videocamera-record-linear' },
    { value: 'blank', label: '黒', icon: 'material-symbols:rectangle-outline' },
];

interface StoryboardPaneProps {
    projectFolderPath: string;
    cuts: VConCutItem[];
    videoItems?: VConVideoItem[];
    worlds: PrevisWorldData[];
    cutThumbnails: Record<string, string>;
    selectedCutId: string | null;
    rangeCutIds: string[];
    onSelectCut: (cutId: string, isRangeSelect: boolean) => void;
    onUpdateCut: (cutId: string, patch: Partial<VConCutItem>) => void;
    onReorderCuts: (cutIds: string[]) => void;
    onMoveCut: (cutId: string, direction: -1 | 1) => void;
    onDuplicateCut: (cutId: string) => void;
    onDeleteCut: (cutId: string) => void;
    onAddCut: (mode: VConCutItem['mode']) => void;
    onEnterEditMode?: (cutId: string) => void;
}

/**
 * 左側の折り畳み可能な「絵コンテペイン」
 *
 * 全カットをサムネイル付きコンパクトカードで縦に並べ、ドラッグで順番を入れ替えられる。
 * 複製・削除・移動・モード変更などの対象操作は右クリックと縦三点の独自 ContextMenu へ集約し、
 * 動画や 2D 素材も軽量サムネイル配信 (/api/thumbnails) を用いて一覧描画を軽く保つ。
 */
export const StoryboardPane = memo(function StoryboardPane({
    projectFolderPath,
    cuts,
    videoItems = [],
    worlds,
    cutThumbnails,
    selectedCutId,
    rangeCutIds,
    onSelectCut,
    onUpdateCut,
    onReorderCuts,
    onMoveCut,
    onDuplicateCut,
    onDeleteCut,
    onAddCut,
    onEnterEditMode,
}: StoryboardPaneProps) {
    const expandedCutIds = useSignal<string[]>([]);
    const menu = useSignal<{ cutId: string; position: ContextMenuPosition } | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    // 選択中カットが絵コンテペインの表示外にあるときは、見える位置まで滑らかにスクロール追随する
    useEffect(() => {
        if (selectedCutId === null || listRef.current === null) return;
        listRef.current.querySelector<HTMLElement>(`[data-storyboard-cut-id="${selectedCutId}"]`)?.scrollIntoView({ block: 'nearest' });
    }, [selectedCutId]);

    const sensors = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
        useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );

    /**
     * 指定カットの編集アコーディオンを開閉する
     *
     * @param cutId 対象のカット ID
     */
    const toggleExpand = (cutId: string): void => {
        const current = expandedCutIds.peek();
        if (current.includes(cutId) === true) {
            expandedCutIds.value = current.filter((id) => id !== cutId);
        } else {
            expandedCutIds.value = [...current, cutId];
        }
    };

    /**
     * 作品内相対パスから軽量サムネイル URL を作る
     *
     * @param filePath 作品相対パス
     * @returns /api/thumbnails URL
     */
    const thumbUrl = (filePath: string): string => mediaUrl('thumbnails', `${projectFolderPath}/${filePath}`);

    /**
     * 絵コンテカードのドラッグ終了時にカットの並び順を確定する
     *
     * @param event dnd-kit のドラッグ終了イベント
     */
    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (over === null || active.id === over.id) {
            return;
        }
        const ids = cuts.map((cut) => cut.id);
        const oldIndex = ids.indexOf(String(active.id));
        const newIndex = ids.indexOf(String(over.id));
        if (oldIndex === -1 || newIndex === -1) {
            return;
        }
        onReorderCuts(arrayMove(ids, oldIndex, newIndex));
    };

    const menuCutIndex = menu.value === null ? -1 : cuts.findIndex((cut) => cut.id === menu.value?.cutId);
    const menuCut = menuCutIndex >= 0 ? cuts[menuCutIndex] : null;
    const isMenuCutExpanded = menuCut !== null && expandedCutIds.value.includes(menuCut.id);

    return (
        <aside className={styles['storyboard']} aria-label="絵コンテペイン">
            <header className={styles['storyboard__header']}>
                <div className={styles['storyboard__title']}>
                    <Icon icon="solar:document-text-linear" width={18} />
                    <span>絵コンテ ({cuts.length})</span>
                </div>
                <div className={styles['storyboard__head-actions']}>
                    {expandedCutIds.value.length > 0 && (
                        <Tooltip content="開いている編集フォームをすべて閉じる">
                            <button
                                type="button"
                                className={styles['storyboard__icon-btn']}
                                aria-label="すべて閉じる"
                                onClick={() => { expandedCutIds.value = []; }}
                            >
                                <Icon icon="material-symbols:unfold-less" width={18} />
                            </button>
                        </Tooltip>
                    )}
                    <Tooltip content="新しいカットを末尾に追加">
                        <button type="button" className={styles['storyboard__icon-btn']} aria-label="カット追加" onClick={() => onAddCut('text')}>
                            <Icon icon="material-symbols:add" width={18} />
                        </button>
                    </Tooltip>
                </div>
            </header>

            <div ref={listRef} className={[styles['storyboard__list'], 'scrollbar-thin'].join(' ')}>
                <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    accessibility={sortableAccessibility((id) => cuts.find((cut) => cut.id === id)?.title || 'カット')}
                    onDragEnd={handleDragEnd}
                >
                    <SortableContext items={cuts.map((cut) => cut.id)} strategy={verticalListSortingStrategy}>
                        {cuts.map((cut, index) => (
                            <SortableCutCard
                                key={cut.id}
                                cut={cut}
                                videoItem={videoItems.find((item) => item.cutId === cut.id) ?? null}
                                index={index}
                                worlds={worlds}
                                thumb3DUrl={cutThumbnails[cut.id] ?? null}
                                thumbUrl={thumbUrl}
                                isSelected={selectedCutId === cut.id}
                                isInRange={rangeCutIds.includes(cut.id)}
                                isExpanded={expandedCutIds.value.includes(cut.id)}
                                onSelect={(isRange) => onSelectCut(cut.id, isRange)}
                                onToggleExpand={() => toggleExpand(cut.id)}
                                onUpdate={(patch) => onUpdateCut(cut.id, patch)}
                                onOpenMenu={(position) => {
                                    menu.value = { cutId: cut.id, position };
                                }}
                            />
                        ))}
                    </SortableContext>
                </DndContext>
            </div>

            <ContextMenu
                position={menu.value?.position ?? null}
                ariaLabel={`${menuCut?.title || 'カット'} の操作`}
                onClose={() => { menu.value = null; }}
                items={menuCut === null ? [] : [
                    {
                        key: 'toggle-edit',
                        label: isMenuCutExpanded === true ? '詳細フォームを閉じる' : '詳細フォームを編集',
                        icon: isMenuCutExpanded === true ? 'material-symbols:unfold-less' : 'solar:pen-linear',
                        onAction: () => toggleExpand(menuCut.id),
                    },
                    ...((menuCut.mode === '3d' || menuCut.mode === '2d') && onEnterEditMode !== undefined ? [{
                        key: 'enter-stage-edit',
                        label: menuCut.mode === '3d' ? '3D 編集モードを開く' : '2D 配置を編集',
                        icon: menuCut.mode === '3d' ? 'material-symbols:view-in-ar' : 'solar:gallery-edit-linear',
                        onAction: () => onEnterEditMode(menuCut.id),
                    }] : []),
                    {
                        key: 'move-up',
                        label: 'ひとつ上へ移動',
                        icon: 'material-symbols:arrow-upward',
                        isDisabled: menuCutIndex <= 0,
                        onAction: () => onMoveCut(menuCut.id, -1),
                    },
                    {
                        key: 'move-down',
                        label: 'ひとつ下へ移動',
                        icon: 'material-symbols:arrow-downward',
                        isDisabled: menuCutIndex >= cuts.length - 1,
                        onAction: () => onMoveCut(menuCut.id, 1),
                    },
                    {
                        key: 'duplicate',
                        label: 'カットを複製',
                        icon: 'material-symbols:content-copy-outline',
                        onAction: () => onDuplicateCut(menuCut.id),
                    },
                    {
                        key: 'delete',
                        label: 'カットを削除',
                        icon: 'solar:trash-bin-trash-linear',
                        isDanger: true,
                        isDisabled: cuts.length <= 1,
                        onAction: () => onDeleteCut(menuCut.id),
                    },
                ]}
            />
        </aside>
    );
});

interface SortableCutCardProps {
    cut: VConCutItem;
    videoItem: VConVideoItem | null;
    index: number;
    worlds: PrevisWorldData[];
    thumb3DUrl: string | null;
    thumbUrl: (filePath: string) => string;
    isSelected: boolean;
    isInRange: boolean;
    isExpanded: boolean;
    onSelect: (isRange: boolean) => void;
    onToggleExpand: () => void;
    onUpdate: (patch: Partial<VConCutItem>) => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
}

/**
 * ドラッグで並び替えられる絵コンテ1カット分のカード
 */
function SortableCutCard({
    cut,
    videoItem,
    index,
    worlds,
    thumb3DUrl,
    thumbUrl,
    isSelected,
    isInRange,
    isExpanded,
    onSelect,
    onToggleExpand,
    onUpdate,
    onOpenMenu,
}: SortableCutCardProps) {
    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({ id: cut.id });
    // 内側に編集ボタン・メニューボタンを置くため、外側の dnd-kit 属性から role="button" だけ外して入れ子ボタンを避ける
    const { role: _dndRole, ...dragAttributes } = attributes;

    const first2D = cut.frames[0]?.layers2d?.[0];
    const dialogueText = cut.dialogues[0]?.text ?? '';
    const modeMeta = CUT_MODES.find((m) => m.value === cut.mode) ?? CUT_MODES[0];

    return (
        <article
            ref={setNodeRef}
            data-storyboard-cut-id={cut.id}
            style={{ transform: CSS.Transform.toString(transform), transition }}
            className={[
                styles['storyboard__card'],
                isSelected === true ? styles['storyboard__card--selected'] : '',
                isInRange === true ? styles['storyboard__card--range'] : '',
                isExpanded === true ? styles['storyboard__card--expanded'] : '',
                isDragging === true ? styles['storyboard__card--dragging'] : '',
            ].join(' ')}
            onClick={(e) => onSelect(e.shiftKey)}
            onDoubleClick={(e) => {
                e.stopPropagation();
                onToggleExpand();
            }}
            onContextMenu={(e) => {
                if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select') !== null) {
                    return;
                }
                e.preventDefault();
                onSelect(false);
                onOpenMenu({ x: e.clientX, y: e.clientY });
            }}
        >
            {/* コンパクト一覧行 (カード本体の上部をドラッグで順番入れ替え可能) */}
            <div className={styles['storyboard__summary']} {...dragAttributes} {...listeners}>
                <div className={styles['storyboard__thumb']}>
                    {videoItem !== null ? (
                        <img src={thumbUrl(videoItem.filePath)} alt="" loading="lazy" decoding="async" draggable={false} />
                    ) : cut.mode === 'video' && cut.videoSource ? (
                        <img src={thumbUrl(cut.videoSource.filePath)} alt="" loading="lazy" decoding="async" draggable={false} />
                    ) : cut.mode === '2d' && first2D ? (
                        <img src={thumbUrl(first2D.filePath)} alt="" loading="lazy" decoding="async" draggable={false} />
                    ) : cut.mode === '3d' && thumb3DUrl !== null ? (
                        <img src={thumb3DUrl} alt={`${cut.title} の先頭フレーム`} decoding="async" draggable={false} />
                    ) : cut.mode === '3d' ? (
                        <div className={styles['storyboard__thumb-placeholder']}>
                            <Icon icon="material-symbols:view-in-ar" width={18} />
                            <span>3D</span>
                        </div>
                    ) : cut.mode === 'blank' ? (
                        <div className={[styles['storyboard__thumb-placeholder'], styles['storyboard__thumb-placeholder--black']].join(' ')}>
                            <span>黒カット</span>
                        </div>
                    ) : (
                        <div className={styles['storyboard__thumb-placeholder']}>
                            <Icon icon="material-symbols:notes" width={18} />
                            <span>字コンテ</span>
                        </div>
                    )}
                    <span className={styles['storyboard__mode-pill']}>
                        <Icon icon={modeMeta.icon} width={11} />
                        <span>{modeMeta.label}</span>
                    </span>
                    <span className={styles['storyboard__thumb-dur']}>{cut.durationSec.toFixed(1)}s</span>
                    {cut.linkedSessionIds.length > 0 && (
                        <span className={styles['storyboard__session-pill']}>
                            <Icon icon="solar:link-round-linear" width={11} />
                            {cut.linkedSessionIds.length}
                        </span>
                    )}
                </div>

                <div className={styles['storyboard__meta']}>
                    <div className={styles['storyboard__meta-head']}>
                        <span className={styles['storyboard__num']}>C{String(index + 1).padStart(2, '0')}</span>
                        <Tooltip content={cut.title || '無題カット'} delay={450}>
                            <span className={styles['storyboard__card-title']}>
                                {cut.title || '無題カット'}
                            </span>
                        </Tooltip>
                        <Tooltip content={isExpanded === true ? '編集フォームを閉じる' : '詳細を編集'}>
                            <button
                                type="button"
                                className={[
                                    styles['storyboard__toggle-btn'],
                                    isExpanded === true ? styles['storyboard__toggle-btn--open'] : '',
                                ].join(' ')}
                                aria-expanded={isExpanded}
                                aria-label={isExpanded === true ? '編集フォームを閉じる' : '詳細を編集'}
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onToggleExpand();
                                }}
                            >
                                <Icon
                                    icon={isExpanded === true ? 'material-symbols:keyboard-arrow-up' : 'material-symbols:keyboard-arrow-down'}
                                    width={15}
                                />
                            </button>
                        </Tooltip>
                        <button
                            type="button"
                            className={styles['storyboard__menu-btn']}
                            aria-label={`${cut.title || `C${index + 1}`} の操作`}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                onOpenMenu({ x: rect.left, y: rect.bottom });
                            }}
                        >
                            <Icon icon="solar:menu-dots-bold" width={14} rotate={1} />
                        </button>
                    </div>
                    <p className={styles['storyboard__desc-preview']}>
                        {cut.sceneDescription.trim() !== '' ? cut.sceneDescription : 'シーン説明は未記入'}
                    </p>
                    {dialogueText.trim() !== '' && (
                        <p className={styles['storyboard__dialogue-preview']}>「{dialogueText}」</p>
                    )}
                </div>
            </div>

            {/* 展開時のみ表示する編集アコーディオン (移動・複製・削除のミニボタンは右クリック/縦三点へ集約) */}
            {isExpanded === true && (
                <div className={styles['storyboard__editor']} onClick={(e) => e.stopPropagation()}>
                    <div className={styles['storyboard__editor-row']}>
                        <input
                            className={styles['storyboard__title-input']}
                            type="text"
                            value={cut.title}
                            placeholder="カット名"
                            onChange={(e) => onUpdate({ title: e.target.value })}
                        />
                        <label className={styles['storyboard__dur']}>
                            <input
                                type="number"
                                min={0.25}
                                max={60}
                                step={0.25}
                                value={cut.durationSec}
                                onChange={(e) => {
                                    const next = Math.max(0.25, Number(e.target.value) || 0.25);
                                    onUpdate({ durationSec: next });
                                }}
                            />
                            <span>s</span>
                        </label>
                    </div>

                    <div className={styles['storyboard__modes']}>
                        {CUT_MODES.map((m) => (
                            <button
                                key={m.value}
                                type="button"
                                className={[styles['storyboard__mode-btn'], cut.mode === m.value ? styles['storyboard__mode-btn--on'] : ''].join(' ')}
                                onClick={() => onUpdate({ mode: m.value })}
                            >
                                <Icon icon={m.icon} width={13} />
                                <span>{m.label}</span>
                            </button>
                        ))}
                    </div>

                    {cut.mode === '3d' && (
                        <select
                            className={styles['storyboard__world-select']}
                            value={cut.worldId ?? ''}
                            aria-label="使用する 3D ワールド"
                            onChange={(e) => onUpdate({ worldId: e.target.value || undefined })}
                        >
                            <option value="">既定の簡易空間</option>
                            {worlds.map((world) => (
                                <option key={world.id} value={world.id}>ワールド: {world.name}</option>
                            ))}
                        </select>
                    )}

                    <textarea
                        className={styles['storyboard__textarea']}
                        rows={2}
                        value={cut.sceneDescription}
                        placeholder="シーン説明・アングル・動き (プレビュー上部に表示)"
                        onChange={(e) => onUpdate({ sceneDescription: e.target.value })}
                    />
                    <input
                        className={styles['storyboard__dialogue']}
                        type="text"
                        value={dialogueText}
                        placeholder="仮セリフ (プレビュー下部に表示)"
                        onChange={(e) => {
                            const text = e.target.value;
                            const nextDialogues = text.trim() === ''
                                ? []
                                : [{
                                    id: cut.dialogues[0]?.id ?? `dlg_${Date.now().toString(36)}`,
                                    speaker: cut.dialogues[0]?.speaker ?? '',
                                    text,
                                    offsetSec: 0,
                                    durationSec: cut.durationSec,
                                }];
                            onUpdate({ dialogues: nextDialogues });
                        }}
                    />

                    <div className={styles['storyboard__card-foot']}>
                        <span className={styles['storyboard__frame-count']}>
                            {cut.frames.length} キーフレーム · 右クリックで複製/削除
                        </span>
                    </div>
                </div>
            )}
        </article>
    );
}
