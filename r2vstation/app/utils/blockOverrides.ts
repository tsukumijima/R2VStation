/** 定型文ブロックの中で、このプロンプトだけ書き換えた段落 (元の段落とは位置で対応させる) */
export interface BlockOverride<T> {
    /** 元のブロックの何番目の段落か (0 始まり) */
    index: number;
    paragraph: T[];
}


/**
 * 定型文ブロックの元の段落に、このプロンプトだけの書き換えを重ねる
 *
 * 書き換えていない段落は元の中身をそのまま使うので、元を直せば反映される。
 * 書き換えた段落は元が変わっても上書きせず、元の段落が減ったときも消さずに末尾へ残す。
 * 画面の表示とサーバーの送信の両方がこの関数で同じ全文を作る。
 *
 * @param paragraphs 元のブロックの段落
 * @param overrides このプロンプトだけの書き換え
 * @returns 重ねた段落
 */
export function mergeBlockParagraphs<T>(paragraphs: readonly T[][], overrides: readonly BlockOverride<T>[] | undefined): T[][] {
    return mergeBlockEntries(paragraphs, overrides).map(entry => entry.paragraph);
}


/**
 * 重ねた段落を、元のブロックの段落の位置と、書き換えた段落かどうかと一緒に返す
 *
 * 元の段落が減って末尾に回った書き換えは、表示の位置と元の位置が食い違うので、編集や取り消しは元の位置 (index) で行う。
 *
 * @param paragraphs 元のブロックの段落
 * @param overrides このプロンプトだけの書き換え
 * @returns 表示の順の段落
 */
export function mergeBlockEntries<T>(paragraphs: readonly T[][], overrides: readonly BlockOverride<T>[] | undefined): { index: number; paragraph: T[]; isOverridden: boolean }[] {
    const list = overrides ?? [];
    const merged = paragraphs.map((paragraph, index) => {
        const override = list.find(item => item.index === index);
        return { index, paragraph: override?.paragraph ?? paragraph, isOverridden: override !== undefined };
    });
    const beyond = list.filter(override => override.index >= paragraphs.length).sort((a, b) => a.index - b.index);
    return [...merged, ...beyond.map(override => ({ index: override.index, paragraph: override.paragraph, isOverridden: true }))];
}
