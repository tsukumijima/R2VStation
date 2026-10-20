import { signal } from '@preact/signals-react';


/** 全体のナビゲーションの「作品」で戻る先 (直前に見ていた作品の中の場所)。リロードでは作品の一覧に戻る */
export const lastProjectsPath = signal('/');

/** この起動で前回の作品とセッションを開き直したか (起動ごとに1回だけ移る) */
export const hasRestoredLastLocation = signal(false);

/** PC のセッションの一覧を畳んでいるか (null は画面の幅に任せる)。リロードで幅に任せる状態に戻ってよい */
export const isSessionPaneCollapsed = signal<boolean | null>(null);
