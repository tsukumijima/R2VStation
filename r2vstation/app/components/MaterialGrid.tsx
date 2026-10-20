import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import { sortableAccessibility } from '~/utils/sortableAccessibility';

import styles from './MaterialGrid.module.scss';

import type { DragEndEvent } from '@dnd-kit/core';


/** 並べる画像の1件 */
export interface MaterialGridItem {
    path: string;
    name: string;
    /** 元の解像度の画像の URL (1マスの大きさを元の幅と高さから決めるため) */
    url: string;
}

/** タッチでドラッグを始めるまでの長押しの時間 (ミリ秒)。参照欄の並べ替えと同じ */
const TOUCH_DRAG_DELAY_MS = 250;


/**
 * 枚数から格子の列数を決める (保存するサーバーの並べ方と同じ規則)
 *
 * @param count 画像の枚数
 * @returns 列数
 */
export function gridColumnsFor(count: number): number {
    if (count <= 4) {
        return 2;
    }
    if (count <= 9) {
        return 3;
    }
    return Math.ceil(Math.sqrt(count));
}


interface MaterialGridProps {
    items: MaterialGridItem[];
    /** 並べ替えた後のパスの並びを通知する */
    onReorder: (paths: string[]) => void;
}


/**
 * 画像を並べて1枚にするときのプレビュー
 *
 * 1マスは入力の中で最も大きい幅と高さにし、各画像は元の解像度のまま縦横比を保って中央に置く。余白と余ったマスは黒。
 * 保存する画像と同じ見た目を縮小して出し、画像をドラッグして並びを直せる (タッチは長押しで持ち上げる)。
 */
export function MaterialGrid({ items, onReorder }: MaterialGridProps) {
    // 元の幅と高さは、読み込んだ画像から受け取る (読み込むまでは同じ大きさとして並べる)
    const sizes = useSignal<ReadonlyMap<string, { width: number; height: number }>>(new Map());

    const sensors = useSensors(
        useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
        useSensor(TouchSensor, { activationConstraint: { delay: TOUCH_DRAG_DELAY_MS, tolerance: 8 } }),
        useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );

    const columns = gridColumnsFor(items.length);
    const rows = Math.ceil(items.length / columns);
    const knownSizes = items.map(item => sizes.value.get(item.path)).filter(size => size !== undefined);
    const cellWidth = Math.max(1, ...knownSizes.map(size => size.width));
    const cellHeight = Math.max(1, ...knownSizes.map(size => size.height));
    const isMeasured = knownSizes.length === items.length;
    // 読み込むまでは仮に 16:9 のマスで並べ、読み込んだら実際の比率に切り替える
    const ratio = isMeasured === true ? (cellWidth * columns) / (cellHeight * rows) : (16 * columns) / (9 * rows);

    /**
     * ドラッグを終えたときに並びを確定する
     *
     * @param event dnd-kit のドラッグ終了イベント
     */
    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (over === null || active.id === over.id) {
            return;
        }
        const paths = items.map(item => item.path);
        onReorder(arrayMove(paths, paths.indexOf(String(active.id)), paths.indexOf(String(over.id))));
    };

    return (
        <section className={styles['material-grid']} aria-label="並べて1枚にした結果">
            <header className={styles['material-grid__header']}>
                <Icon icon="solar:widget-4-linear" width="16" />
                <span>並べて1枚に</span>
                <span className={styles['material-grid__meta']}>
                    {items.length} 枚 · {columns}×{rows}{isMeasured === true && ` · ${cellWidth * columns}×${cellHeight * rows} px`}
                </span>            </header>
            <div className={styles['material-grid__stage']}>
                <div
                    className={styles['material-grid__sheet']}
                    style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, aspectRatio: String(ratio), width: `min(100%, calc(100cqh * ${ratio}))` }}
                >
                    <DndContext
                        sensors={sensors}
                        collisionDetection={closestCenter}
                        accessibility={sortableAccessibility(id => items.find(item => item.path === id)?.name ?? '画像')}
                        onDragEnd={handleDragEnd}
                    >
                        <SortableContext items={items.map(item => item.path)} strategy={rectSortingStrategy}>
                            {items.map((item) => {
                                const size = sizes.value.get(item.path);
                                return (
                                    <GridCell
                                        key={item.path}
                                        item={item}
                                        // 元の解像度のまま中央に置くので、マスに対する割合で大きさを決める (拡大はしない)
                                        widthPercent={size !== undefined && isMeasured === true ? (size.width / cellWidth) * 100 : 100}
                                        heightPercent={size !== undefined && isMeasured === true ? (size.height / cellHeight) * 100 : 100}
                                        onLoad={(width, height) => {
                                            const next = new Map(sizes.value);
                                            next.set(item.path, { width, height });
                                            sizes.value = next;
                                        }}
                                    />
                                );
                            })}
                        </SortableContext>
                    </DndContext>
                </div>
            </div>
        </section>
    );
}


interface GridCellProps {
    item: MaterialGridItem;
    widthPercent: number;
    heightPercent: number;
    onLoad: (width: number, height: number) => void;
}


/**
 * 格子の1マス (ドラッグで並べ替える)
 */
function GridCell({ item, widthPercent, heightPercent, onLoad }: GridCellProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.path });
    return (
        <div
            ref={setNodeRef}
            className={[styles['grid-cell'], isDragging === true ? styles['grid-cell--dragging'] : ''].join(' ')}
            style={{ transform: CSS.Transform.toString(transform), transition }}
            {...attributes}
            {...listeners}
            aria-label={item.name}
            // タッチの長押しはドラッグに使うので、ブラウザの画像のメニューを出さない
            onContextMenu={event => event.preventDefault()}
        >
            <img
                src={item.url}
                alt=""
                draggable={false}
                className={styles['grid-cell__image']}
                style={{ width: `${widthPercent}%`, height: `${heightPercent}%` }}
                onLoad={event => onLoad(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
            />
        </div>
    );
}
