import { Button, ButtonGroup, Dropdown, DropdownItem, DropdownMenu, DropdownSection, DropdownTrigger, Kbd, ModalBody, ModalContent, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useComputed, useSignal, useSignalEffect } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { ContextMenu } from '~/components/ContextMenu';
import { CutQuickLookModal } from '~/components/CutQuickLookModal';
import { formatTakeName } from '~/components/GenerateViewModels';
import { GenerationProgress, MemoTakeCard, isRunning, takeStatusBadge } from '~/components/TakeCard';
import { CutListRow, findCutAt } from '~/components/TakeCuts';
import { TakeInfoModal } from '~/components/TakeInfoModal';
import { TakeTimeStamp } from '~/components/TakeMeta';
import { VideoPlayer } from '~/components/VideoPlayer';
import { showSnackbar } from '~/contexts/snackbar';
import { useLongPress } from '~/hooks/useLongPress';
import { isAllCutMemosExpanded, selectCut, selectedCutIds } from '~/stores/cutSelection';
import { DEFAULT_TAKE_FILTER, setTakeFilter, takeFilters } from '~/stores/takeFilter';
import EntryListSelection from '~/utils/EntryListSelection';

import styles from './TakePanel.module.scss';

import type { ReactNode } from 'react';
import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { ApprovalItem, CutRatingValue, FinalizeOption, MonthlyBudget, RatingAxis, RatingValue, SessionKind, TakeCutItem, TakeItem } from '~/components/GenerateViewModels';
import type { CardMode, SeekTarget } from '~/components/TakeCard';
import type { FeedView, RatingFilter, TakeDisplayMode, TakeFilter, UnratedScope } from '~/stores/takeFilter';
import type { IEntryListSelectionResult } from '~/utils/EntryListSelection';


/**
 * 評価と採否の絞り込みの選択肢 (評価の高い順に、AI との照らし合わせ・未評価・不採用を後に)
 *
 * group はメニューの区分で、basic は人間の評価と採否、condition は全体評価と AI との照らし合わせ。isVideoOnly はカットを持つ動画のセッションだけに出す。
 */
const RATING_FILTERS: { key: RatingFilter; label: string; imageLabel?: string; description: string; imageDescription?: string; group: 'basic' | 'condition'; isVideoOnly?: boolean }[] = [
    { key: 'all', label: 'すべて', description: '不採用を含むすべてのテイク', group: 'basic' },
    { key: 'bestCut', label: '本命カット', imageLabel: '本命', description: '本命 (★4) のカットがあるか、音声が「本命」のテイク', imageDescription: '「本命」の画像', group: 'basic' },
    { key: 'usableCut', label: '使えるカット', imageLabel: '使える', description: '★3 以上のカットがあるテイク', imageDescription: '★3 以上の画像', group: 'basic' },
    { key: 'overall4', label: '総合★4以上', description: '映像の全体評価が★4 以上のテイク', imageDescription: '★4 以上の画像', group: 'condition' },
    { key: 'agentBest', label: 'AI 本命候補', description: '人間がまだ評価していない、AI の合議が★4 のカットがあるテイク', group: 'condition', isVideoOnly: true },
    { key: 'divergent', label: '評価乖離', description: '人間と AI の評価が2段階以上離れているか、AI の採点が割れているカットがあるテイク', group: 'condition', isVideoOnly: true },
    { key: 'unrated', label: '未評価', description: 'まだ評価していないテイク (不採用を除く)', group: 'basic' },
    { key: 'rejected', label: '不採用', description: '不採用にしたテイク', group: 'basic' },
];

/** 未評価の絞り込みの範囲の表示名と説明 */
const UNRATED_SCOPES: Record<UnratedScope, { label: string; summary: string }> = {
    all: { label: '全カット', summary: 'すべてのカットが未評価のテイク (不採用を除く)' },
    partial: { label: '一部', summary: '評価済みと未評価のカットが混ざっているテイク (不採用を除く)' },
};

/**
 * 結果の並べ方の切り替え (カット一覧はカットを持つ動画のセッションだけ)
 *
 * label はボタンに出す短い名前、name は読み上げに使う正式な名前 (表示の名前で始める)。
 */
const FEED_VIEWS: { key: FeedView; label: string; name: string; description: string; icon: string; isVideoOnly?: boolean }[] = [
    { key: 'flow', label: 'リスト', name: 'リスト', description: 'テイクごとのカードを縦に並べて確認できます', icon: 'material-symbols:view-agenda-outline' },
    { key: 'grid', label: 'グリッド', name: 'グリッド', description: '縮小サムネイルを一覧で並べて見比べられます', icon: 'solar:widget-4-linear' },
    { key: 'cuts', label: 'カット', name: 'カット一覧', description: '条件に合うカットを並べてまとめて書き出せます', icon: 'solar:clapperboard-open-linear', isVideoOnly: true },
];

/** モデルの絞り込みで、手で追加したテイク (生成の記録がない) をまとめる名前 */
const MANUAL_MODEL_LABEL = '手で追加したテイク';

/** 一番下にいると見なす、下端からの距離 (px) */
const BOTTOM_THRESHOLD_PX = 48;

/** スクロールが止まったと見なす時間 (ミリ秒)。止まったら、画面の中のカードを選び直す */
const SCROLL_SETTLE_MS = 140;

/** 画像のカードが画面に見えたまま、確認済みにするまでの時間 (ミリ秒)。スクロールで通り過ぎただけのカードは確認済みにしない */
const IMAGE_VIEWED_DWELL_MS = 800;

/** キー操作の一覧 (? で出す) */
const KEYBOARD_SHORTCUT_GROUPS: { title: string; icon: string; items: { keys: string[]; description: string }[] }[] = [
    {
        title: '移動と選択',
        icon: 'solar:arrow-right-linear',
        items: [
            { keys: ['↑', '↓'], description: '前後のカードへ移動 (←→ も可・Shift で範囲選択)' },
            { keys: ['[', ']'], description: '前後のカットへ移動 (ループ時はその区間を再生)' },
            { keys: ['Enter'], description: 'カット一覧で選んだカットをリスト表示で開く' },
            { keys: ['Space'], description: 'カット一覧で選んだカットをクイックルックで再生 (開いたまま ↑↓ で切り替え)' },
            { keys: ['Ctrl', 'A'], description: '表示中のテイク・カットをすべて選択' },
        ],
    },
    {
        title: '評価と採否',
        icon: 'solar:star-linear',
        items: [
            { keys: ['1', '〜', '4'], description: '選択中のカットを評価 (★1〜★4・同じキーで解除)' },
            { keys: ['0'], description: '選択中のカットの評価を外す' },
            { keys: ['Alt', '1〜5'], description: '映像の全体評価を手動固定 (Alt+0 で自動算出へ)' },
            { keys: ['Shift', '1〜3'], description: '音声を評価 (Shift+0 で解除)' },
            { keys: ['X'], description: '不採用にする / 不採用から戻す' },
            { keys: ['Ctrl', 'Z'], description: '直前の評価・不採用・メモ操作を元に戻す' },
        ],
    },
    {
        title: '表示とその他',
        icon: 'solar:monitor-linear',
        items: [
            { keys: ['T'], description: 'プレイヤーとタイル画像を切り替え' },
            { keys: ['?'], description: 'このキーボードショートカット一覧を表示' },
        ],
    },
];

/** 画像のセッションのキー操作の一覧 (? で出す) */
const IMAGE_KEYBOARD_SHORTCUT_GROUPS: { title: string; icon: string; items: { keys: string[]; description: string }[] }[] = [
    {
        title: '移動と選択',
        icon: 'solar:arrow-right-linear',
        items: [
            { keys: ['←', '→'], description: '前後の画像へ移動 (Shift で範囲選択)' },
            { keys: ['↑', '↓'], description: '前後の組へ移動して中央に寄せる' },
            { keys: ['Enter'], description: '選んだ1枚を大きく見る' },
            { keys: ['Esc'], description: '組の表示に戻る' },
            { keys: ['Ctrl', 'A'], description: '表示中の画像をすべて選択' },
        ],
    },
    {
        title: '評価と採否',
        icon: 'solar:star-linear',
        items: [
            { keys: ['1', '〜', '5'], description: '画像を評価 (同じキーで解除)' },
            { keys: ['0'], description: '画像の評価を外す' },
            { keys: ['X'], description: '不採用にする / 不採用から戻す' },
            { keys: ['Ctrl', 'Z'], description: '直前の評価・不採用・メモ操作を元に戻す' },
            { keys: ['?'], description: 'このキーボードショートカット一覧を表示' },
        ],
    },
];

/** 選んでいないカードに渡す本生成の選択肢 (毎回同じ配列を渡し、カードを描き直さないため) */
const NO_FINALIZE_OPTIONS: FinalizeOption[] = [];

/** テイク一覧の1枚のカード (動画は1本、画像は同時に作った組) */
interface Card {
    /** カードの識別子 (先頭のテイク) */
    id: string;
    takes: TakeItem[];
}

interface TakePanelProps {
    /** セッションの ID (絞り込みをセッションごとに覚える) */
    sessionId: string;
    /** セッションの種類。画像は同時に作った組を1枚のカードにする */
    kind: SessionKind;
    /** セッションのテイク (生成中・待ち行列・承認待ち・失敗を含む) */
    takes: TakeItem[];
    /** URL で指定されたテイク (開いたときにそのカードを中央に出す) */
    initialTakeId: string | null;
    /** 選んでいるテイクが変わったことを伝える (isExplicit は利用者が選んだか。URL を移すのは呼び出し側) */
    onCurrentTakeChange: (takeId: string, isExplicit: boolean) => void;
    /** 'desktop' は右端に地図を置き、'mobile' はテイク一覧だけを画面いっぱいに出す */
    layout: 'desktop' | 'mobile';
    /** 承認待ちと待ち行列のテイクの送る内容と見積もり */
    approvals: ApprovalItem[];
    budget: MonthlyBudget | null;
    /** 自分で生成したテイク。key が変わったら一番下 (最新) へ送り、そのテイクが届いたら選ぶ */
    revealRequest: { takeId: string; key: number } | null;
    /** 評価を付ける・外す (value が null なら外す)。複数選択中は選択の全件が来る */
    onRate: (takeIds: string[], axis: RatingAxis, value: RatingValue | null) => void;
    /** 不採用にする・戻す。元に戻すのスナックバーは呼び出し側が出す */
    onSetRejected: (takeIds: string[], isRejected: boolean) => void;
    /** 直前の評価・不採用・メモの操作を元に戻す (Ctrl/Cmd+Z) */
    onUndo: () => void;
    onMemoChange: (takeId: string, memo: string, field: 'memo' | 'agentMemo') => void;
    /** 下書きのテイクごとに本生成で選べる解像度と見積もり */
    finalizeOptions: ReadonlyMap<string, FinalizeOption[]>;
    onFinalize: (takeId: string, resolution: string) => void | Promise<void>;
    /** セッションのプロンプトと参照を、このテイクを送ったときの版に戻す */
    onRestorePrompt: (takeId: string) => void;
    onRecoverGeneration?: (takeId: string) => void;
    /** このテイクを復元しても現在のフォーム内容と一致するか */
    isTakeMatchingDraft?: (takeId: string) => boolean;
    onOpenInMaterials: (takeId: string) => void;
    /** ページ遷移なしでクイック素材加工モーダルを開く */
    onQuickMaterial?: (takeId: string, seconds: number) => void;
    /** 動画のいまの時刻のフレームを切り出す (isChoosing なら置き場所を選んでから) */
    onCaptureFrame: (takeId: string, seconds: number, isChoosing: boolean) => void | Promise<void>;
    /** 承認待ちの予約を投入する */
    onApprove: (takeId: string) => void | Promise<void>;
    /** 承認待ちか待ち行列の1件を取り消す */
    onCancel: (takeId: string) => void | Promise<void>;
    /** セッションが Vコンテのカットへ紐づいているとき、選んだテイクを直接カットへ当て込む */
    onAssignToVCon?: (takeId: string) => void | Promise<void>;
    /** 人間がテイクを確認したときに未確認状態を解除する */
    onMarkViewed?: (takeIds: string[]) => void;
    /** カットに人間の評価を付ける・外す (value が null なら外す)。複数選択中は選択の全件が来る */
    onRateCuts: (targets: { takeId: string; cutId: string }[], value: CutRatingValue | null) => void;
    /** カットのメモを保存する (保存できたら true。失敗したら入力した内容を欄に残して送り直せるようにする) */
    onCutMemoChange: (takeId: string, cutId: string, memo: string) => Promise<boolean>;
    /** カットを単体の MP4 として 05_Export/Cuts へ書き出す */
    onExportCuts: (targets: { takeId: string; cutId: string }[]) => Promise<void>;
    /** 映像の全体評価を手動で固定する・固定を外す (value が null なら外して自動の算出へ戻す) */
    onOverrideVideoRating: (takeIds: string[], value: RatingValue | null) => void;
    /** 上部の帯の直下に開閉する引き出し (事前検品要件の編集など) */
    toolbarDrawer?: ReactNode;
}

/** カット一覧の1行 (選択の単位は「テイク ID:カット ID」のキー) */
interface CutEntry {
    key: string;
    take: TakeItem;
    cut: TakeCutItem;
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
    // ダイアログとメニューの中のキーは、その部品に任せる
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
 * 人間と AI の評価が乖離しているカットかを判定する
 *
 * @param cut カット
 * @returns 人間と AI の評価が2段階以上離れているか、AI の採点が割れていれば true
 */
function isDivergentCut(cut: TakeCutItem): boolean {
    return cut.hasAgentSplit === true || (cut.rating !== null && cut.agentRating !== null && Math.abs(cut.rating - cut.agentRating) >= 2);
}

/**
 * テイクが評価と採否の絞り込みに合うかを判定する
 *
 * カットの評価で判定する絞り込みは、カット解析の前の動画と画像ではテイク単位の評価で判定する。
 *
 * @param take テイク
 * @param rating 絞り込み
 * @param unratedScope 未評価の絞り込みの範囲
 * @returns 合えば true
 */
function matchesRating(take: TakeItem, rating: RatingFilter, unratedScope: UnratedScope): boolean {
    if (rating === 'all') {
        return true;
    }
    if (rating === 'rejected' || take.isRejected === true) {
        return rating === 'rejected' && take.isRejected === true;
    }
    const { video, audio } = take.ratings;
    const cuts = take.cuts ?? [];
    // カット解析が後から入った改修前の評価テイクは、人間がカット評価を付けるまで従来のテイク評価で絞り込む
    const useTakeRating = take.cuts === null || (take.isLegacyRating === true && cuts.every(cut => cut.rating === null));
    switch (rating) {
        case 'bestCut': return cuts.some(cut => cut.rating === 4) || (useTakeRating && video === 5) || audio === 3;
        case 'usableCut': return cuts.some(cut => (cut.rating ?? 0) >= 3) || (useTakeRating && (video ?? 0) >= 3);
        case 'overall4': return (video ?? 0) >= 4;
        case 'agentBest': return cuts.some(cut => cut.rating === null && cut.agentRating === 4);
        case 'divergent': return cuts.some(isDivergentCut);
        default: {
            // カット解析の前の動画・改修前の評価が残る動画・画像は、テイク単位の評価がないものを未評価とする
            if (useTakeRating) {
                return video === null && audio === null;
            }
            const ratedCount = cuts.filter(cut => cut.rating !== null).length;
            return unratedScope === 'all' ? ratedCount === 0 : ratedCount > 0 && ratedCount < cuts.length;
        }
    }
}

/**
 * カットがカット一覧の絞り込みに合うかを判定する
 *
 * @param take カットを含むテイク
 * @param cut カット
 * @param rating 絞り込み
 * @param unratedScope 未評価の絞り込みの範囲
 * @returns 合えば true
 */
function matchesCut(take: TakeItem, cut: TakeCutItem, rating: RatingFilter, unratedScope: UnratedScope): boolean {
    if (rating === 'all') {
        return true;
    }
    if (rating === 'rejected' || take.isRejected === true) {
        return rating === 'rejected' && take.isRejected === true;
    }
    switch (rating) {
        case 'bestCut': return cut.rating === 4;
        case 'usableCut': return (cut.rating ?? 0) >= 3;
        case 'overall4': return (take.ratings.video ?? 0) >= 4;
        case 'agentBest': return cut.rating === null && cut.agentRating === 4;
        case 'divergent': return isDivergentCut(cut);
        default: {
            const cuts = take.cuts ?? [];
            // 全カット未評価はテイクの全カットを、一部未評価は評価済みのカットがあるテイクの未評価のカットだけを並べる
            return unratedScope === 'all'
                ? cuts.every(item => item.rating === null)
                : cut.rating === null && cuts.some(item => item.rating !== null);
        }
    }
}

/**
 * 番号の順に並んだテイクを、テイク一覧のカードにまとめる (画像は同時に作った組ごと)
 *
 * @param takes 番号と組の中の順で並べたテイク
 * @param kind セッションの種類
 * @returns カードの並び (古いものが上、新しいものが下)
 */
function toCards(takes: readonly TakeItem[], kind: SessionKind): Card[] {
    if (kind === 'video') {
        return takes.map(take => ({ id: take.takeId, takes: [take] }));
    }
    const cards: Card[] = [];
    const byGroupId = new Map<string, Card>();
    for (const take of takes) {
        // 並びの上で離れていても、同じ組の画像は最初に現れた組へ加える
        const card = take.groupId !== null ? byGroupId.get(take.groupId) : undefined;
        if (card !== undefined) {
            card.takes.push(take);
            continue;
        }
        const created = { id: take.takeId, takes: [take] };
        cards.push(created);
        if (take.groupId !== null) {
            byGroupId.set(take.groupId, created);
        }
    }
    return cards;
}


/**
 * テイク一覧: 生成ごとのカードを縦に積み (新しいものが下)、上部に絞り込み、右端に番号付きの地図を置く
 *
 * 開いたときと自分で生成したときは一番下 (最新) を見せ、上へ戻ったら「最新へ」を出す。
 * 選択は Finder と同じモデル (EntryListSelection) で、複数選択中の評価と不採用は選択の全件にかかる。
 * 画面の外のカードは動画を読み込まず、縮小画像だけを出す。
 */
export function TakePanel(props: TakePanelProps) {
    const { sessionId, kind, takes, initialTakeId, layout, approvals, budget, revealRequest } = props;
    // カードは変わったものだけを描き直すので、カードに渡した操作が古い props を掴まないよう、操作は常に最新の props から呼ぶ
    const propsRef = useRef(props);
    propsRef.current = props;
    const takesSignal = useSignal(takes);
    const sessionIdSignal = useSignal(sessionId);
    const selectedIds = useSignal<ReadonlySet<string>>(new Set(initialTakeId !== null ? [initialTakeId] : []));
    const anchorIndex = useSignal<number | null>(null);
    const currentId = useSignal<string | null>(initialTakeId);
    // カードごとの見え方 (既定はタイル) と、タイルのフレームを押したときに移る時刻
    const cardModes = useSignal<ReadonlyMap<string, CardMode>>(new Map());
    const seekTargets = useSignal<ReadonlyMap<string, SeekTarget>>(new Map());
    const singleImageCards = useSignal<ReadonlySet<string>>(new Set());
    // グリッド表示で再生中のテイク ID (複数動画の同時音鳴りを防ぐため常に1本に制限する)
    const gridPlayingId = useSignal<string | null>(null);
    // カードごとの画面に入っている割合 (0〜1) と、画面の上下1画面ぶんの近くにあるカード
    const visibleRatios = useSignal<ReadonlyMap<string, number>>(new Map());
    const nearCardIds = useSignal<ReadonlySet<string>>(new Set());
    const isAtBottom = useSignal(true);
    const isHelpOpen = useSignal(false);
    // テイクの操作のメニュー (targetIds はカット一覧から開いたときに、選んでいるカットから導いた対象のテイク)
    const menu = useSignal<{ takeId: string; position: ContextMenuPosition; targetIds?: string[] } | null>(null);
    // テイクごとに繰り返し再生するカット (カットを押して選んだときだけ。再生位置に合わせた自動の選択では繰り返さない)
    const loopCutIds = useSignal<ReadonlyMap<string, string>>(new Map());
    // 画像のセッションで、画面に見えている要素 (リストはカード、グリッドはテイク) と見え始めた時刻
    const imageVisibleIds = useSignal<ReadonlySet<string>>(new Set());
    const imageVisibleSinceRef = useRef(new Map<string, number>());
    // 情報のダイアログで見ているテイク (閉じているときは null)
    const infoTakeId = useSignal<string | null>(null);
    // カット一覧の選択 (「テイク ID:カット ID」のキー) と、書き出し中のカット
    const selectedCutKeys = useSignal<ReadonlySet<string>>(new Set());
    const cutAnchorIndex = useSignal<number | null>(null);
    const currentCutKey = useSignal<string | null>(null);
    const exportingCutKeys = useSignal<ReadonlySet<string>>(new Set());
    // カット一覧のクイックルックを開いているか (見せるカットは currentCutKey に追随する)
    const isQuickLookOpen = useSignal(false);
    const now = useSignal(Date.now());
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const mapRef = useRef<HTMLDivElement | null>(null);
    // 自分で動かしているスクロールの間は、画面の中のカードを選び直さない
    const isProgrammaticScrollRef = useRef(false);
    const settleTimerRef = useRef<number | null>(null);
    const hasInitialScrollRef = useRef(false);

    useEffect(() => {
        takesSignal.value = takes;
    }, [takes, takesSignal]);
    useEffect(() => {
        sessionIdSignal.value = sessionId;
    }, [sessionId, sessionIdSignal]);

    // 絞り込みとグローバル表示モードは画面を移っても残すため、セッションごとにストアへ置く
    const filter = useComputed(() => takeFilters.value.get(sessionIdSignal.value) ?? DEFAULT_TAKE_FILTER);
    const view = filter.value.view;
    const displayMode: TakeDisplayMode = filter.value.displayMode;

    // セッションで使ったモデルと件数 (絞り込みの選択肢。多い順)
    const modelCounts = useComputed(() => {
        const counts = new Map<string, number>();
        for (const take of takesSignal.value) {
            counts.set(filterModelLabel(take), (counts.get(filterModelLabel(take)) ?? 0) + 1);
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1]);
    });

    // 番号の順に並べたテイク (画像の組の中は a〜d の順。別のセッションから同じ番号の組が移ってきても組が交互にならないよう、番号の次に組で並べる)
    const sortedTakes = useComputed(() => [...takesSignal.value]
        .sort((a, b) => a.number - b.number || (a.groupId ?? '').localeCompare(b.groupId ?? '') || (a.groupIndex ?? 0) - (b.groupIndex ?? 0)));

    // 絞り込みに合うカード (画像の組は、組のどれかが合えば組ごと出す)
    const cards = useComputed(() => toCards(sortedTakes.value, kind).filter(card => card.takes.some(take =>
        matchesRating(take, filter.value.rating, filter.value.unratedScope) && (filter.value.models.size === 0 || filter.value.models.has(filterModelLabel(take))))));
    const visibleIds = useComputed(() => cards.value.flatMap(card => card.takes.map(take => take.takeId)));
    // カット一覧に並べる、絞り込みに合うカット (カット解析が済んだ完了済みの動画だけ)
    const cutEntries = useComputed<CutEntry[]>(() => filter.value.view !== 'cuts' ? [] : sortedTakes.value
        .filter(take => take.status === 'completed' && take.cuts !== null && (filter.value.models.size === 0 || filter.value.models.has(filterModelLabel(take))))
        .flatMap(take => (take.cuts ?? [])
            .filter(cut => matchesCut(take, cut, filter.value.rating, filter.value.unratedScope))
            .map(cut => ({ key: `${take.takeId}:${cut.cutId}`, take, cut }))));
    const cutEntryKeys = useComputed(() => cutEntries.value.map(entry => entry.key));
    const ratingFilters = RATING_FILTERS.filter(item => item.isVideoOnly !== true || kind === 'video');
    // チップの件数は、カット一覧ではカットの数、それ以外ではテイクの数
    const ratingCounts = useComputed(() => new Map(ratingFilters.map(item => [item.key, filter.value.view === 'cuts'
        ? takesSignal.value.reduce((sum, take) => sum + (take.status === 'completed' ? (take.cuts ?? []).filter(cut => matchesCut(take, cut, item.key, filter.value.unratedScope)).length : 0), 0)
        : takesSignal.value.filter(take => matchesRating(take, item.key, filter.value.unratedScope)).length])));

    // 絞り込みで隠れたテイクは選択から外す (見えないテイクに評価や不採用が効かないようにする)
    useSignalEffect(() => {
        const visible = new Set(visibleIds.value);
        const selected = selectedIds.peek();
        if ([...selected].some(id => visible.has(id) === false)) {
            selectedIds.value = new Set([...selected].filter(id => visible.has(id)));
        }
    });

    // 絞り込みで隠れたカットもカット一覧の選択から外す
    useSignalEffect(() => {
        const visible = new Set(cutEntryKeys.value);
        const selected = selectedCutKeys.peek();
        if ([...selected].some(key => visible.has(key) === false)) {
            selectedCutKeys.value = new Set([...selected].filter(key => visible.has(key)));
        }
        if (currentCutKey.peek() !== null && visible.has(currentCutKey.peek()!) === false) {
            currentCutKey.value = null;
            // 見せていたカットが隠れたら、クイックルックも閉じる (次にカットを選んだときに勝手に開かないようにする)
            isQuickLookOpen.value = false;
        }
    });

    // 生成中のテイクがある間だけ、経過時間を1秒ごとに進める
    useSignalEffect(() => {
        if (takesSignal.value.some(isRunning) === false) {
            return;
        }
        const timer = window.setInterval(() => {
            now.value = Date.now();
        }, 1000);
        return () => window.clearInterval(timer);
    });

    /**
     * カードの要素を探す
     *
     * @param cardId カードの識別子
     * @returns 要素 (なければ null)
     */
    const findCardElement = (cardId: string) => scrollerRef.current?.querySelector<HTMLElement>(`[data-card-id="${cardId}"]`) ?? null;

    /**
     * テイクを含むカードを探す
     *
     * @param takeId テイク
     * @returns カード (絞り込みで隠れていれば undefined)
     */
    const cardOf = (takeId: string | null) => takeId === null ? undefined : cards.value.find(card => card.takes.some(take => take.takeId === takeId));

    /**
     * テイク一覧を一番下 (最新) へ送る
     *
     * @param behavior スクロールの動き方
     */
    const scrollToLatest = (behavior: ScrollBehavior) => {
        const scroller = scrollerRef.current;
        if (scroller === null) {
            return;
        }
        isProgrammaticScrollRef.current = true;
        scroller.scrollTo({ top: scroller.scrollHeight, behavior });
    };

    /**
     * カードをテイク一覧の中央に寄せる (グリッドの表示では見える位置まで送る)
     *
     * @param takeId カードに含まれるテイク
     * @param behavior スクロールの動き方
     */
    const revealCard = (takeId: string, behavior: ScrollBehavior = 'smooth') => {
        if (view === 'grid') {
            scrollerRef.current?.querySelector(`[data-grid-take-id="${takeId}"]`)?.scrollIntoView({ block: 'nearest', behavior });
            return;
        }
        const card = cardOf(takeId);
        const element = card !== undefined ? findCardElement(card.id) : null;
        if (element !== null) {
            isProgrammaticScrollRef.current = true;
            element.scrollIntoView({ block: 'center', behavior });
        }
    };

    /**
     * 選択の計算結果を反映し、リードのテイクを選んでいるテイクにする
     *
     * @param result 選択の計算結果
     * @param shouldReveal 選んだカードを中央に寄せるか
     * @param isExplicit 利用者が選んだか (スクロールに合わせて選び直したときは false)
     */
    const applySelection = (result: IEntryListSelectionResult, shouldReveal: boolean, isExplicit = true) => {
        selectedIds.value = result.selectedUUIDs;
        anchorIndex.value = result.anchorIndex;
        if (result.currentUUID !== null && result.currentUUID !== currentId.value) {
            currentId.value = result.currentUUID;
            propsRef.current.onCurrentTakeChange(result.currentUUID, isExplicit);
        }
        if (shouldReveal === true && result.currentUUID !== null) {
            const takeId = result.currentUUID;
            window.requestAnimationFrame(() => revealCard(takeId));
        }
    };

    const snapshot = () => ({ selectedUUIDs: selectedIds.value, currentUUID: currentId.value, anchorIndex: anchorIndex.value });

    /**
     * 押したときの選択 (Finder と同じ修飾キーの意味)
     *
     * @param event クリックのイベント
     * @param takeId 押したテイク
     * @param shouldReveal 選んだカードを中央に寄せるか (地図から選んだとき)
     */
    const handleSelect = (event: React.MouseEvent, takeId: string, shouldReveal: boolean) => {
        const ids = visibleIds.value;
        if (event.shiftKey === true) {
            applySelection(EntryListSelection.extendRange(ids, snapshot(), takeId, event.metaKey === true || event.ctrlKey === true), shouldReveal);
        } else if (event.metaKey === true || event.ctrlKey === true) {
            applySelection(EntryListSelection.toggleAdditive(ids, snapshot(), takeId), shouldReveal);
        } else if (selectedIds.value.has(takeId) === false || selectedIds.value.size > 1 || currentId.value !== takeId) {
            applySelection(EntryListSelection.selectSingle(ids, snapshot(), takeId), shouldReveal);
        } else if (shouldReveal === true) {
            revealCard(takeId);
        }
        // 画像セッションでは選択して見比べた時点で確認済みにする
        if (kind === 'image') {
            const card = cardOf(takeId);
            const unviewedIds = card?.takes.filter(take => take.isUnviewed === true).map(take => take.takeId) ?? [];
            if (unviewedIds.length > 0) {
                propsRef.current.onMarkViewed?.(unviewedIds);
            }
        }
    };

    /**
     * 操作の対象のテイクを求める (選択に含まれる行なら選択の全件、そうでなければその1件)
     *
     * @param takeId 操作したテイク
     * @returns 対象のテイクの id
     */
    const targetIdsFor = (takeId: string): string[] => selectedIds.value.has(takeId) === true ? [...selectedIds.value] : [takeId];

    /**
     * キー操作の対象のテイクを求める (いま表示していて選んでいるテイク)
     *
     * リードが選択に含まれていればリード、含まれていなければ選択の最後のテイクにする。
     * 選択が空のとき (余白を押して解除した・絞り込みで選んだテイクが隠れた) は、見えていないテイクを変えないよう null を返す。
     *
     * @returns 対象のテイク (なければ null)
     */
    const keyTargetTakeId = (): string | null => {
        const visible = new Set(visibleIds.value);
        const selected = [...selectedIds.value].filter(id => visible.has(id));
        const current = currentId.value;
        return current !== null && selected.includes(current) === true ? current : selected.at(-1) ?? null;
    };

    /**
     * テイクの名前を並べる (メニューの文言用。4件以上は件数にまとめる)
     *
     * @param ids 対象のテイク
     * @returns 「Take03・Take04」か「5 テイク」の形
     */
    const takeNamesOf = (ids: readonly string[]): string => ids.length > 3
        ? `${ids.length} テイク`
        : takesSignal.value.filter(take => ids.includes(take.takeId)).map(formatTakeName).join('・');

    /**
     * 評価を付ける。対象の全件が既に同じ評価なら外す (value が null なら外す)
     *
     * 動画の映像の評価は全体評価で、カットの評価から自動で求めるので、付けるときは手動の固定になる。
     * 音声なしで生成したテイクは音声の評価の対象から外す。
     *
     * @param takeId 操作したテイク
     * @param axis 映像か音声か
     * @param value 段階 (null なら外す)
     * @param ids 対象のテイク (省略時は操作したテイクから求める)
     */
    const rate = (takeId: string, axis: RatingAxis, value: RatingValue | null, ids = targetIdsFor(takeId)) => {
        if (kind === 'video' && axis === 'video') {
            overrideVideoRating(takeId, value, ids);
            return;
        }
        const targets = takesSignal.value.filter(take => ids.includes(take.takeId) && (axis === 'video' || take.hasAudio !== false));
        if (targets.length === 0) {
            // 音声なしで生成したテイクだけを選んでいるときは、評価できない理由を案内する
            if (axis === 'audio' && ids.length > 0) {
                void showSnackbar('info', `${takeNamesOf(ids)} は音声なしで生成したため、音声は評価できません。`);
            }
            return;
        }
        const targetIds = targets.map(take => take.takeId);
        if (value === null) {
            // 外す評価が1つもなければ、取り消しの履歴を増やさないよう何もしない
            if (targets.some(take => take.ratings[axis] !== null) === true) {
                propsRef.current.onRate(targetIds, axis, null);
            }
            return;
        }
        const isAllSame = targets.every(take => take.ratings[axis] === value);
        propsRef.current.onRate(targetIds, axis, isAllSame === true ? null : value);
    };

    /**
     * 動画の映像の全体評価を手動で固定する。対象の全件が同じ値で手動で固定済みなら、固定を外して自動の算出へ戻す
     *
     * 外すかの判定は、カットの評価から自動で求めた表示の値ではなく、手動で固定している値と比べる (自動で★4のテイクで Alt+4 を押すと★4に固定する)。
     *
     * @param takeId 操作したテイク
     * @param value 段階 (null なら固定を外す)
     * @param ids 対象のテイク (省略時は操作したテイクから求める)
     */
    const overrideVideoRating = (takeId: string, value: RatingValue | null, ids = targetIdsFor(takeId)) => {
        const targets = takesSignal.value.filter(take => ids.includes(take.takeId) && take.status === 'completed');
        if (targets.length === 0) {
            return;
        }
        if (value === null) {
            const manualIds = targets.filter(take => take.isVideoRatingManual === true).map(take => take.takeId);
            if (manualIds.length > 0) {
                propsRef.current.onOverrideVideoRating(manualIds, null);
            }
            return;
        }
        const isRelease = targets.every(take => take.isVideoRatingManual === true && take.ratings.video === value);
        propsRef.current.onOverrideVideoRating(targets.map(take => take.takeId), isRelease === true ? null : value);
    };

    /**
     * カットに人間の評価を付ける。対象の全カットが既に同じ評価なら外す (value が null なら外す)
     *
     * @param targets 対象のカットと、それを含むテイク
     * @param value 段階 (null なら外す)
     */
    const rateCutTargets = (targets: { take: TakeItem; cut: TakeCutItem }[], value: CutRatingValue | null) => {
        if (targets.length === 0) {
            return;
        }
        const keys = targets.map(({ take, cut }) => ({ takeId: take.takeId, cutId: cut.cutId }));
        if (value === null) {
            // 外す評価が1つもなければ、取り消しの履歴を増やさないよう何もしない
            if (targets.some(({ cut }) => cut.rating !== null) === true) {
                propsRef.current.onRateCuts(keys, null);
            }
            return;
        }
        const isAllSame = targets.every(({ cut }) => cut.rating === value);
        propsRef.current.onRateCuts(keys, isAllSame === true ? null : value);
    };

    /**
     * 選んでいるカット (再生位置が属するカットか、押して選んだカット) に人間の評価を付ける
     *
     * @param takeId 対象のテイク
     * @param value 段階 (null なら外す)
     */
    const rateActiveCut = (takeId: string, value: CutRatingValue | null) => {
        const take = takesSignal.value.find(item => item.takeId === takeId);
        if (take === undefined || take.status !== 'completed') {
            return;
        }
        // カット解析が済むまでは評価の対象のカットがないので、待つ理由と全体評価の付け方を案内する
        if (take.cuts === null) {
            void showSnackbar('info', `${formatTakeName(take)} はカットの解析を待っています。解析が終わると数字キーでカットを評価できます。映像の全体評価は Alt+数字で固定できます。`);
            return;
        }
        const cut = take.cuts.find(item => item.cutId === selectedCutIds.value.get(takeId)) ?? take.cuts[0];
        rateCutTargets([{ take, cut }], value);
    };

    /**
     * カットを繰り返し再生する対象にする (cutId が null なら繰り返しをやめる)
     *
     * @param takeId 対象のテイク
     * @param cutId 繰り返すカット
     */
    const setLoopCut = (takeId: string, cutId: string | null) => {
        if ((loopCutIds.peek().get(takeId) ?? null) === cutId) {
            return;
        }
        const next = new Map(loopCutIds.peek());
        if (cutId === null) {
            next.delete(takeId);
        } else {
            next.set(takeId, cutId);
        }
        loopCutIds.value = next;
    };

    /**
     * テイク一覧のカードでカットを選び、そのカットの先頭へ移る (押して選んだカットは、ループ再生中にその区間だけを繰り返す)
     *
     * @param cardId カード
     * @param take カットを含むテイク
     * @param cutId 選ぶカット
     * @param shouldPlay 移った後に再生するか
     */
    const selectCutInCard = (cardId: string, take: TakeItem, cutId: string, shouldPlay: boolean) => {
        if (currentId.value !== take.takeId || selectedIds.value.size !== 1) {
            applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), take.takeId), false);
        }
        selectCut(take.takeId, cutId);
        setLoopCut(take.takeId, cutId);
        const cut = take.cuts?.find(item => item.cutId === cutId);
        // 先頭の時刻ちょうどだと直前のカットの最後のフレームを表示することがあるので、0.01 秒だけ後ろへ移る
        if (cut !== undefined) {
            setCardMode(cardId, 'player', { seconds: cut.startSec + 0.01, shouldPlay });
        }
    };

    /**
     * 前後のカットへ移る ([ と ] のキー)
     *
     * リスト表示ではカードのプレイヤーをそのカットの先頭へ移し、グリッドの表示では再生中の動画だけを移す。
     *
     * @param takeId 対象のテイク
     * @param step 1 なら次、-1 なら前
     */
    const stepCut = (takeId: string, step: 1 | -1) => {
        const take = takesSignal.value.find(item => item.takeId === takeId);
        if (take === undefined || take.status !== 'completed' || take.cuts === null) {
            return;
        }
        const index = Math.max(0, take.cuts.findIndex(cut => cut.cutId === selectedCutIds.value.get(takeId)));
        const next = take.cuts[Math.min(take.cuts.length - 1, Math.max(0, index + step))];
        if (view === 'grid') {
            selectCut(takeId, next.cutId);
            setLoopCut(takeId, next.cutId);
            const video = scrollerRef.current?.querySelector<HTMLVideoElement>(`[data-grid-take-id="${takeId}"] video`) ?? null;
            if (video !== null) {
                video.currentTime = next.startSec + 0.01;
            }
            return;
        }
        const card = cardOf(takeId);
        if (card !== undefined) {
            selectCutInCard(card.id, take, next.cutId, false);
        }
    };

    // ***** カット一覧 *****

    const cutSnapshot = () => ({ selectedUUIDs: selectedCutKeys.value, currentUUID: currentCutKey.value, anchorIndex: cutAnchorIndex.value });

    /**
     * カット一覧の選択の計算結果を反映する
     *
     * @param result 選択の計算結果
     * @param shouldReveal 選んだ行を見える位置まで送るか
     */
    const applyCutSelection = (result: IEntryListSelectionResult, shouldReveal: boolean) => {
        selectedCutKeys.value = result.selectedUUIDs;
        cutAnchorIndex.value = result.anchorIndex;
        currentCutKey.value = result.currentUUID;
        const entry = result.currentUUID !== null ? cutEntries.value.find(item => item.key === result.currentUUID) : undefined;
        // リスト表示へ戻ったときにも同じカットを選んでいるよう、テイクごとの選んでいるカットにも記録する
        if (entry !== undefined) {
            selectCut(entry.take.takeId, entry.cut.cutId);
        }
        if (shouldReveal === true && result.currentUUID !== null) {
            const key = result.currentUUID;
            window.requestAnimationFrame(() => scrollerRef.current?.querySelector(`[data-cut-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' }));
        }
    };

    /**
     * カット一覧の行を押したときの選択 (Finder と同じ修飾キーの意味)
     *
     * @param event クリックのイベント
     * @param key 押した行のキー
     */
    const handleCutSelect = (event: React.MouseEvent, key: string) => {
        const keys = cutEntryKeys.value;
        if (event.shiftKey === true) {
            applyCutSelection(EntryListSelection.extendRange(keys, cutSnapshot(), key, event.metaKey === true || event.ctrlKey === true), false);
        } else if (event.metaKey === true || event.ctrlKey === true) {
            applyCutSelection(EntryListSelection.toggleAdditive(keys, cutSnapshot(), key), false);
        } else {
            applyCutSelection(EntryListSelection.selectSingle(keys, cutSnapshot(), key), false);
        }
    };

    /**
     * 操作の対象のカットを求める (選択に含まれる行なら選択の全件、そうでなければその1件)
     *
     * @param key 操作した行のキー
     * @returns 対象のカット (一覧の順)
     */
    const cutTargetsFor = (key: string): CutEntry[] => {
        const keys = selectedCutKeys.value.has(key) === true ? selectedCutKeys.value : new Set([key]);
        return cutEntries.value.filter(entry => keys.has(entry.key));
    };

    /**
     * カットを単体の MP4 として書き出す (書き出しの間は行のボタンを処理中にする)
     *
     * @param entries 書き出すカット
     */
    const exportCutEntries = async (entries: CutEntry[]) => {
        const keys = entries.map(entry => entry.key).filter(key => exportingCutKeys.value.has(key) === false);
        if (keys.length === 0) {
            return;
        }
        exportingCutKeys.value = new Set([...exportingCutKeys.value, ...keys]);
        try {
            await propsRef.current.onExportCuts(entries.filter(entry => keys.includes(entry.key)).map(entry => ({ takeId: entry.take.takeId, cutId: entry.cut.cutId })));
        } finally {
            const next = new Set(exportingCutKeys.value);
            for (const key of keys) {
                next.delete(key);
            }
            exportingCutKeys.value = next;
        }
    };

    /**
     * カット一覧のカットを、リスト表示で開いてそのカットの先頭へ移る
     *
     * @param entry 開くカット
     */
    const openCutInFlow = (entry: CutEntry) => {
        isQuickLookOpen.value = false;
        updateFilter({ view: 'flow' });
        applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), entry.take.takeId), false);
        selectCut(entry.take.takeId, entry.cut.cutId);
        setLoopCut(entry.take.takeId, entry.cut.cutId);
        const card = cardOf(entry.take.takeId);
        if (card !== undefined) {
            setCardMode(card.id, 'player', { seconds: entry.cut.startSec + 0.01 });
        }
    };

    /**
     * カット一覧で前後のカットへ移る
     *
     * @param step 1 なら次、-1 なら前
     * @param isExtending Shift を押しているなら範囲を選ぶ
     */
    const moveCut = (step: 1 | -1, isExtending: boolean) => {
        const keys = cutEntryKeys.value;
        if (keys.length === 0) {
            return;
        }
        const index = currentCutKey.value === null ? -1 : keys.indexOf(currentCutKey.value);
        // まだ何も選んでいなければ、先頭のカットから始める
        const nextKey = index === -1 ? keys[0] : keys[Math.min(keys.length - 1, Math.max(0, index + step))];
        applyCutSelection(isExtending === true
            ? EntryListSelection.extendRange(keys, cutSnapshot(), nextKey, false)
            : EntryListSelection.selectSingle(keys, cutSnapshot(), nextKey), true);
    };

    /**
     * 不採用にする。対象の全件が既に不採用なら戻す
     *
     * @param takeId 操作したテイク
     * @param ids 対象のテイク (省略時は操作したテイクから求める)
     */
    const toggleRejected = (takeId: string, ids = targetIdsFor(takeId)) => {
        const isAllRejected = takesSignal.value.filter(take => ids.includes(take.takeId)).every(take => take.isRejected === true);
        propsRef.current.onSetRejected(ids, isAllRejected === false);
    };

    /**
     * カードの見え方を変える
     *
     * @param cardId カード
     * @param mode 見え方
     * @param seekTarget プレイヤーで移る時刻
     */
    const setCardMode = (cardId: string, mode: CardMode, seekTarget?: SeekTarget) => {
        cardModes.value = new Map(cardModes.value).set(cardId, mode);
        if (seekTarget !== undefined) {
            seekTargets.value = new Map(seekTargets.value).set(cardId, seekTarget);
        }
    };

    /**
     * 前後のテイクへ移る
     *
     * @param step 1 なら次、-1 なら前
     * @param isExtending Shift を押しているなら範囲を選ぶ
     * @param unit 'take' は1件ずつ、'card' はカードごと (画像の組)、'row' はグリッドの1行ずつ
     */
    const move = (step: 1 | -1, isExtending: boolean, unit: 'take' | 'card' | 'row') => {
        const ids = visibleIds.value;
        if (ids.length === 0) {
            return;
        }
        const index = currentId.value === null ? -1 : ids.indexOf(currentId.value);
        let nextId: string;
        if (index === -1) {
            // まだ何も選んでいなければ、一番新しい (下の) ものから始める
            nextId = ids[ids.length - 1];
        } else if (unit === 'card') {
            const cardIndex = cards.value.findIndex(card => card.takes.some(take => take.takeId === ids[index]));
            const nextCard = cards.value[Math.min(cards.value.length - 1, Math.max(0, cardIndex + step))];
            nextId = nextCard.takes[0].takeId;
        } else {
            const columns = unit === 'row' ? gridColumnCount() : 1;
            nextId = ids[Math.min(ids.length - 1, Math.max(0, index + step * columns))];
        }
        applySelection(isExtending === true
            ? EntryListSelection.extendRange(ids, snapshot(), nextId, false)
            : EntryListSelection.selectSingle(ids, snapshot(), nextId), true);
    };

    /**
     * グリッドの表示の列の数を読む
     *
     * @returns 列の数
     */
    const gridColumnCount = (): number => {
        const grid = scrollerRef.current?.querySelector<HTMLElement>('[data-feed-grid]');
        return grid !== null && grid !== undefined ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 1;
    };

    /**
     * カット一覧のキー操作 (数字は選んだ全カットの評価。誤って親のテイクを変えないよう、5・X は受け付けない)
     *
     * 評価の対象は、いま表示していて選んでいるカットだけにする (リードの行でも、選択から外した行には送らない)。
     *
     * @param event キーイベント
     */
    const handleCutListKeyDown = (event: KeyboardEvent) => {
        const key = currentCutKey.value;
        const digit = (event.shiftKey ? /^Digit([0-3])$/ : /^Digit([0-5])$/).exec(event.code);
        const isOnButton = event.target instanceof HTMLElement && event.target.closest('button, a') !== null;
        if (digit !== null) {
            event.preventDefault();
            const targets = cutEntries.value.filter(entry => selectedCutKeys.value.has(entry.key));
            // 5 (全体の星5) はカット一覧では受け付けない
            if (targets.length === 0 || digit[1] === '5') {
                return;
            }
            const value = digit[1] === '0' ? null : Number(digit[1]);
            // 音声はテイク単位の評価なので、選んだカットを含むテイクにかける
            if (event.shiftKey === true) {
                const takeIds = [...new Set(targets.map(entry => entry.take.takeId))];
                rate(takeIds[0], 'audio', value as RatingValue | null, takeIds);
                return;
            }
            rateCutTargets(targets, value as CutRatingValue | null);
        } else if (event.code === 'KeyX') {
            // 不採用はテイクごと移すので、カットを選んでいる間は誤って押しても何もしない
            event.preventDefault();
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            moveCut(event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1, event.shiftKey);
        } else if (event.key === '[' || event.key === ']') {
            // JIS 配列では [ と ] の物理キーの位置が US 配列と違うので、code ではなく key で判定する
            event.preventDefault();
            moveCut(event.key === '[' ? -1 : 1, false);
        } else if (event.key === 'Enter' && key !== null && isOnButton === false) {
            const entry = cutEntries.value.find(item => item.key === key);
            if (entry !== undefined) {
                event.preventDefault();
                openCutInFlow(entry);
            }
        } else if (event.code === 'Space' && key !== null && isOnButton === false) {
            // macOS の Finder と同じく、Space でフォーカスしているカットをクイックルックで開く
            event.preventDefault();
            isQuickLookOpen.value = true;
        } else if (event.key === '?') {
            event.preventDefault();
            isHelpOpen.value = true;
        }
    };

    // キーボードでの選別 (文字の入力中は受け付けない)
    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (isShortcutTarget(event.target) === false) {
                return;
            }
            // 評価・不採用・見え方の切り替えは、いま表示していて選んでいるテイクにだけかける
            const takeId = keyTargetTakeId();
            const isModified = event.ctrlKey === true || event.metaKey === true;
            // Alt+1〜5 は動画の映像の全体評価の手動の固定にし、Alt+0 で固定を外す
            // macOS の Option+数字は別の文字を入力するため、key ではなく code で判定する
            if (event.altKey === true) {
                const altDigit = /^Digit([0-5])$/.exec(event.code);
                // カット一覧では、誤って全体評価を変えないよう受け付けない
                if (altDigit !== null && isModified === false && event.shiftKey === false && kind === 'video' && view !== 'cuts' && takeId !== null) {
                    event.preventDefault();
                    overrideVideoRating(takeId, altDigit[1] === '0' ? null : Number(altDigit[1]) as RatingValue);
                }
                return;
            }
            // Ctrl/Cmd+A は全選択、Ctrl/Cmd+Z はテイクの操作の取り消しだけを受け持ち、それ以外の修飾付きのキーはブラウザに任せる
            // Ctrl/Cmd+Z とやり直しの Ctrl/Cmd+Shift+Z をブラウザに任せると、フォーカスの外にあるプロンプトの編集までブラウザが戻してしまう
            if (isModified === true) {
                if (event.code === 'KeyA') {
                    event.preventDefault();
                    if (view === 'cuts') {
                        applyCutSelection(EntryListSelection.selectAll(cutEntryKeys.value, cutSnapshot()), false);
                    } else {
                        applySelection(EntryListSelection.selectAll(visibleIds.value, snapshot()), false);
                    }
                } else if (event.code === 'KeyZ') {
                    event.preventDefault();
                    if (event.shiftKey === false) {
                        propsRef.current.onUndo();
                    }
                }
                return;
            }
            if (view === 'cuts') {
                handleCutListKeyDown(event);
                return;
            }
            const digit = (event.shiftKey ? /^Digit([0-3])$/ : /^Digit([0-5])$/).exec(event.code);
            const card = cardOf(takeId);
            // ボタンの上の Enter はそのボタンを押す操作なので、画像の表示の切り替えには使わない
            const isOnButton = event.target instanceof HTMLElement && event.target.closest('button, a') !== null;
            // 画像は評価が1つだけなので、Shift つきの数字 (音声の評価) は受け付けない
            if (digit !== null && (kind === 'video' || event.shiftKey === false)) {
                event.preventDefault();
                if (takeId === null) {
                    return;
                }
                const value = digit[1] === '0' ? null : Number(digit[1]) as RatingValue;
                if (event.shiftKey === true || kind === 'image') {
                    rate(takeId, event.shiftKey === true ? 'audio' : 'video', value);
                } else if (value === 5) {
                    // 動画の素の数字はカットの評価 (4段階) なので、5 には全体評価の付け方を案内する
                    void showSnackbar('info', 'カットの評価は 1〜4 です。映像の全体評価は Alt+数字で固定できます。');
                } else {
                    rateActiveCut(takeId, value);
                }
            } else if (event.code === 'KeyX' && takeId !== null) {
                event.preventDefault();
                toggleRejected(takeId);
            } else if ((event.key === '[' || event.key === ']') && kind === 'video') {
                // JIS 配列では [ と ] の物理キーの位置が US 配列と違うので、code ではなく key で判定する
                event.preventDefault();
                if (takeId !== null) {
                    stepCut(takeId, event.key === '[' ? -1 : 1);
                }
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                move(event.key === 'ArrowUp' ? -1 : 1, event.shiftKey, view === 'grid' ? 'row' : kind === 'image' ? 'card' : 'take');
            } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                move(event.key === 'ArrowLeft' ? -1 : 1, event.shiftKey, 'take');
            } else if (event.code === 'Space' && view === 'grid' && kind === 'video' && takeId !== null && isOnButton === false) {
                event.preventDefault();
                gridPlayingId.value = gridPlayingId.value === takeId ? null : takeId;
            } else if (event.code === 'KeyT' && kind === 'video' && card !== undefined) {
                event.preventDefault();
                const currentMode = cardModes.value.get(card.id) ?? displayMode;
                setCardMode(card.id, currentMode === 'tile' ? 'player' : 'tile');
            } else if (kind === 'image' && event.key === 'Enter' && card !== undefined && isOnButton === false) {
                event.preventDefault();
                singleImageCards.value = new Set(singleImageCards.value).add(card.id);
            } else if (kind === 'image' && event.key === 'Escape' && card !== undefined) {
                const next = new Set(singleImageCards.value);
                next.delete(card.id);
                singleImageCards.value = next;
            } else if (event.key === '?') {
                event.preventDefault();
                isHelpOpen.value = true;
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    });

    // ***** スクロール *****

    // カードが画面に入っている割合を見張る (地図の印・動画の読み込み・スクロール後の選び直しに使う)
    const cardIdsKey = cards.value.map(card => card.id).join(',');
    useEffect(() => {
        const scroller = scrollerRef.current;
        // 絞り込みで消えたカードの割合を残さない (disconnect は通知しないので、新しい observer が見えているカードを通知し直す)
        visibleRatios.value = new Map();
        nearCardIds.value = new Set();
        if (scroller === null) {
            return;
        }
        const observer = view === 'flow'
            ? new IntersectionObserver((entries) => {
                const next = new Map(visibleRatios.peek());
                for (const entry of entries) {
                    const cardId = (entry.target as HTMLElement).dataset.cardId ?? '';
                    if (entry.isIntersecting === true) {
                        next.set(cardId, entry.intersectionRatio);
                    } else {
                        next.delete(cardId);
                    }
                }
                visibleRatios.value = next;
            }, { root: scroller, threshold: [0, 0.25, 0.5, 0.75, 1] })
            : null;
        // 画面に入る少し前からタイルや動画を読み込み、離れたカードは軽量サムネへ戻す (リスト・グリッド共通)
        const nearObserver = new IntersectionObserver((entries) => {
            const next = new Set(nearCardIds.peek());
            for (const entry of entries) {
                const el = entry.target as HTMLElement;
                const id = el.dataset.cardId ?? el.dataset.gridTakeId ?? '';
                if (id === '') continue;
                if (entry.isIntersecting === true) {
                    next.add(id);
                } else {
                    next.delete(id);
                }
            }
            nearCardIds.value = next;
        }, { root: scroller, rootMargin: '80% 0px' });
        const selector = view === 'flow' ? '[data-card-id]' : '[data-grid-take-id]';
        for (const element of scroller.querySelectorAll(selector)) {
            observer?.observe(element);
            nearObserver.observe(element);
        }
        return () => {
            observer?.disconnect();
            nearObserver.disconnect();
        };
    }, [cardIdsKey, view, visibleRatios, nearCardIds]);

    // 画像のセッションでは、画面に見えている要素を見張る (クリックや拡大をしなくても、見たカードを確認済みにするため)
    // グリッドは画像を1枚ずつ並べるので、組の中の並びが変わったときも見張り直す
    const visibleIdsKey = visibleIds.value.join(',');
    useEffect(() => {
        const scroller = scrollerRef.current;
        imageVisibleIds.value = new Set();
        imageVisibleSinceRef.current.clear();
        if (scroller === null || kind !== 'image' || view === 'cuts') {
            return;
        }
        const observer = new IntersectionObserver((entries) => {
            const next = new Set(imageVisibleIds.peek());
            for (const entry of entries) {
                const element = entry.target as HTMLElement;
                const id = element.dataset.cardId ?? element.dataset.gridTakeId ?? '';
                // 半分以上が見えているか、画面より大きいカードなら画面の半分以上を占めていれば、見えているとみなす
                const rootHeight = entry.rootBounds?.height ?? 0;
                const isVisible = entry.isIntersecting === true && (entry.intersectionRatio >= 0.5 || (rootHeight > 0 && entry.intersectionRect.height >= rootHeight * 0.5));
                if (isVisible === true) {
                    if (next.has(id) === false) {
                        next.add(id);
                        imageVisibleSinceRef.current.set(id, Date.now());
                    }
                } else {
                    next.delete(id);
                    imageVisibleSinceRef.current.delete(id);
                }
            }
            imageVisibleIds.value = next;
        }, { root: scroller, threshold: [0, 0.25, 0.5, 0.75, 1] });
        for (const element of scroller.querySelectorAll(view === 'flow' ? '[data-card-id]' : '[data-grid-take-id]')) {
            observer.observe(element);
        }
        return () => observer.disconnect();
    }, [cardIdsKey, visibleIdsKey, view, kind, imageVisibleIds]);

    // 見えたまま一定時間たった画像のうち、完了していてまだ確認していないものを確認済みにする (生成中のものや、絞り込みで隠れたものは対象にしない)
    useSignalEffect(() => {
        if (kind !== 'image') {
            return;
        }
        const visible = imageVisibleIds.value;
        const flowCards = cards.value;
        const takes = takesSignal.value;
        const isFlow = filter.value.view === 'flow';
        const pending = [...visible].flatMap((id) => {
            const elementTakes = isFlow === true ? flowCards.find(card => card.id === id)?.takes ?? [] : takes.filter(take => take.takeId === id);
            const takeIds = elementTakes.filter(take => take.status === 'completed' && take.isUnviewed === true).map(take => take.takeId);
            return takeIds.length > 0 ? [{ id, takeIds }] : [];
        });
        if (pending.length === 0) {
            return;
        }
        const startedAt = Date.now();
        const delay = Math.min(...pending.map(entry => (imageVisibleSinceRef.current.get(entry.id) ?? startedAt) + IMAGE_VIEWED_DWELL_MS - startedAt));
        const timer = window.setTimeout(() => {
            const firedAt = Date.now();
            const due = pending.filter(entry => imageVisibleIds.peek().has(entry.id) && firedAt - (imageVisibleSinceRef.current.get(entry.id) ?? firedAt) >= IMAGE_VIEWED_DWELL_MS);
            // 送れなかったときに同じカードで送り直し続けないよう、送ったカードは見え始めた時刻を今に戻す
            for (const entry of due) {
                imageVisibleSinceRef.current.set(entry.id, firedAt);
            }
            if (due.length > 0) {
                propsRef.current.onMarkViewed?.(due.flatMap(entry => entry.takeIds));
            }
            // まだ時間に達していないカードが残っていれば、もう一度待つ
            imageVisibleIds.value = new Set(imageVisibleIds.peek());
        }, Math.max(0, delay));
        return () => window.clearTimeout(timer);
    });

    // 開いたときは一番下 (最新) を見せる。テイクを指定して開いたときは、そのカードを中央に出す
    useEffect(() => {
        if (hasInitialScrollRef.current === true || cards.peek().length === 0) {
            return;
        }
        hasInitialScrollRef.current = true;
        const initialCard = initialTakeId !== null ? cardOf(initialTakeId) : undefined;
        // 何も選んでいなければ、一番新しいカードを選んでおく (開いてすぐ数字キーで評価できるように)
        if (currentId.peek() === null) {
            const latest = cards.peek().at(-1)!.takes[0].takeId;
            currentId.value = latest;
            selectedIds.value = new Set([latest]);
            propsRef.current.onCurrentTakeChange(latest, false);
        }
        window.requestAnimationFrame(() => {
            if (initialCard !== undefined) {
                revealCard(initialCard.takes[0].takeId, 'instant');
            } else {
                scrollToLatest('instant');
            }
        });
    });

    // 自分で生成したときは、一番下へ送り、そのテイクのカードが届いたら選んで数字キーの対象にする
    // 生成の結果より先に読み直しが届いてカードがもうあることも、後から届くこともあるので、届くまで待つ
    const pendingRevealTakeIdRef = useRef<string | null>(null);
    const revealKeyRef = useRef(revealRequest?.key ?? 0);
    useEffect(() => {
        if (revealRequest !== null && revealKeyRef.current !== revealRequest.key) {
            revealKeyRef.current = revealRequest.key;
            pendingRevealTakeIdRef.current = revealRequest.takeId;
            isAtBottom.value = true;
            window.requestAnimationFrame(() => scrollToLatest('smooth'));
        }
    }, [revealRequest, isAtBottom]);

    // 一番下にいる間に新しいカードが届いたら、一番下に付いていく
    const cardCount = cards.value.length;
    const lastCardCountRef = useRef(cardCount);
    useEffect(() => {
        const pending = pendingRevealTakeIdRef.current;
        if (pending !== null && cardOf(pending) !== undefined) {
            pendingRevealTakeIdRef.current = null;
            applySelection(EntryListSelection.selectSingle(visibleIds.peek(), snapshot(), pending), false);
            window.requestAnimationFrame(() => scrollToLatest('smooth'));
        }
        if (hasInitialScrollRef.current === false || lastCardCountRef.current === cardCount) {
            lastCardCountRef.current = cardCount;
            return;
        }
        lastCardCountRef.current = cardCount;
        if (isAtBottom.peek() === true) {
            window.requestAnimationFrame(() => scrollToLatest('smooth'));
        }
    });

    // 表示を切り替えたら、一番下 (最新) から見せる
    const viewRef = useRef(view);
    useEffect(() => {
        if (viewRef.current !== view) {
            viewRef.current = view;
            window.requestAnimationFrame(() => {
                const takeId = currentId.peek();
                if (takeId !== null && cardOf(takeId) !== undefined) {
                    revealCard(takeId, 'instant');
                } else {
                    scrollToLatest('instant');
                }
            });
        }
    });

    // 選んでいるカードが変わったら、地図の中でも見える位置まで送る
    useSignalEffect(() => {
        const takeId = currentId.value;
        if (takeId === null || mapRef.current === null) {
            return;
        }
        mapRef.current.querySelector(`[data-map-take-id="${takeId}"]`)?.scrollIntoView({ block: 'nearest' });
    });

    /**
     * スクロールが止まったら、選んでいるカードが画面の外に出ていれば、画面の中で最も大きく見えているカードを選び直す
     *
     * 数字キーや X が、見ていないカードにかからないようにするため。複数選択中は選び直さない。
     */
    const handleScrollSettled = () => {
        if (isProgrammaticScrollRef.current === true) {
            isProgrammaticScrollRef.current = false;
            return;
        }
        if (view !== 'flow' || selectedIds.value.size > 1) {
            return;
        }
        const ratios = visibleRatios.value;
        const current = cardOf(currentId.value);
        if (current !== undefined && (ratios.get(current.id) ?? 0) >= 0.5) {
            return;
        }
        const best = [...ratios.entries()].sort((a, b) => b[1] - a[1])[0];
        const bestCard = best !== undefined ? cards.value.find(card => card.id === best[0]) : undefined;
        if (bestCard !== undefined) {
            applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), bestCard.takes[0].takeId), false, false);
        }
    };

    // ***** メニュー *****

    /**
     * テイクの操作のメニューの項目を作る
     *
     * カット一覧から開いたときは、選んでいるカットから導いたテイクを対象にし、どのテイクにかかるかを項目の名前に出す。
     *
     * @param take メニューを開いたテイク
     * @param explicitIds カット一覧から開いたときの対象のテイク
     * @returns メニューの項目
     */
    const menuItemsFor = (take: TakeItem, explicitIds?: string[]): ContextMenuItem[] => {
        const ids = explicitIds ?? targetIdsFor(take.takeId);
        const targets = takesSignal.value.filter(item => ids.includes(item.takeId));
        const count = ids.length;
        const suffix = explicitIds === undefined && count > 1 ? ` (${count} 件)` : '';
        // カット一覧から開いたときは、カットではなく親のテイクにかかる操作だと分かるよう、テイクの名前を頭に付ける
        const subject = explicitIds !== undefined ? `${takeNamesOf(ids)} ` : '';
        const takeSubject = explicitIds !== undefined ? `${formatTakeName(take)} ` : '';
        const isAllRejected = targets.length > 0 && targets.every(item => item.isRejected === true);
        return [
            ...(take.recovery ? [{
                key: 'recover-generation',
                label: take.recovery === 'attach' ? '提供元のジョブ ID を紐付ける' : '取得を再開する',
                icon: 'solar:refresh-circle-linear',
                onAction: () => propsRef.current.onRecoverGeneration?.(take.takeId),
            }] : []),
            // 画像は評価、動画は映像の全体評価の手動の固定
            ...([5, 4] as const).map(value => ({
                key: `rate-${value}`,
                label: kind === 'image'
                    ? `${subject !== '' ? `${subject}の` : ''}評価を★${value}にする${suffix}`
                    : `${subject !== '' ? `${subject}の` : ''}映像の全体評価を★${value}に固定${suffix}`,
                icon: 'solar:star-linear',
                isDisabled: take.status !== 'completed',
                onAction: () => rate(take.takeId, 'video', value, ids),
            })),
            {
                key: 'reject',
                label: isAllRejected === true ? `${subject !== '' ? `${subject}を` : ''}不採用から戻す${suffix}` : `${subject !== '' ? `${subject}を` : ''}不採用にする${suffix}`,
                icon: isAllRejected === true ? 'solar:undo-left-linear' : 'solar:dislike-linear',
                onAction: () => toggleRejected(take.takeId, ids),
            },
            {
                key: 'restore',
                label: `${takeSubject !== '' ? `${takeSubject}の` : ''}${take.version > 0 ? `プロンプトを v${take.version} に戻す` : 'プロンプト・設定を復元'}`,
                icon: 'solar:restart-linear',
                isDisabled: take.sentPrompt === null || propsRef.current.isTakeMatchingDraft?.(take.takeId) === true,
                onAction: () => propsRef.current.onRestorePrompt(take.takeId),
            },
            ...(propsRef.current.onAssignToVCon !== undefined && kind === 'video' ? [{
                key: 'assign-vcon',
                label: 'Vコンテの紐づけカットへ当て込む',
                icon: 'solar:clapperboard-edit-linear',
                isDisabled: take.status !== 'completed' || take.fileUrl === null,
                onAction: () => { void propsRef.current.onAssignToVCon?.(take.takeId); },
            }] : []),
            ...(propsRef.current.onQuickMaterial !== undefined ? [{
                key: 'quick-material',
                label: `${takeSubject !== '' ? `${takeSubject}を` : ''}クイック素材加工 (背景除去・切り抜き)`,
                icon: 'solar:scissors-square-linear',
                isDisabled: take.fileUrl === null,
                onAction: () => propsRef.current.onQuickMaterial?.(take.takeId, 0),
            }] : []),
            { key: 'materials', label: `${takeSubject !== '' ? `${takeSubject}を` : ''}素材ツールで開く`, icon: 'solar:magic-stick-3-linear', isDisabled: take.fileUrl === null, onAction: () => propsRef.current.onOpenInMaterials(take.takeId) },
            {
                key: 'info',
                label: `${takeSubject !== '' ? `${takeSubject}の` : ''}情報を表示`,
                icon: 'solar:info-circle-linear',
                onAction: () => {
                    infoTakeId.value = take.takeId;
                },
            },
        ];
    };
    const menuTake = menu.value === null ? null : takesSignal.value.find(item => item.takeId === menu.value?.takeId) ?? null;
    // 情報のダイアログは開いている間も読み直しの最新の記録を出す
    const infoTake = infoTakeId.value === null ? null : takesSignal.value.find(item => item.takeId === infoTakeId.value) ?? null;

    // ***** 描画 *****

    const approvalsById = new Map(approvals.map(item => [item.takeId, item]));
    const isFiltered = filter.value.rating !== 'all' || filter.value.models.size > 0;
    const emptyMessage = isFiltered === true
        ? '絞り込みに合うテイクはありません。上の絞り込みで条件を変えられます。'
        : 'まだテイクはありません。プロンプトを書いて生成すると、ここに新しいものが下へ並びます。';
    const hasAnalyzedCuts = takesSignal.value.some(take => take.status === 'completed' && take.cuts !== null);
    const cutEmptyMessage = hasAnalyzedCuts === false
        ? 'カットを解析したテイクはまだありません。解析が終わると、ここにカットが並びます。'
        : '絞り込みに合うカットはありません。上の絞り込みで条件を変えられます。';
    const selectedCutEntries = cutEntries.value.filter(entry => selectedCutKeys.value.has(entry.key));
    const isBulkExporting = selectedCutEntries.some(entry => exportingCutKeys.value.has(entry.key));

    /**
     * 絞り込みを変える
     *
     * @param patch 変える項目
     */
    const updateFilter = (patch: Partial<TakeFilter>) => setTakeFilter(sessionId, { ...filter.value, ...patch });

    /**
     * 評価の絞り込みの表示名を求める (画像のセッションは短い名前がある)
     *
     * @param key 評価の絞り込み
     * @returns 表示名
     */
    const ratingLabelOf = (key: RatingFilter): string => {
        const item = RATING_FILTERS.find(filterItem => filterItem.key === key) ?? RATING_FILTERS[0];
        return kind === 'image' ? item.imageLabel ?? item.label : item.label;
    };

    /**
     * 評価の絞り込みの説明を求める (動画の未評価は、いまの範囲に合わせた説明にする)
     *
     * @param item 評価の絞り込みの選択肢
     * @returns 説明
     */
    const ratingDescriptionOf = (item: typeof RATING_FILTERS[number]): string => {
        if (item.key === 'unrated' && kind === 'video') {
            return UNRATED_SCOPES[filter.value.unratedScope].summary;
        }
        return kind === 'image' ? item.imageDescription ?? item.description : item.description;
    };

    const currentRating = filter.value.rating;
    const isRatingFiltered = currentRating !== 'all';
    const isModelFiltered = filter.value.models.size > 0;
    // 動画の未評価は、全カット未評価と一部未評価のどちらを出しているかをボタンにも出す
    const ratingTriggerLabel = currentRating === 'unrated' && kind === 'video'
        ? `未評価・${UNRATED_SCOPES[filter.value.unratedScope].label}`
        : ratingLabelOf(currentRating);
    // モデルが1種類だけのセッションでは絞り込んでも結果が変わらないので、絞り込み中でなければ出さない
    const isModelFilterVisible = modelCounts.value.length >= 2 || isModelFiltered === true;
    const modelTooltip = isModelFiltered === false
        ? 'セッションで使ったモデルでテイクを絞り込みます (複数選べます)'
        : `${[...filter.value.models].join('・')} のテイクだけを出しています`;
    const visibleFeedViews = FEED_VIEWS.filter(item => item.isVideoOnly !== true || kind === 'video');
    const currentFeedView = visibleFeedViews.find(item => item.key === view) ?? visibleFeedViews[0];
    // 補助メニューに入れる操作 (カットのメモの一括展開は動画のリスト表示だけ、キーの一覧はキーボードのある PC だけ)
    const canExpandAllCutMemos = kind === 'video' && view === 'flow';
    const canShowShortcuts = layout === 'desktop';

    /**
     * 結果の並べ方を変える
     *
     * @param next 新しい並べ方
     */
    const changeView = (next: FeedView) => updateFilter({ view: next });

    // 評価の絞り込みのメニュー (人間の評価と採否 → 全体評価と AI との照らし合わせ → 動画の未評価の範囲)
    const ratingMenuSections = [
        { key: 'basic', title: '人間の評価と採否', items: ratingFilters.filter(item => item.group === 'basic') },
        { key: 'condition', title: kind === 'video' ? 'AI との照合・条件' : '条件', items: ratingFilters.filter(item => item.group === 'condition') },
    ];

    const toolbar = (
        <div className={styles['feed-toolbar']}>
            {/* 左: テイクの絞り込み (評価とモデル) */}
            <div className={styles['feed-toolbar__filters']}>
                <div className={styles['feed-toolbar__filter']}>
                    <Dropdown placement="bottom-start">
                        <DropdownTrigger>
                            <Button
                                size="sm"
                                variant="light"
                                className={['control', isRatingFiltered === true ? 'control--active' : '', styles['feed-toolbar__trigger']].join(' ')}
                                aria-label={`評価で絞り込む: ${ratingTriggerLabel}`}
                                startContent={<Icon icon="solar:filter-linear" width="16" className="shrink-0" />}
                                endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="shrink-0 text-app-placeholder" />}
                            >
                                <span className="truncate">
                                    {isRatingFiltered === false && <span className={styles['feed-toolbar__wide']}>評価: </span>}
                                    {ratingTriggerLabel}
                                </span>
                                <span className={styles['feed-toolbar__count']}>{ratingCounts.value.get(currentRating) ?? 0}</span>
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="評価で絞り込む"
                            className="max-w-[340px]"
                            itemClasses={{ description: 'whitespace-normal' }}
                            onAction={(key) => {
                                const value = String(key);
                                // 未評価の範囲の項目は範囲だけを変え、それ以外は評価の絞り込みを変える
                                if (value.startsWith('scope:') === true) {
                                    updateFilter({ unratedScope: value.slice('scope:'.length) as UnratedScope });
                                    return;
                                }
                                updateFilter({ rating: value.slice('rating:'.length) as RatingFilter });
                            }}
                        >
                            {(() => {
                                const visibleSections = ratingMenuSections.filter(section => section.items.length > 0);
                                const hasScopeSection = currentRating === 'unrated' && kind === 'video';
                                return [
                                    ...visibleSections.map((section, index) => {
                                        const isLast = index === visibleSections.length - 1 && hasScopeSection === false;
                                        return (
                                            <DropdownSection
                                                key={section.key}
                                                title={section.title}
                                                showDivider={isLast === false}
                                                classNames={isLast === true ? { base: 'mb-0' } : undefined}
                                            >
                                                {section.items.map((item) => {
                                                    const count = ratingCounts.value.get(item.key) ?? 0;
                                                    return (
                                                        <DropdownItem
                                                            key={`rating:${item.key}`}
                                                            description={ratingDescriptionOf(item)}
                                                            // 該当のない項目は薄くして、件数のある項目を目立たせる
                                                            className={count === 0 ? 'opacity-60' : ''}
                                                            startContent={<Icon icon="solar:check-read-linear" width="16" className={currentRating === item.key ? 'text-app-primary-light' : 'invisible'} />}
                                                            endContent={<span className="tabular-nums text-xs text-app-light">{count}</span>}
                                                        >
                                                            {kind === 'image' ? item.imageLabel ?? item.label : item.label}
                                                        </DropdownItem>
                                                    );
                                                })}
                                            </DropdownSection>
                                        );
                                    }),
                                    // 未評価を選んでいる動画のセッションだけ、全カット未評価と一部未評価を切り替えられる
                                    ...(hasScopeSection === true ? [
                                        <DropdownSection key="scope" title="未評価の範囲" classNames={{ base: 'mb-0' }}>
                                            {(['all', 'partial'] as const).map(scope => (
                                                <DropdownItem
                                                    key={`scope:${scope}`}
                                                    description={UNRATED_SCOPES[scope].summary}
                                                    startContent={<Icon icon="solar:check-read-linear" width="16" className={filter.value.unratedScope === scope ? 'text-app-primary-light' : 'invisible'} />}
                                                >
                                                    {UNRATED_SCOPES[scope].label}
                                                </DropdownItem>
                                            ))}
                                        </DropdownSection>,
                                    ] : []),
                                ];
                            })()}
                        </DropdownMenu>
                    </Dropdown>
                    {isRatingFiltered === true && (
                        <Tooltip content="評価の絞り込みを解除して、すべてのテイクを出します">
                            <Button size="sm" variant="light" isIconOnly className={`control control--active shrink-0 ${styles['feed-toolbar__clear']}`} aria-label="評価の絞り込みを解除" onPress={() => updateFilter({ rating: 'all' })}>
                                <Icon icon="solar:close-circle-linear" width="16" />
                            </Button>
                        </Tooltip>
                    )}
                </div>
                {isModelFilterVisible === true && (
                    <div className={styles['feed-toolbar__filter']}>
                        {/* ドロップダウンのボタンにツールチップを付けるため、外側の箱でホバーを受ける */}
                        <Tooltip content={modelTooltip} placement="bottom">
                            <div className={styles['feed-toolbar__trigger-box']}>
                                <Dropdown placement="bottom-start">
                                    <DropdownTrigger>
                                        <Button
                                            size="sm"
                                            variant="light"
                                            className={['control', isModelFiltered === true ? 'control--active' : '', styles['feed-toolbar__trigger']].join(' ')}
                                            aria-label="モデルで絞り込む"
                                            startContent={<Icon icon="solar:box-minimalistic-linear" width="16" className="shrink-0" />}
                                            endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="shrink-0 text-app-placeholder" />}
                                        >
                                            <span className="truncate">
                                                {filter.value.models.size === 0 ? (
                                                    <>
                                                        <span className={styles['feed-toolbar__wide']}>モデル: すべて</span>
                                                        <span className={styles['feed-toolbar__narrow']}>全モデル</span>
                                                    </>
                                                ) : filter.value.models.size === 1 ? [...filter.value.models][0] : `モデル ${filter.value.models.size}件`}
                                            </span>
                                        </Button>
                                    </DropdownTrigger>
                                    <DropdownMenu
                                        aria-label="モデルで絞り込む"
                                        closeOnSelect={false}
                                        onAction={(key) => {
                                            const value = String(key);
                                            if (value === 'model-all') {
                                                updateFilter({ models: new Set() });
                                                return;
                                            }
                                            // モデルは複数選べる。選んだものをもう一度押すと外す
                                            const label = value.slice('model:'.length);
                                            const next = new Set(filter.value.models);
                                            if (next.has(label) === true) {
                                                next.delete(label);
                                            } else {
                                                next.add(label);
                                            }
                                            updateFilter({ models: next });
                                        }}
                                    >
                                        <DropdownSection aria-label="モデル" classNames={{ base: 'mb-0' }}>
                                            {[
                                                <DropdownItem
                                                    key="model-all"
                                                    startContent={<Icon icon="solar:check-read-linear" width="16" className={isModelFiltered === false ? 'text-app-primary-light' : 'invisible'} />}
                                                    endContent={<span className="tabular-nums text-xs text-app-light">{takesSignal.value.length}</span>}
                                                >
                                                    すべてのモデル (絞り込みを解除)
                                                </DropdownItem>,
                                                ...modelCounts.value.map(([label, count]) => (
                                                    <DropdownItem
                                                        key={`model:${label}`}
                                                        startContent={(
                                                            <Icon
                                                                icon={filter.value.models.has(label) === true ? 'material-symbols:check-box' : 'material-symbols:check-box-outline-blank'}
                                                                width="16"
                                                                className={filter.value.models.has(label) === true ? 'text-app-primary-light' : 'text-app-placeholder'}
                                                            />
                                                        )}
                                                        endContent={<span className="tabular-nums text-xs text-app-light">{count}</span>}
                                                    >
                                                        {label}
                                                    </DropdownItem>
                                                )),
                                            ]}
                                        </DropdownSection>
                                    </DropdownMenu>
                                </Dropdown>
                            </div>
                        </Tooltip>
                        {isModelFiltered === true && (
                            <Tooltip content="モデルの絞り込みを解除して、すべてのモデルのテイクを出します">
                                <Button size="sm" variant="light" isIconOnly className={`control control--active shrink-0 ${styles['feed-toolbar__clear']}`} aria-label="モデルの絞り込みを解除" onPress={() => updateFilter({ models: new Set() })}>
                                    <Icon icon="solar:close-circle-linear" width="16" />
                                </Button>
                            </Tooltip>
                        )}
                    </div>
                )}
            </div>
            {/* 右: 表示の切り替え (プレビューの形・並べ方・補助メニュー) */}
            <div className={styles['feed-toolbar__view']}>
                {/* カット一覧では、プレビューの形の切り替えの位置に、選んだカットをまとめて書き出すボタンを出す */}
                {view === 'cuts' && (
                    <Tooltip content="選んだカットを、単体の MP4 として 05_Export/Cuts にまとめて書き出します">
                        <span className="inline-flex shrink-0">
                            <Button
                                size="sm"
                                variant="solid"
                                color="primary"
                                isLoading={isBulkExporting}
                                isDisabled={selectedCutEntries.length === 0}
                                startContent={isBulkExporting === false ? <Icon icon="solar:file-right-linear" width="16" /> : undefined}
                                onPress={() => void exportCutEntries(selectedCutEntries)}
                            >
                                {selectedCutEntries.length > 0 ? `${selectedCutEntries.length} カットを書き出す` : 'カットを選んで書き出す'}
                            </Button>
                        </span>
                    </Tooltip>
                )}
                {kind === 'video' && view !== 'cuts' && (
                    <ButtonGroup size="sm" variant="light" className={`control-segment shrink-0 ${styles['feed-toolbar__segment']}`} aria-label="プレビューの形">
                        {([
                            ['tile', 'タイル: 全件をタイル画像で俯瞰します。押すと全カードがタイルに戻ります (T)', 'solar:gallery-wide-linear', 'タイル'],
                            ['player', 'プレイヤー: 全カードを動画プレイヤーで表示します (T)', 'solar:play-circle-linear', 'プレイヤー'],
                        ] as const).map(([key, tooltip, icon, label]) => (
                            <Tooltip key={key} content={tooltip}>
                                <Button
                                    aria-pressed={displayMode === key}
                                    startContent={<Icon icon={icon} width="16" />}
                                    onPress={() => {
                                        // グローバルモード切替時は個別展開やグリッド再生も一斉にリセットする
                                        cardModes.value = new Map();
                                        seekTargets.value = new Map();
                                        gridPlayingId.value = null;
                                        updateFilter({ displayMode: key });
                                    }}
                                >
                                    {label}
                                </Button>
                            </Tooltip>
                        ))}
                    </ButtonGroup>
                )}
                {/* 並べ方: 広い幅ではラベル付きのセグメント、狭い幅ではラベル付きのドロップダウン (アイコンだけにはしない) */}
                <ButtonGroup size="sm" variant="light" className={`control-segment shrink-0 ${styles['feed-toolbar__segment']} ${styles['feed-toolbar__layout-segment']}`} aria-label="並べ方">
                    {visibleFeedViews.map(item => (
                        <Tooltip key={item.key} content={`${item.name}: ${item.description}`}>
                            <Button aria-label={item.name} aria-pressed={view === item.key} startContent={<Icon icon={item.icon} width="16" />} onPress={() => changeView(item.key)}>
                                {item.label}
                            </Button>
                        </Tooltip>
                    ))}
                </ButtonGroup>
                <Dropdown placement="bottom-end">
                    <DropdownTrigger>
                        <Button
                            size="sm"
                            variant="light"
                            className={`control ${styles['feed-toolbar__layout-menu']}`}
                            aria-label={`並べ方: ${currentFeedView.name}`}
                            startContent={<Icon icon={currentFeedView.icon} width="16" className="shrink-0" />}
                            endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="shrink-0 text-app-placeholder" />}
                        >
                            {currentFeedView.label}
                        </Button>
                    </DropdownTrigger>
                    <DropdownMenu aria-label="並べ方" itemClasses={{ description: 'whitespace-normal' }} onAction={key => changeView(String(key) as FeedView)}>
                        {visibleFeedViews.map(item => (
                            <DropdownItem
                                key={item.key}
                                description={item.description}
                                startContent={<Icon icon={item.icon} width="16" />}
                                endContent={view === item.key ? <Icon icon="solar:check-read-linear" width="16" className="text-app-primary-light" /> : undefined}
                            >
                                {item.name}
                            </DropdownItem>
                        ))}
                    </DropdownMenu>
                </Dropdown>
                {(canExpandAllCutMemos === true || canShowShortcuts === true) && (
                    <Tooltip content={canShowShortcuts === true ? 'その他の表示の操作 (カットのメモの展開・キーボードショートカット)' : 'その他の表示の操作 (カットのメモの展開)'}>
                        <div className={styles['feed-toolbar__trigger-box']}>
                            <Dropdown placement="bottom-end">
                                <DropdownTrigger>
                                    <Button size="sm" variant="light" isIconOnly className={`control-ghost ${styles['feed-toolbar__more']}`} aria-label="その他の表示の操作">
                                        <Icon icon="solar:menu-dots-bold" width="18" />
                                        {/* 全カードのカットのメモを展開している間は、補助メニューに印を出して状態を見えるようにする */}
                                        {canExpandAllCutMemos === true && isAllCutMemosExpanded.value === true && <span className={styles['feed-toolbar__more-dot']} />}
                                    </Button>
                                </DropdownTrigger>
                                <DropdownMenu
                                    aria-label="その他の表示の操作"
                                    itemClasses={{ description: 'whitespace-normal' }}
                                    onAction={(key) => {
                                        if (key === 'expand-cut-memos') {
                                            isAllCutMemosExpanded.value = isAllCutMemosExpanded.value === false;
                                            return;
                                        }
                                        isHelpOpen.value = true;
                                    }}
                                >
                                    {[
                                        ...(canExpandAllCutMemos === true ? [
                                            <DropdownItem
                                                key="expand-cut-memos"
                                                description="選んでいないカードのカット評価とメモも開いて並べます"
                                                startContent={<Icon icon="solar:list-arrow-down-linear" width="16" />}
                                                endContent={isAllCutMemosExpanded.value === true ? <Icon icon="solar:check-read-linear" width="16" className="text-app-primary-light" /> : undefined}
                                            >
                                                全カードのカットメモを展開
                                            </DropdownItem>,
                                        ] : []),
                                        ...(canShowShortcuts === true ? [
                                            <DropdownItem key="shortcuts" startContent={<Icon icon="solar:keyboard-linear" width="16" />} endContent={<Kbd>?</Kbd>}>
                                                キーボードショートカット
                                            </DropdownItem>,
                                        ] : []),
                                    ]}
                                </DropdownMenu>
                            </Dropdown>
                        </div>
                    </Tooltip>
                )}
            </div>
        </div>
    );

    const flow = (
        <div className={styles['feed-flow']}>
            {cards.value.length === 0 && <p className={styles['feed__empty']}>{emptyMessage}</p>}
            {cards.value.map((card) => {
                const focusTake = card.takes.find(take => take.takeId === currentId.value) ?? card.takes.find(take => selectedIds.value.has(take.takeId)) ?? card.takes[0];
                const isCurrent = card.takes.some(take => take.takeId === currentId.value);
                return (
                    <MemoTakeCard
                        key={card.id}
                        takes={card.takes}
                        kind={kind}
                        focusTake={focusTake}
                        isCurrent={isCurrent}
                        selectedIds={selectedIds.value}
                        mode={cardModes.value.get(card.id) ?? displayMode}
                        seekTarget={seekTargets.value.get(card.id) ?? null}
                        isSingleImage={singleImageCards.value.has(card.id)}
                        isOnScreen={nearCardIds.value.has(card.id)}
                        // 生成中のカードだけが経過時間で描き直す
                        now={card.takes.some(isRunning) === true ? now.value : 0}
                        approval={approvalsById.get(card.takes[0].takeId) ?? null}
                        budget={budget}
                        finalizeOptions={props.finalizeOptions.get(focusTake.takeId) ?? NO_FINALIZE_OPTIONS}
                        layout={layout}
                        onSelect={(event, takeId) => handleSelect(event, takeId, false)}
                        onModeChange={(mode, seekTarget) => setCardMode(card.id, mode, seekTarget)}
                        onSeekDone={() => {
                            const next = new Map(seekTargets.value);
                            next.delete(card.id);
                            seekTargets.value = next;
                        }}
                        onSingleImageChange={(isSingle) => {
                            const next = new Set(singleImageCards.value);
                            if (isSingle === true) {
                                next.add(card.id);
                                const unviewedIds = card.takes.filter(take => take.isUnviewed === true).map(take => take.takeId);
                                if (unviewedIds.length > 0) {
                                    propsRef.current.onMarkViewed?.(unviewedIds);
                                }
                            } else {
                                next.delete(card.id);
                            }
                            singleImageCards.value = next;
                        }}
                        onRate={(axis, value) => rate(focusTake.takeId, axis, value)}
                        onToggleRejected={() => toggleRejected(focusTake.takeId)}
                        onRestorePrompt={() => propsRef.current.onRestorePrompt(focusTake.takeId)}
                        isMatchingDraft={propsRef.current.isTakeMatchingDraft?.(focusTake.takeId) === true}
                        onOpenMenu={(position, takeId) => {
                            menu.value = { takeId: takeId ?? focusTake.takeId, position };
                        }}
                        onOpenInfo={() => {
                            infoTakeId.value = focusTake.takeId;
                        }}
                        onOpenInMaterials={() => propsRef.current.onOpenInMaterials(focusTake.takeId)}
                        onQuickMaterial={propsRef.current.onQuickMaterial !== undefined
                            ? seconds => propsRef.current.onQuickMaterial?.(focusTake.takeId, seconds)
                            : undefined}
                        onCaptureFrame={(seconds, isChoosing) => propsRef.current.onCaptureFrame(focusTake.takeId, seconds, isChoosing)}
                        onMemoChange={(takeId, memo, field) => propsRef.current.onMemoChange(takeId, memo, field)}
                        onFinalize={resolution => propsRef.current.onFinalize(focusTake.takeId, resolution)}
                        onApprove={() => propsRef.current.onApprove(card.takes[0].takeId)}
                        onCancel={() => propsRef.current.onCancel(card.takes[0].takeId)}
                        onMarkViewed={takeIds => propsRef.current.onMarkViewed?.(takeIds)}
                        selectedCutId={selectedCutIds.value.get(focusTake.takeId) ?? null}
                        isCutsExpanded={isAllCutMemosExpanded.value}
                        onSelectCut={(cutId, options) => selectCutInCard(card.id, focusTake, cutId, options.shouldPlay)}
                        onActiveCutChange={cutId => selectCut(focusTake.takeId, cutId)}
                        onRateCut={(cutId, value) => {
                            const cut = focusTake.cuts?.find(item => item.cutId === cutId);
                            if (cut !== undefined) {
                                rateCutTargets([{ take: focusTake, cut }], value);
                            }
                        }}
                        onCutMemoChange={(cutId, memo) => propsRef.current.onCutMemoChange(focusTake.takeId, cutId, memo)}
                        loopCutId={loopCutIds.value.get(focusTake.takeId) ?? null}
                        onLoopCut={cutId => setLoopCut(focusTake.takeId, cutId)}
                        onExportCuts={cutIds => propsRef.current.onExportCuts(cutIds.map(cutId => ({ takeId: focusTake.takeId, cutId })))}
                    />
                );
            })}
        </div>
    );

    const grid = (
        <div
            data-feed-grid
            className={styles['feed-grid']}
            role="listbox"
            aria-multiselectable="true"
            aria-label="テイク"
            onClick={(event) => {
                if (event.target === event.currentTarget) {
                    applySelection(EntryListSelection.clearSelection(snapshot()), false);
                }
            }}
        >
            {cards.value.length === 0 && <p className={styles['feed__empty']}>{emptyMessage}</p>}
            {cards.value.flatMap(card => card.takes).map((take) => {
                const isGridPlaying = gridPlayingId.value === take.takeId;
                const loopCutId = loopCutIds.value.get(take.takeId);
                return (
                    <GridItem
                        key={take.takeId}
                        take={take}
                        kind={kind}
                        displayMode={displayMode}
                        isPlaying={isGridPlaying}
                        isOnScreen={nearCardIds.value.has(take.takeId)}
                        now={now.value}
                        isSelected={selectedIds.value.has(take.takeId)}
                        isCurrent={take.takeId === currentId.value}
                        onClick={(event) => {
                            // Finder 型の選択のみ行い、クリックで勝手に音声付き動画が複数同時再生されないようにする
                            handleSelect(event, take.takeId, false);
                        }}
                        onTogglePlay={() => {
                            // 再生するテイクを選んでおき、数字キーの評価が再生中のテイクとカットにかかるようにする
                            if (isGridPlaying === false && (currentId.value !== take.takeId || selectedIds.value.size !== 1)) {
                                applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), take.takeId), false);
                            }
                            gridPlayingId.value = isGridPlaying === true ? null : take.takeId;
                        }}
                        loopCut={loopCutId !== undefined ? take.cuts?.find(cut => cut.cutId === loopCutId) ?? null : null}
                        onTimeChange={take.cuts !== null && take.status === 'completed' ? (seconds) => {
                            // グリッドでも再生位置が属するカットを選び、数字キーの評価の対象にする
                            const cut = findCutAt(take.cuts ?? [], seconds);
                            if (cut !== undefined) {
                                selectCut(take.takeId, cut.cutId);
                            }
                        } : undefined}
                        onLoopExit={() => setLoopCut(take.takeId, null)}
                        // 2回押すと、リスト表示に戻ってそのカードを中央に出す
                        onOpen={() => {
                            gridPlayingId.value = null;
                            updateFilter({ view: 'flow' });
                        }}
                        onRate={value => rate(take.takeId, 'video', value)}
                        onToggleRejected={() => toggleRejected(take.takeId)}
                        onOpenMenu={(position) => {
                            menu.value = { takeId: take.takeId, position };
                        }}
                        onMarkViewed={takeIds => propsRef.current.onMarkViewed?.(takeIds)}
                    />
                );
            })}
        </div>
    );

    // クイックルックで見せるカット (カット一覧でフォーカスしている行) の一覧の中の位置
    const quickLookIndex = currentCutKey.value !== null ? cutEntryKeys.value.indexOf(currentCutKey.value) : -1;

    const cutList = (
        <div
            className={styles['cut-list']}
            role="listbox"
            aria-multiselectable="true"
            aria-label="カット"
            onClick={(event) => {
                if (event.target === event.currentTarget) {
                    applyCutSelection(EntryListSelection.clearSelection(cutSnapshot()), false);
                }
            }}
        >
            {cutEntries.value.length === 0 && <p className={styles['feed__empty']}>{cutEmptyMessage}</p>}
            {cutEntries.value.map(entry => (
                <CutListRow
                    key={entry.key}
                    take={entry.take}
                    cut={entry.cut}
                    isSelected={selectedCutKeys.value.has(entry.key)}
                    isCurrent={currentCutKey.value === entry.key}
                    isExporting={exportingCutKeys.value.has(entry.key)}
                    onClick={event => handleCutSelect(event, entry.key)}
                    onQuickLook={() => {
                        // Shift や Ctrl を押したままのダブルクリックでも、押した行を見せる
                        if (currentCutKey.value !== entry.key) {
                            applyCutSelection(EntryListSelection.selectSingle(cutEntryKeys.value, cutSnapshot(), entry.key), false);
                        }
                        isQuickLookOpen.value = true;
                    }}
                    onOpenInFlow={() => openCutInFlow(entry)}
                    onRate={value => rateCutTargets(cutTargetsFor(entry.key), value)}
                    // 行の書き出しボタンは表示どおりその行の1カットだけを書き出す (まとめて書き出すのは上部の帯のボタン)
                    onExport={() => void exportCutEntries([entry])}
                    // スマホはタッチで修飾キーを使えないので、チェックボックスでカットを選択に足し引きする
                    onToggleSelected={layout === 'mobile' ? () => applyCutSelection(EntryListSelection.toggleAdditive(cutEntryKeys.value, cutSnapshot(), entry.key), false) : undefined}
                    onContextMenu={(event) => {
                        event.preventDefault();
                        // 選択の外を右クリックしたときは、その1件だけを選んでからテイクのメニューを開く (Finder と同じ)
                        // macOS の Ctrl+クリックも右クリックとして届くので、修飾キーで選択を足し引きしない
                        if (selectedCutKeys.value.has(entry.key) === false) {
                            applyCutSelection(EntryListSelection.selectSingle(cutEntryKeys.value, cutSnapshot(), entry.key), false);
                        }
                        // テイクの操作は、グリッドやリストの選択ではなく、いま選んでいるカットを含むテイクにかける
                        const targetIds = [...new Set(cutTargetsFor(entry.key).map(target => target.take.takeId))];
                        menu.value = { takeId: entry.take.takeId, position: { x: event.clientX, y: event.clientY }, targetIds };
                    }}
                />
            ))}
        </div>
    );

    return (
        <div className={[styles['take-panel'], styles[`take-panel--${layout}`]].join(' ')}>
            {toolbar}
            {props.toolbarDrawer}
            <div className={styles['take-panel__body']}>
                <div className={styles['take-panel__feed']}>
                    <div
                        ref={scrollerRef}
                        className={`${styles['take-panel__scroller']} scrollbar-thin`}
                        onScroll={(event) => {
                            const target = event.currentTarget;
                            isAtBottom.value = target.scrollHeight - target.scrollTop - target.clientHeight < BOTTOM_THRESHOLD_PX;
                            if (settleTimerRef.current !== null) {
                                window.clearTimeout(settleTimerRef.current);
                            }
                            settleTimerRef.current = window.setTimeout(() => {
                                settleTimerRef.current = null;
                                handleScrollSettled();
                            }, SCROLL_SETTLE_MS);
                        }}
                    >
                        {view === 'flow' ? flow : view === 'grid' ? grid : cutList}
                    </div>
                    {/* 上へ戻って最新が見えていないときだけ、一番下へ戻る口を出す */}
                    {isAtBottom.value === false && cards.value.length > 0 && view !== 'cuts' && (
                        <div className={styles['take-panel__latest-wrapper']}>
                            <Button
                                size="sm"
                                radius="full"
                                className={styles['take-panel__latest']}
                                endContent={<Icon icon="solar:arrow-down-linear" width="16" />}
                                onPress={() => {
                                    scrollToLatest('smooth');
                                    const latest = cards.value.at(-1)?.takes[0].takeId;
                                    if (latest !== undefined && view === 'flow') {
                                        applySelection(EntryListSelection.selectSingle(visibleIds.value, snapshot(), latest), false);
                                    }
                                }}
                            >
                                最新へ
                            </Button>
                        </div>
                    )}
                </div>
                {layout === 'desktop' && view === 'flow' && (
                    <TakeMap
                        cards={cards.value}
                        kind={kind}
                        now={now.value}
                        selectedIds={selectedIds.value}
                        currentId={currentId.value}
                        visibleRatios={visibleRatios.value}
                        mapRef={mapRef}
                        onItemClick={(event, takeId) => handleSelect(event, takeId, true)}
                        onBackgroundClick={() => applySelection(EntryListSelection.clearSelection(snapshot()), false)}
                        onOpenMenu={(takeId, position) => {
                            menu.value = { takeId, position };
                        }}
                    />
                )}
            </div>

            <ContextMenu
                position={menu.value?.position ?? null}
                ariaLabel={menuTake !== null ? `${formatTakeName(menuTake)} の操作` : 'テイクの操作'}
                items={menuTake !== null ? menuItemsFor(menuTake, menu.value?.targetIds) : []}
                onClose={() => {
                    menu.value = null;
                }}
            />

            <CutQuickLookModal
                isOpen={isQuickLookOpen.value === true && view === 'cuts'}
                entry={quickLookIndex !== -1 ? cutEntries.value[quickLookIndex] : null}
                position={quickLookIndex !== -1 ? { index: quickLookIndex + 1, total: cutEntries.value.length } : null}
                onRate={(value) => {
                    if (currentCutKey.value !== null) {
                        rateCutTargets(cutTargetsFor(currentCutKey.value), value);
                    }
                }}
                onOpenInFlow={() => {
                    if (quickLookIndex !== -1) {
                        openCutInFlow(cutEntries.value[quickLookIndex]);
                    }
                }}
                onListKeyDown={handleCutListKeyDown}
                onClose={() => {
                    isQuickLookOpen.value = false;
                }}
            />

            <TakeInfoModal
                take={infoTake}
                kind={kind}
                onClose={() => {
                    infoTakeId.value = null;
                }}
            />

            <AppModal
                isOpen={isHelpOpen.value}
                size="2xl"
                scrollBehavior="inside"
                onOpenChange={(isOpen) => {
                    isHelpOpen.value = isOpen;
                }}
            >
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:keyboard-linear" width="22" />
                        キーボードショートカット
                    </ModalHeader>
                    <ModalBody className="pb-6">
                        <div className={styles['shortcut-groups']}>
                            {(kind === 'image' ? IMAGE_KEYBOARD_SHORTCUT_GROUPS : KEYBOARD_SHORTCUT_GROUPS).map(group => (
                                <section key={group.title} className={styles['shortcut-group']}>
                                    <h3 className={styles['shortcut-group__title']}>
                                        <Icon icon={group.icon} width="16" />
                                        {group.title}
                                    </h3>
                                    <dl className={styles['shortcut-list']}>
                                        {group.items.map(shortcut => (
                                            <div key={shortcut.description} className={styles['shortcut-list__row']}>
                                                <dd>{shortcut.description}</dd>
                                                <dt className="flex shrink-0 items-center gap-1">{shortcut.keys.map(key => <Kbd key={key}>{key}</Kbd>)}</dt>
                                            </div>
                                        ))}
                                    </dl>
                                </section>
                            ))}
                        </div>
                    </ModalBody>
                </ModalContent>
            </AppModal>
        </div>
    );
}


// ***** グリッドの表示 *****

interface GridItemProps {
    take: TakeItem;
    kind: SessionKind;
    displayMode: TakeDisplayMode;
    isPlaying: boolean;
    isOnScreen: boolean;
    now: number;
    isSelected: boolean;
    isCurrent: boolean;
    onClick: (event: React.MouseEvent) => void;
    onTogglePlay: () => void;
    onOpen: () => void;
    onRate: (value: RatingValue) => void;
    onToggleRejected: () => void;
    onOpenMenu: (position: ContextMenuPosition) => void;
    onMarkViewed?: (takeIds: string[]) => void;
    /** 繰り返し再生するカット (押して選んだカット。なければ null) */
    loopCut: TakeCutItem | null;
    /** 再生位置 (秒) が変わったときに呼ぶ (カット解析が済んだ完了済みの動画だけ) */
    onTimeChange?: (seconds: number) => void;
    /** 繰り返しているカットの外へ利用者が移ったときに呼ぶ */
    onLoopExit: () => void;
}

/**
 * グリッドの表示の1件 (タイルモード時はタイル画像、プレイヤーモード時は代表サムネイルを出し、再生ボタンまたは Space キーで同時に1本だけ消音再生できる)
 */
function GridItem({ take, kind, displayMode, isPlaying, isOnScreen, now, isSelected, isCurrent, onClick, onTogglePlay, onOpen, onRate, onToggleRejected, onOpenMenu, onMarkViewed, loopCut, onTimeChange, onLoopExit }: GridItemProps) {
    const longPressHandlers = useLongPress(onOpenMenu);
    const statusBadge = takeStatusBadge(take, now);
    const isShowingVideo = kind === 'video' && isPlaying === true && isOnScreen === true && take.fileUrl !== null;
    const imageSrc = kind === 'video' && displayMode === 'tile' && isOnScreen === true && take.tile !== null
        ? take.tile.url
        : take.thumbnailUrl;
    // 生成設定のまとめはホバーで出さない (上端の項目で開くと上部の帯を覆うため)。詳細は三点メニューの「情報を表示」で開く
    return (
        <div
            data-grid-take-id={take.takeId}
            role="option"
            aria-selected={isSelected}
            aria-label={formatTakeName(take)}
            tabIndex={-1}
            className={[
                styles['grid-item'],
                isCurrent === true ? styles['grid-item--current'] : '',
                isSelected === true ? styles['grid-item--selected'] : '',
                take.isRejected === true ? styles['grid-item--rejected'] : '',
            ].join(' ')}
            style={{ aspectRatio: kind === 'image' ? undefined : '16 / 9' }}
            onClick={onClick}
            onDoubleClick={onOpen}
            onKeyDown={() => undefined}
            onContextMenu={(event) => {
                event.preventDefault();
                onOpenMenu({ x: event.clientX, y: event.clientY });
            }}
            {...longPressHandlers}
        >
            {isShowingVideo === true ? (
                <VideoPlayer
                    src={take.fileUrl!}
                    poster={take.thumbnailUrl ?? undefined}
                    autoPlay
                    defaultMuted
                    compact
                    onTimeChange={onTimeChange}
                    loopSegment={loopCut !== null ? { id: loopCut.cutId, startSec: loopCut.startSec, endSec: loopCut.endSec } : null}
                    onLoopSegmentExit={onLoopExit}
                    onPlay={() => {
                        if (take.isUnviewed === true) {
                            onMarkViewed?.([take.takeId]);
                        }
                    }}
                />
            ) : imageSrc !== null ? (
                <img
                    src={imageSrc}
                    alt=""
                    draggable={false}
                    loading="lazy"
                    decoding="async"
                    className={styles['grid-item__image']}
                />
            ) : null}
            <span className={styles['grid-item__number']}>{formatTakeName(take).replace('Take', '')}</span>
            {take.status === 'completed' && (
                <div className={styles['grid-item__quick']} onClick={(event) => event.stopPropagation()}>
                    {kind === 'video' && take.fileUrl !== null && (
                        <Tooltip content={isShowingVideo === true ? 'サムネイルへ戻す (Space)' : 'この場で消音再生 (Space)'}>
                            <button
                                type="button"
                                className={[
                                    styles['grid-item__quick-btn'],
                                    isShowingVideo === true ? styles['grid-item__quick-btn--on'] : '',
                                ].join(' ')}
                                aria-label={isShowingVideo === true ? '再生を止める' : 'この場で再生'}
                                onClick={onTogglePlay}
                            >
                                <Icon icon={isShowingVideo === true ? 'solar:stop-bold' : 'solar:play-bold'} width="13" />
                            </button>
                        </Tooltip>
                    )}
                    {([1, 2, 3, 4, 5] as const).map(value => (
                        <Tooltip key={value} content={`評価 ★${value}`}>
                            <button
                                type="button"
                                className={[
                                    styles['grid-item__quick-btn'],
                                    (take.ratings.video ?? 0) >= value ? styles['grid-item__quick-btn--on'] : '',
                                ].join(' ')}
                                aria-label={`評価 ${value}`}
                                onClick={() => onRate(value)}
                            >
                                <Icon icon={(take.ratings.video ?? 0) >= value ? 'solar:star-bold' : 'solar:star-linear'} width="13" />
                            </button>
                        </Tooltip>
                    ))}
                    <Tooltip content={take.isRejected === true ? '不採用から戻す' : '不採用にする'}>
                        <button
                            type="button"
                            className={[
                                styles['grid-item__quick-btn'],
                                take.isRejected === true ? styles['grid-item__quick-btn--danger'] : '',
                            ].join(' ')}
                            aria-label={take.isRejected === true ? '不採用から戻す' : '不採用にする'}
                            onClick={onToggleRejected}
                        >
                            <Icon icon="solar:dislike-linear" width="13" />
                        </button>
                    </Tooltip>
                </div>
            )}
            {statusBadge !== null && (
                <span className={styles['grid-item__status']}>
                    <Icon icon={statusBadge.icon} width="18" />
                    {statusBadge.label}
                </span>
            )}
            {/* 生成した時刻と所要時間は、評価の印と重ならないよう下端の帯に常に出す */}
            {isShowingVideo === false && <TakeTimeStamp take={take} now={now} className={styles['grid-item__footer']} />}
            {isRunning(take) === true && <GenerationProgress take={take} now={now} isCompact />}
            <RatingBadges take={take} />
        </div>
    );
}

/**
 * 縮小画像の隅に出す、付けた評価・下書き・メモの小さな印
 */
function RatingBadges({ take }: { take: TakeItem }) {
    const hasMemo = take.memo !== '' || take.agentMemo !== '';
    if (take.isDraft === false && take.ratings.video === null && take.ratings.audio === null && hasMemo === false) {
        return null;
    }
    return (
        <span className={styles['take-badges']}>
            {take.isDraft === true && <span className={styles['take-badges__badge']}>Draft</span>}
            {take.ratings.video !== null && <span className={styles['take-badges__badge']}><Icon icon="solar:star-bold" width="10" />{take.ratings.video}</span>}
            {take.ratings.audio !== null && <span className={styles['take-badges__badge']}><Icon icon="solar:volume-loud-linear" width="10" />{take.ratings.audio}</span>}
            {hasMemo && <span className={styles['take-badges__badge']}><Icon icon="solar:notes-linear" width="10" /></span>}
        </span>
    );
}


// ***** 地図 *****

interface TakeMapProps {
    cards: Card[];
    kind: SessionKind;
    now: number;
    selectedIds: ReadonlySet<string>;
    currentId: string | null;
    visibleRatios: ReadonlyMap<string, number>;
    mapRef: React.RefObject<HTMLDivElement | null>;
    onItemClick: (event: React.MouseEvent, takeId: string) => void;
    onBackgroundClick: () => void;
    onOpenMenu: (takeId: string, position: ContextMenuPosition) => void;
}

/**
 * 右端の地図: 番号付きの縮小画像を縦に並べ、押すとそのカードへ飛ぶ
 *
 * いま画面に入っているカードに印を付ける。Shift・Ctrl で Finder と同じように複数選んで、評価と不採用をまとめてかけられる。
 */
function TakeMap({ cards, kind, now, selectedIds, currentId, visibleRatios, mapRef, onItemClick, onBackgroundClick, onOpenMenu }: TakeMapProps) {
    return (
        <nav
            ref={mapRef}
            className={`${styles['take-map']} scrollbar-thin`}
            aria-label="テイクの地図"
            onClick={(event) => {
                if (event.target === event.currentTarget) {
                    onBackgroundClick();
                }
            }}
        >
            {cards.map(card => (
                <div key={card.id} className={[styles['take-map__card'], visibleRatios.has(card.id) === true ? styles['take-map__card--visible'] : ''].join(' ')}>
                    <span className={styles['take-map__number']}>{String(card.takes[0].number).padStart(2, '0')}</span>
                    <div className={[styles['take-map__cells'], card.takes.length > 1 ? styles['take-map__cells--group'] : ''].join(' ')}>
                        {card.takes.map(take => (
                            <MapItem
                                key={take.takeId}
                                take={take}
                                kind={kind}
                                now={now}
                                isSelected={selectedIds.has(take.takeId)}
                                isCurrent={take.takeId === currentId}
                                onClick={event => onItemClick(event, take.takeId)}
                                onOpenMenu={position => onOpenMenu(take.takeId, position)}
                            />
                        ))}
                    </div>
                </div>
            ))}
        </nav>
    );
}

/**
 * 地図の1件の縮小画像
 */
function MapItem({ take, kind, now, isSelected, isCurrent, onClick, onOpenMenu }: { take: TakeItem; kind: SessionKind; now: number; isSelected: boolean; isCurrent: boolean; onClick: (event: React.MouseEvent) => void; onOpenMenu: (position: ContextMenuPosition) => void }) {
    const statusBadge = takeStatusBadge(take, now);
    return (
        // 地図のツールチップはテイクの名前とモデルの1行に留め、隣のカードや上部の帯を覆わないようにする
        <Tooltip content={`${formatTakeName(take)}${take.modelLabel !== '' ? ` · ${take.modelLabel}` : ''}`} placement="left" delay={400} closeDelay={0}>
            <button
                type="button"
                data-map-take-id={take.takeId}
                aria-label={`${formatTakeName(take)} へ移る`}
                aria-pressed={isSelected}
                className={[
                    styles['map-item'],
                    kind === 'video' ? styles['map-item--video'] : '',
                    isCurrent === true ? styles['map-item--current'] : '',
                    isSelected === true ? styles['map-item--selected'] : '',
                    take.isRejected === true ? styles['map-item--rejected'] : '',
                ].join(' ')}
                onClick={onClick}
                onContextMenu={(event) => {
                    event.preventDefault();
                    onOpenMenu({ x: event.clientX, y: event.clientY });
                }}
            >
                {take.thumbnailUrl !== null && <img src={take.thumbnailUrl} alt="" draggable={false} loading="lazy" className={styles['map-item__image']} />}
                {statusBadge !== null && (
                    <span className={styles['map-item__status']}>
                        <Icon icon={statusBadge.icon} width="14" />
                    </span>
                )}
                {isRunning(take) === true && <GenerationProgress take={take} now={now} isCompact />}
                <RatingBadges take={take} />
            </button>
        </Tooltip>
    );
}
