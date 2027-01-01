import { useSignal } from '@preact/signals-react';
import { useMemo } from 'react';

import EntryListSelection from '~/utils/EntryListSelection';

import type { Signal } from '@preact/signals-react';
import type { IEntryListSelectionResult, IEntryListSelectionSnapshot } from '~/utils/EntryListSelection';


/** 素材の一覧の選択の状態と操作 */
export interface MaterialSelection {
    /** 選んでいる素材のパス */
    selectedPaths: Signal<ReadonlySet<string>>;
    /** キーボードで移動する起点 (リード)。Ctrl+矢印で動かしたときは選択に含まれないこともある */
    cursorPath: Signal<string | null>;
    /** Ctrl+矢印で、選択とは別にカーソルを動かしている間だけ true (カーソルの枠を出す) */
    isCursorVisible: Signal<boolean>;
    /** Shift を押しながらマウスを乗せているときに、クリックで選ばれる範囲 */
    previewPaths: Signal<ReadonlySet<string>>;
    /** その1件だけを選ぶ (修飾なしのクリックと矢印) */
    selectOnly: (orderedPaths: readonly string[], path: string) => void;
    /** 起点から指定した素材までを選ぶ (Shift のクリックと矢印。isAdditive は Cmd/Ctrl+Shift) */
    extendRange: (orderedPaths: readonly string[], path: string, isAdditive: boolean) => void;
    /** 1件の選択を切り替える (Cmd/Ctrl のクリック・チェック・スマホの選択中のタップ) */
    toggle: (orderedPaths: readonly string[], path: string) => void;
    /** 見えている素材をすべて選ぶ */
    selectAll: (orderedPaths: readonly string[]) => void;
    /** 選択を解除する (起点は残し、次の Shift を同じ起点から始められるようにする) */
    clear: () => void;
    /** 選択も起点も忘れる (フォルダを移ったとき) */
    reset: () => void;
    /** 選択を変えずにカーソルだけを動かす (Ctrl+矢印) */
    moveCursor: (path: string) => void;
    /** カーソルの位置の選択を切り替える (Ctrl+Space) */
    toggleCursor: (orderedPaths: readonly string[]) => void;
    /** Shift を押しながら乗せている素材までの範囲を示す (外れたら null) */
    previewRange: (orderedPaths: readonly string[], path: string | null) => void;
}


/**
 * 素材の一覧の選択 (エクスプローラーと Finder のサムネイル表示と同じ操作) の状態を持つ
 *
 * 選択の計算は一覧の共通規則 (EntryListSelection) に任せ、ここでは
 * Ctrl+矢印で選択とは別に動かすカーソルと、Shift を押しながらマウスを乗せたときの範囲の予告を加える。
 *
 * @returns 選択の状態と操作
 */
export function useMaterialSelection(): MaterialSelection {
    const selectedPaths = useSignal<ReadonlySet<string>>(new Set());
    const cursorPath = useSignal<string | null>(null);
    const anchorIndex = useSignal<number | null>(null);
    const isCursorVisible = useSignal(false);
    const previewPaths = useSignal<ReadonlySet<string>>(new Set());

    // signal は描画をまたいで同じものなので、操作の関数もまとめて1回だけ作り、effect の依存に渡しても毎回動かないようにする
    return useMemo<MaterialSelection>(() => {
        /**
         * いまの選択の状態を、一覧の共通規則に渡す形で返す
         *
         * @returns 選択・リード・起点
         */
        const snapshot = (): IEntryListSelectionSnapshot => ({
            selectedUUIDs: selectedPaths.peek(),
            currentUUID: cursorPath.peek(),
            anchorIndex: anchorIndex.peek(),
        });

        /**
         * 選択の計算結果を書き戻す
         *
         * @param result 選択の計算結果
         * @param isCursorShown カーソルの枠を出し続けるか (Ctrl+Space のとき)
         */
        const apply = (result: IEntryListSelectionResult, isCursorShown = false) => {
            selectedPaths.value = result.selectedUUIDs;
            cursorPath.value = result.currentUUID;
            anchorIndex.value = result.anchorIndex;
            isCursorVisible.value = isCursorShown;
            // 選択が変われば、予告していた範囲は意味を失う
            if (previewPaths.peek().size > 0) {
                previewPaths.value = new Set();
            }
        };

        return {
            selectedPaths,
            cursorPath,
            isCursorVisible,
            previewPaths,
            selectOnly: (orderedPaths, path) => apply(EntryListSelection.selectSingle(orderedPaths, snapshot(), path)),
            extendRange: (orderedPaths, path, isAdditive) => apply(EntryListSelection.extendRange(orderedPaths, snapshot(), path, isAdditive)),
            toggle: (orderedPaths, path) => apply(EntryListSelection.toggleAdditive(orderedPaths, snapshot(), path)),
            selectAll: orderedPaths => apply(EntryListSelection.selectAll(orderedPaths, snapshot())),
            clear: () => apply(EntryListSelection.clearSelection(snapshot())),
            reset: () => apply({ selectedUUIDs: new Set(), currentUUID: null, anchorIndex: null }),
            moveCursor: (path) => {
                cursorPath.value = path;
                isCursorVisible.value = true;
            },
            toggleCursor: (orderedPaths) => {
                const cursor = cursorPath.peek();
                if (cursor === null) {
                    return;
                }
                // エクスプローラーと同じく、切り替えた素材を次の Shift の起点にし、カーソルの枠は出したままにする
                apply(EntryListSelection.toggleAdditive(orderedPaths, snapshot(), cursor), true);
            },
            previewRange: (orderedPaths, path) => {
                const from = anchorIndex.peek();
                const to = path === null ? -1 : orderedPaths.indexOf(path);
                // 何も選んでいないときと、起点か乗せた素材が一覧にないときは、範囲を示さない
                if (selectedPaths.peek().size === 0 || from === null || from >= orderedPaths.length || to === -1) {
                    if (previewPaths.peek().size > 0) {
                        previewPaths.value = new Set();
                    }
                    return;
                }
                previewPaths.value = new Set(orderedPaths.slice(Math.min(from, to), Math.max(from, to) + 1));
            },
        };
    }, [selectedPaths, cursorPath, anchorIndex, isCursorVisible, previewPaths]);
}
