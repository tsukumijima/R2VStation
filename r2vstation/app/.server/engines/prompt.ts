import { sameFile } from '~/.server/fs';
import { mergeBlockParagraphs } from '~/utils/blockOverrides';

import type { Composition, PromptBlock } from '~/.server/schema';

/** 種類ごとの参照番号をエンジンへ送る表記に変える。
 * @param kind 参照の種類
 * @param number 種類ごとの1始まりの番号
 * @returns 送信用の参照表記
 */
export function formatReference(kind: Composition['references'][number]['kind'], number: number): string {
    return `@${{ image: 'Image', video: 'Video', audio: 'Audio' }[kind]} ${number}`;
}

/** 定型文と参照チップを展開し、送信するプロンプトの全文を作る。
 * @param composition プロンプトと参照の並び
 * @param blocks 現在の定型文
 * @param format エンジンが使う参照表記
 * @returns 送信する全文
 */
export function expandPrompt(composition: Composition, blocks: PromptBlock[], format = formatReference): string {
    const numbers = { image: 0, video: 0, audio: 0 };
    const references = composition.references.map((reference) => ({ ...reference, number: ++numbers[reference.kind] }));
    return composition.prompt.segments.map((segment) => {
        const block = segment.type === 'block' ? blocks.find((item) => item.id === segment.blockId) : undefined;
        if (segment.type === 'block' && !block) throw new Error('定型文ブロックが見つかりません。プロンプトを確認してください。');
        // 定型文ブロックは、このプロンプトだけ書き換えた段落を元の中身に重ねて送る
        const paragraphs = segment.type === 'text' ? segment.paragraphs : mergeBlockParagraphs(block!.content.paragraphs, segment.overrides);
        return paragraphs.map((paragraph) => paragraph.map((inline) => {
            if (inline.type === 'text') return inline.text;
            let reference;
            if ('refId' in inline) reference = references.find((item) => item.refId === inline.refId);
            else {
                // 内容が同じ複製より、チップが指すファイル ID の一致を先に選ぶ
                reference = references.find((item) => sameFile(item.identity, inline.identity));
                if (!reference) {
                    const copies = references.filter((item) => item.identity.fingerprint === inline.identity.fingerprint);
                    if (copies.length === 1) reference = copies[0];
                }
            }
            if (!reference) throw new Error('プロンプトで使う参照が参照欄にありません。参照を追加してください。');
            return format(reference.kind, reference.number);
        }).join('')).join('\n');
    }).join('\n');
}

/** 展開後の文字数を数える。サロゲートペアは1文字として扱う。
 * @param prompt 展開した送信全文
 * @returns Unicode のコードポイント数
 */
export function countPromptCharacters(prompt: string): number { return Array.from(prompt).length; }
