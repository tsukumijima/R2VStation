import { useCallback, useEffect, useRef } from 'react';
import { useFetcher } from 'react-router';

import { showSnackbar } from '~/contexts/snackbar';

import type { SubmitTarget } from 'react-router';


/** action が返す結果 (成功なら通知の文言と結果、失敗なら理由) */
export type OperationResult<T = unknown> = { ok: true; message: string; result: T } | { ok: false; error: string };


/**
 * 失敗した操作の理由をスナックバーで出す
 *
 * @param result action の結果
 * @returns 成功していれば true
 */
export function isSucceeded<T>(result: OperationResult<T>): result is Extract<OperationResult<T>, { ok: true }> {
    if (result.ok === false) {
        void showSnackbar('error', result.error);
        return false;
    }
    return true;
}


/**
 * route の action へ操作を送り、結果を Promise で受け取る
 *
 * useFetcher の上に、送った操作の結果を待てる形をかぶせる。
 * 同じ口で次の操作を送ると前の要求は打ち切られるので、続けて送る操作 (自動保存など) は口を分けて使う。
 * 終わった後の loader の読み直しは React Router が行う。
 *
 * @param action 送り先の route のパス (省略時はいまの route)
 * @returns 操作を送る関数と、送っている最中か
 */
export function useOperation(action?: string) {
    const fetcher = useFetcher<OperationResult>();
    const pendingRef = useRef<((result: OperationResult) => void) | null>(null);

    // 要求が終わって結果が届いたら、待っている呼び出し側へ渡す
    useEffect(() => {
        if (fetcher.state === 'idle' && fetcher.data !== undefined && pendingRef.current !== null) {
            const resolve = pendingRef.current;
            pendingRef.current = null;
            resolve(fetcher.data);
        }
    }, [fetcher.state, fetcher.data]);

    /**
     * 操作を送る
     *
     * @param body JSON の intent か、アップロード用の FormData
     * @param actionOverride この操作だけ別の route へ送るときのパス (別のセッションの改名など)
     * @returns action の結果 (打ち切られたときは理由付きの失敗)
     */
    const run = useCallback(<T = unknown>(body: Record<string, unknown> | FormData, actionOverride?: string): Promise<OperationResult<T>> => {
        // 前の要求は打ち切られるので、待っている側には打ち切りとして返す
        pendingRef.current?.({ ok: false, error: '次の操作を受け付けたため、前の操作の結果は表示しません。' });
        return new Promise((resolve) => {
            pendingRef.current = resolve as (result: OperationResult) => void;
            const isFormData = body instanceof FormData;
            void fetcher.submit(body as SubmitTarget, {
                method: 'post',
                action: actionOverride ?? action,
                encType: isFormData === true ? 'multipart/form-data' : 'application/json',
            });
        });
    }, [fetcher, action]);

    return { run, isRunning: fetcher.state !== 'idle' };
}
