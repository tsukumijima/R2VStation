import { Button, ButtonGroup, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Progress, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { memo, useEffect, useRef } from 'react';

import { formatTakeName } from '~/components/GenerateViewModels';
import { AutoGrowTextarea, TakeCutsSection, findCutAt, toVideoSegments } from '~/components/TakeCuts';
import { TakeSettingChips, TakeTimeStamp } from '~/components/TakeMeta';
import { TwoStepButton } from '~/components/TwoStepButton';
import { VideoPlayer } from '~/components/VideoPlayer';
import { showSnackbar } from '~/contexts/snackbar';
import { useLongPress } from '~/hooks/useLongPress';
import { elapsedSecondsSince } from '~/utils/dateTime';
import { formatEstimate, formatJpy, formatPrice } from '~/utils/PromptDoc';

import styles from './TakeCard.module.scss';

import type { ReactNode } from 'react';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { ApprovalItem, CutRatingValue, FinalizeOption, MonthlyBudget, RatingAxis, RatingValue, SessionKind, TakeCutItem, TakeItem } from '~/components/GenerateViewModels';


/** 評価の段階の名前 */
const AUDIO_RATING_LABELS = {
    1: '部分的に使える',
    2: '使える',
    3: '本命',
};
const VIDEO_RATING_LABELS: Record<RatingValue, string> = {
    1: '微妙',
    2: '部分的に使える',
    3: '使える',
    4: 'とても良い',
    5: '本命',
};

/** メモを保存するまでの待ち時間 (ミリ秒) */
const MEMO_SAVE_DEBOUNCE_MS = 600;

/** タイル画像の1フレームの下に付く時刻の帯の、フレームの幅に対する比 (サーバーのタイルの描き方と同じ値) */
const TILE_CAPTION_RATIO = 0.15;

/** タイル画像の時刻の帯の最小の高さ (px。サーバーのタイルの描き方と同じ値) */
const TILE_CAPTION_MIN_PX = 20;

/** タイル画像の大きさの上限 (サーバーのタイルの描き方と同じ値) */
const TILE_CANVAS_LIMITS = { width: 7680, height: 4320, pixels: 7680 * 4320 };


/** カードの本体の見え方 (動画はプレイヤーかタイル、画像は組の分割か選んだ1枚) */
export type CardMode = 'tile' | 'player';

/** プレイヤーで移る時刻 (記録された秒数か、記録のない古いタイルで近似した動画の長さに対する割合)。shouldPlay なら移った後に再生する */
export type SeekTarget = ({ seconds: number } | { fraction: number }) & { shouldPlay?: boolean };

interface TakeCardProps {
    /** カードに載せるテイク (動画は1本、画像は同時に作った組の全部) */
    takes: TakeItem[];
    kind: SessionKind;
    /** 見出しと下の操作がかかるテイク (画像の組では選んでいる1枚、ほかは先頭) */
    focusTake: TakeItem;
    /** いま選んでいるカードか (キー操作の対象) */
    isCurrent: boolean;
    /** 選ばれているテイク (複数選択中の操作の件数と、画像の組の中の印に使う) */
    selectedIds: ReadonlySet<string>;
    /** 本体の見え方 (動画のプレイヤーかタイル) */
    mode: CardMode;
    /** タイルのフレームを押したときに移る時刻。移り終えたら null */
    seekTarget: SeekTarget | null;
    /** 画像の組で、選んだ1枚だけを大きく見ているか */
    isSingleImage: boolean;
    /** 画面かその近くに入っているか (離れたカードはタイル画像も動画も読み込まず、縮小画像だけを出す) */
    isOnScreen: boolean;
    now: number;
    /** 承認待ちと待ち行列のテイクの、送る内容と見積もり (それ以外は null) */
    approval: ApprovalItem | null;
    budget: MonthlyBudget | null;
    /** 下書きのテイクの本生成の選択肢 (選んでいる下書きのカードだけに渡す) */
    finalizeOptions: FinalizeOption[];
    layout: 'desktop' | 'mobile';
    onSelect: (event: React.MouseEvent, takeId: string) => void;
    onModeChange: (mode: CardMode, seekTarget?: SeekTarget) => void;
    onSeekDone: () => void;
    onSingleImageChange: (isSingle: boolean) => void;
    onRate: (axis: RatingAxis, value: RatingValue) => void;
    onToggleRejected: () => void;
    onRestorePrompt: () => void;
    /** 現在のフォームの下書きがこのテイクの復元内容と完全一致するか */
    isMatchingDraft?: boolean;
    /** メニューを開く (対象を省くと、カードで選んでいるテイク) */
    onOpenMenu: (position: ContextMenuPosition, takeId?: string) => void;
    /** 生成設定・時刻・料金などの詳細のダイアログを開く (三点メニューの「情報を表示」と同じ) */
    onOpenInfo: () => void;
    onOpenInMaterials: () => void;
    /** ページ遷移なしでクイック素材加工モーダル (フレーム切り出し＋背景除去 / SAM 3.1) を開く */
    onQuickMaterial?: (seconds: number) => void;
    /** いまの時刻のフレームを切り出す (isChoosing なら置き場所を選んでから) */
    onCaptureFrame: (seconds: number, isChoosing: boolean) => void | Promise<void>;
    onMemoChange: (takeId: string, memo: string, field: 'memo' | 'agentMemo') => void;
    onFinalize: (resolution: string) => void | Promise<void>;
    onApprove: () => void | Promise<void>;
    onCancel: () => void | Promise<void>;
    /** 人間がテイクを確認したときに未確認状態を解除する */
    onMarkViewed?: (takeIds: string[]) => void;
    /** 選んでいるカット (再生位置が属するカットか、押して選んだカット。まだ選んでいなければ null) */
    selectedCutId: string | null;
    /** 全カットの行とメモ欄を展開するか (false ならカットの星を1行のバッジの帯に畳む) */
    isCutsExpanded: boolean;
    /** カットを選んでその先頭へ移る (shouldPlay なら再生する) */
    onSelectCut: (cutId: string, options: { shouldPlay: boolean }) => void;
    /** 再生位置が属するカットが変わったことを伝える (選んでいるカットを再生に合わせる) */
    onActiveCutChange: (cutId: string) => void;
    onRateCut: (cutId: string, value: CutRatingValue) => void;
    /** カットのメモを保存する (保存できたら true) */
    onCutMemoChange: (cutId: string, memo: string) => Promise<boolean>;
    onExportCuts: (cutIds: string[]) => Promise<void>;
    /** ループ再生のときに繰り返すカット (押して選んだカット。なければ null) */
    loopCutId: string | null;
    /** 繰り返すカットを変える (null なら繰り返しをやめて動画全体の再生に戻す) */
    onLoopCut: (cutId: string | null) => void;
}


/**
 * 経過時間を「3分12秒」の形にする
 *
 * @param seconds 秒数
 * @returns 表示用の文字列
 */
function formatSeconds(seconds: number): string {
    const rounded = Math.max(0, Math.round(seconds));
    const minutes = Math.floor(rounded / 60);
    return minutes > 0 ? `${minutes}分${rounded % 60}秒` : `${rounded}秒`;
}

/**
 * 生成中のテイクの進み具合を求める
 *
 * エンジンが出している割合を最優先にし、なければ過去の同じ条件の所要時間を目安に経過時間から割合を出す。
 * 順番待ちと、目安を過ぎたときと、目安がないときは割合を出さず (null)、動き続けるバーにする。
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒)
 * @returns 割合 (0〜1、分からなければ null) と、バーの横に出す文言
 */
function generationProgress(take: TakeItem, now: number): { ratio: number | null; label: string } {
    if (take.status === 'preparing') return { ratio: null, label: '参照と入力を準備しています' };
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
    const elapsed = elapsedSecondsSince(take.submittedAt, now);
    // 投入時刻が読めるときだけ、経過時間から進捗の目安を求める
    if (take.expectedSeconds !== null && elapsed !== null) {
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
 * 生成中か (投入できたか分からずに止まったテイクは含めない)
 *
 * @param take テイク
 * @returns 生成中なら true
 */
export function isRunning(take: TakeItem): boolean {
    return (take.status === 'preparing' || take.status === 'generating' || take.status === 'submitting') && take.isSubmissionUnknown === false;
}

/**
 * まだ動画や画像がないテイクの、縮小画像の上に重ねる状態の印を求める
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒。生成中の経過時間に使う)
 * @returns 印のアイコンと文言 (届いたテイクは null)
 */
export function takeStatusBadge(take: TakeItem, now: number): { icon: string; label: string } | null {
    switch (take.status) {
        case 'reserved': return { icon: 'solar:checklist-minimalistic-linear', label: '承認待ち' };
        case 'queued': return { icon: 'solar:hourglass-linear', label: '待ち行列' };
        case 'preparing': return { icon: 'svg-spinners:ring-resize', label: '投入準備中' };
        case 'submitting': return take.isSubmissionUnknown === true
            ? { icon: 'solar:question-circle-linear', label: '投入不明' }
            : { icon: 'svg-spinners:ring-resize', label: '投入中' };
        case 'generating': {
            const elapsed = elapsedSecondsSince(take.submittedAt, now);
            return { icon: 'svg-spinners:ring-resize', label: elapsed === null ? '生成中' : formatSeconds(elapsed) };
        }
        case 'failed': return { icon: 'solar:danger-triangle-linear', label: take.recovery ? '取得失敗' : '失敗' };
        default: return null;
    }
}

/**
 * 画像や動画の縦横比を、幅を高さで割った値にする (CSS の aspect-ratio にも使う)
 *
 * @param ratio 生成の設定の縦横比 (16:9 など。Auto や記録のないものは 16:9 で代用する)
 * @returns 幅 / 高さ
 */
function toAspectRatio(ratio: string): number {
    const match = /^(\d+):(\d+)$/.exec(ratio);
    return match !== null ? Number(match[1]) / Number(match[2]) : 16 / 9;
}

/**
 * 右クリックや長押しをした位置のテイクを求める (画像の組では押した1枚、それ以外はカードで選んでいるテイク)
 *
 * @param target 押した要素
 * @param fallbackId 画像の1枚の上でなかったときのテイク
 * @returns メニューの対象のテイク
 */
function menuTargetAt(target: EventTarget | null, fallbackId: string): string {
    return (target instanceof Element ? target.closest<HTMLElement>('[data-take-id]')?.dataset.takeId : undefined) ?? fallbackId;
}


/**
 * 結果の流れの1枚のカード (1回の生成)
 *
 * 見出しにテイク番号・モデル・設定・送ったプロンプトの版と冒頭・評価・不採用を、本体にタイルかプレイヤー (画像は組の分割) を、
 * 下にこのフレームを使う・素材ツールで開く・メモを置く。承認待ちと待ち行列のカードは、下で投入と取り消しができる。
 */
function TakeCard(props: TakeCardProps) {
    const { takes, kind, focusTake: take, isCurrent, selectedIds, mode, approval, layout, onSelect, onOpenMenu } = props;
    const isPromptOpen = useSignal(false);
    // カット評価ブロック・総評ブロックの個別アコーディオン開閉状態
    const isCutsBlockOpen = useSignal(isCurrent === true || props.isCutsExpanded === true);
    // カット解析が済んだ動画は評価の主役がカットなので、選んでいないカードの総評は、人間の感想と手動の固定がなければ1行の概要に畳んで一覧性を保つ
    const isOverallBlockOpen = useSignal(
        kind !== 'video'
        || take.status !== 'completed'
        || take.cuts === null
        || isCurrent === true
        || take.memo.trim() !== ''
        || take.isVideoRatingManual === true,
    );
    // ツールバーの「全カットのメモを展開」が切り替わったときだけ同期する
    const prevGlobalCutsExpandedRef = useRef(props.isCutsExpanded);
    useEffect(() => {
        if (prevGlobalCutsExpandedRef.current !== props.isCutsExpanded) {
            prevGlobalCutsExpandedRef.current = props.isCutsExpanded;
            isCutsBlockOpen.value = props.isCutsExpanded;
        }
    }, [props.isCutsExpanded, isCutsBlockOpen]);
    // 長押しは指の位置にある画像 (画像の組では押した1枚) を対象にする
    const longPressHandlers = useLongPress(position => onOpenMenu(position, menuTargetAt(document.elementFromPoint(position.x, position.y), take.takeId)));
    const isImage = kind === 'image';
    const isSelected = takes.some(item => selectedIds.has(item.takeId));
    const isAllRejected = takes.every(item => item.isRejected === true);
    const selectionCount = selectedIds.has(take.takeId) === true ? selectedIds.size : 1;
    const countSuffix = selectionCount > 1 ? ` (${selectionCount} 件)` : '';
    const isCompleted = take.status === 'completed';
    const isVideoPlayer = isImage === false && mode === 'player' && isCompleted === true && take.fileUrl !== null;
    // カット解析が済んだ動画だけ、カットの欄とプレイヤーの区間の帯を出す
    const cuts = isImage === false && isCompleted === true ? take.cuts : null;
    const activeCutId = cuts !== null ? (cuts.find(cut => cut.cutId === props.selectedCutId) ?? cuts[0]).cutId : null;

    return (
        <article
            data-card-id={takes[0].takeId}
            className={[
                styles['take-card'],
                isCurrent === true ? styles['take-card--current'] : '',
                isSelected === true && isCurrent === false ? styles['take-card--selected'] : '',
                isAllRejected === true ? styles['take-card--rejected'] : '',
            ].join(' ')}
            aria-label={`${formatTakeName({ number: take.number })} ${take.modelLabel}`}
            onClick={(event) => {
                // カードの中のボタンや入力欄は、それぞれの操作だけにする
                if (event.target instanceof HTMLElement && event.target.closest('button, input, textarea, a, [role="menu"]') !== null) {
                    return;
                }
                onSelect(event, isImage === true ? take.takeId : takes[0].takeId);
            }}
            onContextMenu={(event) => {
                if (event.target instanceof HTMLElement && event.target.closest('input, textarea, video') !== null) {
                    return;
                }
                event.preventDefault();
                const targetId = menuTargetAt(event.target, take.takeId);
                // 選択の中を右クリックしたときは、選択を保ったままメニューを開き、選択の全件に効かせる (Finder と同じ)
                if (selectedIds.has(targetId) === false) {
                    onSelect(event, targetId);
                }
                onOpenMenu({ x: event.clientX, y: event.clientY }, targetId);
            }}
        >
            {/* プレイヤーより上: 生成時の設定 (見出しと操作ボタン・設定のチップ・プロンプトと復元) */}
            <CardHeader {...props} countSuffix={countSuffix}>
                {approval === null && <CardActionBar {...props} isCompleted={isCompleted} layout={layout} />}
            </CardHeader>
            <CardMetaRow {...props} />
            <CardPromptRow
                take={take}
                isPromptOpen={isPromptOpen.value}
                onTogglePrompt={() => {
                    isPromptOpen.value = !isPromptOpen.value;
                }}
                onRestorePrompt={props.onRestorePrompt}
                isMatchingDraft={props.isMatchingDraft === true}
            />

            {/* 中央: 映像プレイヤー / タイル / 画像 */}
            {/* 長押しのメニューは本体の上だけで受ける (ボタンの長押しと取り合わないため) */}
            <div
                className={[
                    styles['take-card__body'],
                    isVideoPlayer === true ? styles['take-card__body--player'] : '',
                    isVideoPlayer === true && cuts !== null ? styles['take-card__body--segments'] : '',
                ].join(' ')}
                style={{ '--card-aspect': bodyAspect(props) } as React.CSSProperties}
                {...longPressHandlers}
            >
                {isImage === true ? <ImageBody {...props} /> : <VideoBody {...props} />}
            </div>

            {approval !== null ? (
                <ApprovalFooter {...props} approval={approval} />
            ) : (
                <>
                    {/* プレイヤーより下: 区切り線 → カット単位の評価ブロック (アコーディオン) */}
                    {cuts !== null && activeCutId !== null && (
                        <>
                            <hr className={styles['eval-divider']} />
                            <CutEvaluationBlock
                                take={take}
                                cuts={cuts}
                                activeCutId={activeCutId}
                                isOpen={isCutsBlockOpen.value}
                                onToggle={() => {
                                    isCutsBlockOpen.value = !isCutsBlockOpen.value;
                                }}
                                onSelectCut={props.onSelectCut}
                                onRateCut={props.onRateCut}
                                onCutMemoChange={props.onCutMemoChange}
                                onExportCuts={props.onExportCuts}
                            />
                        </>
                    )}

                    {/* 区切り線 → 総評ブロック (アコーディオン: 映像・音声の星 + 人間/エージェントの感想) */}
                    <hr className={styles['eval-divider']} />
                    <OverallEvaluationBlock
                        take={take}
                        kind={kind}
                        countSuffix={countSuffix}
                        isCompleted={isCompleted}
                        isOpen={isOverallBlockOpen.value}
                        onToggle={() => {
                            isOverallBlockOpen.value = !isOverallBlockOpen.value;
                        }}
                        onRate={props.onRate}
                        onMemoChange={props.onMemoChange}
                    />
                </>
            )}
        </article>
    );
}

/**
 * 2つのテイクの表示に関わる項目が同じかを判定する (loader を読み直すたびにテイクの入れ物は作り直されるため、中身で比べる)
 *
 * @param left 比べるテイク
 * @param right 比べるテイク
 * @returns 同じなら true
 */
function isSameTake(left: TakeItem, right: TakeItem): boolean {
    return (Object.keys(left) as (keyof TakeItem)[]).every((key) => {
        // タイルは描くたびに入れ物を作り直すので、URL とフレームの記録で比べる
        if (key === 'tile') {
            return left.tile?.url === right.tile?.url && left.tile?.frames === right.tile?.frames;
        }
        // 内部の記録は loader を読み直すたびに作り直されるので、中身の文字列で比べる (文字列は記録ごとに1回だけ作る)
        if (key === 'details') {
            return left.details === right.details || serializeDetails(left.details) === serializeDetails(right.details);
        }
        // カットと AI の全体評価も読み直すたびに作り直されるので、中身の文字列で比べる
        if (key === 'cuts' || key === 'agentRatings') {
            return left[key] === right[key] || JSON.stringify(left[key]) === JSON.stringify(right[key]);
        }
        return left[key] === right[key];
    });
}

/** 内部の記録を比べるための文字列 (同じ記録を何度も文字列にしないよう、記録ごとに覚えておく) */
const serializedDetails = new WeakMap<TakeItem['details'], string>();

/**
 * 内部の記録を比べるための文字列にする
 *
 * @param details テイクの内部の記録
 * @returns 比べるための文字列
 */
function serializeDetails(details: TakeItem['details']): string {
    const cached = serializedDetails.get(details);
    if (cached !== undefined) {
        return cached;
    }
    const serialized = JSON.stringify(details);
    serializedDetails.set(details, serialized);
    return serialized;
}

/**
 * カードを描き直す必要があるかを判定する
 *
 * 操作の関数は描くたびに作り直されるが、呼び出し側が常に最新の props から呼ぶので、比べずに古いものを使ってよい。
 * 画面に入る割合が変わるたびに全部のカードを描き直すと、30本を超えるセッションでスクロールが重くなるため。
 *
 * @param previous 前の props
 * @param next 次の props
 * @returns 描き直さなくてよければ true
 */
function areCardPropsEqual(previous: TakeCardProps, next: TakeCardProps): boolean {
    return (Object.keys(next) as (keyof TakeCardProps)[]).every((key) => {
        const before = previous[key];
        const after = next[key];
        if (typeof after === 'function' || before === after) {
            return true;
        }
        if (key === 'takes') {
            const beforeTakes = before as TakeItem[];
            const afterTakes = after as TakeItem[];
            return beforeTakes.length === afterTakes.length && afterTakes.every((take, index) => isSameTake(beforeTakes[index], take));
        }
        if (key === 'focusTake') {
            return isSameTake(before as TakeItem, after as TakeItem);
        }
        // 見積もりと承認の内容は小さいので、中身で比べる
        if (key === 'approval' || key === 'budget' || key === 'finalizeOptions') {
            return JSON.stringify(before) === JSON.stringify(after);
        }
        return false;
    });
}

/** 変わったカードだけを描き直す結果の流れのカード */
export const MemoTakeCard = memo(TakeCard, areCardPropsEqual);

/**
 * カードの本体の縦横比を求める (本体の高さを画像の読み込み前に決め、開いたときの位置をずらさないため)
 *
 * @param props カードの props
 * @returns 幅 / 高さ
 */
function bodyAspect({ takes, kind, focusTake, isSingleImage }: TakeCardProps): number {
    const aspect = toAspectRatio(focusTake.ratio);
    if (kind !== 'image' || isSingleImage === true) {
        return aspect;
    }
    // 画像の組は 2枚を左右、3〜4枚を上下左右に分割する
    const size = Math.max(takes.length, focusTake.groupSize ?? 1);
    return size === 1 ? aspect : size === 2 ? aspect * 2 : aspect;
}


// ***** 見出し *****

/**
 * カードの見出し (テイク番号・モデル・操作ボタン・不採用・メニュー)
 *
 * 操作ボタン (このフレームを使う・素材加工・本生成) は見出しの空いている右側に置き、プレイヤーより上の段を増やさない。
 */
function CardHeader({ takes, kind, focusTake: take, countSuffix, onToggleRejected, onOpenMenu, children }: TakeCardProps & { countSuffix: string; children?: ReactNode }) {
    const isImage = kind === 'image';
    const lead = takes[0];
    const isCompleted = take.status === 'completed';
    return (
        <header className={styles['card-header']}>
            <div className={styles['card-header__row']}>
                <span className={styles['card-header__number']}>{isImage === true ? formatTakeName({ number: lead.number }) : formatTakeName(take)}</span>
                {/* 画像の組では、見出しの対象がどの1枚かを添える */}
                {isImage === true && takes.length > 1 && <span className={styles['card-header__image']}>{formatTakeName(take).slice(-1)}</span>}
                <span className={styles['card-header__model']}>{take.modelLabel !== '' ? take.modelLabel : take.engineLabel}</span>
                <div className={styles['card-header__actions']}>
                    {children}
                    {/* 見出しのボタンのツールチップは下へ開き、上端のカードでも上部の帯を覆わないようにする */}
                    <Tooltip content={take.isRejected === true ? `不採用から戻す${countSuffix} (X)` : `不採用にする${countSuffix} (X)`} placement="bottom">
                        <Button
                            size="sm"
                            variant={take.isRejected === true ? 'flat' : 'light'}
                            color={take.isRejected === true ? 'danger' : 'default'}
                            // 不採用中は危険の色、それ以外は補助の操作の薄い枠
                            className={take.isRejected === true ? 'border border-app-danger/70' : 'control-ghost'}
                            isIconOnly
                            aria-label={take.isRejected === true ? `不採用から戻す${countSuffix}` : `不採用にする${countSuffix}`}
                            aria-pressed={take.isRejected}
                            isDisabled={isCompleted === false && take.status !== 'failed'}
                            onPress={onToggleRejected}
                        >
                            <Icon icon="solar:dislike-linear" width="18" />
                        </Button>
                    </Tooltip>
                    <Button
                        size="sm"
                        variant="light"
                        isIconOnly
                        className="control-ghost"
                        aria-label={`${formatTakeName(take)} の操作`}
                        onPress={(event) => {
                            const rect = (event.target as HTMLElement).getBoundingClientRect();
                            onOpenMenu({ x: rect.left, y: rect.bottom });
                        }}
                    >
                        <Icon icon="solar:menu-dots-bold" width="18" rotate={1} />
                    </Button>
                </div>
            </div>
        </header>
    );
}

/**
 * 見出しの下の帯 (生成設定のチップと、生成した時刻・かかった時間)
 *
 * 設定はプロンプトと分けてチップで並べ、押すと設定・時刻・料金の詳細のダイアログを開く (三点メニューの「情報を表示」と同じ)。
 * 大きなまとめをホバーで出すと、上端のカードで上部の帯を覆って操作を妨げるため、ホバーでは短い案内だけを出す。
 * 時刻と所要時間はダイアログを開かずに読めるよう、どの幅でも右端に常に出す。
 * 1行に入りきらない幅では時刻を次の行へ送り、チップもチップ単位で折り返して、どの文字も隠さない。
 */
function CardMetaRow({ takes, kind, focusTake: take, now, onOpenInfo }: TakeCardProps) {
    const groupSize = Math.max(takes.length, takes[0].groupSize ?? 1);
    return (
        <div className={styles['card-meta']}>
            <Tooltip content="押すと、生成設定・時刻・料金の詳細を表示します" placement="bottom-start" delay={600} closeDelay={0}>
                <button type="button" className={styles['card-meta__settings']} aria-label={`${formatTakeName(take)} の生成設定の詳細を表示`} onClick={onOpenInfo}>
                    <TakeSettingChips take={take} kind={kind} groupSize={groupSize} />
                </button>
            </Tooltip>
            <TakeTimeStamp take={take} now={now} className={styles['card-meta__time']} />
        </div>
    );
}

/**
 * プレイヤーまたはタイルの直下に置くプロンプト要約と設定復元バー (スマホでもラベルを省略しない)
 */
function CardPromptRow({
    take,
    isPromptOpen,
    onTogglePrompt,
    onRestorePrompt,
    isMatchingDraft,
}: {
    take: TakeItem;
    isPromptOpen: boolean;
    onTogglePrompt: () => void;
    onRestorePrompt: () => void;
    isMatchingDraft: boolean;
}) {
    if (take.sentPrompt === null) {
        return (
            <div className={styles['card-prompt']}>
                <span className={styles['card-header__no-prompt']}>送ったプロンプトの記録はありません</span>
            </div>
        );
    }
    const promptLines = take.sentPrompt.split('\n').map(line => line.trim()).filter(line => line !== '');
    const firstLine = promptLines.find(line => /^【[^】]+】$/.test(line) === false && /^#{1,6}\s+/.test(line) === false)
        ?? promptLines[0]
        ?? '';

    return (
        <div className={styles['card-prompt']}>
            <div className={styles['card-prompt__row']}>
                <button type="button" className={styles['card-header__prompt']} aria-expanded={isPromptOpen} onClick={onTogglePrompt}>
                    {take.version > 0 && <span className={styles['card-header__version']}>v{take.version}</span>}
                    <span className="truncate">{firstLine}</span>
                    <Icon icon={isPromptOpen === true ? 'solar:alt-arrow-up-linear' : 'solar:alt-arrow-down-linear'} width="14" className="shrink-0" />
                </button>
                <Tooltip content={isMatchingDraft === true
                    ? '現在のフォームの内容と一致しています'
                    : take.version > 0
                        ? `プロンプト・参照・生成設定を v${take.version} からフォームへ復元します`
                        : 'このテイクのプロンプトと設定をフォームへ復元します'}
                >
                    <span className="inline-flex shrink-0">
                        <Button
                            size="sm"
                            variant="light"
                            isDisabled={isMatchingDraft === true}
                            className={`control ${styles['card-header__restore']}`}
                            startContent={<Icon icon="solar:restart-linear" width="16" />}
                            onPress={onRestorePrompt}
                        >
                            プロンプト・設定を復元
                        </Button>
                    </span>
                </Tooltip>
            </div>
            {isPromptOpen === true && (
                <div className={styles['sent-prompt']}>
                    <p className={`${styles['sent-prompt__text']} scrollbar-thin`}>{take.sentPrompt}</p>
                </div>
            )}
        </div>
    );
}

/**
 * 映像5段階・音声3段階の評価の星 (付けた段階まで塗る。同じ段階を押すと外す)
 *
 * 動画の映像の星は全体評価で、カットの評価から自動で求める。押すと手動で固定し (Alt+数字と同じ)、手動で固定している間はピンの印を出す。
 */
function RatingStars({ take, kind, axis, label, countSuffix, isDisabled, onRate }: { take: TakeItem; kind: SessionKind; axis: RatingAxis; label: string; countSuffix: string; isDisabled: boolean; onRate: (value: RatingValue) => void }) {
    // 動画の映像の全体評価だけ、手動の固定と Alt+数字の操作になる
    const isOverallVideo = kind === 'video' && axis === 'video';
    const keyPrefix = axis === 'audio' ? 'Shift+' : isOverallVideo === true ? 'Alt+' : '';
    return (
        <div className={styles['rating']} role="group" aria-label={`${label}の評価`}>
            <span className={styles['rating__label']}>{label}</span>
            {(axis === 'audio' ? ([1, 2, 3] as const) : ([1, 2, 3, 4, 5] as const)).map(value => {
                const ratingLabel = axis === 'audio' && value <= 3 ? AUDIO_RATING_LABELS[value as 1 | 2 | 3] : VIDEO_RATING_LABELS[value];
                const action = isOverallVideo === true
                    ? take.isVideoRatingManual === true && take.ratings.video === value ? 'の固定を外す' : 'に固定'
                    : '';
                return (
                    <Tooltip key={value} content={`${label}${isOverallVideo === true ? 'の全体' : ''}: ${ratingLabel}${action}${countSuffix} (${keyPrefix}${value})`}>
                        <button
                            type="button"
                            className={[styles['rating__star'], (take.ratings[axis] ?? 0) >= value ? styles['rating__star--on'] : ''].join(' ')}
                            aria-label={`${label}: ${ratingLabel}${action}${countSuffix}`}
                            aria-pressed={take.ratings[axis] === value}
                            disabled={isDisabled}
                            onClick={() => onRate(value)}
                        >
                            <Icon icon={(take.ratings[axis] ?? 0) >= value ? 'solar:star-bold' : 'solar:star-linear'} width="18" />
                        </button>
                    </Tooltip>
                );
            })}
            {isOverallVideo === true && take.isVideoRatingManual === true && take.ratings.video !== null && (
                <Tooltip content={take.isLegacyRating === true
                    ? 'カット単位の評価より前に付けた全体評価です。カットを評価するか、Alt+同じ数字で固定を外すと、カットの評価から自動で求めます'
                    : '手動で固定した全体評価です。Alt+同じ数字で固定を外すと、カットの評価から自動で求めます'}
                >
                    <span className={styles['rating__manual']} tabIndex={0} aria-label={take.isLegacyRating === true ? '以前の全体評価' : '手動で固定した全体評価'}>
                        <Icon icon={take.isLegacyRating === true ? 'solar:archive-linear' : 'solar:pin-bold'} width="13" />
                    </span>
                </Tooltip>
            )}
        </div>
    );
}


// ***** 本体 *****

/**
 * 動画のカードの本体 (タイルかプレイヤー。まだ動画がないテイクは状態と進み具合)
 *
 * プレイヤーは画面に入っているカードだけが動画を読み込み、画面の外では縮小画像に戻す。
 */
function VideoBody({ focusTake: take, mode, seekTarget, isOnScreen, now, approval, selectedCutId, loopCutId, onModeChange, onSeekDone, onMarkViewed, onActiveCutChange, onLoopCut }: TakeCardProps) {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    // 移る先の時刻を待っている間は、移る前の位置のカットを選び直さない
    const seekTargetRef = useRef(seekTarget);
    seekTargetRef.current = seekTarget;
    const cuts = take.status === 'completed' ? take.cuts : null;
    const loopCut = loopCutId !== null ? cuts?.find(cut => cut.cutId === loopCutId) : undefined;

    // タイルのフレームを押してプレイヤーに切り替えたときは、読み込めたらその時刻で止めて見せる
    useEffect(() => {
        const video = videoRef.current;
        if (video === null || seekTarget === null) {
            return;
        }
        const seek = () => {
            if (Number.isFinite(video.duration) === true && video.duration > 0) {
                video.currentTime = 'seconds' in seekTarget ? Math.min(seekTarget.seconds, video.duration) : video.duration * seekTarget.fraction;
                // カットのバッジを押したときは、そのカットから再生する
                if (seekTarget.shouldPlay === true) {
                    void video.play().catch(() => undefined);
                }
                onSeekDone();
            }
        };
        if (video.readyState >= 1) {
            seek();
            return;
        }
        video.addEventListener('loadedmetadata', seek, { once: true });
        return () => video.removeEventListener('loadedmetadata', seek);
    }, [seekTarget, onSeekDone, mode, isOnScreen]);

    const stateMessage = takeStateMessage(take, now, approval);
    if (stateMessage !== null) {
        return stateMessage;
    }
    // 画面から離れたカードは、タイル画像も動画も読み込まず縮小画像だけを出す (タイル画像は大きく、多く並べると展開だけで重くなるため)
    if (isOnScreen === false) {
        return take.thumbnailUrl !== null ? <img src={take.thumbnailUrl} alt="" loading="lazy" decoding="async" className={styles['take-card__media']} /> : <div className={styles['take-card__media']} />;
    }
    if (mode === 'tile') {
        if (take.tile !== null) {
            return (
                <Tooltip content="クリックすると、動画プレイヤーで先頭から開きます" delay={600} closeDelay={0}>
                    <img
                        src={take.tile.url}
                        alt={`${formatTakeName(take)} のタイル画像`}
                        decoding="async"
                        draggable={false}
                        className={`${styles['take-card__media']} ${styles['take-card__media--tile']}`}
                        onClick={() => {
                            if (take.isUnviewed === true) {
                                onMarkViewed?.([take.takeId]);
                            }
                            // タイルを押した位置の時刻へ飛ばず、常に先頭 (0秒) から再生できるようにする
                            onModeChange('player', { seconds: 0 });
                        }}
                    />
                </Tooltip>
            );
        }
        // 完了済みの過去テイクなどでタイル画像が無い場合は永久スピナーにせず、代表サムネイルから即プレイヤーへ切り替えられるようにする
        if (take.status === 'completed' && take.thumbnailUrl !== null) {
            return (
                <Tooltip content="タイル画像がありません。クリックすると動画プレイヤーで再生します" delay={350} closeDelay={0}>
                    <img
                        src={take.thumbnailUrl}
                        alt={`${formatTakeName(take)} のサムネイル (クリックで再生)`}
                        decoding="async"
                        draggable={false}
                        className={`${styles['take-card__media']} ${styles['take-card__media--tile']}`}
                        onClick={() => {
                            if (take.isUnviewed === true) {
                                onMarkViewed?.([take.takeId]);
                            }
                            onModeChange('player', { seconds: 0 });
                        }}
                    />
                </Tooltip>
            );
        }
        return <StageMessage icon="svg-spinners:ring-resize" title="タイル画像を作っています" description="T でプレイヤーに切り替えると再生できます。" />;
    }
    if (take.fileUrl === null) {
        return <StageMessage icon="solar:danger-triangle-linear" title="動画のファイルが見つかりません" />;
    }
    return (
        <VideoPlayer
            key={take.fileUrl}
            src={take.fileUrl}
            poster={take.thumbnailUrl ?? undefined}
            videoRef={videoRef}
            dataTakeVideo={take.takeId}
            preload="metadata"
            segments={cuts !== null ? toVideoSegments(cuts) : undefined}
            activeSegmentId={cuts !== null ? selectedCutId ?? cuts[0].cutId : null}
            // 区間を押すとそのカットを選んで繰り返し再生し、繰り返している区間をもう一度押すと動画全体の再生に戻す
            onSegmentSelect={(cutId) => {
                onActiveCutChange(cutId);
                onLoopCut(loopCutId === cutId ? null : cutId);
            }}
            loopSegment={loopCut !== undefined ? { id: loopCut.cutId, startSec: loopCut.startSec, endSec: loopCut.endSec } : null}
            onLoopSegmentExit={() => onLoopCut(null)}
            onTimeChange={cuts !== null ? (seconds) => {
                if (seekTargetRef.current !== null) {
                    return;
                }
                const cut = findCutAt(cuts, seconds);
                // カットが変わったときだけ伝え、フレームごとに選び直さない
                if (cut !== undefined && cut.cutId !== selectedCutId) {
                    onActiveCutChange(cut.cutId);
                }
            } : undefined}
            onPlay={() => {
                if (take.isUnviewed === true) {
                    onMarkViewed?.([take.takeId]);
                }
            }}
        />
    );
}

/**
 * まだ動画や画像がないテイクの本体 (承認待ち・待ち行列・生成中・失敗)
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒)
 * @param approval 承認待ちと待ち行列の送る内容
 * @returns 状態の表示 (届いたテイクは null)
 */
function takeStateMessage(take: TakeItem, now: number, approval: ApprovalItem | null): ReactNode | null {
    if (take.status === 'reserved' || take.status === 'queued') {
        return (
            <StageMessage
                icon={take.status === 'reserved' ? 'solar:checklist-minimalistic-linear' : 'solar:hourglass-linear'}
                title={take.status === 'reserved' ? 'AI からの予約です。内容と見積もりを確かめて投入できます' : '待ち行列で順番を待っています'}
                description={take.status === 'reserved' ? '下の「投入」を2回押すと生成が始まります。送るプロンプトは見出しから全文を開けます。' : '生成の枠が空くと自動で投入します。'}
            >
                {/* プロンプトの @Image 1 などと同じ番号で、送る参照を並べる */}
                {approval !== null && approval.references.length > 0 && (
                    <ul className={styles['approval-references']} aria-label="送る参照">
                        {approval.references.map(reference => (
                            <li key={reference.label} className={styles['approval-references__item']}>
                                {reference.thumbnailUrl !== null
                                    ? <img src={reference.thumbnailUrl} alt="" loading="lazy" />
                                    : <Icon icon={reference.isMissing === true ? 'solar:danger-triangle-linear' : 'solar:music-note-2-linear'} width="20" />}
                                <span>{reference.label}</span>
                            </li>
                        ))}
                    </ul>
                )}
            </StageMessage>
        );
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
    if (take.status === 'preparing' || take.status === 'submitting' || take.status === 'generating') {
        const elapsed = elapsedSecondsSince(take.submittedAt, now);
        return (
            <StageMessage
                icon="svg-spinners:ring-resize"
                title={take.status === 'preparing' ? '投入を準備しています' : take.status === 'submitting' ? '投入しています' : '生成中'}
                description={elapsed === null ? undefined : `${formatSeconds(elapsed)}経過`}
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
                title={take.recovery ? '生成結果を取得できませんでした' : '生成に失敗しました'}
                description={take.error !== null ? take.error.message : '失敗の理由は記録されていません。'}
            />
        );
    }
    return null;
}

/**
 * 画像の組のカードの本体 (組を枚数に合わせて分割する。選んだ1枚だけを大きく見ることもできる)
 */
function ImageBody({ takes, focusTake, selectedIds, isSingleImage, now, approval, onSelect, onSingleImageChange }: TakeCardProps) {
    // 組のどの画像もまだ届いていないときは、組の先頭が持つ状態 (承認待ち・生成中・失敗) を出す
    if (takes.every(item => item.status !== 'completed')) {
        return takeStateMessage(takes[0], now, approval) ?? <StageMessage icon="solar:danger-triangle-linear" title="画像のファイルが見つかりません" />;
    }
    if (isSingleImage === true || takes.length === 1) {
        return (
            <button
                type="button"
                className={styles['image-body__single']}
                aria-label={takes.length > 1 ? `${formatTakeName(focusTake)}。押すと組の表示に戻ります` : formatTakeName(focusTake)}
                onClick={() => onSingleImageChange(false)}
            >
                <ImageCellContent take={focusTake} now={now} />
            </button>
        );
    }
    const size = Math.max(takes.length, takes[0].groupSize ?? 1) > 2 ? 4 : 2;
    return (
        <div className={[styles['image-body'], styles[`image-body--${size}`]].join(' ')}>
            {takes.map(item => (
                <button
                    key={item.takeId}
                    type="button"
                    data-take-id={item.takeId}
                    className={[
                        styles['image-body__cell'],
                        selectedIds.has(item.takeId) === true ? styles['image-body__cell--selected'] : '',
                        item.isRejected === true ? styles['image-body__cell--rejected'] : '',
                    ].join(' ')}
                    aria-label={`${formatTakeName(item)} を選ぶ (2回押すと大きく見る)`}
                    aria-pressed={selectedIds.has(item.takeId)}
                    onClick={event => onSelect(event, item.takeId)}
                    onDoubleClick={() => onSingleImageChange(true)}
                >
                    <ImageCellContent take={item} now={now} />
                    {item.ratings.video !== null && <span className={styles['image-body__badge']}><Icon icon="solar:star-bold" width="11" />{item.ratings.video}</span>}
                </button>
            ))}
        </div>
    );
}

/**
 * 画像の組の1枚 (届いていない画像は状態を出す)
 */
function ImageCellContent({ take, now }: { take: TakeItem; now: number }) {
    if (take.status === 'completed' && take.fileUrl !== null) {
        return <img src={take.fileUrl} alt={formatTakeName(take)} loading="lazy" draggable={false} className={styles['image-body__image']} />;
    }
    const badge = takeStatusBadge(take, now) ?? { icon: 'solar:danger-triangle-linear', label: '画像のファイルが見つかりません' };
    return (
        <span className={styles['image-body__status']}>
            <Icon icon={badge.icon} width="28" />
            {badge.label}
        </span>
    );
}

/**
 * 本体に出す状態の表示
 */
function StageMessage({ icon, title, description, tone, children }: { icon: string; title: string; description?: string; tone?: 'danger' | 'warning'; children?: ReactNode }) {
    return (
        <div className={[styles['stage-message'], tone !== undefined ? styles[`stage-message--${tone}`] : ''].join(' ')}>
            <Icon icon={icon} width="36" />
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
 * @param props.isCompact 縮小画像の下端に重ねる細いバーにするか (文言は読み上げだけに渡す)
 */
export function GenerationProgress({ take, now, isCompact = false }: { take: TakeItem; now: number; isCompact?: boolean }) {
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
                : { base: 'mt-1 w-80 max-w-[80%]', label: 'text-xs text-app-light', track: 'bg-white/10' }}
        />
    );
}


// ***** プレイヤーより上の操作バー *****

/**
 * 見出しの右側に置く操作ボタン群 (このフレームを使う・素材加工・本生成)
 *
 * ボタンはすべて標準コントロール (global.scss の .control と .control-segment) の面と枠で揃え、操作対象が無いときは何も出さない。
 * 素材加工の入口はこのボタン1つにまとめ、「このフレームを使う」のメニューには置き場所を選ぶ保存だけを置く。
 */
function CardActionBar({ kind, focusTake: take, mode, finalizeOptions, layout, isCompleted, onCaptureFrame, onOpenInMaterials, onQuickMaterial, onFinalize, onModeChange }: TakeCardProps & { isCompleted: boolean }) {
    const finalizeResolution = useSignal(finalizeOptions[0]?.resolution ?? '');
    const runningAction = useSignal<'capture' | 'choose' | null>(null);
    const isVideo = kind === 'video' && take.fileUrl !== null && isCompleted === true;
    // 選べる解像度が変わったら、選べるものへ戻す
    useEffect(() => {
        if (finalizeOptions.some(option => option.resolution === finalizeResolution.peek()) === false) {
            finalizeResolution.value = finalizeOptions[0]?.resolution ?? '';
        }
    }, [finalizeOptions, finalizeResolution]);
    const finalizeOption = finalizeOptions.find(option => option.resolution === finalizeResolution.value) ?? finalizeOptions[0] ?? null;

    const showCapture = isVideo === true && mode === 'player';
    const showMaterial = take.fileUrl !== null;
    const showFinalize = take.isDraft === true && isCompleted === true && finalizeOption !== null;
    if (showCapture === false && showMaterial === false && showFinalize === false) {
        return null;
    }

    /**
     * このカードの動画要素を取得する
     *
     * @param target 押したボタン (省略時はドキュメント全体から探す)
     * @returns 動画要素 (プレイヤーがなければ null)
     */
    const findVideo = (target?: EventTarget): HTMLVideoElement | null => {
        if (target instanceof HTMLElement) {
            const card = target.closest('article');
            const found = card?.querySelector<HTMLVideoElement>(`video[data-take-video="${take.takeId}"]`) ?? null;
            if (found !== null) {
                return found;
            }
        }
        return document.querySelector<HTMLVideoElement>(`video[data-take-video="${take.takeId}"]`);
    };

    /**
     * いま再生か一時停止しているフレームの時刻を、このカードのプレイヤーから読む
     *
     * @param target 押したボタン
     * @returns 時刻 (秒)。プレイヤーがなければ null
     */
    const currentSeconds = (target: EventTarget): number | null => {
        const video = findVideo(target);
        return video !== null ? video.currentTime : null;
    };

    /**
     * フレーム切り出しを loading 表示付きで実行する
     *
     * @param actionKey 読み込み中にする操作種別
     * @param seconds 切り出す時刻 (秒)
     * @param isChoosing 保存先モーダルを開くか
     */
    const runCapture = async (actionKey: 'capture' | 'choose', seconds: number, isChoosing: boolean) => {
        if (runningAction.value !== null) {
            return;
        }
        runningAction.value = actionKey;
        try {
            await onCaptureFrame(seconds, isChoosing);
        } finally {
            runningAction.value = null;
        }
    };

    return (
        <div className={styles['card-actions']}>
            {showCapture === true && (
                <ButtonGroup size="sm" variant="light" className="control-segment shrink-0">
                    <Tooltip content="再生か一時停止しているフレームを、元の解像度の画像として直前の置き場所に保存します" placement="bottom">
                        <Button
                            isLoading={runningAction.value === 'capture'}
                            isDisabled={runningAction.value === 'choose'}
                            startContent={runningAction.value !== 'capture' ? <Icon icon="solar:camera-square-linear" width="18" /> : undefined}
                            onPress={(event) => {
                                const seconds = currentSeconds(event.target);
                                if (seconds === null) {
                                    return;
                                }
                                void runCapture('capture', seconds, false);
                            }}
                        >
                            このフレームを使う
                        </Button>
                    </Tooltip>
                    <Dropdown placement="bottom-start">
                        <DropdownTrigger>
                            <Button
                                isIconOnly
                                isLoading={runningAction.value === 'choose'}
                                isDisabled={runningAction.value === 'capture'}
                                aria-label="置き場所を選んでこのフレームを使う"
                            >
                                {runningAction.value !== 'choose' && <Icon icon="solar:alt-arrow-down-linear" width="14" />}
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="このフレームの使い方"
                            onAction={() => {
                                const video = findVideo();
                                if (video === null) {
                                    onModeChange('player');
                                    void showSnackbar('info', 'プレイヤーへ切り替えました。使いたいフレームで止めて、もう一度選んでください。');
                                    return;
                                }
                                void runCapture('choose', video.currentTime, true);
                            }}
                        >
                            <DropdownItem key="choose" startContent={<Icon icon="solar:folder-open-linear" width="18" />}>置き場所を選んで保存</DropdownItem>
                        </DropdownMenu>
                    </Dropdown>
                </ButtonGroup>
            )}
            {showMaterial === true && (
                <Tooltip content={onQuickMaterial !== undefined ? 'ページ遷移なしで背景除去・切り抜きを行います (モーダル内からフル素材ツールも開けます)' : '素材ツールで開きます (背景の除去・切り抜きなど)'} placement="bottom">
                    <Button
                        size="sm"
                        variant="light"
                        className="control shrink-0"
                        aria-label={onQuickMaterial !== undefined ? 'クイック素材加工' : '素材ツールで開く'}
                        startContent={<Icon icon="solar:magic-stick-3-linear" width="18" />}
                        onPress={(event) => {
                            if (onQuickMaterial !== undefined) {
                                const seconds = currentSeconds(event.target) ?? 0;
                                onQuickMaterial(seconds);
                            } else {
                                onOpenInMaterials();
                            }
                        }}
                    >
                        {/* スマホでもアイコンだけにせず、短いラベルを残す */}
                        {onQuickMaterial !== undefined ? (layout === 'desktop' ? '素材加工' : '加工') : (layout === 'desktop' ? '素材ツールで開く' : '素材ツール')}
                    </Button>
                </Tooltip>
            )}
            {/* 下書きのテイクだけ、解像度を選んで本生成できる */}
            {showFinalize === true && (
                <div className="flex shrink-0 items-center">
                    <Dropdown placement="top">
                        <DropdownTrigger>
                            <Button size="sm" variant="light" className="control rounded-r-none" aria-label={`本生成の解像度: ${finalizeResolution.value}`} endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" />}>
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
                                <DropdownItem key={option.resolution} description={option.isBillable === true ? formatEstimate(option.estimateJpy, option.estimateUsd) : '追加の料金なし'}>
                                    {option.resolution}
                                </DropdownItem>
                            )}
                        </DropdownMenu>
                    </Dropdown>
                    <TwoStepButton
                        size="sm"
                        className="rounded-l-none"
                        // 判定できないときは課金ありとして2段階にする
                        key={finalizeOption.resolution}
                        isTwoStep={finalizeOption.isBillable}
                        label="このテイクを本生成"
                        armedLabel={`${formatEstimate(finalizeOption.estimateJpy, finalizeOption.estimateUsd)} で本生成`}
                        icon="solar:rocket-2-linear"
                        onConfirm={() => onFinalize(finalizeOption.resolution)}
                    />
                </div>
            )}
        </div>
    );
}


// ***** プレイヤーより下の評価・感想ブロック *****

/**
 * カット単位の評価ブロック (アコーディオンで折りたたみ可能。折りたたみ時は1行の概要のみ表示)
 */
function CutEvaluationBlock({
    take,
    cuts,
    activeCutId,
    isOpen,
    onToggle,
    onSelectCut,
    onRateCut,
    onCutMemoChange,
    onExportCuts,
}: {
    take: TakeItem;
    cuts: TakeCutItem[];
    activeCutId: string;
    isOpen: boolean;
    onToggle: () => void;
    onSelectCut: TakeCardProps['onSelectCut'];
    onRateCut: TakeCardProps['onRateCut'];
    onCutMemoChange: TakeCardProps['onCutMemoChange'];
    onExportCuts: TakeCardProps['onExportCuts'];
}) {
    const ratedCount = cuts.filter(cut => cut.rating !== null).length;
    return (
        <section className={styles['eval-block']} aria-label={`${formatTakeName(take)} のカット評価`}>
            <div
                className={`${styles['eval-block__header']} ${styles['eval-block__header--clickable']}`}
                onClick={(event) => {
                    // 折りたたみ時のカットバッジボタンなど、内側の別操作ボタン以外はどこを押しても開閉する
                    if (event.target instanceof HTMLElement && event.target.closest('button[data-eval-toggle="false"], .eval-block__summary button') !== null) {
                        return;
                    }
                    if (event.target instanceof HTMLElement && event.target.closest('button') !== null && event.target.closest('[data-eval-toggle="true"]') === null) {
                        return;
                    }
                    onToggle();
                }}
            >
                <button
                    type="button"
                    data-eval-toggle="true"
                    className={styles['eval-block__toggle']}
                    aria-expanded={isOpen}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggle();
                    }}
                >
                    <Icon icon={isOpen === true ? 'solar:alt-arrow-down-linear' : 'solar:alt-arrow-right-linear'} width="14" className="shrink-0" />
                    <span className={styles['eval-block__title']}>カット評価</span>
                    <span className={styles['eval-block__count']}>{ratedCount}/{cuts.length}</span>
                </button>
                {isOpen === false && (
                    <div className={styles['eval-block__summary']}>
                        <TakeCutsSection
                            take={take}
                            cuts={cuts}
                            activeCutId={activeCutId}
                            isExpanded={false}
                            onSelectCut={onSelectCut}
                            onRateCut={onRateCut}
                            onCutMemoChange={onCutMemoChange}
                            onExportCuts={onExportCuts}
                        />
                    </div>
                )}
            </div>
            {isOpen === true && (
                <div className={styles['eval-block__body']}>
                    <TakeCutsSection
                        take={take}
                        cuts={cuts}
                        activeCutId={activeCutId}
                        isExpanded={true}
                        onSelectCut={onSelectCut}
                        onRateCut={onRateCut}
                        onCutMemoChange={onCutMemoChange}
                        onExportCuts={onExportCuts}
                    />
                </div>
            )}
        </section>
    );
}

/**
 * 総評ブロック (アコーディオンで折りたたみ可能。展開時は映像・音声の星の下に人間とエージェントの感想を表示)
 */
function OverallEvaluationBlock({
    take,
    kind,
    countSuffix,
    isCompleted,
    isOpen,
    onToggle,
    onRate,
    onMemoChange,
}: {
    take: TakeItem;
    kind: SessionKind;
    countSuffix: string;
    isCompleted: boolean;
    isOpen: boolean;
    onToggle: () => void;
    onRate: TakeCardProps['onRate'];
    onMemoChange: TakeCardProps['onMemoChange'];
}) {
    const isImage = kind === 'image';
    const axes: readonly RatingAxis[] = isImage === true || take.hasAudio === false ? ['video'] : ['video', 'audio'];
    // 折りたたみ時の1行概要に使うメモの先頭行 (人間の感想を優先し、なければエージェントの感想)
    const memoPreview = (take.memo.split('\n').find(line => line.trim() !== '')
        ?? take.agentMemo.split('\n').find(line => line.trim() !== '')
        ?? '').trim();

    return (
        <section className={styles['eval-block']} aria-label={`${formatTakeName(take)} の総評`}>
            <button
                type="button"
                className={`${styles['eval-block__header']} ${styles['eval-block__header--clickable']}`}
                aria-expanded={isOpen}
                onClick={onToggle}
            >
                <span className={styles['eval-block__toggle-inner']}>
                    <Icon icon={isOpen === true ? 'solar:alt-arrow-down-linear' : 'solar:alt-arrow-right-linear'} width="14" className="shrink-0" />
                    <span className={styles['eval-block__title']}>総評</span>
                </span>
                {isOpen === false && (
                    <span className={styles['eval-block__summary']}>
                        <span className={styles['eval-block__summary-stars']}>
                            {axes.map((axis) => {
                                const value = take.ratings[axis];
                                const axisLabel = isImage === true ? '評価' : axis === 'video' ? '映像' : '音声';
                                return (
                                    <span key={axis} className={[styles['eval-block__star-chip'], value !== null ? styles['eval-block__star-chip--rated'] : ''].join(' ')}>
                                        <span>{axisLabel}</span>
                                        <Icon icon={value !== null ? 'solar:star-bold' : 'solar:star-linear'} width="11" />
                                        <span>{value ?? '–'}</span>
                                    </span>
                                );
                            })}
                        </span>
                        {memoPreview !== '' && (
                            <span className={styles['eval-block__summary-text']}>{memoPreview}</span>
                        )}
                    </span>
                )}
            </button>
            {isOpen === true && (
                <div className={styles['eval-block__body']}>
                    <div className={styles['eval-block__ratings']}>
                        {axes.map(axis => (
                            <RatingStars
                                key={axis}
                                take={take}
                                kind={kind}
                                axis={axis}
                                label={isImage === true ? '評価' : axis === 'video' ? '映像' : '音声'}
                                countSuffix={countSuffix}
                                isDisabled={isCompleted === false}
                                onRate={value => onRate(axis, value)}
                            />
                        ))}
                    </div>
                    <div className={styles['eval-block__memos']}>
                        <TakeMemo key={take.takeId} take={take} field="memo" onMemoChange={onMemoChange} />
                        {take.agentMemo !== '' && <TakeMemo key={`${take.takeId}-agent`} take={take} field="agentMemo" onMemoChange={onMemoChange} />}
                    </div>
                </div>
            )}
        </section>
    );
}

/**
 * テイクのメモ (フォーカスが外れたときに変更があれば保存する)
 */
function TakeMemo({ take, field, onMemoChange }: { take: TakeItem; field: 'memo' | 'agentMemo'; onMemoChange: TakeCardProps['onMemoChange'] }) {
    const savedMemo = take[field];
    const label = field === 'memo' ? '人間の感想' : 'エージェントの感想';
    const memo = useSignal(savedMemo);
    const isFocusedRef = useRef(false);
    const savedMemoRef = useRef(savedMemo);
    const onMemoChangeRef = useRef(onMemoChange);

    useEffect(() => {
        onMemoChangeRef.current = onMemoChange;
    }, [onMemoChange]);

    // 外でメモが変わったら (読み直し) 編集中でなければ追随する
    useEffect(() => {
        savedMemoRef.current = savedMemo;
        if (isFocusedRef.current === false) {
            memo.value = savedMemo;
        }
    }, [savedMemo, memo]);

    // 閉じるときに未保存の編集が残っていれば保存する
    useEffect(() => () => {
        const current = memo.peek();
        if (isFocusedRef.current === true && current !== savedMemoRef.current) {
            onMemoChangeRef.current(take.takeId, current, field);
        }
    }, [memo, take.takeId, field]);

    return (
        <label className={styles['card-footer__memo']}>
            <span className={styles['card-footer__memo-label']}>{label}</span>
            <span className={styles['card-footer__memo-box']}>
                <AutoGrowTextarea
                    placeholder="フォーカスを外すと保存"
                    value={memo.value}
                    onFocus={() => {
                        isFocusedRef.current = true;
                    }}
                    onChange={(event) => {
                        memo.value = event.currentTarget.value;
                    }}
                    onBlur={() => {
                        isFocusedRef.current = false;
                        const current = memo.peek();
                        if (current !== savedMemoRef.current) {
                            savedMemoRef.current = current;
                            onMemoChangeRef.current(take.takeId, current, field);
                        }
                    }}
                />
            </span>
        </label>
    );
}

/**
 * 承認待ちと待ち行列のカードの下の操作 (取り消しと、見積もりを書いた2段階の投入)
 */
function ApprovalFooter({ focusTake: take, approval, budget, onApprove, onCancel }: TakeCardProps & { approval: ApprovalItem }) {
    const isCancelling = useSignal(false);
    // 上限の判定には、実績に加えて投入済みでまだ完了していない分の見積もりも含める
    const spentJpy = budget !== null ? budget.usedJpy + budget.committedJpy : 0;
    const isOverBudget = approval.estimateJpy > 0 && budget !== null && budget.limitJpy !== null && spentJpy + approval.estimateJpy > budget.limitJpy;
    return (
        <div className={styles['card-footer']}>
            {approval.unavailableReason !== null && (
                <p className={styles['card-footer__warning']}>
                    <Icon icon="solar:danger-triangle-linear" width="16" className="shrink-0" />
                    {approval.unavailableReason}
                </p>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1">
                <Button
                    size="sm"
                    variant="light"
                    isLoading={isCancelling.value}
                    startContent={isCancelling.value === false ? <Icon icon="solar:close-circle-linear" width="18" /> : undefined}
                    onPress={async () => {
                        if (isCancelling.value === true) {
                            return;
                        }
                        isCancelling.value = true;
                        try {
                            await onCancel();
                        } finally {
                            isCancelling.value = false;
                        }
                    }}
                >
                    取り消す
                </Button>
                {take.status === 'reserved' && (
                    <Tooltip
                        isDisabled={isOverBudget === false}
                        content={`今月の上限 ¥${formatJpy(budget?.limitJpy ?? 0)} を超えるため投入できません (実績 ¥${formatJpy(budget?.usedJpy ?? 0)}・投入済み ¥${formatJpy(budget?.committedJpy ?? 0)})`}
                    >
                        {/* 押せないボタンでもツールチップを出せるように包む */}
                        <span>
                            <TwoStepButton
                                size="sm"
                                isTwoStep={approval.estimateJpy > 0}
                                label={approval.estimateJpy > 0 ? `${formatEstimate(approval.estimateJpy, approval.estimateUsd)} で投入` : '追加の料金なしで投入'}
                                armedLabel={`もう一度押して ${formatPrice(approval.estimateJpy, approval.estimateUsd)} で投入`}
                                icon="solar:videocamera-record-linear"
                                isDisabled={isOverBudget || approval.unavailableReason !== null}
                                onConfirm={onApprove}
                            />
                        </span>
                    </Tooltip>
                )}
            </div>
        </div>
    );
}
