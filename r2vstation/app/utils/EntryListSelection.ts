/**
 * 一覧の選択状態 (選択集合・リード・起点) のスナップショット
 * Finder のリストと同じ3点を持つ。
 * - selectedUUIDs: チェック / 選択色の対象
 * - currentUUID: キーボードの先端 (リード)。再生対象のハイライトもここへ合わせる
 * - anchorIndex: 次の Shift 範囲の起点。範囲操作でも同じ行を起点にし続ける
 */
export interface IEntryListSelectionSnapshot {
    selectedUUIDs: ReadonlySet<string>;
    currentUUID: string | null;
    anchorIndex: number | null;
}

/**
 * 一覧の選択状態の更新結果
 * 呼び出し側は signal / ref へこの3点をまとめて書き戻す。
 */
export interface IEntryListSelectionResult {
    selectedUUIDs: Set<string>;
    currentUUID: string | null;
    anchorIndex: number | null;
}


/**
 * 一覧の選択操作
 * macOS Finder のリストと同じモデルだけを計算する。DOM や再生は持たない。
 * 矢印やクリックのたびに起点を先端へ移すと、次の Shift が隣の2件だけになる。
 */
export default class EntryListSelection {
    /**
     * 修飾なしクリック / 修飾なし矢印と同じ、1件だけの選択にする。
     * 選んだ行がリードと次の Shift の起点になる。
     * Args:
     *     orderedUUIDs: いま見えている一覧の並び
     *     snapshot: 操作前の選択状態
     *     uuid: 対象行
     * Returns:
     *     その1件だけを選んだ状態
     */
    static selectSingle(
        orderedUUIDs: readonly string[],
        snapshot: IEntryListSelectionSnapshot,
        uuid: string,
    ): IEntryListSelectionResult {
        const index = orderedUUIDs.indexOf(uuid);
        return {
            selectedUUIDs: new Set([uuid]),
            currentUUID: uuid,
            // 一覧に無い UUID は通常来ないが、来ても既存の起点は残す
            anchorIndex: index >= 0 ? index : snapshot.anchorIndex,
        };
    }

    /**
     * Shift 範囲選択。起点から指定行までの連続範囲で選択を置き換える (加算しない)。
     * 起点は動かさない。起点が未設定なら、いまのリードを起点にする。
     * Cmd+Shift のときだけ既存の選択へ範囲を足す (Finder の加算範囲)。
     * Args:
     *     orderedUUIDs: いま見えている一覧の並び
     *     snapshot: 操作前の選択状態
     *     uuid: 範囲の先端にする行
     *     isAdditive: true なら既存の選択を残して範囲を足す
     * Returns:
     *     範囲を反映した状態 (起点は操作前のまま)
     */
    static extendRange(
        orderedUUIDs: readonly string[],
        snapshot: IEntryListSelectionSnapshot,
        uuid: string,
        isAdditive: boolean,
    ): IEntryListSelectionResult {
        const toIndex = orderedUUIDs.indexOf(uuid);
        // 一覧に無い行は今の選択と起点をそのまま返す
        if (toIndex < 0) {
            return {
                selectedUUIDs: new Set(snapshot.selectedUUIDs),
                currentUUID: snapshot.currentUUID,
                anchorIndex: snapshot.anchorIndex,
            };
        }

        const currentIndex = snapshot.currentUUID === null ? -1 : orderedUUIDs.indexOf(snapshot.currentUUID);
        const hasUsableAnchor = snapshot.anchorIndex !== null
            && snapshot.anchorIndex >= 0
            && snapshot.anchorIndex < orderedUUIDs.length;
        // 起点がまだ無いときは、いまフォーカスしている行を起点にする (初期表示直後の Shift 用)
        const fromIndex = hasUsableAnchor === true
            ? snapshot.anchorIndex as number
            : (currentIndex >= 0 ? currentIndex : toIndex);
        const rangeStart = Math.min(fromIndex, toIndex);
        const rangeEnd = Math.max(fromIndex, toIndex);
        const rangeUUIDs = orderedUUIDs.slice(rangeStart, rangeEnd + 1);
        // 通常の Shift は範囲で置き換え、Cmd+Shift だけ既存の選択へ足す
        const selectedUUIDs = isAdditive === true
            ? new Set([...snapshot.selectedUUIDs, ...rangeUUIDs])
            : new Set(rangeUUIDs);

        return {
            selectedUUIDs,
            currentUUID: uuid,
            anchorIndex: fromIndex,
        };
    }

    /**
     * Cmd/Ctrl クリックと同じ、個別の追加・解除。
     * クリックした行がリードと次の Shift の起点になる。
     * Args:
     *     orderedUUIDs: いま見えている一覧の並び
     *     snapshot: 操作前の選択状態
     *     uuid: トグルする行
     * Returns:
     *     その行だけを足した / 外した状態
     */
    static toggleAdditive(
        orderedUUIDs: readonly string[],
        snapshot: IEntryListSelectionSnapshot,
        uuid: string,
    ): IEntryListSelectionResult {
        const selectedUUIDs = new Set(snapshot.selectedUUIDs);
        // 既に選んでいる行なら外し、未選択なら足す
        if (selectedUUIDs.has(uuid) === true) {
            selectedUUIDs.delete(uuid);
        } else {
            selectedUUIDs.add(uuid);
        }
        const index = orderedUUIDs.indexOf(uuid);
        return {
            selectedUUIDs,
            currentUUID: uuid,
            anchorIndex: index >= 0 ? index : snapshot.anchorIndex,
        };
    }

    /**
     * Cmd+A / ヘッダー全選択と同じ、見えている行をすべて選ぶ。
     * リードと起点は動かさない (なければ先頭をリードにする)。
     * Args:
     *     orderedUUIDs: いま見えている一覧の並び
     *     snapshot: 操作前の選択状態
     * Returns:
     *     全件選択 (起点は操作前のまま)
     */
    static selectAll(
        orderedUUIDs: readonly string[],
        snapshot: IEntryListSelectionSnapshot,
    ): IEntryListSelectionResult {
        const currentUUID = snapshot.currentUUID ?? orderedUUIDs[0] ?? null;
        const currentIndex = currentUUID === null ? -1 : orderedUUIDs.indexOf(currentUUID);
        return {
            selectedUUIDs: new Set(orderedUUIDs),
            currentUUID,
            // 起点が未設定なら、いまのリードを次の Shift の起点にする
            anchorIndex: snapshot.anchorIndex !== null
                ? snapshot.anchorIndex
                : (currentIndex >= 0 ? currentIndex : null),
        };
    }

    /**
     * 選択だけを解除する。リードと起点は残し、次の Shift が同じ起点から始められるようにする。
     * Args:
     *     snapshot: 操作前の選択状態
     * Returns:
     *     選択集合だけが空の状態
     */
    static clearSelection(snapshot: IEntryListSelectionSnapshot): IEntryListSelectionResult {
        return {
            selectedUUIDs: new Set(),
            currentUUID: snapshot.currentUUID,
            anchorIndex: snapshot.anchorIndex,
        };
    }

    /**
     * Finder リストと同じ操作列で、選択集合・リード・起点が契約どおりかを確認する。
     * 画面を開かずに契約を再現するための検査で、1件でも食い違えば例外を投げる。
     */
    static verifyFinderContract(): void {
        const orderedUUIDs = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
        const assertState = (
            label: string,
            actual: IEntryListSelectionResult,
            expectedUUIDs: readonly string[],
            expectedCurrent: string | null,
            expectedAnchor: number | null,
        ) => {
            const actualUUIDs = [...actual.selectedUUIDs].sort().join(',');
            const expectedSorted = [...expectedUUIDs].sort().join(',');
            // どの操作列で崩れたかを例外メッセージに残す
            if (actualUUIDs !== expectedSorted || actual.currentUUID !== expectedCurrent || actual.anchorIndex !== expectedAnchor) {
                throw new Error(
                    `${label}: selected=[${actualUUIDs}] current=${String(actual.currentUUID)} anchor=${String(actual.anchorIndex)} `
                    + `(expected selected=[${expectedSorted}] current=${String(expectedCurrent)} anchor=${String(expectedAnchor)})`,
                );
            }
        };

        // 初期表示: 先頭にフォーカスだけあり、チェックはまだ無い
        let state: IEntryListSelectionResult = {
            selectedUUIDs: new Set(),
            currentUUID: 'a',
            anchorIndex: null,
        };

        // クリックで1件だけ選び、そこが起点になる
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'b');
        assertState('click B', state, ['b'], 'b', 1);

        // Shift+クリックは起点 B から先端までの連続範囲で置き換える
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'e', false);
        assertState('shift-click E', state, ['b', 'c', 'd', 'e'], 'e', 1);

        // 続けて Shift しても起点は B のままなので、範囲は B から先端までの連続のまま伸びる
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'f', false);
        assertState('shift-extend F', state, ['b', 'c', 'd', 'e', 'f'], 'f', 1);

        // 起点より上へ戻す Shift は、起点を軸に範囲を折り返す
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'c', false);
        assertState('shift-fold C', state, ['b', 'c'], 'c', 1);

        // 修飾なしクリックは選択を1件に戻し、起点もそこへ移す
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'd');
        assertState('click D', state, ['d'], 'd', 3);

        // 修飾なし矢印は隣の1件だけを選び、起点も移す
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'e');
        assertState('arrow E', state, ['e'], 'e', 4);

        // Shift+矢印の1回目は起点 E から隣へ広げる
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'f', false);
        assertState('shift-arrow F', state, ['e', 'f'], 'f', 4);

        // 末端でもう一度 Shift+矢印しても、起点を E に固定したまま範囲を保つ
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'f', false);
        assertState('shift-arrow stay F', state, ['e', 'f'], 'f', 4);

        // 逆方向の Shift+矢印も同じ起点から折り返す
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'c', false);
        assertState('shift-arrow C', state, ['c', 'd', 'e'], 'c', 4);

        // Cmd+クリックは個別追加し、クリックした行が新しい起点になる
        state = EntryListSelection.toggleAdditive(orderedUUIDs, state, 'a');
        assertState('cmd-click A', state, ['a', 'c', 'd', 'e'], 'a', 0);

        // その後の Shift+クリックは新しい起点 A からの連続範囲で置き換える (飛び地は消える)
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'c', false);
        assertState('shift-click after cmd', state, ['a', 'b', 'c'], 'c', 0);

        // Cmd+クリックで解除しても、その行がリードと起点のまま残る
        state = EntryListSelection.toggleAdditive(orderedUUIDs, state, 'b');
        assertState('cmd-click deselect B', state, ['a', 'c'], 'b', 1);

        // Cmd+Shift は既存の選択へ範囲を足す
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'e', true);
        assertState('cmd-shift-click E', state, ['a', 'b', 'c', 'd', 'e'], 'e', 1);

        // 全選択のあとでもリードと起点は元の行のまま
        state = EntryListSelection.selectAll(orderedUUIDs, state);
        assertState('select all', state, orderedUUIDs, 'e', 1);

        // 全選択のあと修飾なし矢印は、隣の1件だけに戻す
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'f');
        assertState('arrow after select all', state, ['f'], 'f', 5);

        // 解除はリードと起点を残す
        state = EntryListSelection.clearSelection(state);
        assertState('clear', state, [], 'f', 5);

        // 起点が残っているので、解除後の Shift も同じ軸から範囲を組む
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'd', false);
        assertState('shift after clear', state, ['d', 'e', 'f'], 'd', 5);

        // 初期表示のまま Shift+矢印したときは、フォーカス行を起点にする
        state = {
            selectedUUIDs: new Set(),
            currentUUID: 'a',
            anchorIndex: null,
        };
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'c', false);
        assertState('initial shift-arrow', state, ['a', 'b', 'c'], 'c', 0);

        // 末端にいる修飾なし矢印でも、未選択ならその1件を選ぶ
        state = {
            selectedUUIDs: new Set(),
            currentUUID: 'a',
            anchorIndex: null,
        };
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'a');
        assertState('arrow stay at first', state, ['a'], 'a', 0);

        // Shift を離して別の要素を選ぶと、それまでの複数選択は残らない
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'b');
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'e', false);
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'f');
        assertState('release shift then click F', state, ['f'], 'f', 5);

        // 範囲の内側をクリックしても、その1件だけになる
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'b');
        state = EntryListSelection.extendRange(orderedUUIDs, state, 'e', false);
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'c');
        assertState('release shift then click inside range', state, ['c'], 'c', 2);

        // 全選択のあと修飾なしクリックも、その1件だけになる
        state = EntryListSelection.selectAll(orderedUUIDs, state);
        state = EntryListSelection.selectSingle(orderedUUIDs, state, 'd');
        assertState('click after select all', state, ['d'], 'd', 3);
    }
}
