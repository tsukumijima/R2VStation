import { signal } from '@preact/signals-react';


/** 全体のナビゲーションの「作品」で戻る先 (直前に見ていた作品の中の場所)。リロードでは作品の一覧に戻る */
export const lastProjectsPath = signal('/');
