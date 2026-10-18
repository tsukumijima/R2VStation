import { Button, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal, useSignalEffect } from '@preact/signals-react';
import { Extension, Node, mergeAttributes } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { PluginKey } from '@tiptap/pm/state';
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { Suggestion } from '@tiptap/suggestion';
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

import { useLongPress } from '~/hooks/useLongPress';
import { basename, expandBlockInlines, findReferenceByIdentity } from '~/utils/PromptDoc';

import styles from './PromptEditor.module.scss';

import type { ReadonlySignal, Signal } from '@preact/signals-react';
import type { JSONContent, NodeViewProps } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
import type {
    BlockInline,
    FileIdentity,
    PromptBlockItem,
    PromptDoc,
    PromptInline,
    PromptSegment,
    ReferenceItem,
} from '~/components/GenerateViewModels';


/** マウスを重ねてから参照チップの大きいプレビューを出すまでの時間 (ミリ秒) */
const CHIP_PREVIEW_DELAY_MS = 250;

/** @ の候補の表示状態 (候補の一覧と、出す位置と、選んだ候補を入れる関数) */
export interface ReferenceSuggestionState {
    items: ReferenceItem[];
    rect: DOMRect | null;
    selectedIndex: number;
    command: (reference: ReferenceItem) => void;
}

/**
 * エディタのノードと部品が共有する状態と操作
 *
 * ノードの描画は TipTap が受け持つので、props の代わりにこの1つの入れ物を拡張機能の options に渡す。
 * signal を読むので、参照の並べ替えやブロックの更新がチップとブロックの表示へその場で届く。
 */
export interface PromptEditorContext {
    references: Signal<ReferenceItem[]>;
    labels: ReadonlySignal<Map<string, string>>;
    blocks: Signal<PromptBlockItem[]>;
    suggestion: Signal<ReferenceSuggestionState | null>;
    /** 定型文ブロックの元を編集する面を開く */
    openBlockSource: (blockId: string) => void;
    /** 利用者へ結果を知らせる (スナックバー) */
    notify: (level: 'success' | 'warning' | 'error' | 'info', text: string) => void;
}

/** チップのノードの属性。参照欄にない参照も消さずに持つため、身元とパスも残す */
interface ReferenceChipAttributes {
    refId: string | null;
    identity: FileIdentity | null;
    path: string | null;
}


// ***** 参照の引き当て *****

/**
 * チップの属性から、いまの参照欄の参照を引き当てる
 *
 * refId で見つからない場合 (別のセッションから貼った場合など) は、ファイルの身元で探す。
 *
 * @param attributes チップの属性
 * @param references 参照欄の並び
 * @returns 参照欄にあればその参照、なければ null
 */
export function resolveChipReference(attributes: ReferenceChipAttributes, references: readonly ReferenceItem[]): ReferenceItem | null {
    const byId = attributes.refId === null ? undefined : references.find(reference => reference.refId === attributes.refId);
    if (byId !== undefined) {
        return byId;
    }
    return attributes.identity !== null ? findReferenceByIdentity(attributes.identity, references) : null;
}

/**
 * チップに出す名前と、参照欄にあるかを求める
 *
 * @param attributes チップの属性
 * @param context エディタの共有状態
 * @returns 表示名・参照・参照欄にないか
 */
function describeChip(attributes: ReferenceChipAttributes, context: PromptEditorContext) {
    const reference = resolveChipReference(attributes, context.references.value);
    if (reference !== null) {
        return { label: context.labels.value.get(reference.refId) ?? reference.name, reference, isMissing: false };
    }
    return { label: attributes.path !== null ? basename(attributes.path) : '外した参照', reference: null, isMissing: true };
}


// ***** PromptDoc と TipTap の文書の変換 *****

/**
 * 改行を含む文字列を、テキストと改行のノードへ分ける
 *
 * @param text 文字列
 * @returns TipTap のノードの並び
 */
function textToNodes(text: string): JSONContent[] {
    const nodes: JSONContent[] = [];
    text.split('\n').forEach((line, index) => {
        if (index > 0) {
            nodes.push({ type: 'hardBreak' });
        }
        if (line !== '') {
            nodes.push({ type: 'text', text: line });
        }
    });
    return nodes;
}

/**
 * セッションのプロンプトを TipTap の文書へ変換する
 *
 * @param doc プロンプト
 * @returns TipTap の文書
 */
export function promptDocToContent(doc: PromptDoc): JSONContent {
    const content: JSONContent[] = [];
    for (const segment of doc.segments) {
        if (segment.type === 'block') {
            content.push({ type: 'promptBlock', attrs: { blockId: segment.blockId } });
            continue;
        }
        for (const paragraph of segment.paragraphs) {
            content.push({
                type: 'paragraph',
                content: paragraph.flatMap(inline => inline.type === 'text'
                    ? textToNodes(inline.text)
                    : [{ type: 'referenceChip', attrs: { refId: inline.refId, identity: null, path: null } }]),
            });
        }
    }
    // 空の文書にも入力できる段落を1つ置く
    if (content.length === 0) {
        content.push({ type: 'paragraph' });
    }
    return { type: 'doc', content };
}

/**
 * 定型文ブロックの段落を TipTap の段落へ変換する
 *
 * ブロックの参照は身元で持つので、いまの参照欄にあれば refId を付け、なければ身元とパスだけのチップにする。
 *
 * @param paragraphs ブロックの段落
 * @param references 参照欄の並び
 * @returns TipTap の段落の並び
 */
export function blockParagraphsToContent(paragraphs: readonly BlockInline[][], references: readonly ReferenceItem[]): JSONContent[] {
    const content = paragraphs.map(paragraph => ({
        type: 'paragraph',
        content: paragraph.flatMap((inline): JSONContent[] => {
            if (inline.type === 'text') {
                return textToNodes(inline.text);
            }
            const reference = findReferenceByIdentity(inline.identity, references);
            return [{ type: 'referenceChip', attrs: { refId: reference?.refId ?? null, identity: inline.identity, path: inline.path } }];
        }),
    }));
    return content.length > 0 ? content : [{ type: 'paragraph' }];
}

/**
 * 段落のノードの中身を、要素の並びへ変換する (隣り合う文字列はまとめる)
 *
 * @param paragraph 段落のノード (または段落の中だけの範囲)
 * @param toRef チップを要素へ変換する関数 (変換できないチップは null)
 * @returns 要素の並び
 */
function paragraphToInlines<T extends { type: 'text'; text: string } | { type: 'ref' }>(
    paragraph: ProseMirrorNode | Fragment,
    toRef: (attributes: ReferenceChipAttributes) => T | null,
): T[] {
    const inlines: T[] = [];
    /**
     * 文字列を末尾の文字列の要素へつなぐか、新しい要素として足す
     *
     * @param text 足す文字列
     */
    const appendText = (text: string) => {
        const last = inlines[inlines.length - 1];
        if (last !== undefined && last.type === 'text') {
            (last as { text: string }).text += text;
        } else {
            inlines.push({ type: 'text', text } as T);
        }
    };
    paragraph.forEach((child) => {
        // 文字・改行・チップのそれぞれを要素へ写す
        if (child.isText === true) {
            appendText(child.text ?? '');
        } else if (child.type.name === 'hardBreak') {
            appendText('\n');
        } else if (child.type.name === 'referenceChip') {
            const inline = toRef(child.attrs as ReferenceChipAttributes);
            if (inline !== null) {
                inlines.push(inline);
            }
        }
    });
    return inlines;
}

/**
 * TipTap の文書をセッションのプロンプトへ変換する
 *
 * @param doc TipTap の文書のノード
 * @param references 参照欄の並び (別のセッションから貼ったチップを身元で引き当てるため)
 * @returns プロンプト
 */
export function contentToPromptDoc(doc: ProseMirrorNode | Fragment, references: readonly ReferenceItem[]): PromptDoc {
    const segments: PromptSegment[] = [];
    let paragraphs: PromptInline[][] = [];
    const flush = () => {
        if (paragraphs.length > 0) {
            segments.push({ type: 'text', paragraphs });
            paragraphs = [];
        }
    };
    doc.forEach((node) => {
        // 段落は本文の区切りへためて、ブロックが来たら区切る
        if (node.type.name === 'promptBlock') {
            flush();
            segments.push({ type: 'block', blockId: String(node.attrs.blockId) });
        } else if (node.type.name === 'paragraph') {
            paragraphs.push(paragraphToInlines<PromptInline>(node, (attributes) => {
                const reference = resolveChipReference(attributes, references);
                const refId = reference?.refId ?? attributes.refId;
                return refId !== null ? { type: 'ref', refId } : null;
            }));
        }
    });
    flush();
    return { segments };
}

/**
 * TipTap の文書 (または選択範囲) を定型文ブロックの段落へ変換する
 *
 * 中に定型文ブロックがあれば、その中身を展開して取り込む (ブロックの入れ子は作らない)。
 *
 * @param fragment 変換する範囲
 * @param references 参照欄の並び
 * @param blocks 定型文ブロックの一覧
 * @returns ブロックの段落
 */
export function contentToBlockParagraphs(fragment: Fragment, references: readonly ReferenceItem[], blocks: readonly PromptBlockItem[]): BlockInline[][] {
    const paragraphs: BlockInline[][] = [];
    /**
     * チップを身元で指すブロックの要素へ写す
     *
     * @param attributes チップの属性
     * @returns ブロックの要素 (身元が分からないチップは null)
     */
    const toBlockRef = (attributes: ReferenceChipAttributes): BlockInline | null => {
        const reference = resolveChipReference(attributes, references);
        if (reference !== null) {
            return { type: 'ref', identity: reference.identity, path: reference.path };
        }
        return attributes.identity !== null && attributes.path !== null ? { type: 'ref', identity: attributes.identity, path: attributes.path } : null;
    };
    // 段落の中だけの範囲 (文字とチップの並び) は、1つの段落として扱う
    if (fragment.firstChild?.isInline === true) {
        return [paragraphToInlines<BlockInline>(fragment, toBlockRef)];
    }
    fragment.forEach((node) => {
        // ブロックの中身は展開し、段落はチップを身元へ写して取り込む
        if (node.type.name === 'promptBlock') {
            const block = blocks.find(item => item.blockId === node.attrs.blockId);
            if (block !== undefined) {
                paragraphs.push(...block.content.paragraphs);
            }
        } else if (node.type.name === 'paragraph') {
            paragraphs.push(paragraphToInlines<BlockInline>(node, toBlockRef));
        }
    });
    return paragraphs;
}

/**
 * 文書の範囲を、エンジンへ送る形の文字列にする (外のアプリへのコピーに使う)
 *
 * @param fragment 範囲
 * @param context エディタの共有状態
 * @returns 文字列
 */
export function fragmentToPlainText(fragment: Fragment, context: PromptEditorContext): string {
    const lines: string[] = [];
    fragment.forEach((node) => {
        // 段落は1行、ブロックは中身の段落ごとに1行へ展開する
        if (node.type.name === 'promptBlock') {
            const block = context.blocks.value.find(item => item.blockId === node.attrs.blockId);
            if (block !== undefined) {
                lines.push(...block.content.paragraphs.map(paragraph => expandBlockInlines(paragraph, context.references.value)));
            }
        } else if (node.isTextblock === true) {
            let line = '';
            node.forEach((child) => {
                if (child.isText === true) {
                    line += child.text ?? '';
                } else if (child.type.name === 'hardBreak') {
                    line += '\n';
                } else if (child.type.name === 'referenceChip') {
                    line += `@${describeChip(child.attrs as ReferenceChipAttributes, context).label}`;
                }
            });
            lines.push(line);
        } else if (node.isText === true) {
            lines.push(node.text ?? '');
        } else if (node.type.name === 'referenceChip') {
            lines.push(`@${describeChip(node.attrs as ReferenceChipAttributes, context).label}`);
        }
    });
    return lines.join('\n');
}


/**
 * 貼り付ける内容のうち、いまの参照欄で引き当てられないチップを「@ファイル名」の文字に置き換える
 *
 * 引き当てられないチップは本文に保存できず、保存のときに黙って消えてしまうため、貼った時点で見える文字にする。
 * 別のセッションから貼ったチップでも、参照欄に同じファイル (身元) があればチップのまま入る。
 *
 * @param slice 貼り付ける内容
 * @param context エディタの共有状態
 * @returns 置き換えた内容と、置き換えたファイル名
 */
export function replaceUnresolvedChips(slice: Slice, context: PromptEditorContext): { slice: Slice; replacedNames: string[] } {
    const replacedNames: string[] = [];
    /**
     * 範囲の中のノードを順に写し、引き当てられないチップを文字に置き換える
     *
     * @param fragment 写す範囲
     * @returns 置き換えた範囲
     */
    const mapFragment = (fragment: Fragment): Fragment => {
        const nodes: ProseMirrorNode[] = [];
        fragment.forEach((node) => {
            // チップ以外は中身だけを写し直す
            if (node.type.name !== 'referenceChip') {
                nodes.push(node.isLeaf === true ? node : node.copy(mapFragment(node.content)));
                return;
            }
            const attributes = node.attrs as ReferenceChipAttributes;
            const reference = resolveChipReference(attributes, context.references.value);
            if (reference !== null) {
                // 別のセッションの refId は、このセッションの参照の refId に付け替える
                nodes.push(node.type.create({ ...attributes, refId: reference.refId }));
                return;
            }
            const name = attributes.path !== null ? basename(attributes.path) : '参照';
            replacedNames.push(name);
            nodes.push(node.type.schema.text(`@${name}`));
        });
        return Fragment.fromArray(nodes);
    };
    return { slice: new Slice(mapFragment(slice.content), slice.openStart, slice.openEnd), replacedNames };
}


// ***** 参照チップ *****

/**
 * 参照チップの表示 (サムネイル + 「Image 1」)
 *
 * ポインタを重ねる (スマホは長押し) と大きいプレビューを出す。番号は参照欄の並びから毎回計算する。
 */
function ReferenceChipView({ node, extension, selected }: NodeViewProps) {
    const context = extension.options.context as PromptEditorContext;
    const { label, reference, isMissing } = describeChip(node.attrs as ReferenceChipAttributes, context);
    // 開いているときは、チップの位置 (画面上の矩形) を持つ
    const previewRect = useSignal<DOMRect | null>(null);
    const chipRef = useRef<HTMLSpanElement | null>(null);
    const hoverTimerRef = useRef<number | null>(null);

    /**
     * チップの位置に大きいプレビューを開く
     */
    const openPreview = () => {
        if (chipRef.current !== null) {
            previewRect.value = chipRef.current.getBoundingClientRect();
        }
    };

    /**
     * プレビューを閉じ、ホバーで開く予定も取り消す
     */
    const closePreview = () => {
        if (hoverTimerRef.current !== null) {
            window.clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = null;
        }
        previewRect.value = null;
    };

    const longPressHandlers = useLongPress(openPreview);

    // 長押しで開いたプレビューは、画面のどこかに触れたら閉じる
    useSignalEffect(() => {
        if (previewRect.value === null) {
            return;
        }
        const handlePointerDown = () => {
            previewRect.value = null;
        };
        window.addEventListener('pointerdown', handlePointerDown, true);
        window.addEventListener('scroll', handlePointerDown, true);
        return () => {
            window.removeEventListener('pointerdown', handlePointerDown, true);
            window.removeEventListener('scroll', handlePointerDown, true);
        };
    });

    // 外したチップのプレビューを残さない
    useEffect(() => () => {
        if (hoverTimerRef.current !== null) {
            window.clearTimeout(hoverTimerRef.current);
        }
    }, []);

    return (
        <NodeViewWrapper as="span" className={styles['reference-chip-wrapper']}>
            <span
                ref={chipRef}
                className={[
                    styles['reference-chip'],
                    selected === true ? styles['reference-chip--selected'] : '',
                    isMissing === true ? styles['reference-chip--missing'] : '',
                ].join(' ')}
                contentEditable={false}
                onPointerEnter={(event) => {
                    // マウスは少し重ねてから開き、タッチは長押しで開く
                    if (event.pointerType === 'mouse') {
                        hoverTimerRef.current = window.setTimeout(openPreview, CHIP_PREVIEW_DELAY_MS);
                    }
                }}
                onPointerLeave={(event) => {
                    longPressHandlers.onPointerLeave();
                    if (event.pointerType === 'mouse') {
                        closePreview();
                    }
                }}
                onPointerDown={longPressHandlers.onPointerDown}
                onPointerMove={longPressHandlers.onPointerMove}
                onPointerUp={longPressHandlers.onPointerUp}
                onPointerCancel={longPressHandlers.onPointerCancel}
            >
                <ChipThumbnail reference={reference} isMissing={isMissing} />
                <span>{label}</span>
            </span>
            {previewRect.value !== null && createPortal(
                <div
                    className={styles['chip-preview-popover']}
                    style={{
                        left: Math.min(Math.max(8, previewRect.value.left), window.innerWidth - 284),
                        bottom: window.innerHeight - previewRect.value.top + 6,
                    }}
                    role="tooltip"
                >
                    <ChipPreview reference={reference} label={label} isMissing={isMissing} />
                </div>,
                document.body,
            )}
        </NodeViewWrapper>
    );
}

/**
 * チップの左に出す小さいサムネイル (画像は縮小、動画は代表フレーム、音声はアイコン)
 */
export function ChipThumbnail({ reference, isMissing }: { reference: ReferenceItem | null; isMissing: boolean }) {
    // 参照欄にない参照は、送る前に気づけるように警告のアイコンにする
    if (isMissing === true || reference === null) {
        return <Icon icon="solar:link-broken-linear" width="16" className={styles['reference-chip__icon']} />;
    }
    if (reference.thumbnailUrl === null) {
        return <Icon icon="solar:soundwave-linear" width="16" className={styles['reference-chip__icon']} />;
    }
    return <img src={reference.thumbnailUrl} alt="" draggable={false} className={styles['reference-chip__thumbnail']} />;
}

/**
 * チップに重ねたときの大きいプレビュー
 */
export function ChipPreview({ reference, label, isMissing }: { reference: ReferenceItem | null; label: string; isMissing: boolean }) {
    if (isMissing === true || reference === null) {
        return (
            <div className="max-w-64 p-1 text-sm leading-[1.6]">
                この参照は参照欄にありません。参照欄に追加すると番号が付き、生成に使えます。
            </div>
        );
    }
    const imageUrl = reference.previewUrl ?? reference.thumbnailUrl;
    return (
        <div className={styles['chip-preview']}>
            {imageUrl !== null ? (
                <img src={imageUrl} alt="" className={styles['chip-preview__image']} />
            ) : (
                <div className={styles['chip-preview__audio']}>
                    <Icon icon="solar:soundwave-linear" width="48" />
                </div>
            )}
            <div className={styles['chip-preview__caption']}>
                <span className="font-bold">{label}</span>
                <span className="truncate text-app-light">{reference.name}</span>
            </div>
            {reference.description !== undefined && reference.description !== '' && (
                <p className={styles['chip-preview__description']}>{reference.description}</p>
            )}
        </div>
    );
}

export const ReferenceChip = Node.create<{ context: PromptEditorContext | null }>({
    name: 'referenceChip',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,

    addOptions() {
        return { context: null };
    },

    addAttributes() {
        return {
            refId: {
                default: null,
                parseHTML: element => element.getAttribute('data-ref-id'),
                renderHTML: attributes => attributes.refId !== null ? { 'data-ref-id': attributes.refId } : {},
            },
            identity: {
                default: null,
                parseHTML: (element) => {
                    const value = element.getAttribute('data-identity');
                    return value !== null ? JSON.parse(value) as FileIdentity : null;
                },
                renderHTML: attributes => attributes.identity !== null ? { 'data-identity': JSON.stringify(attributes.identity) } : {},
            },
            path: {
                default: null,
                parseHTML: element => element.getAttribute('data-path'),
                renderHTML: attributes => attributes.path !== null ? { 'data-path': attributes.path } : {},
            },
        };
    },

    parseHTML() {
        return [{ tag: 'span[data-r2v-ref]' }];
    },

    // コピーしたときの HTML。R2VStation の中では属性からチップに戻り、外のアプリには「@Image 1」の文字が貼られる
    renderHTML({ node, HTMLAttributes }) {
        const label = this.options.context !== null ? describeChip(node.attrs as ReferenceChipAttributes, this.options.context).label : '';
        // 貼り付け先で身元から引き当てられるよう、参照欄にある参照の身元とパスも書き出す
        const reference = this.options.context !== null ? resolveChipReference(node.attrs as ReferenceChipAttributes, this.options.context.references.value) : null;
        const extra = reference !== null ? { 'data-identity': JSON.stringify(reference.identity), 'data-path': reference.path } : {};
        return ['span', mergeAttributes(HTMLAttributes, extra, { 'data-r2v-ref': '' }), `@${label}`];
    },

    renderText({ node }) {
        return this.options.context !== null ? `@${describeChip(node.attrs as ReferenceChipAttributes, this.options.context).label}` : '';
    },

    addNodeView() {
        return ReactNodeViewRenderer(ReferenceChipView, { as: 'span' });
    },
});


// ***** 定型文ブロック *****

/**
 * 定型文ブロックの表示
 *
 * 枠で囲み、中は直接編集できない。見出しにブロック名と、インライン化・元を編集・外すの操作を置く。
 */
function PromptBlockView({ node, extension, editor, getPos, deleteNode }: NodeViewProps) {
    const context = extension.options.context as PromptEditorContext;
    const blockId = String(node.attrs.blockId);
    const block = context.blocks.value.find(item => item.blockId === blockId);
    const references = context.references.value;

    /**
     * ブロックを普通の文へ戻す (以後は元と連動しない)
     */
    const inlineBlock = () => {
        if (block === undefined || typeof getPos !== 'function') {
            return;
        }
        // 参照欄にない参照を含むままインライン化すると、そのチップは本文に保存できずに消えるので、参照を足すまで止める
        const missingPaths = [...new Set(block.content.paragraphs.flat()
            .filter((inline): inline is Extract<BlockInline, { type: 'ref' }> => inline.type === 'ref' && findReferenceByIdentity(inline.identity, references) === null)
            .map(inline => basename(inline.path)))];
        if (missingPaths.length > 0) {
            context.notify('warning', `「${block.name}」には参照欄にない参照 (${missingPaths.join('・')}) があります。参照欄に追加してからインライン化してください。`);
            return;
        }
        const position = getPos();
        editor.chain().focus().insertContentAt(
            { from: position, to: position + node.nodeSize },
            blockParagraphsToContent(block.content.paragraphs, references),
        ).run();
        context.notify('info', `「${block.name}」を普通の文に戻しました。以後は元のブロックと連動しません。Ctrl+Z で元に戻せます。`);
    };

    return (
        <NodeViewWrapper className={styles['prompt-block']} data-selected={editor.isEditable === true ? undefined : 'false'}>
            <div className={styles['prompt-block__header']} contentEditable={false}>
                <Icon icon="solar:layers-linear" width="16" className="shrink-0 text-app-primary-light" />
                <span className={styles['prompt-block__name']}>{block?.name ?? '見つからない定型文ブロック'}</span>
                {block !== undefined && (
                    <>
                        <Tooltip content="普通の文に戻して、このプロンプトだけで書き換えられるようにします">
                            <Button size="sm" variant="light" className={styles['prompt-block__action']} startContent={<Icon icon="solar:text-field-linear" width="16" />} onPress={inlineBlock}>
                                <span className={styles['prompt-block__action-label']}>インライン化</span>
                            </Button>
                        </Tooltip>
                        <Tooltip content={`元のブロックを編集します (${block.usedSessionCount} 個のセッションで使用中)`}>
                            <Button size="sm" variant="light" className={styles['prompt-block__action']} startContent={<Icon icon="solar:pen-linear" width="16" />} onPress={() => context.openBlockSource(blockId)}>
                                <span className={styles['prompt-block__action-label']}>元を編集</span>
                            </Button>
                        </Tooltip>
                    </>
                )}
                <Tooltip content="このプロンプトからブロックを外します (元のブロックは残ります)">
                    <Button size="sm" variant="light" isIconOnly aria-label="ブロックを外す" className={styles['prompt-block__action']} onPress={deleteNode}>
                        <Icon icon="solar:close-circle-linear" width="18" />
                    </Button>
                </Tooltip>
            </div>
            <div className={styles['prompt-block__body']} contentEditable={false}>
                {block === undefined ? (
                    <p className="text-app-placeholder">このブロックは Library から削除されたか、まだ読み込まれていません。</p>
                ) : block.content.paragraphs.map((paragraph, paragraphIndex) => (
                    <p key={paragraphIndex}>
                        {paragraph.length === 0 && <br />}
                        {paragraph.map((inline, inlineIndex) => inline.type === 'text'
                            ? <span key={inlineIndex} className="whitespace-pre-wrap">{inline.text}</span>
                            : <BlockReferenceChip key={inlineIndex} inline={inline} context={context} />)}
                    </p>
                ))}
            </div>
        </NodeViewWrapper>
    );
}

/**
 * ブロックの中の参照チップ (身元で参照欄から引き当て、なければ警告を出す)
 */
function BlockReferenceChip({ inline, context }: { inline: Extract<BlockInline, { type: 'ref' }>; context: PromptEditorContext }) {
    const { label, reference, isMissing } = describeChip({ refId: null, identity: inline.identity, path: inline.path }, context);
    return (
        <Tooltip delay={250} closeDelay={0} placement="top" content={<ChipPreview reference={reference} label={label} isMissing={isMissing} />}>
            <span className={[styles['reference-chip'], isMissing === true ? styles['reference-chip--missing'] : ''].join(' ')}>
                <ChipThumbnail reference={reference} isMissing={isMissing} />
                <span>{label}</span>
            </span>
        </Tooltip>
    );
}

export const PromptBlock = Node.create<{ context: PromptEditorContext | null }>({
    name: 'promptBlock',
    group: 'block',
    atom: true,
    selectable: true,
    draggable: false,

    addOptions() {
        return { context: null };
    },

    addAttributes() {
        return {
            blockId: {
                default: null,
                parseHTML: element => element.getAttribute('data-block-id'),
                renderHTML: attributes => ({ 'data-block-id': attributes.blockId }),
            },
        };
    },

    parseHTML() {
        return [{ tag: 'div[data-block-id]' }];
    },

    // 外のアプリには中身を展開した文が貼られる
    renderHTML({ node, HTMLAttributes }) {
        const context = this.options.context;
        const block = context?.blocks.value.find(item => item.blockId === node.attrs.blockId);
        const lines = block !== undefined && context !== null
            ? block.content.paragraphs.map(paragraph => expandBlockInlines(paragraph, context.references.value))
            : [];
        return ['div', mergeAttributes(HTMLAttributes), ...lines.map(line => ['p', {}, line])];
    },

    renderText({ node }) {
        const context = this.options.context;
        const block = context?.blocks.value.find(item => item.blockId === node.attrs.blockId);
        return block !== undefined && context !== null
            ? block.content.paragraphs.map(paragraph => expandBlockInlines(paragraph, context.references.value)).join('\n')
            : '';
    },

    addNodeView() {
        return ReactNodeViewRenderer(PromptBlockView);
    },
});


// ***** @ の候補 *****

const referenceSuggestionKey = new PluginKey('referenceSuggestion');

export const ReferenceSuggestion = Extension.create<{ context: PromptEditorContext | null }>({
    name: 'referenceSuggestion',

    addOptions() {
        return { context: null };
    },

    addProseMirrorPlugins() {
        const context = this.options.context;
        if (context === null) {
            return [];
        }
        return [
            Suggestion<ReferenceItem, ReferenceItem>({
                pluginKey: referenceSuggestionKey,
                editor: this.editor,
                char: '@',
                // 「Image 1」のように空白を含む名前でも絞り込めるようにする
                allowSpaces: true,
                // 日本語は語の間に空白を置かないので、どの文字の直後で @ を打っても候補を出す (既定は空白の直後だけ)
                allowedPrefixes: null,
                items: ({ query }) => {
                    const normalized = query.toLowerCase().replace(/\s+/g, '');
                    return context.references.value.filter((reference) => {
                        const label = (context.labels.value.get(reference.refId) ?? '').toLowerCase().replace(/\s+/g, '');
                        return label.includes(normalized) || reference.name.toLowerCase().includes(normalized);
                    });
                },
                command: ({ editor, range, props }) => {
                    editor.chain().focus().insertContentAt(range, [
                        { type: 'referenceChip', attrs: { refId: props.refId, identity: props.identity, path: props.path } },
                        { type: 'text', text: ' ' },
                    ]).run();
                },
                render: () => {
                    /**
                     * 候補の表示状態を、プラグインから渡された値で更新する
                     *
                     * @param props 候補のプラグインの状態
                     */
                    const update = (props: SuggestionProps<ReferenceItem, ReferenceItem>) => {
                        const previousIndex = context.suggestion.value?.selectedIndex ?? 0;
                        context.suggestion.value = {
                            items: props.items,
                            rect: props.clientRect?.() ?? null,
                            selectedIndex: Math.min(previousIndex, Math.max(0, props.items.length - 1)),
                            command: reference => props.command(reference),
                        };
                    };
                    return {
                        onStart: update,
                        onUpdate: update,
                        onExit: () => {
                            context.suggestion.value = null;
                        },
                        onKeyDown: ({ event }: SuggestionKeyDownProps) => {
                            const state = context.suggestion.value;
                            if (state === null || state.items.length === 0) {
                                return false;
                            }
                            // 上下で候補を選び、Enter と Tab で入れ、Esc で閉じる
                            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                                const step = event.key === 'ArrowDown' ? 1 : -1;
                                context.suggestion.value = { ...state, selectedIndex: (state.selectedIndex + step + state.items.length) % state.items.length };
                                return true;
                            }
                            if (event.key === 'Enter' || event.key === 'Tab') {
                                state.command(state.items[state.selectedIndex]);
                                return true;
                            }
                            if (event.key === 'Escape') {
                                context.suggestion.value = null;
                                return true;
                            }
                            return false;
                        },
                    };
                },
            }),
        ];
    },
});
