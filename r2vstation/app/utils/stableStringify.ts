/**
 * キーの順を並べそろえて JSON の文字列にする
 *
 * サーバーが検証で作り直した値と手元の値を、キーの順の違いを無視して比べるために使う。
 *
 * @param value 文字列にする値
 * @returns キーの順をそろえた JSON
 */
export function stableStringify(value: unknown): string {
    return JSON.stringify(value, (_key, current: unknown) => {
        // 普通のオブジェクトだけキーを並べ替え、配列と値はそのまま
        if (current !== null && typeof current === 'object' && Array.isArray(current) === false) {
            return Object.fromEntries(Object.entries(current as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)));
        }
        return current;
    });
}
