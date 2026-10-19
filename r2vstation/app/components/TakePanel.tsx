import { Button, ButtonGroup, Dropdown, DropdownItem, DropdownMenu, DropdownSection, DropdownTrigger, Input, Kbd, Modal, ModalBody, ModalContent, ModalHeader, Progress, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useComputed, useSignal, useSignalEffect } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';
import { IMAGE_QUALITY_LABELS, formatTakeName } from '~/components/GenerateViewModels';
import { TwoStepButton } from '~/components/TwoStepButton';
import { useLongPress } from '~/hooks/useLongPress';
import { DEFAULT_TAKE_FILTER, setTakeFilter, takeFilters } from '~/stores/takeFilter';
import EntryListSelection from '~/utils/EntryListSelection';
import { formatJpy } from '~/utils/PromptDoc';

import styles from './TakePanel.module.scss';

import type { ReactNode } from 'react';
import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { FinalizeOption, RatingAxis, RatingValue, SessionKind, TakeItem } from '~/components/GenerateViewModels';
import type { RejectionFilter } from '~/stores/takeFilter';
import type { IEntryListSelectionResult } from '~/utils/EntryListSelection';


/** 評価の段階の名前 */
const RATING_LABELS: Record<RatingValue, string> = {
    1: '部分的に使える',
    2: '使える',
    3: '本命',
};

/** 採否の絞り込みの選択肢 */
const REJECTION_FILTERS: { key: RejectionFilter; label: string }[] = [
    { key: 'all', label: 'すべて' },
    { key: 'adopted', label: '採用だけ' },
    { key: 'rejected', label: '不採用だけ' },
];

/** モデルの絞り込みで、手で追加したテイク (生成の記録がない) をまとめる名前 */
const MANUAL_MODEL_LABEL = '手で追加したテイク';

/** メモを保存するまでの待ち時間 (ミリ秒) */
const MEMO_SAVE_DEBOUNCE_MS = 600;

/** 画像の組の一覧で、1つの組が取る高さの上限 (px) */
const IMAGE_GROUP_MAX_HEIGHT_PX = 150;

/** 左右のスワイプと見なす横の移動量 (px) */
const SWIPE_THRESHOLD_PX = 60;

/** キー操作の一覧 (? で出す) */
const KEYBOARD_SHORTCUTS: { keys: string[]; description: string }[] = [
    { keys: ['1', '2', '3'], description: '映像を評価 (部分的に使える / 使える / 本命)。同じキーで外す' },
    { keys: ['Shift', '1', '2', '3'], description: '音声を評価。同じキーで外す' },
    { keys: ['X'], description: '不採用にする / 不採用から戻す' },
    { keys: ['←', '→'], description: '前後のテイクへ移る (↑↓ も同じ。Shift で範囲を選ぶ)' },
    { keys: ['T'], description: 'プレイヤーとタイル画像を切り替える' },
    { keys: ['Ctrl', 'A'], description: 'すべてのテイクを選ぶ (評価と不採用は選んだ全件にかかる)' },
    { keys: ['Ctrl', 'Z'], description: '直前の評価・不採用・メモの操作を元に戻す' },
    { keys: ['?'], description: 'このキーの一覧を出す' },
];

/** 画像のセッションのキー操作の一覧 (? で出す) */
const IMAGE_KEYBOARD_SHORTCUTS: { keys: string[]; description: string }[] = [
    { keys: ['1', '2', '3'], description: '評価 (部分的に使える / 使える / 本命)。同じキーで外す' },
    { keys: ['X'], description: '不採用にする / 不採用から戻す' },
    { keys: ['←', '→'], description: '前後の画像へ移る (↑↓ も同じ。Shift で範囲を選ぶ)' },
    { keys: ['Enter'], description: '選んだ1枚を大きく見る' },
    { keys: ['Esc'], description: '組の表示に戻る' },
    { keys: ['Ctrl', 'A'], description: 'すべての画像を選ぶ (評価と不採用は選んだ全件にかかる)' },
    { keys: ['Ctrl', 'Z'], description: '直前の評価・不採用・メモの操作を元に戻す' },
    { keys: ['?'], description: 'このキーの一覧を出す' },
];

interface TakePanelProps {
    /** セッションの ID (絞り込みをセッションごとに覚える) */
    sessionId: string;
    /** セッションの種類。画像は組ごとに並べ、選んだ組を分割して大きく見る */
    kind: SessionKind;
    /** セッションのテイク (生成中・待ち行列・承認待ち・失敗を含む) */
    takes: TakeItem[];
    /** いま大きく見ているテイク (URL のテイク) */
    currentTakeId: string | null;
    /** 見るテイクを替える (URL を移すのは呼び出し側) */
    onCurrentTakeChange: (takeId: string) => void;
    /** 'desktop' は大きなプレビューと縦の列を横に並べ、'mobile' は縦に積む */
    layout: 'desktop' | 'mobile';
    /** 評価を付ける・外す (value が null なら外す)。複数選択中は選択の全件が来る */
    onRate: (takeIds: string[], axis: RatingAxis, value: RatingValue | null) => void;
    /** 不採用にする・戻す。元に戻すのスナックバーは呼び出し側が出す */
    onSetRejected: (takeIds: string[], isRejected: boolean) => void;
    /** 直前の評価・不採用・メモの操作を元に戻す (Ctrl/Cmd+Z) */
    onUndo: () => void;
    /** メモを保存する */
    onMemoChange: (takeId: string, memo: string) => void;
    /** いま見ている下書きのテイクの本生成で選べる解像度と見積もり */
    finalizeOptions: FinalizeOption[];
    /** 下書きを本生成する */
    onFinalize: (takeId: string, resolution: string) => void | Promise<void>;
    /** セッションのプロンプトと参照を、このテイクを送ったときの版に戻す */
    onRestorePrompt: (takeId: string) => void;
    /** 素材ツールで開く */
    onOpenInMaterials: (takeId: string) => void;
}


/**
 * 経過時間を「3分12秒」の形にする
 *
 * @param from 開始の日時
 * @param now いまの時刻 (ミリ秒)
 * @returns 表示用の文字列
 */
function formatElapsed(from: string, now: number): string {
    const seconds = Math.max(0, dayjs(now).diff(dayjs(from), 'second'));
    const minutes = Math.floor(seconds / 60);
    return minutes > 0 ? `${minutes}分${seconds % 60}秒` : `${seconds}秒`;
}

/**
 * 秒数を「3分12秒」の形にする
 *
 * @param seconds 秒数
 * @returns 表示用の文字列
 */
function formatSeconds(seconds: number): string {
    const rounded = Math.round(seconds);
    const minutes = Math.floor(rounded / 60);
    return minutes > 0 ? `${minutes}分${rounded % 60}秒` : `${rounded}秒`;
}

/**
 * 生成中のテイクの進み具合を求める
 *
 * エンジンが出している割合 (Runway) を最優先にし、なければ過去の同じ条件の所要時間を目安に経過時間から割合を出す。
 * 順番待ちと、目安を過ぎたときと、目安がないときは割合を出さず (null)、動き続けるバーにする。
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒)
 * @returns 割合 (0〜1、分からなければ null) と、バーの横に出す文言
 */
function generationProgress(take: TakeItem, now: number): { ratio: number | null; label: string } {
    // OpenAI と Google の画像は応答を待つ間が生成なので、エンジン側で生成中なら目安の計算へ進む
    if (take.status === 'submitting' && take.engineState !== 'running') {
        return { ratio: null, label: '投入しています' };
    }
    if (take.engineState === 'queued') {
        return { ratio: null, label: take.queuePosition !== null ? `${take.engineLabel} で順番待ち (${take.queuePosition} 番目)` : `${take.engineLabel} で順番待ち` };
    }
    if (take.engineProgress !== null) {
        return { ratio: take.engineProgress, label: `${take.engineLabel} の表示で ${Math.round(take.engineProgress * 100)}%` };
    }
    if (take.expectedSeconds !== null && take.submittedAt !== null) {
        const elapsed = Math.max(0, dayjs(now).diff(dayjs(take.submittedAt), 'second'));
        // 目安を過ぎても止まって見えないよう、割合は出さずに動き続けるバーにする
        if (elapsed >= take.expectedSeconds) {
            return { ratio: null, label: `目安の ${formatSeconds(take.expectedSeconds)} を過ぎています` };
        }
        const ratio = Math.min(0.95, elapsed / take.expectedSeconds);
        return { ratio, label: `目安 ${formatSeconds(take.expectedSeconds)} のうち ${Math.round(ratio * 100)}%` };
    }
    return { ratio: null, label: '生成中 (所要時間の目安はまだありません)' };
}

/**
 * キー操作を受け付けてよい場所かを判定する (文字の入力中やダイアログの中では受け付けない)
 *
 * @param target キーイベントの対象
 * @returns 受け付けてよければ true
 */
function isShortcutTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) {
        return true;
    }
    if (target.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) === true) {
        return false;
    }
    // ダイアログとメニューの中のキーは、その部品に任せる (テイクの一覧そのものは listbox なので除かない)
    return target.closest('[role="dialog"], [role="menu"]') === null;
}


/**
 * 絞り込みで使うモデルの名前 (手で追加したテイクはまとめて1つの名前にする)
 *
 * @param take 対象のテイク
 * @returns 絞り込みの項目の名前
 */
function filterModelLabel(take: TakeItem): string {
    return take.modelLabel === '' ? MANUAL_MODEL_LABEL : take.modelLabel;
}


/**
 * テイクの面: 選んだテイクの大きなプレビュー、評価と操作、番号付きのテイクの列
 *
 * 選択は Finder と同じモデル (EntryListSelection) で、複数選択中の評価と不採用は選択の全件にかかる。
 * キーボード: 映像 1/2/3、音声 Shift+1/2/3、同じキーで外す、X で不採用、←→ で前後、T でプレイヤーとタイルの切り替え、Ctrl+Z で取り消し、? でキー一覧。
 */
export function TakePanel({
    sessionId,
    kind,
    takes,
    currentTakeId,
    onCurrentTakeChange,
    layout,
    onRate,
    onSetRejected,
    onUndo,
    onMemoChange,
    finalizeOptions,
    onFinalize,
    onRestorePrompt,
    onOpenInMaterials,
}: TakePanelProps) {
    const takesSignal = useSignal(takes);
    const selectedIds = useSignal<ReadonlySet<string>>(new Set(currentTakeId !== null ? [currentTakeId] : []));
    const anchorIndex = useSignal<number | null>(null);
    const currentId = useSignal(currentTakeId);
    const previewMode = useSignal<'player' | 'tile'>('player');
    const listMode = useSignal<'thumbnail' | 'tile'>('thumbnail');
    // 画像のセッションで、選んだ組を分割で見るか、選んだ1枚を大きく見るか
    const imageView = useSignal<'group' | 'single'>('group');
    const isImage = kind === 'image';
    // 絞り込みはタブを切り替えても残すため、セッションごとにストアへ置く
    const sessionIdSignal = useSignal(sessionId);
    const filter = useComputed(() => takeFilters.value.get(sessionIdSignal.value) ?? DEFAULT_TAKE_FILTER);
    const isHelpOpen = useSignal(false);
    const isSentPromptOpen = useSignal(false);
    const menu = useSignal<{ takeId: string; position: ContextMenuPosition } | null>(null);
    const now = useSignal(Date.now());
    const listRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        takesSignal.value = takes;
    }, [takes, takesSignal]);

    useEffect(() => {
        sessionIdSignal.value = sessionId;
    }, [sessionId, sessionIdSignal]);

    // URL のテイクが外から変わったら、その1件を選んだ状態にそろえる
    useEffect(() => {
        currentId.value = currentTakeId;
        if (currentTakeId !== null && selectedIds.peek().has(currentTakeId) === false) {
            selectedIds.value = new Set([currentTakeId]);
        }
    }, [currentTakeId, currentId, selectedIds]);

    // セッションで使ったモデルと件数 (絞り込みの選択肢。多い順)
    const modelCounts = useComputed(() => {
        const counts = new Map<string, number>();
        for (const take of takesSignal.value) {
            counts.set(filterModelLabel(take), (counts.get(filterModelLabel(take)) ?? 0) + 1);
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1]);
    });
    const isFiltered = useComputed(() => filter.value.rejection !== 'all' || filter.value.models.size > 0);

    // 一覧に見せるテイク (採否とモデルの絞り込みを反映し、番号の順に並べる。画像の組の中は a〜d の順)
    // 別のセッションから同じ番号の組が移ってきても組が交互にならないよう、番号の次に組で並べる
    const visibleTakes = useComputed(() => takesSignal.value
        .filter(take => filter.value.rejection === 'all' || take.isRejected === (filter.value.rejection === 'rejected'))
        .filter(take => filter.value.models.size === 0 || filter.value.models.has(filterModelLabel(take)))
        .sort((a, b) => a.number - b.number || (a.groupId ?? '').localeCompare(b.groupId ?? '') || (a.groupIndex ?? 0) - (b.groupIndex ?? 0)));
    const visibleIds = useComputed(() => visibleTakes.value.map(take => take.takeId));

    // 絞り込みで隠れたテイクは選択から外す (見えないテイクに評価や不採用が効かないようにする)
    useSignalEffect(() => {
        const visible = new Set(visibleIds.value);
        const selected = selectedIds.peek();
        if ([...selected].some(id => visible.has(id) === false)) {
            selectedIds.value = new Set([...selected].filter(id => visible.has(id)));
        }
    });
    const currentTake = useComputed(() => takesSignal.value.find(take => take.takeId === currentId.value) ?? null);

    // 生成中のテイクがある間だけ、経過時間を1秒ごとに進める
    useSignalEffect(() => {
        const hasRunning = takesSignal.value.some(take => (take.status === 'generating' || take.status === 'submitting') && take.isSubmissionUnknown === false);
        if (hasRunning === false) {
            return;
        }
        const timer = window.setInterval(() => {
            now.value = Date.now();
        }, 1000);
        return () => window.clearInterval(timer);
    });

    /**
     * 選択の計算結果を反映し、リードのテイクを大きく見る
     *
     * @param result 選択の計算結果
     */
    const applySelection = (result: IEntryListSelectionResult) => {
        selectedIds.value = result.selectedUUIDs;
        anchorIndex.value = result.anchorIndex;
        if (result.currentUUID !== null && result.currentUUID !== currentId.value) {
            currentId.value = result.currentUUID;
            onCurrentTakeChange(result.currentUUID);
        }
        // 選んだテイクが列の外に出ていれば見える位置まで送る
        window.requestAnimationFrame(() => {
            listRef.current?.querySelector(`[data-take-id="${result.currentUUID}"]`)?.scrollIntoView({ block: 'nearest' });
        });
    };

    const snapshot = () => ({ selectedUUIDs: selectedIds.value, currentUUID: currentId.value, anchorIndex: anchorIndex.value });

    /**
     * 操作の対象のテイクを求める (選択に含まれる行なら選択の全件、そうでなければその1件)
     *
     * @param takeId 操作したテイク
     * @returns 対象のテイクの id
     */
    const targetIdsFor = (takeId: string): string[] => selectedIds.value.has(takeId) === true ? [...selectedIds.value] : [takeId];

    /**
     * 評価を付ける。対象の全件が既に同じ評価なら外す
     *
     * @param takeId 操作したテイク
     * @param axis 映像か音声か
     * @param value 段階
     */
    const rate = (takeId: string, axis: RatingAxis, value: RatingValue) => {
        const ids = targetIdsFor(takeId);
        const targets = takesSignal.value.filter(take => ids.includes(take.takeId));
        const isAllSame = targets.every(take => take.ratings[axis] === value);
        onRate(ids, axis, isAllSame === true ? null : value);
    };

    /**
     * 不採用にする。対象の全件が既に不採用なら戻す
     *
     * @param takeId 操作したテイク
     */
    const toggleRejected = (takeId: string) => {
        const ids = targetIdsFor(takeId);
        const isAllRejected = takesSignal.value.filter(take => ids.includes(take.takeId)).every(take => take.isRejected === true);
        onSetRejected(ids, isAllRejected === false);
    };

    /**
     * 前後のテイクへ移る
     *
     * @param step 1 なら次、-1 なら前
     * @param isExtending Shift を押しているなら範囲を選ぶ
     */
    const move = (step: 1 | -1, isExtending: boolean) => {
        const ids = visibleIds.value;
        if (ids.length === 0) {
            return;
        }
        const index = currentId.value === null ? -1 : ids.indexOf(currentId.value);
        const nextId = ids[Math.min(ids.length - 1, Math.max(0, index === -1 ? 0 : index + step))];
        applySelection(isExtending === true
            ? EntryListSelection.extendRange(ids, snapshot(), nextId, false)
            : EntryListSelection.selectSingle(ids, snapshot(), nextId));
    };

    // キーボードでの選別 (文字の入力中は受け付けない)
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (isShortcutTarget(event.target) === false || event.altKey === true) {
                return;
            }
            const take = currentTake.value;
            const isModified = event.ctrlKey === true || event.metaKey === true;
            // Ctrl/Cmd+A は全選択、Ctrl/Cmd+Z はテイクの操作の取り消しだけを受け持ち、それ以外の修飾付きのキーはブラウザに任せる
            // Ctrl/Cmd+Z とやり直しの Ctrl/Cmd+Shift+Z をブラウザに任せると、フォーカスの外にあるプロンプトの編集までブラウザが戻してしまう
            if (isModified === true) {
                if (event.code === 'KeyA') {
                    event.preventDefault();
                    applySelection(EntryListSelection.selectAll(visibleIds.value, snapshot()));
                } else if (event.code === 'KeyZ') {
                    event.preventDefault();
                    if (event.shiftKey === false) {
                        onUndo();
                    }
                }
                return;
            }
            const digit = /^Digit([123])$/.exec(event.code);
            // ボタンの上の Enter はそのボタンを押す操作なので、画像の表示の切り替えには使わない
            const isOnButton = event.target instanceof HTMLElement && event.target.closest('button, a') !== null;
            // 画像は評価が1つだけなので、Shift つきの数字 (音声の評価) は受け付けない
            if (digit !== null && take !== null && (isImage === false || event.shiftKey === false)) {
                event.preventDefault();
                rate(take.takeId, event.shiftKey === true ? 'audio' : 'video', Number(digit[1]) as RatingValue);
            } else if (isImage === true && event.key === 'Enter' && take !== null && isOnButton === false) {
                event.preventDefault();
                imageView.value = 'single';
            } else if (isImage === true && event.key === 'Escape') {
                imageView.value = 'group';
            } else if (event.code === 'KeyX' && take !== null) {
                event.preventDefault();
                toggleRejected(take.takeId);
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                event.preventDefault();
                move(-1, event.shiftKey);
            } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                event.preventDefault();
                move(1, event.shiftKey);
            } else if (event.code === 'KeyT' && isImage === false) {
                event.preventDefault();
                previewMode.value = previewMode.value === 'player' ? 'tile' : 'player';
            } else if (event.key === '?') {
                event.preventDefault();
                isHelpOpen.value = true;
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    });

    /**
     * テイクを押したときの選択 (Finder と同じ修飾キーの意味)
     *
     * @param event クリックのイベント
     * @param takeId 押したテイク
     */
    const handleItemClick = (event: React.MouseEvent, takeId: string) => {
        event.stopPropagation();
        // 画像の一覧から選んだら、その組を分割で見せる
        imageView.value = 'group';
        const ids = visibleIds.value;
        if (event.shiftKey === true) {
            applySelection(EntryListSelection.extendRange(ids, snapshot(), takeId, event.metaKey === true || event.ctrlKey === true));
        } else if (event.metaKey === true || event.ctrlKey === true) {
            applySelection(EntryListSelection.toggleAdditive(ids, snapshot(), takeId));
        } else {
            applySelection(EntryListSelection.selectSingle(ids, snapshot(), takeId));
        }
    };

    /**
     * テイクの操作のメニューの項目を作る
     *
     * @param take 対象のテイク
     * @returns メニューの項目
     */
    const menuItemsFor = (take: TakeItem): ContextMenuItem[] => {
        const count = targetIdsFor(take.takeId).length;
        const suffix = count > 1 ? ` (${count} 件)` : '';
        return [
            {
                key: 'reject',
                label: take.isRejected === true ? `不採用から戻す${suffix}` : `不採用にする${suffix}`,
                icon: take.isRejected === true ? 'solar:undo-left-linear' : 'solar:dislike-linear',
                onAction: () => toggleRejected(take.takeId),
            },
            {
                key: 'restore',
                label: `プロンプトを v${take.version} に戻す`,
                icon: 'solar:history-linear',
                isDisabled: take.sentPrompt === null,
                onAction: () => onRestorePrompt(take.takeId),
            },
            { key: 'materials', label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', isDisabled: take.fileUrl === null, onAction: () => onOpenInMaterials(take.takeId) },
        ];
    };

    const take = currentTake.value;
    const menuTake = menu.value === null ? null : takesSignal.value.find(item => item.takeId === menu.value?.takeId) ?? null;
    // いま見ている画像と同じ組の画像 (a〜d の順。組でない画像はその1枚だけ)
    const groupTakes = take === null
        ? []
        : take.groupId === null
            ? [take]
            : takesSignal.value.filter(item => item.groupId === take.groupId).sort((a, b) => (a.groupIndex ?? 0) - (b.groupIndex ?? 0));

    const list = isImage === true ? (
        <ImageGroupGrid
            takes={visibleTakes.value}
            isFiltered={isFiltered.value}
            selectedIds={selectedIds.value}
            currentId={currentId.value}
            layout={layout}
            now={now.value}
            listRef={listRef}
            onItemClick={handleItemClick}
            onBackgroundClick={() => applySelection(EntryListSelection.clearSelection(snapshot()))}
            onOpenMenu={(takeId, position) => {
                menu.value = { takeId, position };
            }}
        />
    ) : (
        <TakeList
            takes={visibleTakes.value}
            isFiltered={isFiltered.value}
            selectedIds={selectedIds.value}
            currentId={currentId.value}
            mode={listMode.value}
            layout={layout}
            now={now.value}
            listRef={listRef}
            onItemClick={handleItemClick}
            onBackgroundClick={() => applySelection(EntryListSelection.clearSelection(snapshot()))}
            onOpenMenu={(takeId, position) => {
                menu.value = { takeId, position };
            }}
        />
    );

    const listToolbar = (
        <div className={styles['take-panel__list-toolbar']}>
            {/* 画像はタイル画像を作らないので、並びの切り替えを出さない */}
            {isImage === false && (
                <Tooltip content={listMode.value === 'thumbnail' ? 'タイル画像の並びにします (全テイクの構成を見比べられます)' : 'サムネイルの並びに戻します'}>
                    <Button
                        size="sm"
                        variant="light"
                        isIconOnly
                        aria-label={listMode.value === 'thumbnail' ? 'タイル画像の並びにする' : 'サムネイルの並びにする'}
                        onPress={() => {
                            listMode.value = listMode.value === 'thumbnail' ? 'tile' : 'thumbnail';
                        }}
                    >
                        <Icon icon={listMode.value === 'thumbnail' ? 'solar:widget-4-linear' : 'solar:list-linear'} width="18" />
                    </Button>
                </Tooltip>
            )}
            {/* 採否とモデルで絞り込む */}
            <Dropdown placement="bottom-end">
                <Tooltip
                    isDisabled={isFiltered.value === false}
                    content={[
                        filter.value.rejection !== 'all' ? REJECTION_FILTERS.find(item => item.key === filter.value.rejection)?.label : null,
                        filter.value.models.size > 0 ? [...filter.value.models].join('・') : null,
                    ].filter(label => label !== null).join(' / ') + ' に絞り込んでいます'}
                >
                    {/* ツールチップとメニューの両方を受けられるように包む */}
                    <div className="min-w-0 shrink">
                        <DropdownTrigger>
                            <Button
                                size="sm"
                                variant={isFiltered.value === true ? 'flat' : 'light'}
                                color={isFiltered.value === true ? 'primary' : 'default'}
                                aria-label="テイクを絞り込む"
                                className="w-full min-w-0 gap-1 px-2 text-xs"
                                startContent={<Icon icon="solar:filter-linear" width="16" className="shrink-0" />}
                            >
                                {/* 細い列でも切れないよう、採否と選んだモデルの数だけを短く出す */}
                                <span className="truncate">
                                    {isFiltered.value === true
                                        ? [
                                            filter.value.rejection === 'adopted' ? '採用' : filter.value.rejection === 'rejected' ? '不採用' : null,
                                            filter.value.models.size > 0 ? `${filter.value.models.size} モデル` : null,
                                        ].filter(label => label !== null).join('・')
                                        : '絞り込み'}
                                </span>
                            </Button>
                        </DropdownTrigger>
                    </div>
                </Tooltip>
                <DropdownMenu
                    aria-label="テイクの絞り込み"
                    closeOnSelect={false}
                    onAction={(key) => {
                        const value = String(key);
                        if (value.startsWith('rejection:')) {
                            setTakeFilter(sessionId, { ...filter.value, rejection: value.slice('rejection:'.length) as RejectionFilter });
                        } else if (value === 'model-all') {
                            setTakeFilter(sessionId, { ...filter.value, models: new Set() });
                        } else if (value.startsWith('model:')) {
                            // モデルは複数選べる。選んだものをもう一度押すと外す
                            const label = value.slice('model:'.length);
                            const next = new Set(filter.value.models);
                            if (next.has(label) === true) {
                                next.delete(label);
                            } else {
                                next.add(label);
                            }
                            setTakeFilter(sessionId, { ...filter.value, models: next });
                        }
                    }}
                >
                    <DropdownSection title="採否" showDivider>
                        {REJECTION_FILTERS.map(item => (
                            <DropdownItem
                                key={`rejection:${item.key}`}
                                endContent={filter.value.rejection === item.key ? <Icon icon="solar:check-read-linear" width="16" /> : undefined}
                            >
                                {item.label}
                            </DropdownItem>
                        ))}
                    </DropdownSection>
                    <DropdownSection title="モデル">
                        {[
                            <DropdownItem key="model-all" endContent={filter.value.models.size === 0 ? <Icon icon="solar:check-read-linear" width="16" /> : undefined}>
                                すべてのモデル
                            </DropdownItem>,
                            ...modelCounts.value.map(([label, count]) => (
                                <DropdownItem
                                    key={`model:${label}`}
                                    description={`${count} 件`}
                                    endContent={filter.value.models.has(label) === true ? <Icon icon="solar:check-read-linear" width="16" /> : undefined}
                                >
                                    {label}
                                </DropdownItem>
                            )),
                        ]}
                    </DropdownSection>
                </DropdownMenu>
            </Dropdown>
        </div>
    );

    return (
        // 外側の箱は、テイクの面の幅で配置を変える (コンテナークエリ) ための入れ物
        <div className={styles['take-panel-container']}>
            <div className={[styles['take-panel'], styles[`take-panel--${layout}`], styles[`take-panel--list-${isImage === true ? 'image' : listMode.value}`]].join(' ')}>
                <div className={styles['take-panel__detail']}>
                    <TakePreview
                        take={take}
                        image={isImage === true ? {
                            groupTakes,
                            view: imageView.value,
                            onViewChange: (view) => {
                                imageView.value = view;
                            },
                            // 分割の1枚を押したら、その1枚を選んで大きく見る
                            onSelectImage: (takeId) => {
                                applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), takeId));
                                imageView.value = 'single';
                            },
                        } : null}
                        mode={previewMode.value}
                        now={now.value}
                        onModeChange={(mode) => {
                            previewMode.value = mode;
                        }}
                        onSwipe={step => move(step, false)}
                        onOpenMenu={(position) => {
                            if (take !== null) {
                                menu.value = { takeId: take.takeId, position };
                            }
                        }}
                        onOpenHelp={() => {
                            isHelpOpen.value = true;
                        }}
                    />
                    {take !== null && (
                        <TakeActions
                            key={take.takeId}
                            take={take}
                            kind={kind}
                            selectionCount={selectedIds.value.has(take.takeId) === true ? selectedIds.value.size : 1}
                            layout={layout}
                            finalizeOptions={finalizeOptions}
                            isSentPromptOpen={isSentPromptOpen.value}
                            onToggleSentPrompt={() => {
                                isSentPromptOpen.value = !isSentPromptOpen.value;
                            }}
                            onRate={(axis, value) => rate(take.takeId, axis, value)}
                            onToggleRejected={() => toggleRejected(take.takeId)}
                            onMemoChange={memo => onMemoChange(take.takeId, memo)}
                            onFinalize={resolution => onFinalize(take.takeId, resolution)}
                            onRestorePrompt={() => onRestorePrompt(take.takeId)}
                        />
                    )}
                    {/* スマホは評価の下にテイクの一覧を続ける */}
                    {layout === 'mobile' && (
                        <>
                            {listToolbar}
                            {list}
                        </>
                    )}
                </div>
                {layout === 'desktop' && (
                    <div className={styles['take-panel__column']}>
                        {listToolbar}
                        {list}
                    </div>
                )}

                <ContextMenu
                    position={menu.value?.position ?? null}
                    ariaLabel={menuTake !== null ? `${formatTakeName(menuTake)} の操作` : 'テイクの操作'}
                    items={menuTake !== null ? menuItemsFor(menuTake) : []}
                    onClose={() => {
                        menu.value = null;
                    }}
                />

                <Modal isOpen={isHelpOpen.value} onOpenChange={(isOpen) => {
                    isHelpOpen.value = isOpen;
                }}>
                    <ModalContent>
                        <ModalHeader className="flex items-center gap-2">
                            <Icon icon="solar:keyboard-linear" width="22" />
                        テイクの選別のキー
                        </ModalHeader>
                        <ModalBody className="pb-6">
                            <dl className={styles['shortcut-list']}>
                                {(isImage === true ? IMAGE_KEYBOARD_SHORTCUTS : KEYBOARD_SHORTCUTS).map(shortcut => (
                                    <div key={shortcut.description} className={styles['shortcut-list__row']}>
                                        <dt className="flex shrink-0 gap-1">{shortcut.keys.map(key => <Kbd key={key}>{key}</Kbd>)}</dt>
                                        <dd>{shortcut.description}</dd>
                                    </div>
                                ))}
                            </dl>
                        </ModalBody>
                    </ModalContent>
                </Modal>
            </div>
        </div>
    );
}


// ***** 大きなプレビュー *****

/** 画像のセッションの大きな表示 (選んだ組の分割と、選んだ1枚) */
interface ImagePreview {
    /** いま見ている画像と同じ組の画像 (a〜d の順) */
    groupTakes: TakeItem[];
    view: 'group' | 'single';
    onViewChange: (view: 'group' | 'single') => void;
    /** 分割の1枚を選んで大きく見る */
    onSelectImage: (takeId: string) => void;
}

interface TakePreviewProps {
    take: TakeItem | null;
    /** 画像のセッションの表示 (動画は null) */
    image: ImagePreview | null;
    mode: 'player' | 'tile';
    now: number;
    onModeChange: (mode: 'player' | 'tile') => void;
    onSwipe: (step: 1 | -1) => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
    onOpenHelp: () => void;
}


/**
 * 選んだテイクの大きなプレビュー (動画プレイヤーかタイル画像)。まだ動画がないテイクは状態を出す
 *
 * 画像のセッションでは、選んだ組を枚数に合わせて分割して見せ、分割の1枚を押すとその1枚を大きく見せる。
 */
function TakePreview({ take, image, mode, now, onModeChange, onSwipe, onOpenMenu, onOpenHelp }: TakePreviewProps) {
    const touchStartRef = useRef<{ x: number; y: number } | null>(null);

    return (
        <div className={styles['take-preview']}>
            <div className={styles['take-preview__header']}>
                {image !== null ? (
                    // 面が狭いときは文言を隠してアイコンだけにし、テイク名の場所を残す
                    <ButtonGroup size="sm" variant="flat" className="shrink-0">
                        <Button
                            aria-pressed={image.view === 'group'}
                            aria-label="組で見る"
                            color={image.view === 'group' ? 'primary' : 'default'}
                            className="min-w-0"
                            startContent={<Icon icon="solar:widget-linear" width="16" />}
                            onPress={() => image.onViewChange('group')}
                        >
                            <span className={styles['take-preview__mode-label']}>組</span>
                        </Button>
                        <Button
                            aria-pressed={image.view === 'single'}
                            aria-label="1枚で見る"
                            color={image.view === 'single' ? 'primary' : 'default'}
                            className="min-w-0"
                            startContent={<Icon icon="solar:gallery-linear" width="16" />}
                            onPress={() => image.onViewChange('single')}
                        >
                            <span className={styles['take-preview__mode-label']}>1枚</span>
                        </Button>
                    </ButtonGroup>
                ) : (
                    <ButtonGroup size="sm" variant="flat">
                        <Button
                            aria-pressed={mode === 'player'}
                            color={mode === 'player' ? 'primary' : 'default'}
                            startContent={<Icon icon="solar:play-linear" width="16" />}
                            onPress={() => onModeChange('player')}
                        >
                        プレイヤー
                        </Button>
                        <Button
                            aria-pressed={mode === 'tile'}
                            color={mode === 'tile' ? 'primary' : 'default'}
                            startContent={<Icon icon="solar:widget-4-linear" width="16" />}
                            onPress={() => onModeChange('tile')}
                        >
                        タイル
                        </Button>
                    </ButtonGroup>
                )}
                {take !== null && (
                    <div className={styles['take-preview__title']}>
                        <span className="shrink-0 font-bold">{formatTakeName(take)}</span>
                        <span className="text-app-light">{take.modelLabel}</span>
                        <span className={styles['take-preview__meta']}>
                            {/* 手で置いた動画は生成の設定を持たないので、そのことだけを出す */}
                            {take.isManual === true
                                ? take.engineLabel
                                : image !== null
                                    // 画像は尺の代わりに品質を出す (品質を選べないモデルは出さない)
                                    ? `${take.engineLabel} · ${take.resolution} · ${take.ratio}${take.quality !== null ? ` · 品質 ${IMAGE_QUALITY_LABELS[take.quality] ?? take.quality}` : ''} · v${take.version}`
                                    : `${take.engineLabel} · ${take.resolution} · ${take.ratio} · ${take.duration}s · v${take.version}`}
                            {take.isDraft === true && ' · Draft'}
                            {take.draftOfNumber !== null && ` · Take${String(take.draftOfNumber).padStart(2, '0')} の本生成`}
                        </span>
                    </div>
                )}
                <div className="ml-auto flex shrink-0 items-center">
                    <Tooltip content="キーの一覧 (?)">
                        <Button size="sm" variant="light" isIconOnly aria-label="キーの一覧を出す" onPress={onOpenHelp}>
                            <Icon icon="solar:keyboard-linear" width="18" />
                        </Button>
                    </Tooltip>
                    {take !== null && (
                        <Button
                            size="sm"
                            variant="light"
                            isIconOnly
                            aria-label="このテイクの操作"
                            onPress={(event) => {
                                const rect = (event.target as HTMLElement).getBoundingClientRect();
                                onOpenMenu({ x: rect.left, y: rect.bottom });
                            }}
                        >
                            <Icon icon="solar:menu-dots-bold" width="18" rotate={1} />
                        </Button>
                    )}
                </div>
            </div>
            <div
                className={styles['take-preview__stage']}
                onTouchStart={(event) => {
                    touchStartRef.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
                }}
                onTouchEnd={(event) => {
                    const start = touchStartRef.current;
                    touchStartRef.current = null;
                    if (start === null) {
                        return;
                    }
                    const dx = event.changedTouches[0].clientX - start.x;
                    const dy = event.changedTouches[0].clientY - start.y;
                    // 横に大きく動いたときだけ前後のテイクへ移る (縦のスクロールと区別する)
                    if (Math.abs(dx) > SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
                        onSwipe(dx < 0 ? 1 : -1);
                    }
                }}
            >
                {image !== null
                    ? <ImageStage take={take} image={image} now={now} />
                    : <PreviewStage take={take} mode={mode} now={now} />}
            </div>
        </div>
    );
}

/**
 * プレビューの中身 (状態ごとの表示)
 */
function PreviewStage({ take, mode, now }: { take: TakeItem | null; mode: 'player' | 'tile'; now: number }) {
    if (take === null) {
        return <StageMessage icon="solar:clapperboard-play-linear" title="テイクを選ぶと、ここに大きく表示します" />;
    }
    // 動画がまだないテイクは、状態と次に起きることを出す
    if (take.status === 'reserved') {
        return <StageMessage icon="solar:checklist-minimalistic-linear" title="承認待ち" description="承認待ちの一覧で投入すると生成が始まります。" />;
    }
    if (take.status === 'queued') {
        return <StageMessage icon="solar:hourglass-linear" title="待ち行列で順番を待っています" description="生成の枠が空くと自動で投入します。" />;
    }
    // 投入できたか分からずに止まったテイクは、回る印を出さずに、エンジン側の履歴を確かめるよう案内する
    if (take.isSubmissionUnknown === true) {
        return (
            <StageMessage
                icon="solar:question-circle-linear"
                tone="warning"
                title="投入できたか分かりません"
                description={`${take.error?.message ?? '投入の応答を受け取れず、エンジンが受け付けたかを確認できません。エンジン側の履歴を確認してください。'}同じ内容を生成し直すと、二重に課金されることがあります。`}
            />
        );
    }
    if (take.status === 'submitting' || take.status === 'generating') {
        return (
            <StageMessage
                icon="svg-spinners:ring-resize"
                title={take.status === 'submitting' ? '投入しています' : '生成中'}
                description={take.submittedAt !== null ? `${formatElapsed(take.submittedAt, now)}経過` : undefined}
            >
                <GenerationProgress take={take} now={now} />
            </StageMessage>
        );
    }
    if (take.status === 'failed') {
        return (
            <StageMessage
                icon="solar:danger-triangle-linear"
                tone="danger"
                title="生成に失敗しました"
                description={take.error !== null ? `${take.error.step}: ${take.error.message}` : '失敗の理由は記録されていません。'}
            />
        );
    }
    if (mode === 'tile') {
        return take.tileUrl !== null
            ? <img key={take.tileUrl} src={take.tileUrl} alt={`${formatTakeName(take)} のタイル画像`} className={styles['take-preview__tile']} />
            : <StageMessage icon="svg-spinners:ring-resize" title="タイル画像を作っています" description="T でプレイヤーに切り替えると再生できます。" />;
    }
    return take.fileUrl !== null
        ? <video key={take.fileUrl} src={take.fileUrl} poster={take.thumbnailUrl ?? undefined} controls loop playsInline className={styles['take-preview__video']} />
        : <StageMessage icon="solar:danger-triangle-linear" title="動画のファイルが見つかりません" />;
}

/**
 * プレビューの領域に出す状態の表示
 */
function StageMessage({ icon, title, description, tone, children }: { icon: string; title: string; description?: string; tone?: 'danger' | 'warning'; children?: ReactNode }) {
    return (
        <div className={[styles['stage-message'], tone !== undefined ? styles[`stage-message--${tone}`] : ''].join(' ')}>
            <Icon icon={icon} width="40" />
            <p className="font-bold">{title}</p>
            {description !== undefined && <p className={styles['stage-message__description']}>{description}</p>}
            {children}
        </div>
    );
}

/**
 * 生成中のテイクの進み具合のバー (割合が分からないときは動き続けるバー)
 *
 * @param props.take テイク
 * @param props.now いまの時刻 (ミリ秒)
 * @param props.isCompact 一覧の縮小画像の下端に重ねる細いバーにするか (文言は読み上げだけに渡す)
 */
function GenerationProgress({ take, now, isCompact = false }: { take: TakeItem; now: number; isCompact?: boolean }) {
    const progress = generationProgress(take, now);
    return (
        <Progress
            size="sm"
            color="primary"
            aria-label={progress.label}
            value={progress.ratio !== null ? progress.ratio * 100 : undefined}
            isIndeterminate={progress.ratio === null}
            label={isCompact === true ? undefined : progress.label}
            classNames={isCompact === true
                ? { base: styles['take-progress--compact'], track: 'rounded-none bg-black/40', indicator: 'rounded-none' }
                : { base: `${styles['take-progress']} w-80 max-w-[80%]`, label: 'text-xs text-app-light', track: 'bg-white/10' }}
        />
    );
}

/**
 * まだ動画や画像がないテイクの、縮小画像の上に重ねる状態の印を求める
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒。生成中の経過時間に使う)
 * @returns 印のアイコンと文言 (届いたテイクは null)
 */
function takeStatusBadge(take: TakeItem, now: number): { icon: string; label: string } | null {
    switch (take.status) {
        case 'reserved': return { icon: 'solar:checklist-minimalistic-linear', label: '承認待ち' };
        case 'queued': return { icon: 'solar:hourglass-linear', label: '待ち行列' };
        case 'submitting': return take.isSubmissionUnknown === true
            ? { icon: 'solar:question-circle-linear', label: '投入不明' }
            : { icon: 'svg-spinners:ring-resize', label: '投入中' };
        case 'generating': return { icon: 'svg-spinners:ring-resize', label: take.submittedAt !== null ? formatElapsed(take.submittedAt, now) : '生成中' };
        case 'failed': return { icon: 'solar:danger-triangle-linear', label: '失敗' };
        default: return null;
    }
}


// ***** 画像の組 *****

/**
 * 画像の縦横比を、幅を高さで割った値にする (CSS の aspect-ratio にも使う)
 *
 * @param ratio 生成の設定の縦横比 (16:9 など。Auto は入力に合わせるので正方形で代用する)
 * @returns 幅 / 高さ
 */
function toAspectRatio(ratio: string): number {
    const match = /^(\d+):(\d+)$/.exec(ratio);
    return match !== null ? Number(match[1]) / Number(match[2]) : 1;
}

/**
 * 番号の順に並んだ画像を、同時に作った組ごとにまとめる
 *
 * @param takes 番号と組の中の順で並べたテイク
 * @returns 組の並び (組でない画像は1枚の組にする)
 */
function groupImageTakes(takes: readonly TakeItem[]): TakeItem[][] {
    const groups: TakeItem[][] = [];
    const byGroupId = new Map<string, TakeItem[]>();
    for (const take of takes) {
        // 並びの上で離れていても、同じ組の画像は最初に現れた組へ加える
        const group = take.groupId !== null ? byGroupId.get(take.groupId) : undefined;
        if (group !== undefined) {
            group.push(take);
            continue;
        }
        const created = [take];
        groups.push(created);
        if (take.groupId !== null) {
            byGroupId.set(take.groupId, created);
        }
    }
    return groups;
}

/**
 * 画像のセッションの大きな表示
 *
 * 選んだ組を枚数に合わせて分割する (2枚は左右、4枚は上下左右)。1枚の表示では選んだ画像だけを大きく見せ、押すと組の表示に戻る。
 */
function ImageStage({ take, image, now }: { take: TakeItem | null; image: ImagePreview; now: number }) {
    if (take === null) {
        return <StageMessage icon="solar:gallery-linear" title="画像を選ぶと、ここに大きく表示します" />;
    }
    // 組のどの画像もまだ届いていないときは、組の先頭が持つ状態 (承認待ち・生成中・失敗) を出す
    if (image.groupTakes.every(item => item.status !== 'completed')) {
        const lead = image.groupTakes.find(item => (item.groupIndex ?? 1) === 1) ?? take;
        return <PreviewStage take={lead} mode="player" now={now} />;
    }
    if (image.view === 'single' || image.groupTakes.length <= 1) {
        const canReturn = image.groupTakes.length > 1;
        return (
            <button
                type="button"
                className={styles['image-stage__single']}
                aria-label={canReturn === true ? `${formatTakeName(take)}。押すと組の表示に戻ります` : formatTakeName(take)}
                onClick={() => {
                    if (canReturn === true) {
                        image.onViewChange('group');
                    }
                }}
            >
                <ImageStageContent take={take} now={now} />
            </button>
        );
    }
    const size = Math.max(image.groupTakes.length, take.groupSize ?? 1) > 2 ? 4 : 2;
    return (
        <div className={[styles['image-stage'], styles[`image-stage--${size}`]].join(' ')}>
            {image.groupTakes.map(item => (
                <button
                    key={item.takeId}
                    type="button"
                    className={[
                        styles['image-stage__cell'],
                        item.takeId === take.takeId ? styles['image-stage__cell--current'] : '',
                        item.isRejected === true ? styles['image-stage__cell--rejected'] : '',
                    ].join(' ')}
                    aria-label={`${formatTakeName(item)} を大きく見る`}
                    aria-pressed={item.takeId === take.takeId}
                    onClick={() => image.onSelectImage(item.takeId)}
                >
                    <ImageStageContent take={item} now={now} />
                </button>
            ))}
        </div>
    );
}

/**
 * 大きな表示の1枚 (届いていない画像は状態を出す)
 */
function ImageStageContent({ take, now }: { take: TakeItem; now: number }) {
    if (take.status === 'completed' && take.fileUrl !== null) {
        return <img key={take.fileUrl} src={take.fileUrl} alt={formatTakeName(take)} draggable={false} className={styles['image-stage__image']} />;
    }
    const badge = takeStatusBadge(take, now) ?? { icon: 'solar:danger-triangle-linear', label: '画像のファイルが見つかりません' };
    return (
        <span className={styles['image-stage__status']}>
            <Icon icon={badge.icon} width="28" />
            {badge.label}
        </span>
    );
}

interface ImageGroupGridProps {
    takes: TakeItem[];
    /** 絞り込みで隠れているテイクがあるか (空のときの文言を変える) */
    isFiltered: boolean;
    selectedIds: ReadonlySet<string>;
    currentId: string | null;
    layout: 'desktop' | 'mobile';
    now: number;
    listRef: React.RefObject<HTMLDivElement | null>;
    onItemClick: (event: React.MouseEvent, takeId: string) => void;
    onBackgroundClick: () => void;
    onOpenMenu: (takeId: string, position: ContextMenuPosition) => void;
}

/**
 * 画像の組の一覧 (組ごとの縮小画像の格子)。選択は組の中の1枚ずつで、動画のテイクの一覧と同じ操作で選ぶ
 */
function ImageGroupGrid({ takes, isFiltered, selectedIds, currentId, layout, now, listRef, onItemClick, onBackgroundClick, onOpenMenu }: ImageGroupGridProps) {
    const groups = groupImageTakes(takes);
    return (
        <div
            ref={listRef}
            className={`${styles['image-grid']} ${styles[`image-grid--${layout}`]} scrollbar-thin`}
            role="listbox"
            aria-multiselectable="true"
            aria-label="画像"
            onClick={onBackgroundClick}
        >
            {groups.length === 0 && <p className={styles['take-list__empty']}>{isFiltered === true ? '絞り込みに合う画像はありません。上の絞り込みで条件を変えられます。' : 'まだ画像はありません。生成するとここに組ごとに並びます。'}</p>}
            {groups.map((group) => {
                const lead = group[0];
                // 不採用を隠している間も組の形を保つため、隠した画像の場所は空けておく
                const size = Math.max(lead.groupSize ?? 1, group.length);
                const slots = Array.from({ length: size }, (_, index) => ({ index: index + 1, take: group.find(item => (item.groupIndex ?? 1) === index + 1) ?? null }));
                // 縦長の画像の組が一覧の縦を占めないよう、組の高さが上限に収まる幅までに抑える
                const columns = size > 1 ? 2 : 1;
                const rows = size > 2 ? 2 : 1;
                const maxWidthPx = IMAGE_GROUP_MAX_HEIGHT_PX * columns * toAspectRatio(lead.ratio) / rows;
                return (
                    <div key={lead.groupId ?? lead.takeId} className={styles['image-group']}>
                        <span className={styles['take-item__number']}>{String(lead.number).padStart(2, '0')}</span>
                        <div className={[styles['image-group__cells'], styles[`image-group__cells--${size > 2 ? 4 : size}`]].join(' ')} style={{ maxWidth: maxWidthPx }}>
                            {slots.map(({ index, take }) => take !== null ? (
                                <ImageGroupCell
                                    key={take.takeId}
                                    take={take}
                                    now={now}
                                    isSelected={selectedIds.has(take.takeId)}
                                    isCurrent={take.takeId === currentId}
                                    onClick={event => onItemClick(event, take.takeId)}
                                    onOpenMenu={position => onOpenMenu(take.takeId, position)}
                                />
                            ) : (
                                <div key={`slot-${index}`} className={styles['image-group__empty']} style={{ aspectRatio: toAspectRatio(lead.ratio) }} />
                            ))}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

interface ImageGroupCellProps {
    take: TakeItem;
    now: number;
    isSelected: boolean;
    isCurrent: boolean;
    onClick: (event: React.MouseEvent) => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
}

/**
 * 画像の組の一覧の1枚
 */
function ImageGroupCell({ take, now, isSelected, isCurrent, onClick, onOpenMenu }: ImageGroupCellProps) {
    const longPressHandlers = useLongPress(onOpenMenu);
    const statusBadge = takeStatusBadge(take, now);
    return (
        <div
            data-take-id={take.takeId}
            role="option"
            aria-selected={isSelected}
            aria-label={formatTakeName(take)}
            tabIndex={-1}
            className={[
                styles['image-cell'],
                isCurrent === true ? styles['image-cell--current'] : '',
                isSelected === true ? styles['image-cell--selected'] : '',
                take.isRejected === true ? styles['image-cell--rejected'] : '',
                take.status === 'failed' ? styles['image-cell--failed'] : '',
            ].join(' ')}
            style={{ aspectRatio: toAspectRatio(take.ratio) }}
            onClick={onClick}
            onKeyDown={() => undefined}
            onContextMenu={(event) => {
                event.preventDefault();
                onOpenMenu({ x: event.clientX, y: event.clientY });
            }}
            {...longPressHandlers}
        >
            {take.status === 'completed' && take.thumbnailUrl !== null && <img src={take.thumbnailUrl} alt="" draggable={false} loading="lazy" className={styles['image-cell__image']} />}
            {/* 小さい縮小画像には文言が入らないので、状態はアイコンだけを出して文言は読み上げに渡す */}
            {statusBadge !== null && (
                <span className={styles['image-cell__status']}>
                    <Icon icon={statusBadge.icon} width="16" />
                    <span className="sr-only">{statusBadge.label}</span>
                </span>
            )}
            {(take.status === 'generating' || (take.status === 'submitting' && take.isSubmissionUnknown === false)) && <GenerationProgress take={take} now={now} isCompact />}
            {/* 付けた評価とメモの印を、画像の隅に小さく出す */}
            {(take.ratings.video !== null || take.memo !== '') && (
                <span className={styles['take-item__badges']}>
                    {take.ratings.video !== null && <span className={styles['take-item__badge']}><Icon icon="solar:star-bold" width="10" />{take.ratings.video}</span>}
                    {take.memo !== '' && <span className={styles['take-item__badge']}><Icon icon="solar:notes-linear" width="11" /></span>}
                </span>
            )}
        </div>
    );
}


// ***** 評価と操作 *****

interface TakeActionsProps {
    take: TakeItem;
    /** 画像は評価が1つだけなので、映像と音声に分けない */
    kind: SessionKind;
    /** 操作がかかる件数 (選択に含まれていれば選択の件数) */
    selectionCount: number;
    layout: 'desktop' | 'mobile';
    finalizeOptions: FinalizeOption[];
    isSentPromptOpen: boolean;
    onToggleSentPrompt: () => void;
    onRate: (axis: RatingAxis, value: RatingValue) => void;
    onToggleRejected: () => void;
    onMemoChange: (memo: string) => void;
    onFinalize: (resolution: string) => void | Promise<void>;
    onRestorePrompt: () => void;
}


/**
 * 選んだテイクの評価・不採用・本生成・メモ・版
 */
function TakeActions({
    take,
    kind,
    selectionCount,
    layout,
    finalizeOptions,
    isSentPromptOpen,
    onToggleSentPrompt,
    onRate,
    onToggleRejected,
    onMemoChange,
    onFinalize,
    onRestorePrompt,
}: TakeActionsProps) {
    const memo = useSignal(take.memo);
    const finalizeResolution = useSignal(finalizeOptions[0]?.resolution ?? '');
    const timerRef = useRef<number | null>(null);
    const onMemoChangeRef = useRef(onMemoChange);

    useEffect(() => {
        onMemoChangeRef.current = onMemoChange;
    }, [onMemoChange]);

    // 外でメモが変わったら (読み直し) 入力中でなければ追随する
    useEffect(() => {
        if (timerRef.current === null) {
            memo.value = take.memo;
        }
    }, [take.memo, memo]);

    // 選べる解像度が変わったら、選べるものへ戻す
    useEffect(() => {
        if (finalizeOptions.some(option => option.resolution === finalizeResolution.peek()) === false) {
            finalizeResolution.value = finalizeOptions[0]?.resolution ?? '';
        }
    }, [finalizeOptions, finalizeResolution]);

    // テイクを替えたとき・閉じたときに、待っているメモを保存する
    useEffect(() => () => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            onMemoChangeRef.current(memo.peek());
        }
    }, [memo]);

    // 選んだ解像度がまだ反映されていない描画でも、先頭の選択肢を使う (金額と課金の判定を空にしない)
    const finalizeOption = finalizeOptions.find(option => option.resolution === finalizeResolution.value) ?? finalizeOptions[0] ?? null;
    const isCompleted = take.status === 'completed';
    const countSuffix = selectionCount > 1 ? ` (${selectionCount} 件)` : '';
    const buttonSize = layout === 'mobile' ? 'md' : 'sm';

    return (
        <div className={styles['take-actions']}>
            <div className={styles['take-actions__row']}>
                {(kind === 'image' ? ['video'] as const : ['video', 'audio'] as const).map((axis) => {
                    const axisLabel = kind === 'image' ? '評価' : axis === 'video' ? '映像' : '音声';
                    return (
                        <div key={axis} className={styles['rating']} role="group" aria-label={kind === 'image' ? '評価' : `${axisLabel}の評価`}>
                            <span className={styles['rating__label']}>{axisLabel}</span>
                            {([1, 2, 3] as const).map(value => (
                                <Tooltip key={value} content={`${axisLabel}: ${RATING_LABELS[value]}${countSuffix} (${axis === 'audio' ? 'Shift+' : ''}${value})`}>
                                    <button
                                        type="button"
                                        className={[styles['rating__star'], (take.ratings[axis] ?? 0) >= value ? styles['rating__star--on'] : ''].join(' ')}
                                        aria-label={`${RATING_LABELS[value]}${countSuffix}`}
                                        aria-pressed={take.ratings[axis] === value}
                                        disabled={isCompleted === false}
                                        onClick={() => onRate(axis, value)}
                                    >
                                        <Icon icon={(take.ratings[axis] ?? 0) >= value ? 'solar:star-bold' : 'solar:star-linear'} width={layout === 'mobile' ? 26 : 20} />
                                    </button>
                                </Tooltip>
                            ))}
                        </div>
                    );
                })}
                <Button
                    size={buttonSize}
                    variant="flat"
                    color={take.isRejected === true ? 'default' : 'danger'}
                    startContent={<Icon icon={take.isRejected === true ? 'solar:undo-left-linear' : 'solar:dislike-linear'} width="18" />}
                    onPress={onToggleRejected}
                >
                    {take.isRejected === true ? `不採用から戻す${countSuffix}` : `不採用${countSuffix}`}
                </Button>
                {/* 下書きのテイクだけ、解像度を選んで本生成できる */}
                {take.isDraft === true && isCompleted === true && finalizeOptions.length > 0 && (
                    <div className="flex items-center">
                        <Dropdown placement="top">
                            <DropdownTrigger>
                                <Button size={buttonSize} variant="flat" className="rounded-r-none" aria-label={`本生成の解像度: ${finalizeResolution.value}`} endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" />}>
                                    {finalizeResolution.value}
                                </Button>
                            </DropdownTrigger>
                            <DropdownMenu
                                aria-label="本生成の解像度"
                                selectionMode="single"
                                disallowEmptySelection
                                selectedKeys={new Set([finalizeResolution.value])}
                                items={finalizeOptions}
                                onAction={(key) => {
                                    finalizeResolution.value = String(key);
                                }}
                            >
                                {option => (
                                    <DropdownItem key={option.resolution} description={option.isBillable === true ? `約 ¥${formatJpy(option.estimateJpy)}` : '追加の料金なし'}>
                                        {option.resolution}
                                    </DropdownItem>
                                )}
                            </DropdownMenu>
                        </Dropdown>
                        <TwoStepButton
                            size={buttonSize}
                            className="rounded-l-none"
                            // 判定できないときは課金ありとして2段階にする
                            isTwoStep={finalizeOption?.isBillable ?? true}
                            label="このテイクを本生成"
                            armedLabel={`約 ¥${formatJpy(finalizeOption?.estimateJpy ?? 0)} で本生成`}
                            icon="solar:rocket-2-linear"
                            onConfirm={() => onFinalize(finalizeOption?.resolution ?? finalizeResolution.value)}
                        />
                    </div>
                )}
            </div>
            <div className={styles['take-actions__row']}>
                <Input
                    size="sm"
                    aria-label="メモ"
                    placeholder="メモ (自動で保存します)"
                    className={styles['take-actions__memo']}
                    startContent={<Icon icon="solar:notes-linear" width="16" className="text-app-placeholder" />}
                    value={memo.value}
                    onValueChange={(value) => {
                        memo.value = value;
                        if (timerRef.current !== null) {
                            window.clearTimeout(timerRef.current);
                        }
                        timerRef.current = window.setTimeout(() => {
                            timerRef.current = null;
                            onMemoChangeRef.current(value);
                        }, MEMO_SAVE_DEBOUNCE_MS);
                    }}
                />
                <Button
                    size="sm"
                    variant="light"
                    className="shrink-0 text-app-light"
                    isDisabled={take.sentPrompt === null}
                    aria-expanded={isSentPromptOpen}
                    startContent={<Icon icon="solar:document-text-linear" width="16" />}
                    endContent={take.sentPrompt !== null ? <Icon icon={isSentPromptOpen === true ? 'solar:alt-arrow-down-linear' : 'solar:alt-arrow-right-linear'} width="14" /> : undefined}
                    onPress={onToggleSentPrompt}
                >
                    {/* 手で置いた動画のように送った記録のないテイクは、版を出さずにそう書く */}
                    {take.sentPrompt !== null ? `v${take.version} で送ったプロンプト` : '送ったプロンプトの記録なし'}
                </Button>
            </div>
            {isSentPromptOpen === true && take.sentPrompt !== null && (
                <div className={styles['sent-prompt']}>
                    <p className={`${styles['sent-prompt__text']} scrollbar-thin`}>{take.sentPrompt}</p>
                    <Button size="sm" variant="flat" className="mt-1.5" startContent={<Icon icon="solar:history-linear" width="16" />} onPress={onRestorePrompt}>
                        プロンプトと参照を v{take.version} に戻す
                    </Button>
                </div>
            )}
        </div>
    );
}


// ***** テイクの列 *****

interface TakeListProps {
    takes: TakeItem[];
    /** 絞り込みで隠れているテイクがあるか (空のときの文言を変える) */
    isFiltered: boolean;
    selectedIds: ReadonlySet<string>;
    currentId: string | null;
    mode: 'thumbnail' | 'tile';
    layout: 'desktop' | 'mobile';
    now: number;
    listRef: React.RefObject<HTMLDivElement | null>;
    onItemClick: (event: React.MouseEvent, takeId: string) => void;
    onBackgroundClick: () => void;
    onOpenMenu: (takeId: string, position: ContextMenuPosition) => void;
}


/**
 * 番号付きのテイクの縦の列 (サムネイルかタイル画像の並び)
 */
function TakeList({ takes, isFiltered, selectedIds, currentId, mode, layout, now, listRef, onItemClick, onBackgroundClick, onOpenMenu }: TakeListProps) {
    return (
        <div
            ref={listRef}
            className={`${styles['take-list']} ${styles[`take-list--${mode}`]} ${styles[`take-list--${layout}`]} scrollbar-thin`}
            role="listbox"
            aria-multiselectable="true"
            aria-label="テイク"
            onClick={onBackgroundClick}
        >
            {takes.length === 0 && <p className={styles['take-list__empty']}>{isFiltered === true ? '絞り込みに合うテイクはありません。上の絞り込みで条件を変えられます。' : 'まだテイクはありません。生成するとここに並びます。'}</p>}
            {takes.map(take => (
                <TakeListItem
                    key={take.takeId}
                    take={take}
                    mode={mode}
                    now={now}
                    isSelected={selectedIds.has(take.takeId)}
                    isCurrent={take.takeId === currentId}
                    onClick={event => onItemClick(event, take.takeId)}
                    onOpenMenu={position => onOpenMenu(take.takeId, position)}
                />
            ))}
        </div>
    );
}

interface TakeListItemProps {
    take: TakeItem;
    mode: 'thumbnail' | 'tile';
    now: number;
    isSelected: boolean;
    isCurrent: boolean;
    onClick: (event: React.MouseEvent) => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
}

/**
 * テイクの列の1件
 */
function TakeListItem({ take, mode, now, isSelected, isCurrent, onClick, onOpenMenu }: TakeListItemProps) {
    const longPressHandlers = useLongPress(onOpenMenu);
    const imageUrl = mode === 'tile' ? take.tileUrl ?? take.thumbnailUrl : take.thumbnailUrl;
    // 動画がまだないテイクは、状態の印を画像の上に重ねる
    const statusBadge = takeStatusBadge(take, now);

    return (
        <div
            data-take-id={take.takeId}
            role="option"
            aria-selected={isSelected}
            tabIndex={-1}
            className={[
                styles['take-item'],
                isCurrent === true ? styles['take-item--current'] : '',
                isSelected === true ? styles['take-item--selected'] : '',
                take.isRejected === true ? styles['take-item--rejected'] : '',
                take.status === 'failed' ? styles['take-item--failed'] : '',
                take.isSubmissionUnknown === true ? styles['take-item--unknown'] : '',
            ].join(' ')}
            onClick={onClick}
            onKeyDown={() => undefined}
            onContextMenu={(event) => {
                event.preventDefault();
                onOpenMenu({ x: event.clientX, y: event.clientY });
            }}
            {...longPressHandlers}
        >
            <span className={styles['take-item__number']}>{String(take.number).padStart(2, '0')}</span>
            <div className={styles['take-item__media']}>
                {imageUrl !== null ? <img src={imageUrl} alt="" draggable={false} loading="lazy" className={styles['take-item__image']} /> : <div className={styles['take-item__blank']} />}
                {statusBadge !== null && (
                    <span className={styles['take-item__status']}>
                        <Icon icon={statusBadge.icon} width="16" />
                        {statusBadge.label}
                    </span>
                )}
                {/* 生成中は縮小画像の下端に進み具合の細いバーを重ねる */}
                {(take.status === 'generating' || (take.status === 'submitting' && take.isSubmissionUnknown === false)) && <GenerationProgress take={take} now={now} isCompact />}
                {/* 付けた評価と下書きの印を、画像の隅に小さく出す */}
                <span className={styles['take-item__badges']}>
                    {take.isDraft === true && <span className={styles['take-item__badge']}>Draft</span>}
                    {take.ratings.video !== null && <span className={styles['take-item__badge']}><Icon icon="solar:videocamera-record-linear" width="11" />{take.ratings.video}</span>}
                    {take.ratings.audio !== null && <span className={styles['take-item__badge']}><Icon icon="solar:volume-loud-linear" width="11" />{take.ratings.audio}</span>}
                    {take.memo !== '' && <span className={styles['take-item__badge']}><Icon icon="solar:notes-linear" width="11" /></span>}
                </span>
            </div>
        </div>
    );
}
