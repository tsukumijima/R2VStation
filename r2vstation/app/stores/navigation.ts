import { signal } from '@preact/signals-react';


/** 作品ごとの直近のセッション画面 URL (セッションタブへ戻るときに直前のセッションへ復帰する) */
export const lastSessionPathByProject = signal<Record<string, string>>({});

/** 直近に開いていた作品 ID (作品一覧やライブラリから作品内画面へ戻るために保持する) */
export const lastActiveProjectId = signal<string | null>(null);

/** この起動で前回の作品を開き直したか (起動ごとに1回だけ移る) */
export const hasRestoredLastLocation = signal(false);

/** PC のセッションの一覧を畳んでいるか (null は画面の幅に任せる)。リロードで幅に任せる状態に戻ってよい */
export const isSessionPaneCollapsed = signal<boolean | null>(null);

/** サーバーの変更通知 (SSE) により次の再検証で rootLoader の更新が必要か (画面遷移と重なっても取りこぼさないため) */
export const shouldRevalidateRoot = signal(false);
