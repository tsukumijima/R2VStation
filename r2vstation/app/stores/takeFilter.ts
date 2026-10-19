import { signal } from '@preact/signals-react';


/** 採否の絞り込み */
export type RejectionFilter = 'all' | 'adopted' | 'rejected';

/** テイク一覧の絞り込み (モデルが空ならすべてのモデル) */
export interface TakeFilter {
    rejection: RejectionFilter;
    models: ReadonlySet<string>;
}

/** 絞り込みの既定 (すべて表示) */
export const DEFAULT_TAKE_FILTER: TakeFilter = { rejection: 'all', models: new Set() };

/** セッションごとのテイク一覧の絞り込み。スマホのタブ切り替えや画面の移動では残し、リロードで消えてよい */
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
