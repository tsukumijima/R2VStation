import { useEffect, useRef } from 'react';

import type { MaterialSelection } from '~/hooks/useMaterialSelection';


/** キーボードで選択を動かす向き */
export type MaterialKeyboardDirection = 'Left' | 'Right' | 'Up' | 'Down';

interface MaterialKeyboardOptions {
    selection: MaterialSelection;
    /** 拡大表示を開いているか (開いている間のキーは拡大表示が扱う) */
    isLightboxOpen: boolean;
    /** 一覧に並んでいる順の素材のパス */
    orderedPaths: readonly string[];
    /** 矢印キーで移動する先の素材を返す (なければ null) */
    getTarget: (path: string, direction: MaterialKeyboardDirection) => string | null;
    /** 素材を拡大表示で開く */
    open: (path: string) => void;
    /** 素材のタイルが見える位置までスクロールさせる */
    reveal: (path: string) => void;
    /** 選んでいる素材をダウンロードする */
    download: () => void;
    /** キーボードショートカットの一覧を開く */
    openShortcuts: () => void;
}


/**
 * キーを一覧の操作に使ってよい場所で押されたかを返す
 *
 * 入力欄・加工パネル・メニュー・上に重なったダイアログの中で押されたキーは、それぞれの部品に任せる。
 *
 * @param event キーのイベント
 * @returns 一覧の操作に使ってよければ true
 */
function isListKeyTarget(event: KeyboardEvent): boolean {
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="menu"], [role="listbox"]:not([data-material-grid]), [role="dialog"]:not([data-material-lightbox]), [data-material-keyboard="ignore"]') !== null) {
        return false;
    }
    // HeroUI のモーダルやメニューを開いている間は、フォーカスがどこにあっても一覧を動かさない
    return document.querySelector('[role="dialog"]:not([data-material-lightbox]), [role="menu"]') === null;
}


/**
 * 素材の一覧のキーボード操作を登録する
 *
 * エクスプローラーや Finder のサムネイル表示と同じく、キーボードで選択を移動して操作できるようにする。
 * 拡大表示を開いている間のキーは拡大表示 (MaterialLightbox) が先に受け取って扱う。
 *
 * @param options 選択の状態と、一覧の並びに依存する操作
 */
export function useMaterialKeyboard(options: MaterialKeyboardOptions): void {
    // window に登録した関数からは、いつも最新の一覧と操作を参照する
    const optionsRef = useRef(options);
    useEffect(() => {
        optionsRef.current = options;
    });

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const current = optionsRef.current;
            if (isListKeyTarget(event) === false) {
                return;
            }
            const isCtrlOrCmd = event.ctrlKey === true || event.metaKey === true;
            // ショートカットの一覧は、拡大表示を開いているときも ／(？) で開ける
            if ((event.key === '/' || event.key === '?') && isCtrlOrCmd === false && event.altKey === false) {
                event.preventDefault();
                current.openShortcuts();
                return;
            }
            if (current.isLightboxOpen === true) {
                return;
            }
            const { selection, orderedPaths } = current;
            const cursor = selection.cursorPath.peek();
            const hasSelection = selection.selectedPaths.peek().size > 0;

            switch (event.key) {
                case 'ArrowLeft':
                case 'ArrowRight':
                case 'ArrowUp':
                case 'ArrowDown': {
                    // カーソルだけを動かす操作は、エクスプローラーと同じく Mac でも Ctrl キーで行う
                    if (event.altKey === true || event.metaKey === true || (event.ctrlKey === true && event.shiftKey === true)) {
                        return;
                    }
                    if (orderedPaths.length === 0) {
                        return;
                    }
                    // まだ何も選んでいないか、カーソルが一覧にないときは、先頭の素材を選ぶ
                    if (cursor === null || orderedPaths.includes(cursor) === false || (hasSelection === false && selection.isCursorVisible.peek() === false)) {
                        selection.selectOnly(orderedPaths, orderedPaths[0]);
                        current.reveal(orderedPaths[0]);
                        break;
                    }
                    const target = current.getTarget(cursor, event.key.replace('Arrow', '') as MaterialKeyboardDirection);
                    if (target === null) {
                        break;
                    }
                    // Shift で範囲を広げ、Ctrl で選択を変えずにカーソルだけを動かし、修飾なしは移動先の1件だけを選ぶ
                    if (event.ctrlKey === true) {
                        selection.moveCursor(target);
                    } else if (event.shiftKey === true) {
                        selection.extendRange(orderedPaths, target, false);
                    } else {
                        selection.selectOnly(orderedPaths, target);
                    }
                    current.reveal(target);
                    break;
                }
                // macOS のクイックルックと同じく、Space で選んでいる素材を開く (もう一度 Space を押すと閉じる)
                // Ctrl+Space は、エクスプローラーと同じくカーソルの位置の選択を切り替える
                case ' ':
                case 'Enter': {
                    if (event.ctrlKey === true && event.key === ' ' && event.altKey === false && event.shiftKey === false && event.metaKey === false) {
                        if (cursor === null) {
                            return;
                        }
                        selection.toggleCursor(orderedPaths);
                        break;
                    }
                    if (isCtrlOrCmd === true || event.altKey === true || event.shiftKey === true) {
                        return;
                    }
                    // ボタンやリンクにフォーカスがあるときは、その要素を押す既定の動作に任せる
                    if (event.target instanceof Element && event.target.closest('button, a[href], summary, [role="button"], [role="tab"], [role="link"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="treeitem"]') !== null) {
                        return;
                    }
                    if (cursor === null || hasSelection === false) {
                        return;
                    }
                    current.open(cursor);
                    break;
                }
                case 'a':
                case 'A': {
                    if (isCtrlOrCmd === false || orderedPaths.length === 0) {
                        return;
                    }
                    selection.selectAll(orderedPaths);
                    break;
                }
                // 拡大表示と同じく、D キーで選んでいる素材をダウンロードする
                case 'd':
                case 'D': {
                    if (isCtrlOrCmd === true || event.altKey === true || hasSelection === false) {
                        return;
                    }
                    current.download();
                    break;
                }
                case 'Escape': {
                    if (hasSelection === false && selection.isCursorVisible.peek() === false) {
                        return;
                    }
                    selection.clear();
                    break;
                }
                default:
                    return;
            }
            event.preventDefault();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, []);
}


/**
 * グリッドに並んだタイルの実際の配置から、矢印キーで移動する先の素材を求める
 *
 * 左右は並び順の前後 (行をまたいで続く) へ、上下はすぐ上か下の行のうち、横の位置がいちばん近いタイルへ移る。
 *
 * @param container タイルを並べたグリッドの要素
 * @param orderedPaths 並び順の素材のパス
 * @param path いまの素材のパス
 * @param direction 移動する向き
 * @returns 移動先の素材のパス (その向きにもうなければ null)
 */
export function findGridTarget(container: HTMLElement | null, orderedPaths: readonly string[], path: string, direction: MaterialKeyboardDirection): string | null {
    const index = orderedPaths.indexOf(path);
    if (index === -1) {
        return null;
    }
    if (direction === 'Left' || direction === 'Right') {
        return orderedPaths[index + (direction === 'Left' ? -1 : 1)] ?? null;
    }
    if (container === null) {
        return null;
    }
    const tiles = [...container.querySelectorAll<HTMLElement>('[data-material-path]')];
    const currentTile = tiles.find(tile => tile.dataset.materialPath === path);
    if (currentTile === undefined) {
        return null;
    }
    const currentTop = currentTile.offsetTop;
    const currentCenter = currentTile.offsetLeft + currentTile.offsetWidth / 2;
    // 上下の向きにある行のうち、いちばん近い行のタイルだけを候補にする
    const candidates = tiles.filter(tile => (direction === 'Down' ? tile.offsetTop > currentTop + 1 : tile.offsetTop < currentTop - 1));
    if (candidates.length === 0) {
        return null;
    }
    const rowTop = direction === 'Down'
        ? Math.min(...candidates.map(tile => tile.offsetTop))
        : Math.max(...candidates.map(tile => tile.offsetTop));
    const row = candidates.filter(tile => Math.abs(tile.offsetTop - rowTop) <= 1);
    const nearest = row.reduce((best, tile) => {
        const distance = Math.abs(tile.offsetLeft + tile.offsetWidth / 2 - currentCenter);
        const bestDistance = Math.abs(best.offsetLeft + best.offsetWidth / 2 - currentCenter);
        return distance < bestDistance ? tile : best;
    });
    return nearest.dataset.materialPath ?? null;
}
