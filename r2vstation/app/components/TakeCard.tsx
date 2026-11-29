import { Button, ButtonGroup, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Input, Progress, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { memo, useEffect, useRef } from 'react';

import { IMAGE_QUALITY_LABELS, formatTakeName } from '~/components/GenerateViewModels';
import { TwoStepButton } from '~/components/TwoStepButton';
import { showSnackbar } from '~/contexts/snackbar';
import { useLongPress } from '~/hooks/useLongPress';
import { formatJpy } from '~/utils/PromptDoc';

import styles from './TakeCard.module.scss';

import type { ReactNode } from 'react';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { ApprovalItem, FinalizeOption, MonthlyBudget, RatingAxis, RatingValue, SessionKind, TakeItem, TileFrames } from '~/components/GenerateViewModels';


/** 評価の段階の名前 */
export const RATING_LABELS: Record<RatingValue, string> = {
    1: '部分的に使える',
    2: '使える',
    3: '本命',
};

/** メモを保存するまでの待ち時間 (ミリ秒) */
const MEMO_SAVE_DEBOUNCE_MS = 600;

/** タイル画像の1コマの下に付く時刻の帯の、コマの幅に対する比 (サーバーのタイルの描き方と同じ値) */
const TILE_CAPTION_RATIO = 0.15;

/** タイル画像の時刻の帯の最小の高さ (px。サーバーのタイルの描き方と同じ値) */
const TILE_CAPTION_MIN_PX = 20;

/** タイル画像の大きさの上限 (サーバーのタイルの描き方と同じ値) */
const TILE_CANVAS_LIMITS = { width: 7680, height: 4320, pixels: 7680 * 4320 };


/** カードの本体の見え方 (動画はプレイヤーかタイル、画像は組の分割か選んだ1枚) */
export type CardMode = 'tile' | 'player';

/** プレイヤーで移る時刻 (記録された秒数か、記録のない古いタイルで近似した動画の長さに対する割合) */
export type SeekTarget = { seconds: number } | { fraction: number };

export interface TakeCardProps {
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
    /** タイルのコマを押したときに移る時刻。移り終えたら null */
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
    /** メニューを開く (対象を省くと、カードで選んでいるテイク) */
    onOpenMenu: (position: ContextMenuPosition, takeId?: string) => void;
    onOpenInMaterials: () => void;
    /** ページ遷移なしでクイック素材加工モーダル (コマ切り出し＋背景除去 / SAM 3.1) を開く */
    onQuickMaterial?: (seconds: number) => void;
    /** いまの時刻のコマを切り出す (isChoosing なら置き場所を選んでから) */
    onCaptureFrame: (seconds: number, isChoosing: boolean) => void | Promise<void>;
    onMemoChange: (takeId: string, memo: string) => void;
    onFinalize: (resolution: string) => void | Promise<void>;
    onApprove: () => void | Promise<void>;
    onCancel: () => void | Promise<void>;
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
 * エンジンが出している割合 (Runway) を最優先にし、なければ過去の同じ条件の所要時間を目安に経過時間から割合を出す。
 * 順番待ちと、目安を過ぎたときと、目安がないときは割合を出さず (null)、動き続けるバーにする。
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒)
 * @returns 割合 (0〜1、分からなければ null) と、バーの横に出す文言
 */
export function generationProgress(take: TakeItem, now: number): { ratio: number | null; label: string } {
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
 * 生成中か (投入できたか分からずに止まったテイクは含めない)
 *
 * @param take テイク
 * @returns 生成中なら true
 */
export function isRunning(take: TakeItem): boolean {
    return (take.status === 'generating' || take.status === 'submitting') && take.isSubmissionUnknown === false;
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
        case 'submitting': return take.isSubmissionUnknown === true
            ? { icon: 'solar:question-circle-linear', label: '投入不明' }
            : { icon: 'svg-spinners:ring-resize', label: '投入中' };
        case 'generating': return { icon: 'svg-spinners:ring-resize', label: take.submittedAt !== null ? formatSeconds(dayjs(now).diff(dayjs(take.submittedAt), 'second')) : '生成中' };
        case 'failed': return { icon: 'solar:danger-triangle-linear', label: '失敗' };
        default: return null;
    }
}

/**
 * 画像や動画の縦横比を、幅を高さで割った値にする (CSS の aspect-ratio にも使う)
 *
 * @param ratio 生成の設定の縦横比 (16:9 など。Auto や記録のないものは 16:9 で代用する)
 * @returns 幅 / 高さ
 */
export function toAspectRatio(ratio: string): number {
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
 * タイル画像の押した位置にあるコマの時刻を、サーバーが記録したコマの位置から求める
 *
 * @param image 押したタイル画像 (縮小版でもよい)
 * @param clientX 押した位置 (横)
 * @param clientY 押した位置 (縦)
 * @param frames 元のタイル画像の寸法と、各コマの矩形と時刻
 * @returns 動画の先頭からの秒数 (コマの外なら null)
 */
function tileSecondsAt(image: HTMLImageElement, clientX: number, clientY: number, frames: TileFrames): number | null {
    // object-fit: contain で縮めて描いているので、余白を除いた画像の範囲を元のタイル画像の座標へ戻す
    const rect = image.getBoundingClientRect();
    const scale = Math.min(rect.width / frames.width, rect.height / frames.height);
    const x = (clientX - rect.left - (rect.width - frames.width * scale) / 2) / scale;
    const y = (clientY - rect.top - (rect.height - frames.height * scale) / 2) / scale;
    const frame = frames.frames.find(item => x >= item.x && x < item.x + item.width && y >= item.y && y < item.y + item.height);
    return frame?.time ?? null;
}

/**
 * タイル画像の押した位置が、動画のどのあたりのコマかを求める (コマの記録がない古いタイル画像のとき)
 *
 * タイル画像はコマを左上から右へ並べ、各コマの下に時刻の帯を付けた格子なので、画像の寸法から格子の列と行を割り出す。
 * 寸法の比だけでは 3×2 と 6×4 のような相似の格子を区別できないので、サーバーと同じ式でコマの幅を求め直し、一致する最も少ない列を採る。
 * コマの実際の時刻は画像に描かれているだけで画面には届いていないので、コマの順番から動画の長さに対する割合を近似する。
 *
 * @param image 押したタイル画像
 * @param clientX 押した位置 (横)
 * @param clientY 押した位置 (縦)
 * @param aspect コマの縦横比 (幅 / 高さ)
 * @param resolution 生成の解像度 (720p など。手で置いた動画は空)
 * @returns 動画の長さに対する割合 (格子を割り出せなければ null)
 */
function tileFractionAt(image: HTMLImageElement, clientX: number, clientY: number, aspect: number, resolution: string): number | null {
    const { naturalWidth, naturalHeight } = image;
    if (naturalWidth === 0 || naturalHeight === 0) {
        return null;
    }
    // object-fit: contain で縮めて描いているので、余白を除いた画像の範囲での位置を求める
    const rect = image.getBoundingClientRect();
    const scale = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
    const left = rect.left + (rect.width - naturalWidth * scale) / 2;
    const top = rect.top + (rect.height - naturalHeight * scale) / 2;
    const x = (clientX - left) / scale;
    const y = (clientY - top) / scale;
    if (x < 0 || y < 0 || x >= naturalWidth || y >= naturalHeight) {
        return null;
    }
    // 列の数を1から順に試し、コマの幅と時刻の帯の高さから行の数がちょうど割り切れるものを探す
    for (let columns = 1; columns <= 16; columns += 1) {
        const cellWidth = naturalWidth / columns;
        if (Number.isInteger(cellWidth) === false) {
            continue;
        }
        const cellHeight = Math.round(cellWidth / aspect) + Math.max(TILE_CAPTION_MIN_PX, Math.round(cellWidth * TILE_CAPTION_RATIO));
        const rows = naturalHeight / cellHeight;
        if (Math.abs(rows - Math.round(rows)) > 0.02 || Math.round(rows) < 1) {
            continue;
        }
        // 元の動画の幅 (解像度は短い辺の画素数) を上限に、サーバーと同じ式でコマの幅を求め直して確かめる
        const shortSide = Number(/^(\d+)p$/.exec(resolution)?.[1] ?? 0);
        const sourceWidth = shortSide > 0 ? Math.round(aspect >= 1 ? shortSide * aspect : shortSide) : Number.POSITIVE_INFINITY;
        const cellRatio = 1 / aspect + TILE_CAPTION_RATIO;
        const expectedWidth = Math.max(80, Math.min(
            sourceWidth,
            Math.floor(TILE_CANVAS_LIMITS.width / columns),
            Math.floor(TILE_CANVAS_LIMITS.height / Math.round(rows) / cellRatio),
            Math.floor(Math.sqrt(TILE_CANVAS_LIMITS.pixels / (columns * Math.round(rows) * cellRatio))),
        ));
        if (Math.abs(expectedWidth - cellWidth) > 1) {
            continue;
        }
        const count = columns * Math.round(rows);
        const index = Math.floor(y / cellHeight) * columns + Math.floor(x / cellWidth);
        return Math.min(0.999, (index + 0.5) / count);
    }
    return null;
}


/**
 * 結果の流れの1枚のカード (1回の生成)
 *
 * 見出しにテイク番号・モデル・設定・送ったプロンプトの版と冒頭・評価・不採用を、本体にタイルかプレイヤー (画像は組の分割) を、
 * 下にこのコマを使う・素材ツールで開く・メモを置く。承認待ちと待ち行列のカードは、下で投入と取り消しができる。
 */
export function TakeCard(props: TakeCardProps) {
    const { takes, kind, focusTake: take, isCurrent, selectedIds, approval, layout, onSelect, onOpenMenu } = props;
    const isPromptOpen = useSignal(false);
    // 長押しは指の位置にある画像 (画像の組では押した1枚) を対象にする
    const longPressHandlers = useLongPress(position => onOpenMenu(position, menuTargetAt(document.elementFromPoint(position.x, position.y), take.takeId)));
    const isImage = kind === 'image';
    const isSelected = takes.some(item => selectedIds.has(item.takeId));
    const isAllRejected = takes.every(item => item.isRejected === true);
    const selectionCount = selectedIds.has(take.takeId) === true ? selectedIds.size : 1;
    const countSuffix = selectionCount > 1 ? ` (${selectionCount} 件)` : '';
    const isCompleted = take.status === 'completed';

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
            <CardHeader {...props} countSuffix={countSuffix} isPromptOpen={isPromptOpen.value} onTogglePrompt={() => {
                isPromptOpen.value = !isPromptOpen.value;
            }} />
            {isPromptOpen.value === true && take.sentPrompt !== null && (
                <div className={styles['sent-prompt']}>
                    {take.isManual === false && (
                        <p className="mb-1 text-xs text-app-light">
                            {[take.modelLabel, take.engineLabel, take.resolution, take.ratio, isImage === false && take.duration > 0 ? `${take.duration}s` : '', isImage === false && take.hasAudio !== null && take.hasAudio !== undefined ? (take.hasAudio === true ? '音声あり' : '音声なし') : '', take.conversionLabel ?? ''].filter(Boolean).join(' · ')}
                        </p>
                    )}
                    <p className={`${styles['sent-prompt__text']} scrollbar-thin`}>{take.sentPrompt}</p>
                    <Button size="sm" variant="flat" color="primary" className="mt-1.5" startContent={<Icon icon="solar:history-linear" width="16" />} onPress={props.onRestorePrompt}>
                        {take.version > 0 ? `プロンプト・参照・設定を v${take.version} から復元` : 'このプロンプト・設定をフォームに復元'}
                    </Button>
                </div>
            )}
            {/* 長押しのメニューは本体の上だけで受ける (ボタンの長押しと取り合わないため) */}
            <div className={styles['take-card__body']} style={{ '--card-aspect': bodyAspect(props) } as React.CSSProperties} {...longPressHandlers}>
                {isImage === true ? <ImageBody {...props} /> : <VideoBody {...props} />}
            </div>
            {approval !== null
                ? <ApprovalFooter {...props} approval={approval} />
                : <CardFooter {...props} isCompleted={isCompleted} layout={layout} />}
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
        // タイルは描くたびに入れ物を作り直すので、URL とコマの記録で比べる
        if (key === 'tile') {
            return left.tile?.url === right.tile?.url && left.tile?.frames === right.tile?.frames;
        }
        return left[key] === right[key];
    });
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
 * カードの見出し (テイク番号・モデル・設定・プロンプトの版と冒頭・評価・不採用・メニュー)
 */
function CardHeader({ takes, kind, focusTake: take, countSuffix, isPromptOpen, onTogglePrompt, onRate, onToggleRejected, onRestorePrompt, onOpenMenu }: TakeCardProps & { countSuffix: string; isPromptOpen: boolean; onTogglePrompt: () => void }) {
    const isImage = kind === 'image';
    const lead = takes[0];
    const isCompleted = take.status === 'completed';
    // 手で置いた動画は生成の設定を持たないので、そのことだけを出す (Runway 履歴がある場合は設定も並べる)
    const meta = take.isManual === true
        ? take.engineLabel
        : [
            take.engineLabel,
            ...(take.resolution !== '' ? [take.resolution] : []),
            ...(take.ratio !== '' ? [take.ratio] : []),
            ...(isImage === true ? [`${Math.max(takes.length, lead.groupSize ?? 1)}枚`] : take.duration > 0 ? [`${take.duration}s`] : []),
            ...(isImage === false && take.hasAudio !== null && take.hasAudio !== undefined ? [take.hasAudio === true ? '音声あり' : '音声なし'] : []),
            ...(take.quality !== null ? [`品質 ${IMAGE_QUALITY_LABELS[take.quality] ?? take.quality}`] : []),
            ...(take.conversionLabel !== null && take.conversionLabel !== undefined && take.conversionLabel !== '' ? [take.conversionLabel] : []),
            ...(take.isDraft === true ? ['Draft'] : []),
            ...(take.draftOfNumber !== null ? [`Take${String(take.draftOfNumber).padStart(2, '0')} の本生成`] : []),
        ].join(' · ');
    const promptLines = (take.sentPrompt ?? '').split('\n').map(line => line.trim()).filter(line => line !== '');
    const firstLine = promptLines.find(line => /^【[^】]+】$/.test(line) === false && /^#{1,6}\s+/.test(line) === false)
        ?? promptLines[0]
        ?? '';

    return (
        <header className={styles['card-header']}>
            <div className={styles['card-header__row']}>
                <span className={styles['card-header__number']}>{isImage === true ? formatTakeName({ number: lead.number }) : formatTakeName(take)}</span>
                {/* 画像の組では、見出しの評価がどの1枚にかかるかを添える */}
                {isImage === true && takes.length > 1 && <span className={styles['card-header__image']}>{formatTakeName(take).slice(-1)}</span>}
                <span className={styles['card-header__model']}>{take.modelLabel !== '' ? take.modelLabel : take.engineLabel}</span>
                <Tooltip content={meta} delay={350} closeDelay={0}>
                    <span className={styles['card-header__meta']}>{meta}</span>
                </Tooltip>
                <div className={styles['card-header__actions']}>
                    {(isImage === true ? ['video'] as const : ['video', 'audio'] as const).map(axis => (
                        <RatingStars key={axis} take={take} axis={axis} label={isImage === true ? '評価' : axis === 'video' ? '映像' : '音声'} countSuffix={countSuffix} isDisabled={isCompleted === false} onRate={value => onRate(axis, value)} />
                    ))}
                    <Tooltip content={take.isRejected === true ? `不採用から戻す${countSuffix} (X)` : `不採用にする${countSuffix} (X)`}>
                        <Button
                            size="sm"
                            variant={take.isRejected === true ? 'flat' : 'light'}
                            color={take.isRejected === true ? 'danger' : 'default'}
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
            {/* 送ったプロンプトの版と冒頭。押すと全文を開く */}
            <div className={styles['card-header__row']}>
                {take.sentPrompt !== null ? (
                    <>
                        <button type="button" className={styles['card-header__prompt']} aria-expanded={isPromptOpen} onClick={onTogglePrompt}>
                            {take.version > 0 && <span className={styles['card-header__version']}>v{take.version}</span>}
                            <span className="truncate">{firstLine}</span>
                            <Icon icon={isPromptOpen === true ? 'solar:alt-arrow-up-linear' : 'solar:alt-arrow-down-linear'} width="14" className="shrink-0" />
                        </button>
                        <Tooltip content={take.version > 0 ? `プロンプト・参照・生成設定を v${take.version} からフォームへ復元します` : 'このテイクのプロンプトと設定をフォームへ復元します'}>
                            <Button size="sm" variant="flat" color="primary" className={styles['card-header__restore']} startContent={<Icon icon="solar:history-linear" width="16" />} onPress={onRestorePrompt}>
                                <span className={styles['card-header__restore-label']}>プロンプト・設定を復元</span>
                            </Button>
                        </Tooltip>
                    </>
                ) : (
                    // 手で置いた動画のように送った記録のないテイクは、版を出さずにそう書く
                    <span className={styles['card-header__no-prompt']}>送ったプロンプトの記録はありません</span>
                )}
            </div>
        </header>
    );
}

/**
 * 映像か音声の3段階の評価の星 (付けた段階まで塗る。同じ段階を押すと外す)
 */
function RatingStars({ take, axis, label, countSuffix, isDisabled, onRate }: { take: TakeItem; axis: RatingAxis; label: string; countSuffix: string; isDisabled: boolean; onRate: (value: RatingValue) => void }) {
    return (
        <div className={styles['rating']} role="group" aria-label={`${label}の評価`}>
            <span className={styles['rating__label']}>{label}</span>
            {([1, 2, 3] as const).map(value => (
                <Tooltip key={value} content={`${label}: ${RATING_LABELS[value]}${countSuffix} (${axis === 'audio' ? 'Shift+' : ''}${value})`}>
                    <button
                        type="button"
                        className={[styles['rating__star'], (take.ratings[axis] ?? 0) >= value ? styles['rating__star--on'] : ''].join(' ')}
                        aria-label={`${label}: ${RATING_LABELS[value]}${countSuffix}`}
                        aria-pressed={take.ratings[axis] === value}
                        disabled={isDisabled}
                        onClick={() => onRate(value)}
                    >
                        <Icon icon={(take.ratings[axis] ?? 0) >= value ? 'solar:star-bold' : 'solar:star-linear'} width="18" />
                    </button>
                </Tooltip>
            ))}
        </div>
    );
}


// ***** 本体 *****

/**
 * 動画のカードの本体 (タイルかプレイヤー。まだ動画がないテイクは状態と進み具合)
 *
 * プレイヤーは画面に入っているカードだけが動画を読み込み、画面の外では縮小画像に戻す。
 */
function VideoBody({ focusTake: take, mode, seekTarget, isOnScreen, now, approval, onModeChange, onSeekDone }: TakeCardProps) {
    const videoRef = useRef<HTMLVideoElement | null>(null);

    // タイルのコマを押してプレイヤーに切り替えたときは、読み込めたらその時刻で止めて見せる
    useEffect(() => {
        const video = videoRef.current;
        if (video === null || seekTarget === null) {
            return;
        }
        const seek = () => {
            if (Number.isFinite(video.duration) === true && video.duration > 0) {
                video.currentTime = 'seconds' in seekTarget ? Math.min(seekTarget.seconds, video.duration) : video.duration * seekTarget.fraction;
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
                <Tooltip content="コマを押すと、プレイヤーでその時刻を開きます" delay={600} closeDelay={0}>
                    <img
                        src={take.tile.url}
                        alt={`${formatTakeName(take)} のタイル画像`}
                        decoding="async"
                        draggable={false}
                        className={`${styles['take-card__media']} ${styles['take-card__media--tile']}`}
                        onClick={(event) => {
                            // コマの位置と時刻の記録があればそれを使い、古いタイルは格子を割り出して近似する
                            if (take.tile !== null && take.tile.frames !== null) {
                                const seconds = tileSecondsAt(event.currentTarget, event.clientX, event.clientY, take.tile.frames);
                                onModeChange('player', { seconds: seconds ?? 0 });
                                return;
                            }
                            const fraction = tileFractionAt(event.currentTarget, event.clientX, event.clientY, toAspectRatio(take.ratio), take.resolution);
                            onModeChange('player', { fraction: fraction ?? 0 });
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
                        onClick={() => onModeChange('player', { seconds: 0 })}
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
        <video
            ref={videoRef}
            key={take.fileUrl}
            data-take-video={take.takeId}
            src={take.fileUrl}
            poster={take.thumbnailUrl ?? undefined}
            preload="metadata"
            controls
            loop
            playsInline
            className={styles['take-card__media']}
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
    if (take.status === 'submitting' || take.status === 'generating') {
        return (
            <StageMessage
                icon="svg-spinners:ring-resize"
                title={take.status === 'submitting' ? '投入しています' : '生成中'}
                description={take.submittedAt !== null ? `${formatSeconds(dayjs(now).diff(dayjs(take.submittedAt), 'second'))}経過` : undefined}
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


// ***** 下の操作 *****

/**
 * カードの下の操作 (このコマを使う・素材ツールで開く・本生成・メモ)
 */
function CardFooter({ kind, focusTake: take, mode, finalizeOptions, layout, isCompleted, onCaptureFrame, onOpenInMaterials, onQuickMaterial, onMemoChange, onFinalize, onModeChange }: TakeCardProps & { isCompleted: boolean }) {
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
     * いま再生か一時停止しているコマの時刻を、このカードのプレイヤーから読む
     *
     * @param target 押したボタン
     * @returns 時刻 (秒)。プレイヤーがなければ null
     */
    const currentSeconds = (target: EventTarget): number | null => {
        const video = findVideo(target);
        return video !== null ? video.currentTime : null;
    };

    /**
     * プレイヤーを相対秒数だけ早送り・巻き戻しする
     *
     * @param target 押したボタン
     * @param deltaSec 移動する秒数 (-5 や +5)
     */
    const seekBy = (target: EventTarget, deltaSec: number) => {
        const video = findVideo(target);
        if (video === null || Number.isFinite(video.duration) === false) {
            return;
        }
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + deltaSec));
    };

    /**
     * コマ切り出しを loading 表示付きで実行する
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

    // 生成中・失敗のテイクには、メモだけを残す
    return (
        <div className={styles['card-footer']}>
            {isVideo === true && mode === 'player' && (
                <ButtonGroup size="sm" variant="flat" className="shrink-0">
                    <Tooltip content="5秒巻き戻し">
                        <Button
                            isIconOnly
                            aria-label="5秒巻き戻し"
                            onPress={event => seekBy(event.target, -5)}
                        >
                            <Icon icon="solar:rewind-5-seconds-back-linear" width="16" />
                        </Button>
                    </Tooltip>
                    <Tooltip content="5秒早送り">
                        <Button
                            isIconOnly
                            aria-label="5秒早送り"
                            onPress={event => seekBy(event.target, 5)}
                        >
                            <Icon icon="solar:rewind-5-seconds-forward-linear" width="16" />
                        </Button>
                    </Tooltip>
                </ButtonGroup>
            )}
            {isVideo === true && mode === 'player' && (
                <ButtonGroup size="sm" variant="flat" className="shrink-0">
                    <Tooltip content="再生か一時停止しているコマを、元の解像度の画像として直前の置き場所に保存します">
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
                            このコマを使う
                        </Button>
                    </Tooltip>
                    <Dropdown placement="bottom-start">
                        <DropdownTrigger>
                            <Button
                                isIconOnly
                                isLoading={runningAction.value === 'choose'}
                                isDisabled={runningAction.value === 'capture'}
                                aria-label="置き場所を選んでこのコマを使う"
                            >
                                {runningAction.value !== 'choose' && <Icon icon="solar:alt-arrow-down-linear" width="14" />}
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="このコマの使い方"
                            onAction={(key) => {
                                const video = findVideo();
                                if (key === 'quick-material' && onQuickMaterial !== undefined) {
                                    onQuickMaterial(video !== null ? video.currentTime : 0);
                                    return;
                                }
                                if (video === null) {
                                    onModeChange('player');
                                    void showSnackbar('info', 'プレイヤーへ切り替えました。使いたいコマで止めて、もう一度選んでください。');
                                    return;
                                }
                                void runCapture('choose', video.currentTime, true);
                            }}
                        >
                            <DropdownItem key="choose" startContent={<Icon icon="solar:folder-open-linear" width="18" />}>置き場所を選んで保存</DropdownItem>
                            {onQuickMaterial !== undefined ? (
                                <DropdownItem key="quick-material" startContent={<Icon icon="solar:scissors-square-linear" width="18" />}>クイック加工 (背景除去・切り抜き)</DropdownItem>
                            ) : null}
                        </DropdownMenu>
                    </Dropdown>
                </ButtonGroup>
            )}
            {take.fileUrl !== null && (
                <Tooltip content={onQuickMaterial !== undefined ? 'ページ遷移なしで背景除去・切り抜きを行います (モーダル内からフル素材ツールも開けます)' : '素材ツールで開きます (背景の除去・切り抜きなど)'}>
                    <Button
                        size="sm"
                        variant="light"
                        className="shrink-0"
                        isIconOnly={layout === 'mobile'}
                        aria-label={onQuickMaterial !== undefined ? 'クイック素材加工' : '素材ツールで開く'}
                        startContent={layout === 'desktop' ? <Icon icon="solar:magic-stick-3-linear" width="18" /> : undefined}
                        onPress={(event) => {
                            if (onQuickMaterial !== undefined) {
                                const seconds = currentSeconds(event.target) ?? 0;
                                onQuickMaterial(seconds);
                            } else {
                                onOpenInMaterials();
                            }
                        }}
                    >
                        {layout === 'desktop' ? (onQuickMaterial !== undefined ? '素材加工' : '素材ツールで開く') : <Icon icon="solar:magic-stick-3-linear" width="18" />}
                    </Button>
                </Tooltip>
            )}
            {/* 下書きのテイクだけ、解像度を選んで本生成できる */}
            {take.isDraft === true && isCompleted === true && finalizeOption !== null && (
                <div className="flex shrink-0 items-center">
                    <Dropdown placement="top">
                        <DropdownTrigger>
                            <Button size="sm" variant="flat" className="rounded-r-none" aria-label={`本生成の解像度: ${finalizeResolution.value}`} endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" />}>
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
                        size="sm"
                        className="rounded-l-none"
                        // 判定できないときは課金ありとして2段階にする
                        isTwoStep={finalizeOption.isBillable}
                        label="このテイクを本生成"
                        armedLabel={`約 ¥${formatJpy(finalizeOption.estimateJpy)} で本生成`}
                        icon="solar:rocket-2-linear"
                        onConfirm={() => onFinalize(finalizeOption.resolution)}
                    />
                </div>
            )}
            <TakeMemo key={take.takeId} take={take} onMemoChange={onMemoChange} />
        </div>
    );
}

/**
 * テイクのメモ (打つのを止めて少し待つと保存する)
 */
function TakeMemo({ take, onMemoChange }: { take: TakeItem; onMemoChange: (takeId: string, memo: string) => void }) {
    const memo = useSignal(take.memo);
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

    // 閉じるときに、待っているメモを保存する
    useEffect(() => () => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            onMemoChangeRef.current(take.takeId, memo.peek());
        }
    }, [memo, take.takeId]);

    return (
        <Input
            size="sm"
            aria-label={`${formatTakeName(take)} のメモ`}
            placeholder="メモ (自動で保存します)"
            className={styles['card-footer__memo']}
            startContent={<Icon icon="solar:notes-linear" width="16" className="text-app-placeholder" />}
            value={memo.value}
            onValueChange={(value) => {
                memo.value = value;
                if (timerRef.current !== null) {
                    window.clearTimeout(timerRef.current);
                }
                timerRef.current = window.setTimeout(() => {
                    timerRef.current = null;
                    onMemoChangeRef.current(take.takeId, value);
                }, MEMO_SAVE_DEBOUNCE_MS);
            }}
        />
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
                                label={approval.estimateJpy > 0 ? `約 ¥${formatJpy(approval.estimateJpy)} で投入` : '追加の料金なしで投入'}
                                armedLabel={`もう一度押して ¥${formatJpy(approval.estimateJpy)} で投入`}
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
