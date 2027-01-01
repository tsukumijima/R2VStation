import { Button, Checkbox, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AGENT_REVIEWER_LABELS, CUT_RATING_LABELS, formatTakeName } from '~/components/GenerateViewModels';

import styles from './TakeCuts.module.scss';

import type { MouseEvent as ReactMouseEvent, TextareaHTMLAttributes } from 'react';
import type { AgentCutReview, AgentReviewer, CutRatingValue, TakeCutItem, TakeItem } from '~/components/GenerateViewModels';
import type { VideoSegment } from '~/components/VideoPlayer';


/** AI のレビュアーを並べる順 (機械的な要件検査の Sol を先に、審美の Opus と Neon を後に) */
const AGENT_REVIEWER_ORDER: AgentReviewer[] = ['sol', 'opus', 'neon'];

/** カットの評価の段階 */
const CUT_RATING_VALUES: CutRatingValue[] = [1, 2, 3, 4];


// ***** 表示の補助 *****

/**
 * カットの区間を「0.00–1.46s (35f)」の形にする
 *
 * @param cut カット
 * @returns 表示用の文字列
 */
export function formatCutRange(cut: TakeCutItem): string {
    return `${cut.startSec.toFixed(2)}–${cut.endSec.toFixed(2)}s (${cut.endFrame - cut.startFrame}f)`;
}

/**
 * カットの表示名を「Take03 C2」の形にする
 *
 * @param take カットを含むテイク
 * @param cut カット
 * @returns 表示名
 */
export function formatCutName(take: Pick<TakeItem, 'number'>, cut: Pick<TakeCutItem, 'number'>): string {
    return `${formatTakeName({ number: take.number })} C${cut.number}`;
}

/**
 * 再生位置が属するカットを求める
 *
 * @param cuts テイクのカット (時刻の順)
 * @param seconds 再生位置 (秒)
 * @returns カット (末尾を過ぎた位置は最後のカット)
 */
export function findCutAt(cuts: readonly TakeCutItem[], seconds: number): TakeCutItem | undefined {
    return cuts.find(cut => seconds >= cut.startSec && seconds < cut.endSec) ?? (seconds >= (cuts.at(-1)?.endSec ?? 0) ? cuts.at(-1) : cuts[0]);
}

/**
 * 人間のカット評価から帯の色の種類を決める
 *
 * @param rating 人間のカット評価
 * @returns 帯の色の種類
 */
function cutTone(rating: CutRatingValue | null): VideoSegment['tone'] {
    switch (rating) {
        case 4: return 'best';
        case 3: return 'good';
        case 2: return 'neutral';
        case 1: return 'bad';
        default: return 'empty';
    }
}

/**
 * カットの帯の下縁に出す印を決める (AI の採点の割れを優先し、次に人間が未評価の AI の本命候補)
 *
 * @param cut カット
 * @returns 印 (なければ null)
 */
function cutMarker(cut: TakeCutItem): VideoSegment['marker'] {
    if (cut.hasAgentSplit === true) {
        return 'warning';
    }
    return cut.rating === null && cut.agentRating === 4 ? 'accent' : null;
}

/**
 * カットをプレイヤーのシークバーの直下の区間にする
 *
 * @param cuts テイクのカット
 * @returns プレイヤーの区間
 */
export function toVideoSegments(cuts: readonly TakeCutItem[]): VideoSegment[] {
    return cuts.map(cut => ({
        id: cut.cutId,
        startSec: cut.startSec,
        endSec: cut.endSec,
        tone: cutTone(cut.rating),
        marker: cutMarker(cut),
        label: [
            `C${cut.number} ${formatCutRange(cut)}`,
            cut.rating !== null ? `人間: ★${cut.rating} ${CUT_RATING_LABELS[cut.rating]}` : '人間: 未評価',
            cut.agentRating !== null ? `AI: ★${cut.agentRating}` : null,
            cut.hasAgentSplit === true ? 'AI の採点が割れています' : null,
        ].filter(part => part !== null).join(' / '),
    }));
}

/**
 * レビュアーごとの最新の採点を求める (同じレビュアーが検品し直したときは配列の最後の記録を使う)
 *
 * @param reviews カットの AI の採点の記録
 * @returns レビュアーの順に並べた最新の採点
 */
function latestReviews(reviews: readonly AgentCutReview[]): AgentCutReview[] {
    return AGENT_REVIEWER_ORDER.flatMap((reviewer) => {
        const latest = reviews.filter(review => review.reviewer === reviewer).at(-1);
        return latest !== undefined ? [latest] : [];
    });
}

/**
 * カットの代表フレームを、タイル画像の1フレームから切り出して表示するための位置を求める
 *
 * @param take カットを含むテイク
 * @param cut カット
 * @returns タイル画像の URL と、1フレームを枠いっぱいに出すための大きさと位置 (フレームの記録がなければ null)
 */
function cutTileFrame(take: TakeItem, cut: TakeCutItem): { url: string; aspect: number; width: string; left: string; top: string } | null {
    const frames = take.tile?.frames;
    if (take.tile === null || frames === null || frames === undefined || frames.frames.length === 0) {
        return null;
    }
    // カットの区間の中に収録したフレームだけを候補にし、中央に最も近いものを代表にする
    // 区間の外のフレームを選ぶと別のカットの絵を出してしまうので、区間の中にフレームがなければ代表を出さない
    const candidates = frames.frames.filter(item => item.time >= cut.startSec && item.time < cut.endSec);
    if (candidates.length === 0) {
        return null;
    }
    const middle = (cut.startSec + cut.endSec) / 2;
    const frame = candidates.reduce((best, item) => Math.abs(item.time - middle) < Math.abs(best.time - middle) ? item : best);
    // タイルの1フレームの下には時刻の帯が付くので、枠は動画の縦横比にして帯を枠の外へ逃がす
    const ratio = /^(\d+):(\d+)$/.exec(take.ratio);
    const aspect = ratio !== null ? Number(ratio[1]) / Number(ratio[2]) : 16 / 9;
    // 枠の幅をフレームの幅に合わせて拡大するので、上下の位置も幅を基準に求める (top の割合は枠の高さに対する値)
    return {
        url: take.tile.url,
        aspect,
        width: `${(frames.width / frame.width) * 100}%`,
        left: `${-(frame.x / frame.width) * 100}%`,
        top: `${-(frame.y / frame.width) * aspect * 100}%`,
    };
}


// ***** 入力欄 *****

/**
 * 内容に合わせて1行から伸び、中でスクロールしない入力欄
 *
 * CSS の field-sizing: content に対応していないブラウザでは、内容と幅の変化に合わせて高さを JS で求める。
 */
export function AutoGrowTextarea({ className, value, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string }) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    /**
     * field-sizing: content に対応していないブラウザだけ、内容の高さに合わせて入力欄の高さを測り直す
     */
    const resize = () => {
        const textarea = textareaRef.current;
        if (textarea === null || CSS.supports('field-sizing', 'content') === true) {
            return;
        }
        textarea.style.height = 'auto';
        textarea.style.height = `${textarea.scrollHeight}px`;
    };
    const resizeRef = useRef(resize);
    resizeRef.current = resize;

    // 内容が変わったら測り直す
    useEffect(() => {
        resizeRef.current();
    }, [value]);

    // 幅が変わると折り返しの行数が変わるので、幅の変化でも測り直す
    useEffect(() => {
        const textarea = textareaRef.current;
        if (textarea === null || CSS.supports('field-sizing', 'content') === true) {
            return;
        }
        const observer = new ResizeObserver(() => resizeRef.current());
        observer.observe(textarea);
        return () => observer.disconnect();
    }, []);

    return <textarea ref={textareaRef} rows={1} {...props} value={value} className={[styles['auto-grow'], className ?? ''].join(' ')} />;
}


// ***** 評価と書き出し *****

/**
 * カットの人間の評価の星 (4段階。付けた段階まで塗る。同じ段階を押すと外すかは呼び出し側が決める)
 */
export function CutStars({ cut, isDisabled = false, onRate }: { cut: TakeCutItem; isDisabled?: boolean; onRate: (value: CutRatingValue) => void }) {
    return (
        <div className={styles['cut-stars']} role="group" aria-label={`C${cut.number} の人間の評価`}>
            {CUT_RATING_VALUES.map(value => (
                <Tooltip key={value} content={`C${cut.number}: ${CUT_RATING_LABELS[value]} (${value})`} delay={300} closeDelay={0}>
                    <button
                        type="button"
                        className={[styles['cut-stars__star'], (cut.rating ?? 0) >= value ? styles['cut-stars__star--on'] : ''].join(' ')}
                        aria-label={`C${cut.number}: ${CUT_RATING_LABELS[value]}`}
                        aria-pressed={cut.rating === value}
                        disabled={isDisabled}
                        onClick={() => onRate(value)}
                    >
                        <Icon icon={(cut.rating ?? 0) >= value ? 'solar:star-bold' : 'solar:star-linear'} width="16" />
                    </button>
                </Tooltip>
            ))}
        </div>
    );
}

/**
 * AI の合議評価のバッジ (ホバーでレビュアーごとの採点と講評の内訳を出す)
 */
export function AgentConsensusBadge({ cut }: { cut: TakeCutItem }) {
    const reviews = latestReviews(cut.agentReviews);
    // AI がまだ一度も検品していないカットには何も出さない
    if (reviews.length === 0 && cut.agentRating === null) {
        return null;
    }
    const content = (
        <div className={styles['agent-tooltip']}>
            <p className={styles['agent-tooltip__title']}>
                AI の合議: {cut.agentRating !== null ? `★${cut.agentRating} ${CUT_RATING_LABELS[cut.agentRating]}` : '確定していません'}
            </p>
            {cut.hasAgentSplit === true && <p className={styles['agent-tooltip__warning']}>Opus と Neon の採点が2段階以上割れています</p>}
            {reviews.map(review => (
                <div key={review.reviewer} className={styles['agent-tooltip__row']}>
                    <span className={styles['agent-tooltip__reviewer']}>{AGENT_REVIEWER_LABELS[review.reviewer]}</span>
                    <span>
                        {review.reviewer === 'sol'
                            ? review.gate === 'fatal' ? `致命的な違反 ${review.violations.length} 件` : review.gate === 'pass' ? '要件を通過' : '要件の検査のみ'
                            : review.rating !== null ? `★${review.rating}` : '未採点'}
                        {review.memo !== '' && <span className={styles['agent-tooltip__memo']}>{review.memo}</span>}
                    </span>
                </div>
            ))}
        </div>
    );
    return (
        <Tooltip content={content} delay={200} closeDelay={0} placement="bottom">
            <span
                className={[
                    styles['agent-badge'],
                    cut.agentRating === 4 ? styles['agent-badge--best'] : '',
                    cut.hasAgentSplit === true ? styles['agent-badge--split'] : '',
                ].join(' ')}
                tabIndex={0}
                aria-label={`C${cut.number} の AI の合議評価: ${cut.agentRating !== null ? `★${cut.agentRating}` : '未確定'}${cut.hasAgentSplit === true ? '。採点が割れています' : ''}`}
            >
                <Icon icon="solar:cpu-linear" width="13" />
                {cut.agentRating !== null ? `★${cut.agentRating}` : '—'}
                {cut.hasAgentSplit === true && <Icon icon="solar:branching-paths-up-linear" width="13" />}
            </span>
        </Tooltip>
    );
}

/**
 * カットを単体の MP4 として書き出すボタン
 */
export function CutExportButton({ label, isExporting, onPress }: { label: string; isExporting: boolean; onPress: () => void }) {
    return (
        <Tooltip content={`${label} を単体の MP4 として 05_Export/Cuts に書き出します`} delay={300} closeDelay={0}>
            <Button size="sm" variant="light" isIconOnly isLoading={isExporting} aria-label={`${label} を単体の MP4 として書き出す`} className={`control ${styles['cut-export']}`} onPress={onPress}>
                {/* solar:export-linear は上向きの矢印でアップロードと見分けにくいので、書類から右へ出る矢印で書き出しを表す */}
                <Icon icon="solar:file-right-linear" width="16" />
            </Button>
        </Tooltip>
    );
}

/**
 * AI のレビュアーごとの講評 (講評のあるレビュアーだけを、Sol・Opus・Neon の順に並べる)
 */
function AgentMemoLines({ cut }: { cut: TakeCutItem }) {
    const reviews = latestReviews(cut.agentReviews).filter(review => review.memo !== '');
    if (reviews.length === 0) {
        return <p className={styles['agent-memo__empty']}>AI の講評はまだありません</p>;
    }
    return (
        <div className={styles['agent-memo__lines']}>
            {reviews.map(review => (
                <p key={review.reviewer} className={styles['agent-memo__line']}>
                    <span className={[styles['agent-memo__reviewer'], styles[`agent-memo__reviewer--${review.reviewer}`]].join(' ')}>{AGENT_REVIEWER_LABELS[review.reviewer]}</span>
                    {review.memo}
                </p>
            ))}
        </div>
    );
}


// ***** カードのカットの欄 *****

interface TakeCutsSectionProps {
    take: TakeItem;
    cuts: TakeCutItem[];
    /** いま評価とメモの対象のカット (再生位置が属するカットか、押して選んだカット) */
    activeCutId: string;
    /** 全カットの行とメモ欄を展開するか (false なら1行の星のバッジの帯に畳む) */
    isExpanded: boolean;
    /** カットを選ぶ (そのカットの先頭へ移り、shouldPlay なら再生する) */
    onSelectCut: (cutId: string, options: { shouldPlay: boolean }) => void;
    onRateCut: (cutId: string, value: CutRatingValue) => void;
    /** カットのメモを保存する (保存できたら true) */
    onCutMemoChange: (cutId: string, memo: string) => Promise<boolean>;
    onExportCuts: (cutIds: string[]) => Promise<void>;
}

/**
 * テイクのカードのカットの欄
 *
 * 展開しているときは、全カットの行 (見出しと人間のメモ欄) を1つのリストに並べ、いまのカットの行だけを開いて AI の講評を添える。
 * 同じカットの見出しとメモ欄を2か所に出さないので、どこに書けばよいかで迷わない。
 * 畳んでいるときは、カットごとの星を1行のバッジの帯にまとめ、押すとそのカットを選んで再生する。
 */
export function TakeCutsSection({ take, cuts, activeCutId, isExpanded, onSelectCut, onRateCut, onCutMemoChange, onExportCuts }: TakeCutsSectionProps) {
    // カットごとの編集中のメモ
    // 下書きは保存に成功したときだけ捨て、失敗したら欄に残して次のフォーカスの外れで送り直す
    const drafts = useSignal<ReadonlyMap<string, string>>(new Map());
    const exportingCutIds = useSignal<ReadonlySet<string>>(new Set());
    // メモ欄に入力している間は、そのカットの行を開いたまま保つ (再生が次のカットへ進んでも、入力中の行の上下をずらさない)
    const focusedCutId = useSignal<string | null>(null);
    const cutsRef = useRef(cuts);
    cutsRef.current = cuts;
    const onCutMemoChangeRef = useRef(onCutMemoChange);
    onCutMemoChangeRef.current = onCutMemoChange;
    // 保存を送っている最中のメモ (結果が届く前に欄を畳んでも、同じ内容を二重に保存しないため)
    const savingMemosRef = useRef(new Map<string, string>());

    // 欄を畳むときに保存していない下書きが残っていれば保存する
    useEffect(() => () => {
        for (const [cutId, memo] of drafts.peek()) {
            if (cutsRef.current.find(cut => cut.cutId === cutId)?.memo !== memo && savingMemosRef.current.get(cutId) !== memo) {
                void onCutMemoChangeRef.current(cutId, memo);
            }
        }
    }, [drafts]);

    /**
     * カットのメモの下書きを変える
     *
     * @param cutId カット
     * @param memo 編集中のメモ
     */
    const setDraft = (cutId: string, memo: string) => {
        drafts.value = new Map(drafts.value).set(cutId, memo);
    };

    /**
     * カットのメモの下書きを、内容が変わっていなければ捨てる
     *
     * @param cutId カット
     * @param memo 捨ててよい内容 (保存した内容か、保存済みのメモと同じ内容)
     */
    const dropDraft = (cutId: string, memo: string) => {
        if (drafts.peek().get(cutId) !== memo) {
            return;
        }
        const next = new Map(drafts.peek());
        next.delete(cutId);
        drafts.value = next;
    };

    /**
     * 入力欄から離れたときに、下書きが保存済みのメモと違えば保存する
     *
     * 保存に成功したら下書きを捨て、失敗したら下書きを残して、同じ内容でも次のフォーカスの外れで送り直せるようにする。
     *
     * @param cut カット
     */
    const commitDraft = async (cut: TakeCutItem) => {
        const memo = drafts.peek().get(cut.cutId);
        if (memo === undefined) {
            return;
        }
        if (memo === cut.memo) {
            dropDraft(cut.cutId, memo);
            return;
        }
        if (savingMemosRef.current.get(cut.cutId) === memo) {
            return;
        }
        savingMemosRef.current.set(cut.cutId, memo);
        const isSaved = await onCutMemoChangeRef.current(cut.cutId, memo);
        if (savingMemosRef.current.get(cut.cutId) === memo) {
            savingMemosRef.current.delete(cut.cutId);
        }
        if (isSaved === true) {
            dropDraft(cut.cutId, memo);
        }
    };

    /**
     * カットを書き出す (書き出しの間はボタンを処理中にする)
     *
     * @param cutId カット
     */
    const exportCut = async (cutId: string) => {
        if (exportingCutIds.value.has(cutId) === true) {
            return;
        }
        exportingCutIds.value = new Set(exportingCutIds.value).add(cutId);
        try {
            await onExportCuts([cutId]);
        } finally {
            const next = new Set(exportingCutIds.value);
            next.delete(cutId);
            exportingCutIds.value = next;
        }
    };

    // 畳んだカードは、カットごとの星を1行のバッジの帯にまとめる
    if (isExpanded === false) {
        return (
            <div className={styles['cut-strip']} role="group" aria-label={`${formatTakeName(take)} のカット`}>
                {cuts.map(cut => (
                    <Tooltip key={cut.cutId} content={`${formatCutRange(cut)}。押すとこのカットから再生します`} delay={400} closeDelay={0}>
                        <button
                            type="button"
                            className={[
                                styles['cut-strip__badge'],
                                styles[`cut-strip__badge--${cutTone(cut.rating)}`],
                                cut.cutId === activeCutId ? styles['cut-strip__badge--active'] : '',
                            ].join(' ')}
                            aria-label={`C${cut.number} ${cut.rating !== null ? `★${cut.rating}` : '未評価'}。押すとこのカットから再生します`}
                            aria-current={cut.cutId === activeCutId ? 'true' : undefined}
                            onClick={() => onSelectCut(cut.cutId, { shouldPlay: true })}
                        >
                            C{cut.number}
                            <span className={styles['cut-strip__rating']}>
                                <Icon icon={cut.rating !== null ? 'solar:star-bold' : 'solar:star-linear'} width="11" />
                                {cut.rating ?? '–'}
                            </span>
                            {cutMarker(cut) !== null && <span className={[styles['cut-strip__marker'], styles[`cut-strip__marker--${cutMarker(cut)}`]].join(' ')} />}
                        </button>
                    </Tooltip>
                ))}
            </div>
        );
    }

    // 開く行は、入力中のカットを優先し、なければ再生位置が属するカット (押して選んだカット)
    const expandedCutId = cuts.find(cut => cut.cutId === (focusedCutId.value ?? activeCutId))?.cutId ?? cuts[0].cutId;

    /**
     * カットの見出し (カット番号と区間・人間の星・AI の合議・書き出し)
     *
     * @param cut カット
     * @returns 見出し
     */
    const renderCutHead = (cut: TakeCutItem) => (
        <div className={styles['cut-head']}>
            <Tooltip content="このカットの先頭へ移ります" delay={400} closeDelay={0}>
                <button type="button" className={styles['cut-head__name']} aria-label={`C${cut.number} の先頭へ移る`} onClick={() => onSelectCut(cut.cutId, { shouldPlay: false })}>
                    <span className={styles['cut-head__number']}>C{cut.number}</span>
                    <span className={styles['cut-head__range']}>{formatCutRange(cut)}</span>
                </button>
            </Tooltip>
            <CutStars cut={cut} onRate={value => onRateCut(cut.cutId, value)} />
            <AgentConsensusBadge cut={cut} />
            <CutExportButton label={formatCutName(take, cut)} isExporting={exportingCutIds.value.has(cut.cutId)} onPress={() => void exportCut(cut.cutId)} />
        </div>
    );

    /**
     * カットの人間のメモ欄
     *
     * @param cut カット
     * @param placeholder 空のときに出す文言
     * @returns メモ欄
     */
    const renderMemo = (cut: TakeCutItem, placeholder: string) => (
        <AutoGrowTextarea
            className={styles['cut-memo']}
            aria-label={`C${cut.number} の人間のメモ`}
            placeholder={placeholder}
            value={drafts.value.get(cut.cutId) ?? cut.memo}
            onFocus={() => {
                focusedCutId.value = cut.cutId;
            }}
            onChange={event => setDraft(cut.cutId, event.currentTarget.value)}
            onBlur={() => {
                // 入力したカットへ全文を保存してから、開く行を再生位置のカットへ戻す
                void commitDraft(cut);
                focusedCutId.value = null;
            }}
        />
    );

    return (
        <ol className={styles['cut-rows']} aria-label={`${formatTakeName(take)} の全カット`}>
            {cuts.map((cut) => {
                const isExpandedRow = cut.cutId === expandedCutId;
                return (
                    <li
                        key={cut.cutId}
                        className={[styles['cut-row'], isExpandedRow === true ? styles['cut-row--active'] : ''].join(' ')}
                        aria-current={cut.cutId === activeCutId ? 'true' : undefined}
                    >
                        {renderCutHead(cut)}
                        {renderMemo(cut, isExpandedRow === true ? `C${cut.number} で気づいたこと (フォーカスを外すと保存)` : 'メモ (フォーカスを外すと保存)')}
                        {/* 開いている行だけ、AI のレビュアーごとの講評を添える */}
                        {isExpandedRow === true && (
                            <div className={styles['cut-row__agent']}>
                                <span className={styles['cut-row__agent-label']}>AI の講評</span>
                                <AgentMemoLines cut={cut} />
                            </div>
                        )}
                    </li>
                );
            })}
        </ol>
    );
}


// ***** カット一覧の行 *****

interface CutListRowProps {
    take: TakeItem;
    cut: TakeCutItem;
    isSelected: boolean;
    isCurrent: boolean;
    isExporting: boolean;
    onClick: (event: ReactMouseEvent) => void;
    /** 行を2回押すと、このカットをクイックルックのプレイヤーで開く */
    onQuickLook: () => void;
    /** 行の「テイクのプレイヤーで開く」ボタンで、結果の流れの表示でこのカットを開く */
    onOpenInFlow: () => void;
    onRate: (value: CutRatingValue) => void;
    onExport: () => void;
    onContextMenu: (event: ReactMouseEvent) => void;
    /** 指定したときだけ、行の先頭に選択へ足し引きするチェックボックスを出す (スマホ) */
    onToggleSelected?: () => void;
}

/**
 * カット一覧の1行 (代表フレーム・テイクとカットの名前と区間・人間の星・AI の合議・メモの冒頭・テイクのプレイヤーで開く・書き出し)
 */
export function CutListRow({ take, cut, isSelected, isCurrent, isExporting, onClick, onQuickLook, onOpenInFlow, onRate, onExport, onContextMenu, onToggleSelected }: CutListRowProps) {
    const tileFrame = cutTileFrame(take, cut);
    const memoLine = cut.memo.split('\n').find(line => line.trim() !== '') ?? '';
    return (
        <div
            data-cut-key={`${take.takeId}:${cut.cutId}`}
            role="option"
            aria-selected={isSelected}
            aria-label={`${formatCutName(take, cut)} ${formatCutRange(cut)}`}
            tabIndex={-1}
            className={[
                styles['cut-list-row'],
                isSelected === true ? styles['cut-list-row--selected'] : '',
                isCurrent === true ? styles['cut-list-row--current'] : '',
                take.isRejected === true ? styles['cut-list-row--rejected'] : '',
                onToggleSelected !== undefined ? styles['cut-list-row--checkable'] : '',
            ].join(' ')}
            onClick={(event) => {
                // 行の中のボタンとチェックボックスは、それぞれの操作だけにする
                if (event.target instanceof HTMLElement && event.target.closest('button, [data-cut-checkbox]') !== null) {
                    return;
                }
                onClick(event);
            }}
            onDoubleClick={(event) => {
                if (event.target instanceof HTMLElement && event.target.closest('button, [data-cut-checkbox]') !== null) {
                    return;
                }
                onQuickLook();
            }}
            onKeyDown={() => undefined}
            onContextMenu={onContextMenu}
        >
            {/* スマホは修飾キーを使えないので、チェックボックスで選択に足し引きする */}
            {onToggleSelected !== undefined && (
                <Checkbox
                    data-cut-checkbox
                    size="sm"
                    className={styles['cut-list-row__check']}
                    aria-label={`${formatCutName(take, cut)} を選ぶ`}
                    isSelected={isSelected}
                    onValueChange={onToggleSelected}
                />
            )}
            <div className={styles['cut-list-row__thumb']} style={tileFrame !== null ? { aspectRatio: tileFrame.aspect } : undefined}>
                {/* タイルにこのカットの区間のフレームがないときは、別のカットの絵を出さないよう代表を省いてカット番号だけを出す */}
                {tileFrame !== null
                    ? <img src={tileFrame.url} alt="" loading="lazy" decoding="async" draggable={false} style={{ width: tileFrame.width, left: tileFrame.left, top: tileFrame.top }} />
                    : <span className={styles['cut-list-row__placeholder']}><Icon icon="solar:video-frame-cut-linear" width="20" />C{cut.number}</span>}
                {cutMarker(cut) !== null && <span className={[styles['cut-strip__marker'], styles[`cut-strip__marker--${cutMarker(cut)}`]].join(' ')} />}
            </div>
            <div className={styles['cut-list-row__title']}>
                <span className={styles['cut-list-row__name']}>
                    {formatTakeName(take)}
                    <span className={styles['cut-list-row__cut']}>C{cut.number}</span>
                </span>
                <span className={styles['cut-list-row__range']}>{formatCutRange(cut)}</span>
            </div>
            <div className={styles['cut-list-row__rating']}>
                <CutStars cut={cut} onRate={onRate} />
                <AgentConsensusBadge cut={cut} />
            </div>
            <p className={styles['cut-list-row__memo']}>{memoLine !== '' ? memoLine : <span className={styles['cut-list-row__memo-empty']}>メモなし</span>}</p>
            <div className={styles['cut-list-row__actions']}>
                {/* ダブルクリックはクイックルックに使うので、流れの表示のテイクのプレイヤーへ移る操作はボタンに分ける */}
                <Tooltip content={`流れの表示に切り替えて、${formatCutName(take, cut)} の先頭からテイクのプレイヤーで開きます (Enter)`} delay={300} closeDelay={0}>
                    <Button size="sm" variant="light" isIconOnly aria-label={`${formatCutName(take, cut)} をテイクのプレイヤーで開く`} className={`control ${styles['cut-export']}`} onPress={onOpenInFlow}>
                        <Icon icon="solar:square-arrow-right-up-linear" width="16" />
                    </Button>
                </Tooltip>
                <CutExportButton label={formatCutName(take, cut)} isExporting={isExporting} onPress={onExport} />
            </div>
        </div>
    );
}
