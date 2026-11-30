import { useRef } from 'react';
import { useRevalidator } from 'react-router';

import { stableStringify } from '~/utils/stableStringify';
import { createUUID } from '~/utils/uuid';

import type { OperationResult } from '~/hooks/useOperation';

/** 結果が届くまで同じ承認 ID を保持し、通信断後も同じ操作として送信する。 */
export function useGenerationApproval() {
    const pending = useRef(new Map<string, string>());
    const revalidator = useRevalidator();

    /** 承認を送信し、接続が途切れたら同じ本文で1回再試行する。
     * @param input 確認した入力と見積もり
     * @returns サーバーの処理結果
     */
    return async <T = unknown>(input: Record<string, unknown>): Promise<OperationResult<T>> => {
        const key = stableStringify(input);
        const clientRequestId = pending.current.get(key) ?? createUUID();
        pending.current.set(key, clientRequestId);
        const body = JSON.stringify({ ...input, clientRequestId });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await fetch('/api/generation-approval', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(30000),
                });
                const result = await response.json() as OperationResult<T>;
                // サーバーが処理結果を返した時点で、この承認を確定する
                if (typeof result.ok !== 'boolean' || response.status >= 500) continue;
                if (pending.current.get(key) === clientRequestId) pending.current.delete(key);
                void revalidator.revalidate();
                return result;
            } catch {
                // 通信断で受付の結果が不明な間は ID を保持する
            }
        }
        return { ok: false, error: '投入の受付を確認できません。同じ内容でもう一度承認すると、受付結果を確認できます。' };
    };
}
