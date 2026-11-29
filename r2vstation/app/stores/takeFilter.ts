import { signal } from '@preact/signals-react';


/** 評価と採否の絞り込み (結果の流れの上部のチップ) */
export type RatingFilter = 'all' | 'best' | 'usable' | 'unrated' | 'rejected';

/** 結果の並べ方 (生成ごとのカードの流れか、格子か) */
export type FeedView = 'flow' | 'grid';

/** 動画テイクのグローバル表示モード (俯瞰用タイルか、動画プレイヤーか) */
export type TakeDisplayMode = 'tile' | 'player';

/** 結果の流れの絞り込みと見え方 (モデルが空ならすべてのモデル) */
export interface TakeFilter {
    rating: RatingFilter;
    models: ReadonlySet<string>;
    view: FeedView;
    displayMode: TakeDisplayMode;
}

/** 絞り込みの既定 (すべてを流れ・タイル表示で俯瞰) */
export const DEFAULT_TAKE_FILTER: TakeFilter = { rating: 'all', models: new Set(), view: 'flow', displayMode: 'tile' };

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
