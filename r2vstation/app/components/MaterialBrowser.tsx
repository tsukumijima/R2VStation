import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import styles from './MaterialBrowser.module.scss';


/** 素材ツールの入力にできる1件 (作品と Library の画像・動画) */
export interface MaterialEntry {
    /** 作品の置き場からの相対パス */
    path: string;
    name: string;
    /** 親フォルダの、作品の置き場からの相対パス */
    folder: string;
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
            return { path, name: parts.length === 1 ? rootLabels.get(path) ?? path : parts[parts.length - 1], depth: parts.length - 1, fileCount };
        });
}


interface MaterialBrowserProps {
    entries: MaterialEntry[];
    /** 一番上のフォルダの表示名 (作品のフォルダのパス → 作品名、Library → Library) */
    rootLabels: ReadonlyMap<string, string>;
    selectedPath: string | null;
    onSelect: (entry: MaterialEntry) => void;
}


/**
 * 素材を選ぶファイラー: 上にフォルダの木、下に選んだフォルダの直下の素材 (サムネイル付き)
 *
 * 押すとその1件を選び、↑↓ で前後の素材へ移る。選んだ素材のフォルダは木でも選んだ状態にする。
 */
export function MaterialBrowser({ entries, rootLabels, selectedPath, onSelect }: MaterialBrowserProps) {
    const folders = buildFolderTree(entries, rootLabels);
    const selectedEntry = entries.find(entry => entry.path === selectedPath) ?? null;
    const currentFolder = useSignal<string | null>(selectedEntry?.folder ?? folders.find(folder => folder.fileCount > 0)?.path ?? null);
    const collapsed = useSignal<ReadonlySet<string>>(new Set());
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

    return (
        <div className={styles['material-browser']}>
            <ul className={`${styles['material-browser__tree']} scrollbar-thin`} aria-label="フォルダ">
                {visibleFolders.map((folder) => {
                    const hasChildren = folders.some(other => other.path.startsWith(`${folder.path}/`));
                    const isCollapsed = collapsed.value.has(folder.path);
                    return (
                        <li key={folder.path}>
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

            <ul
                ref={listRef}
                className={`${styles['material-browser__files']} scrollbar-thin`}
                role="listbox"
                aria-label="素材"
                tabIndex={0}
                onKeyDown={(event) => {
                    // ファイラーと同じく、↑↓ で前後の素材を選ぶ
                    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
                        return;
                    }
                    event.preventDefault();
                    const index = files.findIndex(file => file.path === selectedPath);
                    const next = files[Math.min(files.length - 1, Math.max(0, index === -1 ? 0 : index + (event.key === 'ArrowDown' ? 1 : -1)))];
                    if (next !== undefined) {
                        onSelect(next);
                        listRef.current?.querySelector(`[data-path="${CSS.escape(next.path)}"]`)?.scrollIntoView({ block: 'nearest' });
                    }
                }}
            >
                {files.length === 0 && currentFolder.value !== null && (
                    <li className={styles['material-browser__empty']}>このフォルダの直下には画像・動画がありません。</li>
                )}
                {files.map(file => (
                    <li
                        key={file.path}
                        data-path={file.path}
                        role="option"
                        aria-selected={file.path === selectedPath}
                        className={[styles['file-row'], file.path === selectedPath ? styles['file-row--current'] : ''].join(' ')}
                        onClick={() => onSelect(file)}
                        onKeyDown={() => undefined}
                    >
                        <span className={styles['file-row__thumbnail']}>
                            <img src={file.thumbnailUrl} alt="" loading="lazy" draggable={false} />
                            {file.kind === 'video' && <Icon icon="solar:videocamera-record-linear" width="14" className={styles['file-row__kind']} />}
                        </span>
                        <span className={styles['file-row__name']}>{file.name}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
}
