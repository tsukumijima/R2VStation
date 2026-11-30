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

/** 定型文ブロックを展開せずに {{block:名前}} の行として残し、参照を種類ごとの番号で書いた全文を作る。
 * MCP で人が配置したブロックを壊さずにプロンプトを読み書きするための表記で、parsePromptText と対になる。
 * @param composition プロンプトと参照の並び
 * @param blocks 現在の定型文 (見つからないブロックは ID で書く)
 * @returns ブロックを {{block:名前}} で表した全文
 */
export function promptToText(composition: Composition, blocks: Pick<PromptBlock, 'id' | 'name'>[]): string {
    const numbers = { image: 0, video: 0, audio: 0 };
    const references = composition.references.map((reference) => ({ ...reference, number: ++numbers[reference.kind] }));
    return composition.prompt.segments.map((segment) => {
        if (segment.type === 'block') return `{{block:${blocks.find((block) => block.id === segment.blockId)?.name ?? segment.blockId}}}`;
        return segment.paragraphs.map((paragraph) => paragraph.map((inline) => {
            if (inline.type === 'text') return inline.text;
            // 本文中の参照は refId か身元で指すので、展開と同じ順で参照欄の番号を求める
            const reference = 'refId' in inline ? references.find((item) => item.refId === inline.refId) : references.find((item) => sameFile(item.identity, inline.identity));
            return reference ? formatReference(reference.kind, reference.number) : '@(参照欄にない参照)';
        }).join('')).join('\n');
    }).join('\n');
}

/** {{block:名前}} と @Image 1 / @Video 1 / @Audio 1 を含む全文を PromptDoc の segments に変換する。
 * 既存の下書きにある同じブロックの n 番目の配置は、その書き換え (overrides) を引き継ぐ。
 * @param text 全文
 * @param references 番号を refId に変換する参照の並び
 * @param blocks 名前か ID でブロックを引く定型文の一覧
 * @param previous 書き換えを引き継ぐ既存の segments
 * @returns 保存する segments
 */
export function parsePromptText(text: string, references: Composition['references'], blocks: Pick<PromptBlock, 'id' | 'name'>[], previous: Composition['prompt']['segments'] = []): Composition['prompt']['segments'] {
    type Segment = Composition['prompt']['segments'][number];
    type Paragraph = Extract<Segment, { type: 'text' }>['paragraphs'][number];
    const kinds = { Image: 'image', Video: 'video', Audio: 'audio' } as const;
    const segments: Segment[] = [];
    const usedCounts = new Map<string, number>();
    /** 地の文を段落に分け、番号表記を refId の参照に変える。
     * @param chunk ブロックの間の文
     */
    const pushText = (chunk: string) => {
        const paragraphs = chunk.split('\n').map((line) => {
            const inlines: Paragraph = [];
            let offset = 0;
            // AI や人が書く @Image1 のような空白なしの表記も同じ参照として読む
            for (const match of line.matchAll(/@(Image|Video|Audio)\s*(\d+)\b/g)) {
                if (match.index > offset) inlines.push({ type: 'text', text: line.slice(offset, match.index) });
                const kind = kinds[match[1] as keyof typeof kinds];
                const reference = references.filter((item) => item.kind === kind)[Number(match[2]) - 1];
                if (!reference) throw new Error(`参照 ${match[0]} がありません。セッションの参照の並びを確認してください。`);
                inlines.push({ type: 'ref', refId: reference.refId });
                offset = match.index + match[0].length;
            }
            if (offset < line.length) inlines.push({ type: 'text', text: line.slice(offset) });
            return inlines;
        });
        segments.push({ type: 'text', paragraphs });
    };
    const pattern = /\{\{block:([^{}]+)\}\}/g;
    let offset = 0;
    for (const match of text.matchAll(pattern)) {
        // ブロックは独立した段落として展開されるので、前後の改行1つはブロックの区切りとして読み捨てる
        let before = text.slice(offset, match.index);
        if (offset > 0) before = before.replace(/^\n/, '');
        before = before.replace(/\n$/, '');
        if (before !== '') pushText(before);
        const key = match[1].trim();
        const candidates = blocks.filter((block) => block.id === key || block.name === key);
        if (candidates.length !== 1) throw new Error(candidates.length ? `定型文ブロック「${key}」が複数あります。ブロックの ID で指定してください。` : `定型文ブロック「${key}」が見つかりません。list_prompt_blocks で名前を確認してください。`);
        const blockId = candidates[0].id;
        const occurrence = usedCounts.get(blockId) ?? 0;
        usedCounts.set(blockId, occurrence + 1);
        // 同じブロックの同じ順番の配置にある、このプロンプトだけの書き換えを残す
        const placed = previous.filter((segment) => segment.type === 'block' && segment.blockId === blockId)[occurrence];
        segments.push(placed?.type === 'block' && placed.overrides ? { type: 'block', blockId, overrides: placed.overrides } : { type: 'block', blockId });
        offset = match.index + match[0].length;
    }
    const rest = offset > 0 ? text.slice(offset).replace(/^\n/, '') : text;
    if (rest !== '' || segments.length === 0) pushText(rest);
    return segments;
}

/** 展開後の文字数を数える。サロゲートペアは1文字として扱う。
 * @param prompt 展開した送信全文
 * @returns Unicode のコードポイント数
 */
export function countPromptCharacters(prompt: string): number { return Array.from(prompt).length; }
