import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { VerticalResizeHandle } from '~/components/VerticalResizeHandle';
import { useLongPress } from '~/hooks/useLongPress';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';
import EntryListSelection from '~/utils/EntryListSelection';

import styles from './MaterialBrowser.module.scss';

import type { IEntryListSelectionResult, IEntryListSelectionSnapshot } from '~/utils/EntryListSelection';

/** 素材ツールの入力にできる1件 (作品と Library の画像・動画) */
export interface MaterialEntry {
    /** 作品の置き場からの相対パス */
    path: string;
    name: string;
    /** 親フォルダの、作品の置き場からの相対パス */
    folder: string;
    /** セッションのフォルダの中なら、セッションの名前から始まる親フォルダの表示名 (`<セッション名>/Rejected` など) */
    folderName: string | null;
    /** セッションのフォルダの中なら、そのセッションの名前 */
    sessionName: string | null;
    kind: 'image' | 'video';
    thumbnailUrl: string;
}

/** フォルダの木の1つの節 */
interface FolderNode {
    path: string;
    name: string;
    depth: number;
    /** このフォルダの直下にある素材の数 */
    fileCount: number;
}


/**
 * 素材のフォルダを、親から順に深さ付きで並べる (素材のあるフォルダとその親だけを出す)
 *
 * @param entries 素材
 * @param rootLabels 一番上のフォルダの表示名 (作品のフォルダは作品名にする)
 * @returns 木の順に並べたフォルダ
 */
function buildFolderTree(entries: readonly MaterialEntry[], rootLabels: ReadonlyMap<string, string>): FolderNode[] {
    const counts = new Map<string, number>();
    // セッションのフォルダは、フォルダ名ではなくセッションの名前で出す
    const sessionLabels = new Map<string, string>();
    for (const entry of entries) {
        if (entry.sessionName !== null && entry.folderName !== null && entry.folderName.startsWith(entry.sessionName) === true) {
            // 表示名のセッションの名前より後ろの階層の数だけ、親フォルダから上へ登るとセッションのフォルダになる
            const depthInSession = entry.folderName.slice(entry.sessionName.length).split('/').length - 1;
            const parts = entry.folder.split('/');
            sessionLabels.set(parts.slice(0, parts.length - depthInSession).join('/'), entry.sessionName);
        }
    }
    for (const entry of entries) {
        counts.set(entry.folder, (counts.get(entry.folder) ?? 0) + 1);
        // 素材のあるフォルダの親も木に出すため、上の階層を順に登録する
        const parts = entry.folder.split('/');
        for (let index = 1; index < parts.length; index += 1) {
            const parent = parts.slice(0, index).join('/');
            counts.set(parent, counts.get(parent) ?? 0);
        }
    }
    // 一番上は作品を先に、Library を後に並べ、その下は名前の順にする
    // パスを丸ごと比べると「Shot01 - Copy」が「Shot01/Rejected」より前に来て子が別の親の下に紛れるため、階層ごとに名前で比べる
    const rootOrder = [...rootLabels.keys()];
    return [...counts.entries()]
        .sort(([left], [right]) => {
            const leftRoot = rootOrder.indexOf(left.split('/')[0]);
            const rightRoot = rootOrder.indexOf(right.split('/')[0]);
            if (leftRoot !== rightRoot) {
                return leftRoot - rightRoot;
            }
            const leftParts = left.split('/');
            const rightParts = right.split('/');
            // 先に違う階層の名前で決め、片方がもう片方の親なら親を先にする
            for (let index = 0; index < Math.min(leftParts.length, rightParts.length); index += 1) {
                const order = leftParts[index].localeCompare(rightParts[index], 'ja');
                if (order !== 0) {
                    return order;
                }
            }
            return leftParts.length - rightParts.length;
        })
        .map(([path, fileCount]) => {
            const parts = path.split('/');
            const name = parts.length === 1 ? rootLabels.get(path) ?? path : sessionLabels.get(path) ?? parts[parts.length - 1];
            return { path, name, depth: parts.length - 1, fileCount };
        });
}


interface MaterialBrowserProps {
    entries: MaterialEntry[];
    /** 一番上のフォルダの表示名 (作品のフォルダのパス → 作品名、Library → Library) */
    rootLabels: ReadonlyMap<string, string>;
    /** 選択の状態 (選んだ素材のパス・リード・次の Shift の起点) */
    selection: IEntryListSelectionSnapshot;
    /**
     * 選択が変わったことを通知する
     *
     * shouldOpen は、修飾なしで1件を押したとき (スマホなら処理の面へ移るとき) に true になる。
     */
    onSelectionChange: (result: IEntryListSelectionResult, shouldOpen: boolean) => void;
    /** フォルダの木の高さ (px)。ドラッグリサイズで調整可能 */
    treeHeightPx?: number;
    /** フォルダの木の高さ確定時に通知する */
    onTreeHeightCommit?: (heightPx: number) => void;
    /** 現在開いているフォルダが変わったときに通知する */
    onActiveFolderChange?: (folderPath: string | null) => void;
    /** フォルダ行を明示的にクリックしたときに通知する (グリッド一覧へ戻す用途) */
    onFolderClick?: (folderPath: string) => void;
    /** true のときは左ペイン下段の重複ファイル一覧を省き、フォルダツリー1本で広く見せる (PC 向け) */
    treeOnly?: boolean;
    /** スマホで、選んだ画像を並べて1枚にする面へ移る (PC では右の列に出るので渡さない) */
    onCompose?: () => void;
}


/**
 * 素材を選ぶファイラー: 上にフォルダの木、下に選んだフォルダの直下の素材 (サムネイル付き)
 *
 * 選択は Finder と同じモデル (EntryListSelection) で、Shift で範囲、Cmd/Ctrl で個別に足す。
 * スマホは長押しで選び始め、選んでいる間は押すたびに足し外しする。選んだ素材のフォルダは木でも選んだ状態にする。
 */
export function MaterialBrowser({ entries, rootLabels, selection, onSelectionChange, treeHeightPx = 220, onTreeHeightCommit, onActiveFolderChange, onFolderClick, treeOnly = false, onCompose }: MaterialBrowserProps) {
    const folders = buildFolderTree(entries, rootLabels);
    const selectedPath = selection.currentUUID;
    const selectedEntry = entries.find(entry => entry.path === selectedPath) ?? null;
    const currentFolder = useSignal<string | null>(selectedEntry?.folder ?? folders.find(folder => folder.fileCount > 0)?.path ?? null);
    const collapsed = useSignal<ReadonlySet<string>>(new Set());
    const treeHeight = useSignal(treeHeightPx);

    useEffect(() => {
        treeHeight.value = treeHeightPx;
    }, [treeHeightPx, treeHeight]);
    // スマホで長押しから選び始めたか (選んでいる間は、押すと足し外しになる)
    const isTouchSelecting = useSignal(false);
    const lastLongPressAt = useRef(0);
    const lastPointerDownAt = useRef(0);
    const listRef = useRef<HTMLUListElement | null>(null);

    // 外から素材を選んだとき (素材ツールで開く・アップロード直後) は、そのフォルダを開く
    // 親が読み直すたびに素材の一覧は作り直されるので、選んだ素材が替わったときだけ動かす (別のフォルダを見ている利用者を戻さない)
    const selectedFolder = selectedEntry?.folder ?? null;
    useEffect(() => {
        if (selectedFolder !== null) {
            currentFolder.value = selectedFolder;
        }
    }, [selectedPath, selectedFolder, currentFolder]);

    // 選んだフォルダが消えたとき (エクスプローラーで動かされたなど) は、素材のある最初のフォルダへ移る
    useEffect(() => {
        if (currentFolder.peek() === null || folders.every(folder => folder.path !== currentFolder.peek())) {
            currentFolder.value = folders.find(folder => folder.fileCount > 0)?.path ?? null;
        }
    }, [folders, currentFolder]);

    // 開いているフォルダを親画面 (中央サムネイルグリッド俯瞰) へ伝える
    const activeFolderPath = currentFolder.value;
    useEffect(() => {
        onActiveFolderChange?.(activeFolderPath);
    }, [activeFolderPath, onActiveFolderChange]);

    // 閉じた節の下は木に出さない
    const visibleFolders = folders.filter(folder => [...collapsed.value].every(path => folder.path.startsWith(`${path}/`) === false));
    const files = entries.filter(entry => entry.folder === currentFolder.value).sort((left, right) => left.name.localeCompare(right.name, 'ja'));

    /**
     * 節を開く・閉じる
     *
     * @param path フォルダのパス
     */
    const toggleFolder = (path: string) => {
        const next = new Set(collapsed.value);
        if (next.has(path) === true) {
            next.delete(path);
        } else {
            next.add(path);
        }
        collapsed.value = next;
    };

    const orderedPaths = files.map(file => file.path);
    const selectedCount = selection.selectedUUIDs.size;

    /**
     * 選択の計算結果を親へ渡し、リードの行が見える位置まで送る
     *
     * @param result 選択の計算結果
     * @param shouldOpen 修飾なしで1件を押したときは true
     */
    const applySelection = (result: IEntryListSelectionResult, shouldOpen: boolean) => {
        // スマホで選び終えた (全部外した) ら、押すと開く元の振る舞いに戻す
        if (result.selectedUUIDs.size === 0) {
            isTouchSelecting.value = false;
        }
        onSelectionChange(result, shouldOpen);
        window.requestAnimationFrame(() => {
            if (result.currentUUID !== null) {
                listRef.current?.querySelector(`[data-path="${CSS.escape(result.currentUUID)}"]`)?.scrollIntoView({ block: 'nearest' });
            }
        });
    };

    /**
     * 素材の行を押したときの選択 (Finder と同じ修飾キーの意味)
     *
     * @param event クリックのイベント
     * @param path 押した素材
     */
    const handleRowClick = (event: React.MouseEvent, path: string) => {
        event.stopPropagation();
        // 長押しの指を離したときに届くクリックは、長押しで済ませた選択を崩さないよう無視する (長押しの後に指を置き直したタップは受け付ける)
        if (lastLongPressAt.current > lastPointerDownAt.current) {
            lastLongPressAt.current = 0;
            return;
        }
        // スマホで複数を選んでいる間 (面を移って戻ってきたときも) は、押すたびに足し外しする
        const isTouch = (event.nativeEvent as PointerEvent).pointerType === 'touch';
        const isSelecting = isTouchSelecting.value === true || (isTouch === true && selectedCount >= 2);
        if (event.shiftKey === true) {
            applySelection(EntryListSelection.extendRange(orderedPaths, selection, path, event.metaKey === true || event.ctrlKey === true), false);
        } else if (event.metaKey === true || event.ctrlKey === true || isSelecting === true) {
            applySelection(EntryListSelection.toggleAdditive(orderedPaths, selection, path), false);
        } else {
            applySelection(EntryListSelection.selectSingle(orderedPaths, selection, path), true);
        }
    };

    /**
     * スマホの長押しで、その素材を選択に足して選び始める
     *
     * @param path 長押しした素材
     */
    const handleRowLongPress = (path: string) => {
        lastLongPressAt.current = Date.now();
        // 長押しは足すだけにする (指を離した直後に外れて見えると、選べたのか分からない)
        const isFirst = isTouchSelecting.value === false;
        isTouchSelecting.value = true;
        if (isFirst === true) {
            applySelection(EntryListSelection.selectSingle(orderedPaths, selection, path), false);
        } else if (selection.selectedUUIDs.has(path) === false) {
            applySelection(EntryListSelection.toggleAdditive(orderedPaths, selection, path), false);
        }
    };

    const treeScrollRef = usePreservedScroll<HTMLUListElement>('material-browser-tree');

    return (
        <div className={styles['material-browser']}>
            <ul
                ref={treeScrollRef}
                className={`${styles['material-browser__tree']} scrollbar-thin`}
                style={treeOnly === true ? { flex: '1 1 auto', height: 'auto', maxHeight: 'none', borderBottom: 'none' } : { height: treeHeight.value }}
                role="tree"
                aria-label="フォルダ"
            >
                {visibleFolders.map((folder) => {
                    const hasChildren = folders.some(other => other.path.startsWith(`${folder.path}/`));
                    const isCollapsed = collapsed.value.has(folder.path);
                    return (
                        <li key={folder.path} role="treeitem" aria-selected={folder.path === currentFolder.value}>
                            <div
                                className={[styles['folder-row'], folder.path === currentFolder.value ? styles['folder-row--current'] : ''].join(' ')}
                                style={{ paddingLeft: 6 + folder.depth * 14 }}
                            >
                                {/* 子のあるフォルダだけ開閉の印を出す */}
                                {hasChildren === true ? (
                                    <button
                                        type="button"
                                        className={styles['folder-row__toggle']}
                                        aria-label={isCollapsed === true ? `${folder.name} を開く` : `${folder.name} を閉じる`}
                                        aria-expanded={isCollapsed === false}
                                        onClick={() => toggleFolder(folder.path)}
                                    >
                                        <Icon icon={isCollapsed === true ? 'solar:alt-arrow-right-linear' : 'solar:alt-arrow-down-linear'} width="14" />
                                    </button>
                                ) : <span className={styles['folder-row__toggle']} />}
                                <button
                                    type="button"
                                    className={styles['folder-row__label']}
                                    aria-current={folder.path === currentFolder.value ? 'true' : undefined}
                                    onClick={() => {
                                        currentFolder.value = folder.path;
                                        onFolderClick?.(folder.path);
                                    }}
                                >
                                    <Icon icon={folder.depth === 0 ? (folder.path === 'Library' ? 'solar:library-linear' : 'solar:folder-linear') : 'solar:folder-linear'} width="16" className="shrink-0" />
                                    <span className="truncate">{folder.name}</span>
                                    {folder.fileCount > 0 && <span className={styles['folder-row__count']}>{folder.fileCount}</span>}
                                </button>
                            </div>
                        </li>
                    );
                })}
                {folders.length === 0 && (
                    <li className={styles['material-browser__empty']}>作品と Library に画像・動画がありません。「アップロード」から追加できます。</li>
                )}
            </ul>
            {treeOnly === false && (
                <>
                    <VerticalResizeHandle
                        heightPx={treeHeight.value}
                        minHeightPx={96}
                        maxHeightPx={460}
                        edge="bottom"
                        ariaLabel="フォルダ一覧と素材一覧の境界を調整"
                        onHeightChange={(heightPx) => {
                            treeHeight.value = heightPx;
                        }}
                        onHeightCommit={(heightPx) => {
                            onTreeHeightCommit?.(heightPx);
                        }}
                    />

                    <ul
                        ref={listRef}
                        className={`${styles['material-browser__files']} scrollbar-thin`}
                        role="listbox"
                        aria-label="素材"
                        aria-multiselectable="true"
                        tabIndex={0}
                        // 一覧の余白を押したら選択を解除する (Finder と同じ)
                        onClick={() => applySelection(EntryListSelection.clearSelection(selection), false)}
                        onPointerDownCapture={() => {
                            lastPointerDownAt.current = Date.now();
                        }}
                        onKeyDown={(event) => {
                            // Cmd/Ctrl+A はいまのフォルダの素材をすべて選ぶ
                            if ((event.metaKey === true || event.ctrlKey === true) && event.code === 'KeyA') {
                                event.preventDefault();
                                applySelection(EntryListSelection.selectAll(orderedPaths, selection), false);
                                return;
                            }
                            // ファイラーと同じく、↑↓ で前後の素材を選び、Shift つきなら範囲を広げる
                            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
                                return;
                            }
                            event.preventDefault();
                            const index = files.findIndex(file => file.path === selectedPath);
                            const next = files[Math.min(files.length - 1, Math.max(0, index === -1 ? 0 : index + (event.key === 'ArrowDown' ? 1 : -1)))];
                            if (next !== undefined) {
                                applySelection(event.shiftKey === true
                                    ? EntryListSelection.extendRange(orderedPaths, selection, next.path, false)
                                    : EntryListSelection.selectSingle(orderedPaths, selection, next.path), false);
                            }
                        }}
                    >
                        {files.length === 0 && currentFolder.value !== null && (
                            <li className={styles['material-browser__empty']}>このフォルダの直下には画像・動画がありません。</li>
                        )}
                        {files.map(file => (
                            <FileRow
                                key={file.path}
                                file={file}
                                isSelected={selection.selectedUUIDs.has(file.path)}
                                isCurrent={file.path === selectedPath}
                                onClick={event => handleRowClick(event, file.path)}
                                onLongPress={() => handleRowLongPress(file.path)}
                            />
                        ))}
                    </ul>
                </>
            )}

            {/* スマホで選んでいる間は、選んだ件数と、選んだ画像への操作を一覧の下端に出す */}
            {onCompose !== undefined && (isTouchSelecting.value === true || selectedCount >= 2) && (
                <div className={styles['material-browser__selection']} role="toolbar" aria-label="選んだ素材の操作">
                    <span className={styles['material-browser__selection-count']}>{selectedCount} 件を選択中</span>
                    <Button
                        size="sm"
                        variant="flat"
                        startContent={<Icon icon="solar:close-circle-linear" width="18" />}
                        onPress={() => {
                            isTouchSelecting.value = false;
                            applySelection(EntryListSelection.clearSelection(selection), false);
                        }}
                    >
                        解除
                    </Button>
                    <Button
                        size="sm"
                        color="primary"
                        isDisabled={selectedCount < 2}
                        startContent={<Icon icon="solar:widget-4-linear" width="18" />}
                        onPress={onCompose}
                    >
                        並べて1枚に
                    </Button>
                </div>
            )}
        </div>
    );
}


interface FileRowProps {
    file: MaterialEntry;
    isSelected: boolean;
    /** キーボードの先端 (リード) の行か */
    isCurrent: boolean;
    onClick: (event: React.MouseEvent) => void;
    onLongPress: () => void;
}


/**
 * 素材の一覧の1行 (サムネイルと名前)。押すと選び、スマホは長押しで選び始める
 */
function FileRow({ file, isSelected, isCurrent, onClick, onLongPress }: FileRowProps) {
    const longPressHandlers = useLongPress(onLongPress);
    return (
        <li
            data-path={file.path}
            role="option"
            aria-selected={isSelected}
            className={[
                styles['file-row'],
                isSelected === true ? styles['file-row--selected'] : '',
                isSelected === true && isCurrent === true ? styles['file-row--current'] : '',
            ].join(' ')}
            onClick={onClick}
            onKeyDown={() => undefined}
            onContextMenu={(event) => {
                // タッチの長押しは選択に使うので、ブラウザの画像のメニューを出さない
                if ((event.nativeEvent as PointerEvent).pointerType === 'touch') {
                    event.preventDefault();
                }
            }}
            {...longPressHandlers}
        >
            <span className={styles['file-row__thumbnail']}>
                <img src={file.thumbnailUrl} alt="" loading="lazy" draggable={false} />
                {file.kind === 'video' && <Icon icon="solar:videocamera-record-linear" width="14" className={styles['file-row__kind']} />}
            </span>
            <span className={styles['file-row__name']}>{file.name}</span>
        </li>
    );
}
