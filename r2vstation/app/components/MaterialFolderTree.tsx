import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { Link } from 'react-router';

import { usePreservedScroll } from '~/hooks/usePreservedScroll';

import styles from './MaterialFolderTree.module.scss';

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
export interface MaterialFolderNode {
    path: string;
    name: string;
    depth: number;
    /** このフォルダの直下にある素材の数 */
    fileCount: number;
    /** このフォルダより下 (子孫のフォルダを含む) にある素材の数 */
    totalCount: number;
}


/**
 * 素材のフォルダを、親から順に深さ付きで並べる (素材のあるフォルダとその親だけを出す)
 *
 * @param entries 素材
 * @param rootLabels 一番上のフォルダの表示名 (作品のフォルダは作品名にする)
 * @returns 木の順に並べたフォルダ
 */
export function buildFolderTree(entries: readonly MaterialEntry[], rootLabels: ReadonlyMap<string, string>): MaterialFolderNode[] {
    const counts = new Map<string, number>();
    const totals = new Map<string, number>();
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
        // 素材のあるフォルダの親も木に出すため、上の階層を順に登録し、子孫の素材の数を数える
        const parts = entry.folder.split('/');
        for (let index = 1; index <= parts.length; index += 1) {
            const ancestor = parts.slice(0, index).join('/');
            totals.set(ancestor, (totals.get(ancestor) ?? 0) + 1);
            if (index < parts.length) {
                counts.set(ancestor, counts.get(ancestor) ?? 0);
            }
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
            return { path, name, depth: parts.length - 1, fileCount, totalCount: totals.get(path) ?? 0 };
        });
}


interface MaterialFolderTreeProps {
    folders: MaterialFolderNode[];
    /** いま開いているフォルダ */
    currentFolder: string | null;
    /** フォルダを開く URL */
    hrefFor: (folderPath: string) => string;
    /** フォルダを開いたときに通知する (スマホのシートを閉じるため) */
    onNavigate?: () => void;
}


/**
 * 素材のフォルダの木 (エクスプローラーの左のナビゲーションと同じく、場所だけを選ぶ)
 *
 * フォルダを開くと、そのフォルダの中身が中央の一覧に出る。各行は URL を持つリンクなので、新しいタブでも開ける。
 */
export function MaterialFolderTree({ folders, currentFolder, hrefFor, onNavigate }: MaterialFolderTreeProps) {
    const collapsed = useSignal<ReadonlySet<string>>(new Set());
    const treeScrollRef = usePreservedScroll<HTMLUListElement>('material-folder-tree');
    const currentRowRef = useRef<HTMLLIElement | null>(null);

    // 開いたフォルダが閉じた節の下にあれば、その親を開いて見えるようにする
    useEffect(() => {
        if (currentFolder === null) {
            return;
        }
        const ancestors = [...collapsed.peek()].filter(path => currentFolder.startsWith(`${path}/`));
        if (ancestors.length > 0) {
            collapsed.value = new Set([...collapsed.peek()].filter(path => ancestors.includes(path) === false));
        }
        // 戻る操作や一覧のフォルダのタイルから開いたときも、木の中のその行が見える位置まで送る
        window.requestAnimationFrame(() => currentRowRef.current?.scrollIntoView({ block: 'nearest' }));
    }, [currentFolder, collapsed]);

    // 閉じた節の下は木に出さない
    const visibleFolders = folders.filter(folder => [...collapsed.value].every(path => folder.path.startsWith(`${path}/`) === false));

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
        <ul ref={treeScrollRef} className={`${styles['material-folder-tree']} scrollbar-thin`} role="tree" aria-label="フォルダ">
            {visibleFolders.map((folder) => {
                const hasChildren = folders.some(other => other.path.startsWith(`${folder.path}/`));
                const isCollapsed = collapsed.value.has(folder.path);
                const isCurrent = folder.path === currentFolder;
                return (
                    <li key={folder.path} ref={isCurrent === true ? currentRowRef : undefined} role="treeitem" aria-selected={isCurrent} aria-expanded={hasChildren === true ? isCollapsed === false : undefined}>
                        <div
                            className={[styles['folder-row'], isCurrent === true ? styles['folder-row--current'] : ''].join(' ')}
                            style={{ paddingLeft: 6 + folder.depth * 14 }}
                        >
                            {/* 子のあるフォルダだけ開閉の印を出す */}
                            {hasChildren === true ? (
                                <button
                                    type="button"
                                    className={styles['folder-row__toggle']}
                                    aria-label={isCollapsed === true ? `${folder.name} を開く` : `${folder.name} を閉じる`}
                                    onClick={() => toggleFolder(folder.path)}
                                >
                                    <Icon icon={isCollapsed === true ? 'solar:alt-arrow-right-linear' : 'solar:alt-arrow-down-linear'} width="14" />
                                </button>
                            ) : <span className={styles['folder-row__toggle']} />}
                            <Link
                                to={hrefFor(folder.path)}
                                preventScrollReset
                                className={styles['folder-row__label']}
                                aria-current={isCurrent === true ? 'location' : undefined}
                                onClick={() => onNavigate?.()}
                            >
                                <Icon icon={folder.depth === 0 ? (folder.path === 'Library' ? 'solar:library-linear' : 'solar:folder-linear') : (isCurrent === true ? 'solar:folder-open-linear' : 'solar:folder-linear')} width="16" className="shrink-0" />
                                <span className="truncate">{folder.name}</span>
                                {folder.totalCount > 0 && <span className={styles['folder-row__count']}>{folder.totalCount}</span>}
                            </Link>
                        </div>
                    </li>
                );
            })}
            {folders.length === 0 && (
                <li className={styles['material-folder-tree__empty']}>作品と Library に画像・動画がありません。「アップロード」から追加できます。</li>
            )}
        </ul>
    );
}
