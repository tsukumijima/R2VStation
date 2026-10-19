import { DndContext, KeyboardSensor, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Button, Chip, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';

import { formatJpy } from '~/utils/PromptDoc';
import { sortableAccessibility } from '~/utils/sortableAccessibility';

import styles from './ApprovalList.module.scss';

import type { DragEndEvent } from '@dnd-kit/core';
import type { ApprovalItem, MonthlyBudget } from '~/components/GenerateViewModels';


interface ApprovalListProps {
    /** 承認待ちの予約と待ち行列 (待ち行列は並び順のとおり) */
    items: ApprovalItem[];
    /** 月の利用状況 (分からない画面では null で、上限の判定と表示をしない) */
    budget: MonthlyBudget | null;
    /** 予約を投入する (投入したことのスナックバーは呼び出し側が出す) */
    onApprove: (takeId: string) => void | Promise<void>;
    /** 予約か待ち行列の1件を取り消す */
    onCancel: (takeId: string) => void;
    /** 並べ替えた後の待ち行列の並びを通知する */
    onReorderQueue: (takeIds: string[]) => void;
    /** 操作できない理由 (サーバー側がまだないときなど)。あれば投入・取り消し・並べ替えを押せなくして理由を出す */
    disabledReason?: string | null;
    /** 並べ替えできない理由 (全作品の待ち行列が見えない画面など)。あればドラッグを止めて理由を出す */
    reorderDisabledReason?: string | null;
}


/**
 * 承認待ちの予約と待ち行列
 *
 * 予約は内容と見積もりを見て「約 ¥X で投入」を押す。金額をボタンに書いているので、生成バーと違って1回で投入する。
 * 待ち行列はドラッグで並べ替え、取り消せる。
 */
export function ApprovalList({ items, budget, onApprove, onCancel, onReorderQueue, disabledReason = null, reorderDisabledReason = null }: ApprovalListProps) {
    const isDisabled = disabledReason !== null;
    // 上限の判定には、実績に加えて投入済みでまだ完了していない分の見積もりも含める
    const spentJpy = budget !== null ? budget.usedJpy + budget.committedJpy : 0;
    const reserved = items.filter(item => item.status === 'reserved');
    // 並べ替えを落とした瞬間に新しい並びを見せるため、待ち行列を手元に写して先に動かす
    const queue = useSignal(items.filter(item => item.status === 'queued'));
    const runningIds = useSignal<ReadonlySet<string>>(new Set());

    // 親が描き直すたびに一覧は作り直されるので、待ち行列の中身と順番が変わったときだけ写し直す
    // (並べ替えの直後に、サーバーの返事より前の古い順番へ戻さないため)
    const queueKey = JSON.stringify(items.filter(item => item.status === 'queued'));
    const itemsRef = useRef(items);
    useEffect(() => {
        itemsRef.current = items;
    }, [items]);
    useEffect(() => {
        queue.value = itemsRef.current.filter(item => item.status === 'queued');
    }, [queueKey, queue]);

    const sensors = useSensors(
        useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
        useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
        useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );

    /**
     * 待ち行列の並べ替えを確定する
     *
     * @param event dnd-kit のドラッグ終了イベント
     */
    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (over === null || active.id === over.id) {
            return;
        }
        const ids = queue.value.map(item => item.takeId);
        const moved = arrayMove(queue.value, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
        queue.value = moved;
        onReorderQueue(moved.map(item => item.takeId));
    };

    /**
     * 予約を投入し、終わるまでその行のボタンを読み込み中にする
     *
     * @param takeId 投入する予約
     */
    const approve = async (takeId: string) => {
        runningIds.value = new Set([...runningIds.value, takeId]);
        try {
            await onApprove(takeId);
        } finally {
            runningIds.value = new Set([...runningIds.value].filter(id => id !== takeId));
        }
    };

    return (
        <div className={`${styles['approval-list']} scrollbar-thin`}>
            {/* 操作できない間は、何ができないかを先に出す */}
            {isDisabled === true && (
                <p className={styles['approval-list__notice']} role="status">
                    <Icon icon="solar:info-circle-linear" width="16" className="mt-0.5 shrink-0" />
                    {disabledReason}。内容と見積もりの確認だけできます。
                </p>
            )}
            {/* 今月の利用状況 (承認するかを決める材料) */}
            {budget !== null && (
                <p className={styles['approval-list__budget']}>
                    <Icon icon="solar:wallet-money-linear" width="16" className="shrink-0" />
                    <span>
                        今月の実績 ¥{formatJpy(budget.usedJpy)}・投入済み ¥{formatJpy(budget.committedJpy)}
                        {budget.limitJpy !== null
                            ? ` / 上限 ¥${formatJpy(budget.limitJpy)} (残り ¥${formatJpy(Math.max(0, budget.limitJpy - spentJpy))})`
                            : ' (上限なし)'}
                    </span>
                </p>
            )}
            <section>
                <h2 className={styles['approval-list__heading']}>
                    <Icon icon="solar:checklist-minimalistic-linear" width="18" />
                    承認待ち
                    <span className={styles['approval-list__count']}>{reserved.length}</span>
                </h2>
                {reserved.length === 0 && <p className={styles['approval-list__empty']}>承認待ちの予約はありません。AI からの生成の予約はここに届きます。</p>}
                {reserved.map((item) => {
                    const isOverBudget = item.estimateJpy > 0 && budget !== null && budget.limitJpy !== null && spentJpy + item.estimateJpy > budget.limitJpy;
                    return (
                        <article key={item.takeId} className={styles['approval-item']}>
                            <ApprovalSummary item={item} />
                            <div className={styles['approval-item__actions']}>
                                <Button size="sm" variant="light" isDisabled={isDisabled} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={() => onCancel(item.takeId)}>
                                    取り消す
                                </Button>
                                <Tooltip
                                    isDisabled={isOverBudget === false}
                                    content={`今月の上限 ¥${formatJpy(budget?.limitJpy ?? 0)} を超えるため投入できません (実績 ¥${formatJpy(budget?.usedJpy ?? 0)}・投入済み ¥${formatJpy(budget?.committedJpy ?? 0)})`}
                                >
                                    {/* 押せないボタンでもツールチップを出せるように包む */}
                                    <span>
                                        <Button
                                            size="sm"
                                            color="primary"
                                            isDisabled={isOverBudget || isDisabled || item.unavailableReason !== null}
                                            isLoading={runningIds.value.has(item.takeId)}
                                            startContent={runningIds.value.has(item.takeId) === false ? <Icon icon="solar:videocamera-record-linear" width="18" /> : undefined}
                                            onPress={() => void approve(item.takeId)}
                                        >
                                            {item.estimateJpy > 0 ? `約 ¥${formatJpy(item.estimateJpy)} で投入` : '追加の料金なしで投入'}
                                        </Button>
                                    </span>
                                </Tooltip>
                            </div>
                        </article>
                    );
                })}
            </section>

            <section className="mt-4">
                <h2 className={styles['approval-list__heading']}>
                    <Icon icon="solar:hourglass-linear" width="18" />
                    待ち行列
                    <span className={styles['approval-list__count']}>{queue.value.length}</span>
                </h2>
                {queue.value.length > 1 && reorderDisabledReason !== null && <p className={styles['approval-list__empty']}>{reorderDisabledReason}</p>}
                {queue.value.length === 0 && <p className={styles['approval-list__empty']}>待ち行列は空です。Unlimited の枠が埋まっているときに生成したものがここに並びます。</p>}
                <DndContext
                    sensors={sensors}
                    collisionDetection={closestCenter}
                    accessibility={sortableAccessibility((id) => {
                        const item = queue.value.find(entry => entry.takeId === id);
                        return item !== undefined ? `${item.sessionName} の Take${String(item.takeNumber).padStart(2, '0')}` : 'テイク';
                    })}
                    onDragEnd={handleDragEnd}
                >
                    <SortableContext items={queue.value.map(item => item.takeId)} strategy={verticalListSortingStrategy}>
                        {queue.value.map((item, index) => (
                            <QueueRow key={item.takeId} item={item} position={index + 1} isDisabled={isDisabled} isReorderable={reorderDisabledReason === null} onCancel={() => onCancel(item.takeId)} />
                        ))}
                    </SortableContext>
                </DndContext>
            </section>
        </div>
    );
}


/**
 * 予約と待ち行列の行の内容の要約
 */
function ApprovalSummary({ item }: { item: ApprovalItem }) {
    return (
        <div className={styles['approval-item__summary']}>
            <div className={styles['approval-item__title']}>
                {/* 作品とセッションの名前が分からないときは、テイク番号を見出しにする */}
                {item.sessionName !== '' && <span className="truncate font-bold">{item.sessionName}</span>}
                <span className={item.sessionName !== '' ? 'shrink-0 text-app-light' : 'shrink-0 font-bold'}>Take{String(item.takeNumber).padStart(2, '0')}</span>
                {item.via === 'mcp' && <Chip size="sm" variant="flat" color="secondary" className="shrink-0">AI からの予約</Chip>}
            </div>
            <div className={styles['approval-item__meta']}>
                {item.projectName !== '' && `${item.projectName} · `}{item.engineLabel} · {item.modelLabel} · {item.resolution} · {item.ratio} · {/* 画像の組は尺の代わりに枚数を出す */}{item.imageCount !== null ? `${item.imageCount}枚` : `${item.duration}s`}
                {item.isDraft === true && ' · Draft'} · {dayjs(item.createdAt).format('M/D HH:mm')}
            </div>
            <p className={styles['approval-item__prompt']}>{item.promptExcerpt}</p>
            {item.unavailableReason !== null && (
                <p className={styles['approval-item__unavailable']}>
                    <Icon icon="solar:danger-triangle-linear" width="16" className="shrink-0" />
                    {item.unavailableReason}取り消して、ModelArk で生成し直してください。
                </p>
            )}
        </div>
    );
}


/**
 * 待ち行列の1件 (ドラッグで並べ替える)
 */
function QueueRow({ item, position, isDisabled, isReorderable, onCancel }: { item: ApprovalItem; position: number; isDisabled: boolean; isReorderable: boolean; onCancel: () => void }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: item.takeId, disabled: isDisabled || isReorderable === false });
    return (
        <article
            ref={setNodeRef}
            className={[styles['approval-item'], isDragging === true ? styles['approval-item--dragging'] : ''].join(' ')}
            style={{ transform: CSS.Transform.toString(transform), transition }}
        >
            <button type="button" className={styles['approval-item__handle']} aria-label={`${position} 番目。ドラッグで順番を変える`} {...attributes} {...listeners}>
                <Icon icon="solar:sort-vertical-linear" width="18" />
                <span>{position}</span>
            </button>
            <ApprovalSummary item={item} />
            <div className={styles['approval-item__actions']}>
                <Button size="sm" variant="light" isDisabled={isDisabled} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={onCancel}>
                    取り消す
                </Button>
            </div>
        </article>
    );
}
