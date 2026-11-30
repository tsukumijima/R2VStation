import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useComputed, useSignal } from '@preact/signals-react';
import { Document } from '@tiptap/extension-document';
import { HardBreak } from '@tiptap/extension-hard-break';
import { History } from '@tiptap/extension-history';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Placeholder } from '@tiptap/extension-placeholder';
import { Text } from '@tiptap/extension-text';
import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useImperativeHandle, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { ContextMenu } from '~/components/ContextMenu';
import {
    PromptBlock,
    ReferenceChip,
    ReferenceSuggestion,
    blockParagraphsToContent,
    contentToBlockParagraphs,
    contentToPromptDoc,
    fragmentToPlainText,
    promptDocToContent,
    replaceUnresolvedChips,
} from '~/components/PromptEditorExtensions';
import { computeReferenceLabels, expandPromptDoc, findReferenceByIdentity } from '~/utils/PromptDoc';

import styles from './PromptEditor.module.scss';

import type { ReactNode, Ref } from 'react';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { BlockInline, PromptBlockItem, PromptDoc, ReferenceItem } from '~/components/GenerateViewModels';
import type { PromptEditorContext, ReferenceSuggestionState } from '~/components/PromptEditorExtensions';


/** 定型文ブロックの元の編集を保存するまでの待ち時間 (ミリ秒) */
const BLOCK_SAVE_DEBOUNCE_MS = 600;


/** 呼び出し側から操作するための口 (参照欄からの挿入など) */
export interface PromptEditorHandle {
    /** カーソル位置へ参照のチップを入れる */
    insertReference: (refId: string) => void;
    focus: () => void;
}

interface PromptEditorProps {
    /** セッションのプロンプト */
    value: PromptDoc;
    /** 編集のたびに新しいプロンプトを通知する (保存の間引きは呼び出し側) */
    onChange: (value: PromptDoc) => void;
    /** 参照欄の並び (チップの番号はここから計算する) */
    references: ReferenceItem[];
    /** 定型文ブロックの一覧 */
    blocks: PromptBlockItem[];
    /** いまのエンジンの文字数の上限 (上限が公表されていないエンジンは null で、文字数だけを出す) */
    maxChars: number | null;
    /** 選択範囲から定型文ブロックを作る。作ったブロックの id を返す (失敗したら null) */
    onCreateBlock: (block: { name: string; content: { paragraphs: BlockInline[][] } }) => Promise<string | null>;
    /** 定型文ブロックの元を更新する */
    onUpdateBlock: (blockId: string, block: { name: string; content: { paragraphs: BlockInline[][] } }) => void;
    /** 利用者へ結果を知らせる (スナックバー) */
    onNotify: (level: 'success' | 'warning' | 'error' | 'info', text: string) => void;
    /** 参照チップのクリック・タップで参照の拡大プレビューを開く */
    onPreviewReference?: (refId: string) => void;
    /** 参照欄からの挿入などに使う操作の口 */
    editorHandleRef?: Ref<PromptEditorHandle>;
    /** フッターの「定型文を挿入」の隣に並べる追加操作 (履歴復元など) */
    footerActions?: ReactNode;
}


/**
 * プロンプト欄
 *
 * 参照はサムネイル付きのチップ、定型文ブロックは枠で囲んだ編集できないブロックとして扱う。
 * @ で参照の候補を出し、選択範囲から定型文ブロックを作れる。
 * コピーは R2VStation の中ではチップとブロックのまま戻り、外のアプリには「@Image 1」の文字が貼られる。
 * 送信時の形 (チップを展開した後) の文字数を隅に出す。
 */
export function PromptEditor({
    value,
    onChange,
    references,
    blocks,
    maxChars,
    onCreateBlock,
    onUpdateBlock,
    onNotify,
    onPreviewReference,
    editorHandleRef,
    footerActions,
}: PromptEditorProps) {
    const referencesSignal = useSignal(references);
    const blocksSignal = useSignal(blocks);
    const labels = useComputed(() => computeReferenceLabels(referencesSignal.value));
    const suggestion = useSignal<ReferenceSuggestionState | null>(null);
    const editingBlockId = useSignal<string | null>(null);
    const selectionMenu = useSignal<ContextMenuPosition | null>(null);
    const selectionAnchor = useSignal<{ x: number; y: number } | null>(null);
    const isNamingBlock = useSignal(false);
    const newBlockName = useSignal('');
    const isCreatingBlock = useSignal(false);
    const doc = useSignal<PromptDoc>(value);

    // 最新の props の関数をノードの描画から呼べるように持つ
    const callbacksRef = useRef({ onChange, onNotify, onPreviewReference });
    // 自分が通知した値と同じ値が戻ってきたときは、文書を置き換えない (カーソルを保つ)
    const lastEmittedRef = useRef(JSON.stringify(value));

    useEffect(() => {
        callbacksRef.current = { onChange, onNotify, onPreviewReference };
    }, [onChange, onNotify, onPreviewReference]);
    useEffect(() => {
        referencesSignal.value = references;
    }, [references, referencesSignal]);
    useEffect(() => {
        blocksSignal.value = blocks;
    }, [blocks, blocksSignal]);

    // ノードの描画と拡張機能が共有する入れ物 (1回だけ作る)
    const contextRef = useRef<PromptEditorContext | null>(null);
    if (contextRef.current === null) {
        contextRef.current = {
            references: referencesSignal,
            labels,
            blocks: blocksSignal,
            suggestion,
            openBlockSource: (blockId) => {
                editingBlockId.value = blockId;
            },
            previewReference: onPreviewReference !== undefined ? (refId) => callbacksRef.current.onPreviewReference?.(refId) : undefined,
            notify: (level, text) => callbacksRef.current.onNotify(level, text),
        };
    }
    const context = contextRef.current;

    const editor = useEditor({
        immediatelyRender: false,
        extensions: [
            Document,
            Paragraph,
            Text,
            HardBreak,
            History,
            Placeholder.configure({ placeholder: 'ここにプロンプトを書きます。@ を打つと参照を入れられます。' }),
            ReferenceChip.configure({ context }),
            PromptBlock.configure({ context }),
            ReferenceSuggestion.configure({ context }),
        ],
        content: promptDocToContent(value),
        editorProps: {
            attributes: { class: styles['prompt-editor__content'], spellcheck: 'false' },
            // 外のアプリへは、そのときの番号の文字列で貼られるようにする
            clipboardTextSerializer: slice => fragmentToPlainText(slice.content, context),
            // 参照欄で引き当てられないチップは、黙って消えないように貼った時点で文字にして知らせる
            transformPasted: (slice) => {
                const { slice: resolved, replacedNames } = replaceUnresolvedChips(slice, context);
                if (replacedNames.length > 0) {
                    context.notify('warning', `参照欄にない参照 (${[...new Set(replacedNames)].join('・')}) は文字に置き換えて貼りました。参照欄に追加してから貼り直すと、チップのまま入ります。`);
                }
                return resolved;
            },
        },
        onUpdate: ({ editor: currentEditor }) => {
            const next = contentToPromptDoc(currentEditor.state.doc, referencesSignal.value);
            doc.value = next;
            lastEmittedRef.current = JSON.stringify(next);
            callbacksRef.current.onChange(next);
        },
        onSelectionUpdate: ({ editor: currentEditor }) => {
            const { from, to, empty } = currentEditor.state.selection;
            // 文字を選んでいる間だけ、選択の終わりの近くに「ブロックにする」を出す
            if (empty === true || currentEditor.state.doc.textBetween(from, to, '\n', ' ').trim() === '') {
                selectionAnchor.value = null;
                return;
            }
            const coords = currentEditor.view.coordsAtPos(to);
            selectionAnchor.value = { x: coords.left, y: coords.bottom };
        },
        onBlur: () => {
            selectionAnchor.value = null;
        },
    });

    // 外からプロンプトが変わったとき (loader の読み直し・版を戻したとき) だけ文書を置き換える
    useEffect(() => {
        const serialized = JSON.stringify(value);
        if (editor === null || serialized === lastEmittedRef.current) {
            return;
        }
        lastEmittedRef.current = serialized;
        doc.value = value;
        editor.commands.setContent(promptDocToContent(value), false);
    }, [value, editor, doc]);

    useImperativeHandle(editorHandleRef, () => ({
        insertReference: (refId: string) => {
            const reference = referencesSignal.value.find(item => item.refId === refId);
            if (editor === null || reference === undefined) {
                return;
            }
            editor.chain().focus().insertContent([
                { type: 'referenceChip', attrs: { refId, identity: reference.identity, path: reference.path } },
                { type: 'text', text: ' ' },
            ]).run();
        },
        focus: () => editor?.commands.focus(),
    }), [editor, referencesSignal]);

    // 送信時の形での文字数
    const charCount = useComputed(() => expandPromptDoc(doc.value, referencesSignal.value, blocksSignal.value).length);

    /**
     * 選択範囲を定型文ブロックにする (名前を付けてから作る)
     */
    const createBlockFromSelection = async () => {
        if (editor === null) {
            return;
        }
        const { $from, $to } = editor.state.selection;
        // 段落の頭や末尾から選んだときは段落の境目まで広げ、置き換えた跡に空の段落を残さない
        const from = $from.parentOffset === 0 && $from.depth > 0 ? $from.before() : $from.pos;
        const to = $to.parentOffset === $to.parent.content.size && $to.depth > 0 ? $to.after() : $to.pos;
        const name = newBlockName.value.trim();
        // 段落の途中だけを選んだときも段落の形で取り出すため、親の段落ごと切り出す
        const paragraphs = contentToBlockParagraphs(editor.state.selection.content().content, referencesSignal.value, blocksSignal.value);
        isCreatingBlock.value = true;
        try {
            const blockId = await onCreateBlock({ name, content: { paragraphs } });
            if (blockId === null) {
                return;
            }
            // 呼び出し側の一覧に届く前でも、作ったブロックをその場で表示する
            if (blocksSignal.value.some(block => block.blockId === blockId) === false) {
                blocksSignal.value = [...blocksSignal.value, { blockId, name, content: { paragraphs }, usedSessionCount: 1 }];
            }
            editor.chain().focus().insertContentAt({ from, to }, { type: 'promptBlock', attrs: { blockId } }).run();
            isNamingBlock.value = false;
        } finally {
            isCreatingBlock.value = false;
        }
    };

    /**
     * 既存の定型文ブロックをカーソル位置へ入れる
     *
     * @param blockId 入れるブロック
     */
    const insertBlock = (blockId: string) => {
        const block = blocksSignal.value.find(item => item.blockId === blockId);
        if (editor === null || block === undefined) {
            return;
        }
        editor.chain().focus().insertContent({ type: 'promptBlock', attrs: { blockId } }).run();
        // ブロックの参照が参照欄にないときは、送る前に気づけるように知らせる
        const missingCount = block.content.paragraphs.flat()
            .filter(inline => inline.type === 'ref' && findReferenceByIdentity(inline.identity, referencesSignal.value) === null).length;
        if (missingCount > 0) {
            onNotify('warning', `「${block.name}」の参照のうち ${missingCount} 件が参照欄にありません。参照欄に追加すると番号が付きます。`);
        }
    };

    const isOverLimit = maxChars !== null && charCount.value > maxChars;

    return (
        <div className={styles['prompt-editor']}>
            <div
                className={`${styles['prompt-editor__scroll']} scrollbar-thin`}
                onContextMenu={(event) => {
                    // 文字を選んでいるときだけ独自のメニューを出し、それ以外はブラウザのメニュー (貼り付けなど) に任せる
                    if (selectionAnchor.value !== null) {
                        event.preventDefault();
                        selectionMenu.value = { x: event.clientX, y: event.clientY };
                    }
                }}
            >
                <EditorContent editor={editor} className={styles['prompt-editor__editor']} />
            </div>

            <div className={styles['prompt-editor__footer']}>
                <Dropdown placement="top-start">
                    <DropdownTrigger>
                        <Button size="sm" variant="light" className="text-app-light" startContent={<Icon icon="solar:layers-linear" width="18" />}>
                            定型文を挿入
                        </Button>
                    </DropdownTrigger>
                    <DropdownMenu
                        aria-label="挿入する定型文ブロック"
                        emptyContent="定型文ブロックはまだありません。文を選んで「ブロックにする」で作れます。"
                        items={blocks}
                        onAction={key => insertBlock(String(key))}
                    >
                        {block => (
                            <DropdownItem key={block.blockId} startContent={<Icon icon="solar:layers-linear" width="18" />} description={`${block.usedSessionCount} 個のセッションで使用中`}>
                                {block.name}
                            </DropdownItem>
                        )}
                    </DropdownMenu>
                </Dropdown>
                {/* スマホは幅が足りないので、追加の操作 (設定の復元など) を2段目の1行に分ける */}
                {footerActions !== undefined && <div className="flex min-w-0 items-center gap-1 max-md:order-last max-md:basis-full">{footerActions}</div>}
                <Tooltip content="送信時の文字数 (チップを「@Image 1」に、定型文ブロックを中身に展開した後)" placement="top-end">
                    <span className={[styles['prompt-editor__count'], isOverLimit === true ? styles['prompt-editor__count--over'] : ''].join(' ')}>
                        {charCount.value.toLocaleString('ja-JP')}{maxChars !== null && `/${maxChars.toLocaleString('ja-JP')}`}
                    </span>
                </Tooltip>
            </div>

            {/* 文字を選んでいる間だけ出す小さい操作 */}
            {selectionAnchor.value !== null && isNamingBlock.value === false && (
                <div className={styles['prompt-editor__selection-action']} style={{ left: selectionAnchor.value.x, top: selectionAnchor.value.y + 6 }}>
                    <Button
                        size="sm"
                        color="primary"
                        variant="solid"
                        startContent={<Icon icon="solar:layers-linear" width="16" />}
                        // エディタの選択を失わないように、押した瞬間のフォーカス移動を止める
                        onMouseDown={event => event.preventDefault()}
                        onPress={() => {
                            newBlockName.value = '';
                            isNamingBlock.value = true;
                        }}
                    >
                        ブロックにする
                    </Button>
                </div>
            )}

            <ReferenceSuggestionPopup context={context} />

            <ContextMenu
                position={selectionMenu.value}
                ariaLabel="選択範囲の操作"
                onClose={() => {
                    selectionMenu.value = null;
                }}
                items={[{
                    key: 'block',
                    label: '選択範囲から定型文ブロックを作る',
                    icon: 'solar:layers-linear',
                    onAction: () => {
                        newBlockName.value = '';
                        isNamingBlock.value = true;
                    },
                }]}
            />

            <AppModal isOpen={isNamingBlock.value} onOpenChange={(isOpen) => {
                isNamingBlock.value = isOpen;
            }}>
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:layers-linear" width="22" />
                        定型文ブロックを作る
                    </ModalHeader>
                    <ModalBody>
                        <p className="text-sm leading-[1.6] text-app-light">
                            選んだ文を Library の定型文ブロックにして、この場所をブロックに置き換えます。ほかのセッションでも同じブロックを使えます。
                        </p>
                        <Input
                            autoFocus
                            label="ブロックの名前"
                            placeholder="例: 画風の指定"
                            value={newBlockName.value}
                            onValueChange={(name) => {
                                newBlockName.value = name;
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' && newBlockName.value.trim() !== '') {
                                    void createBlockFromSelection();
                                    return;
                                }
                                // HeroUI の入力欄はキーの伝わりを止めるので、Esc などはモーダルへ渡す
                                if ('continuePropagation' in event) {
                                    event.continuePropagation();
                                }
                            }}
                        />
                    </ModalBody>
                    <ModalFooter>
                        <Button variant="flat" startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={() => {
                            isNamingBlock.value = false;
                        }}>
                            やめる
                        </Button>
                        <Button
                            color="primary"
                            isDisabled={newBlockName.value.trim() === ''}
                            isLoading={isCreatingBlock.value}
                            startContent={isCreatingBlock.value === false ? <Icon icon="solar:layers-linear" width="18" /> : undefined}
                            onPress={() => void createBlockFromSelection()}
                        >
                            ブロックを作る
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </AppModal>

            <BlockSourceModal
                block={blocksSignal.value.find(block => block.blockId === editingBlockId.value) ?? null}
                context={context}
                onUpdate={(blockId, next) => {
                    // 呼び出し側の一覧に届く前に、プロンプトの中の表示をその場で変える
                    blocksSignal.value = blocksSignal.value.map(block => block.blockId === blockId ? { ...block, ...next } : block);
                    onUpdateBlock(blockId, next);
                }}
                onClose={() => {
                    editingBlockId.value = null;
                }}
            />
        </div>
    );
}


/**
 * @ を打ったときの参照の候補 (エディタの下に浮かべる)
 */
function ReferenceSuggestionPopup({ context }: { context: PromptEditorContext }) {
    const state = context.suggestion.value;
    if (state === null || state.items.length === 0 || state.rect === null) {
        return null;
    }
    return (
        <ul className={styles['reference-suggestion']} style={{ left: state.rect.left, top: state.rect.bottom + 4 }} role="listbox" aria-label="参照の候補">
            {state.items.map((reference, index) => (
                <li key={reference.refId} role="option" aria-selected={index === state.selectedIndex}>
                    <button
                        type="button"
                        className={[
                            styles['reference-suggestion__item'],
                            index === state.selectedIndex ? styles['reference-suggestion__item--selected'] : '',
                        ].join(' ')}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => state.command(reference)}
                    >
                        {reference.thumbnailUrl !== null
                            ? <img src={reference.thumbnailUrl} alt="" className={styles['reference-suggestion__thumbnail']} />
                            : <span className={styles['reference-suggestion__thumbnail']}><Icon icon="solar:soundwave-linear" width="18" /></span>}
                        <span className="font-bold">{context.labels.value.get(reference.refId)}</span>
                        <span className="min-w-0 truncate text-xs text-app-placeholder">{reference.name}</span>
                    </button>
                </li>
            ))}
        </ul>
    );
}


interface StandaloneBlockEditorModalProps {
    /** 編集する定型文ブロック (null なら閉じている) */
    block: PromptBlockItem | null;
    /** @ で入れられる参照 (ライブラリの画面では Library の参照) */
    references: ReferenceItem[];
    onUpdate: (blockId: string, block: { name: string; content: { paragraphs: BlockInline[][] } }) => void;
    onNotify: (level: 'success' | 'warning' | 'error' | 'info', text: string) => void;
    onClose: () => void;
}


/**
 * プロンプト欄の外 (ライブラリの画面) から、定型文ブロックの元を編集する面
 *
 * プロンプト欄の中の「元を編集」と同じ編集の面を、参照の一覧を渡して単独で開く。
 */
export function StandaloneBlockEditorModal({ block, references, onUpdate, onNotify, onClose }: StandaloneBlockEditorModalProps) {
    const referencesSignal = useSignal(references);
    const labels = useComputed(() => computeReferenceLabels(referencesSignal.value));
    const blocksSignal = useSignal<PromptBlockItem[]>([]);
    const suggestion = useSignal<ReferenceSuggestionState | null>(null);
    const notifyRef = useRef(onNotify);

    useEffect(() => {
        referencesSignal.value = references;
    }, [references, referencesSignal]);
    useEffect(() => {
        notifyRef.current = onNotify;
    }, [onNotify]);

    // ノードの描画と拡張機能が共有する入れ物 (1回だけ作る)
    const contextRef = useRef<PromptEditorContext | null>(null);
    if (contextRef.current === null) {
        contextRef.current = {
            references: referencesSignal,
            labels,
            blocks: blocksSignal,
            suggestion,
            openBlockSource: () => undefined,
            notify: (level, text) => notifyRef.current(level, text),
        };
    }

    return (
        <>
            <BlockSourceModal block={block} context={contextRef.current} onUpdate={onUpdate} onClose={onClose} />
            <ReferenceSuggestionPopup context={contextRef.current} />
        </>
    );
}


interface BlockSourceModalProps {
    block: PromptBlockItem | null;
    context: PromptEditorContext;
    onUpdate: (blockId: string, block: { name: string; content: { paragraphs: BlockInline[][] } }) => void;
    onClose: () => void;
}


/**
 * 定型文ブロックの元を編集する面
 *
 * 使っているセッションの数を出し、変更は少し待ってから自動で保存する (保存ボタンは置かない)。
 */
function BlockSourceModal({ block, context, onUpdate, onClose }: BlockSourceModalProps) {
    return (
        <AppModal isOpen={block !== null} size="2xl" scrollBehavior="inside" onOpenChange={isOpen => isOpen === false && onClose()}>
            <ModalContent>
                {block !== null && <BlockSourceEditor key={block.blockId} block={block} context={context} onUpdate={onUpdate} onClose={onClose} />}
            </ModalContent>
        </AppModal>
    );
}


/**
 * 定型文ブロックの元のエディタ (モーダルの中身)
 */
function BlockSourceEditor({ block, context, onUpdate, onClose }: BlockSourceModalProps & { block: PromptBlockItem }) {
    const name = useSignal(block.name);
    const timerRef = useRef<number | null>(null);
    const pendingRef = useRef<(() => void) | null>(null);

    /**
     * 少し待ってから保存する (続けて打っている間は保存しない)
     *
     * @param save 保存する処理
     */
    const scheduleSave = (save: () => void) => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
        }
        pendingRef.current = save;
        timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            pendingRef.current = null;
            save();
        }, BLOCK_SAVE_DEBOUNCE_MS);
    };

    const editor = useEditor({
        immediatelyRender: false,
        extensions: [
            Document,
            Paragraph,
            Text,
            HardBreak,
            History,
            Placeholder.configure({ placeholder: '定型文の中身を書きます。@ で参照を入れられます。' }),
            ReferenceChip.configure({ context }),
            ReferenceSuggestion.configure({ context }),
        ],
        content: { type: 'doc', content: blockParagraphsToContent(block.content.paragraphs, context.references.value) },
        editorProps: {
            attributes: { class: styles['prompt-editor__content'] },
            clipboardTextSerializer: slice => fragmentToPlainText(slice.content, context),
        },
        onUpdate: ({ editor: currentEditor }) => {
            const paragraphs = contentToBlockParagraphs(currentEditor.state.doc.content, context.references.value, []);
            scheduleSave(() => onUpdate(block.blockId, { name: name.value, content: { paragraphs } }));
        },
    });

    // 閉じるときに、待っている保存を先に済ませる
    useEffect(() => () => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            pendingRef.current?.();
        }
    }, []);

    return (
        <>
            <ModalHeader className="flex items-center gap-2">
                <Icon icon="solar:layers-linear" width="22" />
                定型文ブロックの元を編集
            </ModalHeader>
            <ModalBody>
                <p className={styles['block-source__notice']}>
                    <Icon icon="solar:info-circle-linear" width="18" className="mt-0.5 shrink-0" />
                    このブロックは {block.usedSessionCount} 個のセッションで使われています。変更は自動で保存され、すべてのセッションのプロンプトに反映されます。
                </p>
                <Input
                    label="ブロックの名前"
                    value={name.value}
                    onValueChange={(value) => {
                        name.value = value;
                        const paragraphs = editor !== null ? contentToBlockParagraphs(editor.state.doc.content, context.references.value, []) : block.content.paragraphs;
                        scheduleSave(() => onUpdate(block.blockId, { name: value, content: { paragraphs } }));
                    }}
                />
                <div className={`${styles['block-source__editor']} scrollbar-thin`}>
                    <EditorContent editor={editor} />
                </div>
            </ModalBody>
            <ModalFooter>
                <Button color="primary" startContent={<Icon icon="solar:check-circle-linear" width="18" />} onPress={onClose}>
                    完了
                </Button>
            </ModalFooter>
        </>
    );
}
