import { Tooltip } from '@heroui/react';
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

import {
    PromptBlock,
    ReferenceChip,
    ReferenceSuggestion,
    contentToPromptDoc,
    fragmentToPlainText,
    promptDocToContent,
    replaceUnresolvedChips,
} from '~/components/PromptEditorExtensions';
import { computeReferenceLabels, expandPromptDoc } from '~/utils/PromptDoc';

import styles from './PromptEditor.module.scss';

import type { ReactNode, Ref } from 'react';
import type { PromptBlockItem, PromptDoc, ReferenceItem } from '~/components/GenerateViewModels';
import type { PromptEditorContext, ReferenceSuggestionState } from '~/components/PromptEditorExtensions';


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
    /** いまのエンジンの文字数の上限 (上限が公表されていないエンジンは null で、文字数だけを出す) */
    maxChars: number | null;
    /** 利用者へ結果を知らせる (スナックバー) */
    onNotify: (level: 'success' | 'warning' | 'error' | 'info', text: string) => void;
    /** 参照チップのクリック・タップで参照の拡大プレビューを開く */
    onPreviewReference?: (refId: string) => void;
    /** 参照欄からの挿入などに使う操作の口 */
    editorHandleRef?: Ref<PromptEditorHandle>;
    /** フッターに並べる追加操作 (履歴復元など) */
    footerActions?: ReactNode;
}


/**
 * プロンプト欄
 *
 * 参照はサムネイル付きのチップとして扱い、@ で参照の候補を出せる。
 * コピーは R2VStation の中ではチップのまま戻り、外のアプリには「@Image 1」の文字が貼られる。
 * 送信時の形 (チップを展開した後) の文字数を隅に出す。
 */
export function PromptEditor({
    value,
    onChange,
    references,
    maxChars,
    onNotify,
    onPreviewReference,
    editorHandleRef,
    footerActions,
}: PromptEditorProps) {
    const referencesSignal = useSignal(references);
    const emptyBlocksSignal = useSignal<PromptBlockItem[]>([]);
    const labels = useComputed(() => computeReferenceLabels(referencesSignal.value));
    const suggestion = useSignal<ReferenceSuggestionState | null>(null);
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

    // ノードの描画と拡張機能が共有する入れ物 (1回だけ作る)
    const contextRef = useRef<PromptEditorContext | null>(null);
    if (contextRef.current === null) {
        contextRef.current = {
            references: referencesSignal,
            labels,
            blocks: emptyBlocksSignal,
            suggestion,
            openBlockSource: () => undefined,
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
    const charCount = useComputed(() => expandPromptDoc(doc.value, referencesSignal.value, []).length);
    const isOverLimit = maxChars !== null && charCount.value > maxChars;

    return (
        <div className={styles['prompt-editor']}>
            <div className={`${styles['prompt-editor__scroll']} scrollbar-thin`}>
                <EditorContent editor={editor} className={styles['prompt-editor__editor']} />
            </div>

            <div className={styles['prompt-editor__footer']}>
                {footerActions !== undefined && <div className="flex min-w-0 items-center gap-1">{footerActions}</div>}
                <Tooltip content="送信時の文字数 (チップを「@Image 1」に展開した後)" placement="top-end">
                    <span className={[styles['prompt-editor__count'], isOverLimit === true ? styles['prompt-editor__count--over'] : ''].join(' ')}>
                        {charCount.value.toLocaleString('ja-JP')}{maxChars !== null && `/${maxChars.toLocaleString('ja-JP')}`}
                    </span>
                </Tooltip>
            </div>

            <ReferenceSuggestionPopup context={context} />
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
