import { isImageEngine } from '~/.server/engines/capabilities';

import type { Take } from '~/.server/schema';

/** 待ち行列から投入可能なテイクを選ぶ。クレジットには枠の制約を掛けない。
 * @param queued queueKey 順の待ち行列
 * @param running 投入中または生成中のテイク
 * @param getSessionKey 1件ずつ受付を確定するセッションの識別子
 * @returns この時点で投入できるテイク
 */
export function selectNextTakes<T extends Pick<Take, 'engine'>>(
    queued: readonly T[], running: readonly (Pick<Take, 'engine'> & Partial<Pick<Take, 'status' | 'job'>>)[],
    getSessionKey?: (entry: T) => string | undefined,
): T[] {
    const selected: T[] = [];
    const sessions = new Set<string>();
    const unlimited = queued.filter((take) => take.engine?.engineId === 'runway-unlimited');
    const active = running.filter((take) => take.engine?.engineId === 'runway-unlimited');
    /**
     * @param entry 投入候補
     * @returns 同じセッションからまだ選んでいなければ true
     */
    function select(entry: T): boolean {
        const session = getSessionKey?.(entry);
        // 同じセッションの先行候補を優先し、他のセッションに空き枠を回す
        if (session && sessions.has(session)) return false;
        if (session) sessions.add(session);
        selected.push(entry);
        return true;
    }
    for (const take of queued) {
        if (take.engine && take.engine.engineId !== 'runway-unlimited') select(take);
    }
    // 画像の組は同時に1件とし、動画と合わせて Unlimited の2枠に収める
    if (active.length < 2 && !active.some((take) => take.engine && isImageEngine(take.engine))) {
        for (const take of unlimited) {
            if (take.engine && isImageEngine(take.engine) && select(take)) { active.push(take); break; }
        }
    }
    const waiting = unlimited.filter(({ engine }) => engine && !isImageEngine(engine));
    // 動画が生成中でなければ、待ち行列の先頭が 2.0 でも 2.5 から開始する
    const waiting25 = waiting.filter((take) => take.engine?.model === 'seedance-2.5');
    const active25 = active.find((take) => take.engine?.model === 'seedance-2.5');
    if (active.length < 2 && !active.some((take) => take.engine && !isImageEngine(take.engine))) {
        // Runway では 2.5 の受付後に 2.0 を追加できるので、先に 2.5 の受付を進める
        if (waiting25.some(select)) return selected;
    }
    // 受付不明の 2.5 は1枠を数え、他のセッションには残りの枠を回す
    if (active25?.status === 'preparing' || (active25?.status === 'submitting' && active25.job?.error?.step !== 'submit-unknown')) return selected;
    // 2.5 が待っている間に 2.0 や 2.5 Flash を単独で追加すると、2.5 がいつまでも開始できない
    if (waiting25.some((entry) => !sessions.has(getSessionKey?.(entry) ?? '')) && !active25) return selected;
    for (const take of waiting) {
        if (active.length >= 2) break;
        if (take.engine?.model !== 'seedance-2.0' && take.engine?.model !== 'seedance-2.5-flash') continue;
        if (select(take)) active.push(take);
    }
    return selected;
}
