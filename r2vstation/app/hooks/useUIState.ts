import { useCallback } from 'react';

import { useOperation } from '~/hooks/useOperation';

import type { StoredUploadDestination } from '~/stores/uploadDestination';


/** UI ステートの部分的な変更 (指定した項目だけを保存する) */
export interface UIStateChange {
    /** 列のキーごとの幅 (px) */
    columnWidths?: Record<string, number>;
    lastUploadDestination?: StoredUploadDestination;
}


/**
 * 次回の起動でも残す表示の設定 (列の幅・直前のアップロード先) を、サーバーの UI ステートへ保存する
 *
 * 保存の失敗は表示の設定が戻るだけなので、利用者には知らせずにログだけに残す。
 *
 * @returns 変更を保存する関数
 */
export function useSaveUIState() {
    const operation = useOperation();
    const { run } = operation;
    return useCallback((change: UIStateChange) => {
        void run({ intent: 'saveUIState', state: change }).then((result) => {
            if (result.ok === false) {
                console.warn('UI state was not saved', result.error);
            }
        });
    }, [run]);
}
