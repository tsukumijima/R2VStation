import { isImageEngine } from '~/.server/engines/capabilities';

import type { Take } from '~/.server/schema';

/** 待ち行列から投入可能なテイクを選ぶ。クレジットには枠の制約を掛けない。
 * @param queued queueKey 順の待ち行列
 * @param running 投入中または生成中のテイク
 * @returns この時点で投入できるテイク
 */
export function selectNextTakes<T extends Pick<Take, 'engine'>>(queued: readonly T[], running: readonly T[]): T[] {
    const selected = queued.filter((take) => take.engine && take.engine.engineId !== 'runway-unlimited');
    const unlimited = queued.filter((take) => take.engine?.engineId === 'runway-unlimited');
    const active = running.filter((take) => take.engine?.engineId === 'runway-unlimited');
    // 画像の組は同時に1件とし、動画と合わせて Unlimited の2枠に収める
    if (active.length < 2 && !active.some((take) => take.engine && isImageEngine(take.engine))) {
        const image = unlimited.find((take) => take.engine && isImageEngine(take.engine));
        if (image) { selected.push(image); active.push(image); }
    }
    const waiting = unlimited.filter((take) => take.engine && !isImageEngine(take.engine));
    // 動画が生成中でなければ、待ち行列の先頭が 2.0 でも 2.5 から開始する
    const draftModel = waiting.find((take) => take.engine?.model === 'seedance-2.5');
    if (active.length < 2 && !active.some((take) => take.engine && !isImageEngine(take.engine)) && draftModel) { selected.push(draftModel); active.push(draftModel); }
    // 2.5 が待っている間に 2.0 や 2.5 Flash を単独で追加すると、2.5 がいつまでも開始できない
    if (draftModel && !active.some((take) => take.engine?.model === 'seedance-2.5')) return selected;
    for (const take of waiting) {
        if (active.length >= 2) break;
        if (take.engine?.model !== 'seedance-2.0' && take.engine?.model !== 'seedance-2.5-flash') continue;
        selected.push(take); active.push(take);
    }
    return selected;
}
