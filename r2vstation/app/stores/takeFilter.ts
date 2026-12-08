import { signal } from '@preact/signals-react';


/**
 * 評価と採否の絞り込み (結果の流れの上部のチップ)
 *
 * - all: 不採用を含むすべて
 * - bestCut: 本命のカット (人間のカット評価が星4) があるテイク。画像と音声は本命の評価
 * - usableCut: 人間のカット評価が星3以上のカットがあるテイク
 * - overall4: 映像の全体評価が星4以上のテイク
 * - agentBest: 人間が未評価で、AI の合議評価が星4のカットがあるテイク
 * - divergent: 人間と AI の評価が2段階以上離れているか、AI の採点が割れているカットがあるテイク
 * - unrated: 未評価のテイク (unratedScope で全カット未評価か一部未評価かを切り替える)
 * - rejected: 不採用にしたテイク
 */
export type RatingFilter = 'all' | 'bestCut' | 'usableCut' | 'overall4' | 'agentBest' | 'divergent' | 'unrated' | 'rejected';

/** 未評価の絞り込みの範囲 (all は全カットが未評価、partial は評価済みと未評価のカットが混ざっている) */
export type UnratedScope = 'all' | 'partial';

/** 結果の並べ方 (生成ごとのカードの流れか、格子か、条件に合うカットを平らに並べた一覧か) */
export type FeedView = 'flow' | 'grid' | 'cuts';

/** 動画テイクのグローバル表示モード (俯瞰用タイルか、動画プレイヤーか) */
export type TakeDisplayMode = 'tile' | 'player';

/** 結果の流れの絞り込みと見え方 (モデルが空ならすべてのモデル) */
export interface TakeFilter {
    rating: RatingFilter;
    unratedScope: UnratedScope;
    models: ReadonlySet<string>;
    view: FeedView;
    displayMode: TakeDisplayMode;
}

/** 絞り込みの既定 (すべてを流れ・タイル表示で俯瞰) */
export const DEFAULT_TAKE_FILTER: TakeFilter = { rating: 'all', unratedScope: 'all', models: new Set(), view: 'flow', displayMode: 'tile' };

/** セッションごとの絞り込みと見え方。画面の移動では残し、リロードで消えてよい */
export const takeFilters = signal<ReadonlyMap<string, TakeFilter>>(new Map());

/**
 * セッションの絞り込みを変える
 *
 * @param sessionId 対象のセッション
 * @param filter 新しい絞り込み
 */
export function setTakeFilter(sessionId: string, filter: TakeFilter): void {
    takeFilters.value = new Map(takeFilters.value).set(sessionId, filter);
}
