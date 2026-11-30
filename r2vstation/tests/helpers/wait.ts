import { setTimeout as delay } from 'node:timers/promises';


type Falsy = false | 0 | '' | null | undefined;

/** 条件を繰り返し評価し、真になった値を返す。
 * @param label 待っている条件 (時間切れのエラーに含める)
 * @param predicate 条件を評価する処理。例外はそのまま呼び出し元へ伝える
 * @param options 制限時間・確認の間隔・時間切れの時に添える診断情報
 * @returns 条件を満たした値
 */
export async function waitFor<T>(
    label: string,
    predicate: () => Promise<T | Falsy> | T | Falsy,
    options: { timeout?: number; interval?: number; diagnostics?: () => string } = {},
): Promise<T> {
    const { timeout = 60000, interval = 150, diagnostics } = options;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await delay(interval);
    }
    throw new Error(`Timed out: ${label}${diagnostics ? `\n${diagnostics()}` : ''}`);
}
