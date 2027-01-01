import { Button, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { Fragment, useEffect, useRef } from 'react';
import { Link } from 'react-router';

import { rememberAspectRatio } from '~/components/MaterialTransition';
import { useLongPress } from '~/hooks/useLongPress';

import styles from './MaterialGallery.module.scss';

import type { MouseEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { MaterialEntry, MaterialFolderNode } from '~/components/MaterialFolderTree';
import type { MaterialSelection } from '~/hooks/useMaterialSelection';


/** パンくずの1段 */
export interface MaterialBreadcrumb {
    path: string;
    label: string;
}

interface MaterialGalleryProps {
    /** いま開いているフォルダの直下の素材 (並び順) */
    entries: MaterialEntry[];
    /** いま開いているフォルダの直下のフォルダ */
    subfolders: MaterialFolderNode[];
    /** いま開いているフォルダまでのパンくず (先頭が一番上のフォルダ) */
    breadcrumbs: MaterialBreadcrumb[];
    /** フォルダを開く URL */
    hrefFor: (folderPath: string) => string;
    selection: MaterialSelection;
    isDesktop: boolean;
    /** 一覧のスクロールする要素 (キーボードの移動先の計算とスクロール位置の保持に使う) */
    scrollRef: RefObject<HTMLDivElement | null>;
    /** タイルを並べたグリッドの要素 (キーボードの上下の移動先を実際の配置から求める) */
    gridRef: RefObject<HTMLDivElement | null>;
    /** 素材を拡大表示で開く */
    onOpen: (path: string) => void;
    /** 素材の操作のメニューを開く (右クリック) */
    onContextMenu: (path: string, position: ContextMenuPosition) => void;
    /** スマホでフォルダの木を開く */
    onOpenFolderPicker: () => void;
    /** キーボードショートカットの一覧を開く */
    onOpenShortcuts: () => void;
    /** 一覧の上に浮かべる部品 (選択中の操作バー) */
    children?: ReactNode;
}


/**
 * 素材の一覧 (エクスプローラーのサムネイル表示と同じく、いまのフォルダの中身を並べる)
 *
 * 何件選んでも一覧は消えず、選んだ素材への操作は下に浮かぶバーと右クリックのメニューから行う。
 * PC はクリックで選び、ダブルクリックか Space で拡大表示を開く。スマホはタップで拡大表示を開き、長押しかチェックで選び始める。
 */
export function MaterialGallery({ entries, subfolders, breadcrumbs, hrefFor, selection, isDesktop, scrollRef, gridRef, onOpen, onContextMenu, onOpenFolderPicker, onOpenShortcuts, children }: MaterialGalleryProps) {
    const orderedPaths = entries.map(entry => entry.path);
    const selectedPaths = selection.selectedPaths.value;
    const previewPaths = selection.previewPaths.value;
    const cursorPath = selection.isCursorVisible.value === true ? selection.cursorPath.value : null;
    // 2件以上を選んでいる間は、すべてのタイルにチェックを出して選択の途中だと分かるようにする
    const isMultiSelecting = selectedPaths.size >= 2;
    // 直前に触った指の種類 (タッチなら、押すと開くか選択を切り替える)
    const lastPointerTypeRef = useRef('mouse');
    // 長押しの指を離したときに届くクリックを、長押しで済ませた選択を崩さないよう無視するための時刻
    const lastLongPressAtRef = useRef(0);
    const lastPointerDownAtRef = useRef(0);
    const current = breadcrumbs.at(-1) ?? null;
    const parent = breadcrumbs.length >= 2 ? breadcrumbs[breadcrumbs.length - 2] : null;

    // Shift を押しながらマウスを乗せたタイルまでの範囲を、クリックする前に示す (Google フォトと同じ)
    // window のキー操作でも範囲を付け直すので、乗せているタイルと一覧の並びは ref で持つ
    const hoveredPathRef = useRef<string | null>(null);
    const isShiftPressedRef = useRef(false);
    const rangeContextRef = useRef({ selection, orderedPaths });
    useEffect(() => {
        rangeContextRef.current = { selection, orderedPaths };
    });
    useEffect(() => {
        const update = () => {
            const { selection: currentSelection, orderedPaths: paths } = rangeContextRef.current;
            currentSelection.previewRange(paths, isShiftPressedRef.current === true ? hoveredPathRef.current : null);
        };
        const handleKey = (event: KeyboardEvent) => {
            if (event.key === 'Shift' && event.shiftKey !== isShiftPressedRef.current) {
                isShiftPressedRef.current = event.shiftKey;
                update();
            }
        };
        // Shift を押したまま別のウインドウへ移ると keyup が届かないので、フォーカスを失ったら範囲の表示を消す
        const handleBlur = () => {
            isShiftPressedRef.current = false;
            update();
        };
        window.addEventListener('keydown', handleKey);
        window.addEventListener('keyup', handleKey);
        window.addEventListener('blur', handleBlur);
        return () => {
            window.removeEventListener('keydown', handleKey);
            window.removeEventListener('keyup', handleKey);
            window.removeEventListener('blur', handleBlur);
        };
    }, []);

    /**
     * マウスを乗せているタイルと Shift の状態が変わったときだけ、範囲の予告を付け直す
     *
     * @param event マウスのイベント
     */
    const handleGridMouseMove = (event: MouseEvent) => {
        const tile = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-material-path]') : null;
        const path = tile?.dataset.materialPath ?? null;
        if (path !== hoveredPathRef.current || event.shiftKey !== isShiftPressedRef.current) {
            hoveredPathRef.current = path;
            isShiftPressedRef.current = event.shiftKey;
            selection.previewRange(orderedPaths, event.shiftKey === true ? path : null);
        }
    };

    /**
     * タイルを押したときの選択と拡大表示 (エクスプローラーと同じ修飾キーの意味)
     *
     * @param event クリックのイベント
     * @param path 押した素材
     */
    const handleTileClick = (event: MouseEvent, path: string) => {
        event.stopPropagation();
        if (lastLongPressAtRef.current > lastPointerDownAtRef.current) {
            lastLongPressAtRef.current = 0;
            return;
        }
        // タッチは、選んでいる途中なら選択を切り替え、そうでなければ開く (写真アプリと同じ)
        if (lastPointerTypeRef.current === 'touch') {
            if (selectedPaths.size > 0) {
                selection.toggle(orderedPaths, path);
            } else {
                onOpen(path);
            }
            return;
        }
        if (event.shiftKey === true) {
            selection.extendRange(orderedPaths, path, event.ctrlKey === true || event.metaKey === true);
        } else if (event.ctrlKey === true || event.metaKey === true) {
            selection.toggle(orderedPaths, path);
        } else {
            selection.selectOnly(orderedPaths, path);
        }
    };

    /**
     * タイルに触れ始めたときに、指の種類を覚え、マウスならキー操作を受け取れるよう一覧にフォーカスを移す
     *
     * @param event ポインターのイベント
     */
    const handleTilePointerDown = (event: ReactPointerEvent) => {
        lastPointerTypeRef.current = event.pointerType;
        lastPointerDownAtRef.current = Date.now();
        if (event.pointerType === 'mouse') {
            gridRef.current?.focus({ preventScroll: true });
        }
    };

    /**
     * スマホの長押しで、その素材を選択に追加して選び始める
     *
     * @param path 長押しした素材
     */
    const handleTileLongPress = (path: string) => {
        lastLongPressAtRef.current = Date.now();
        // 長押しは追加するだけにする (指を離した直後に外れて見えると、選べたのか分からない)
        if (selection.selectedPaths.peek().has(path) === false) {
            selection.toggle(orderedPaths, path);
        }
        navigator.vibrate?.(12);
    };

    const isEmpty = entries.length === 0 && subfolders.length === 0;

    return (
        <section className={styles['material-gallery']} aria-label="フォルダの中身">
            <header className={styles['material-gallery__header']}>
                {isDesktop === true ? (
                    <nav className={styles['material-gallery__breadcrumbs']} aria-label="いまのフォルダ">
                        {breadcrumbs.map((crumb, index) => (
                            <Fragment key={crumb.path}>
                                {index > 0 && <Icon icon="solar:alt-arrow-right-linear" width="12" className={styles['material-gallery__crumb-separator']} />}
                                {index < breadcrumbs.length - 1 ? (
                                    <Link to={hrefFor(crumb.path)} preventScrollReset className={styles['material-gallery__crumb']}>{crumb.label}</Link>
                                ) : (
                                    <span className={`${styles['material-gallery__crumb']} ${styles['material-gallery__crumb--current']}`} aria-current="location">
                                        <Icon icon="solar:folder-open-linear" width="15" className="shrink-0 text-app-primary-light" />
                                        {crumb.label}
                                    </span>
                                )}
                            </Fragment>
                        ))}
                    </nav>
                ) : (
                    <>
                        {/* スマホは上の階層へ戻るボタンと、フォルダの木を開くボタンでいまの場所を示す */}
                        {parent !== null && (
                            <Button as={Link} to={hrefFor(parent.path)} preventScrollReset size="sm" variant="light" isIconOnly aria-label={`${parent.label} へ戻る`} className="shrink-0">
                                <Icon icon="solar:arrow-up-linear" width="18" />
                            </Button>
                        )}
                        <Button
                            size="sm"
                            variant="flat"
                            className={styles['material-gallery__folder-button']}
                            startContent={<Icon icon="solar:folder-open-linear" width="17" className="shrink-0 text-app-primary-light" />}
                            endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="shrink-0" />}
                            onPress={onOpenFolderPicker}
                        >
                            <span className="min-w-0 truncate">{current?.label ?? 'フォルダを選ぶ'}</span>
                        </Button>
                    </>
                )}
                <span className={styles['material-gallery__count']}>
                    {entries.length} 件{subfolders.length > 0 ? ` · フォルダ ${subfolders.length}` : ''}
                </span>
                {isDesktop === true && (
                    <>
                        <span className={styles['material-gallery__hint']}>ダブルクリックか Space で拡大 · Shift / Ctrl で複数選択 · 右クリックで操作</span>
                        <Tooltip content="キーボードショートカット (?)">
                            <Button size="sm" variant="light" isIconOnly aria-label="キーボードショートカットの一覧" className="shrink-0" onPress={onOpenShortcuts}>
                                <Icon icon="solar:keyboard-linear" width="18" />
                            </Button>
                        </Tooltip>
                    </>
                )}
            </header>

            <div
                ref={scrollRef}
                className={`${styles['material-gallery__scroll']} scrollbar-thin`}
                onClick={(event) => {
                    // 一覧の余白を押したら選択を解除する (エクスプローラーと同じ)
                    if (event.target instanceof Element && event.target.closest('[data-material-path], a, button') === null && selection.selectedPaths.peek().size > 0) {
                        selection.clear();
                    }
                }}
            >
                {isEmpty === true && (
                    <div className={styles['material-gallery__empty']}>
                        <Icon icon="solar:gallery-wide-linear" width="32" />
                        <p>このフォルダには画像・動画がありません。<br />{isDesktop === true ? '左のフォルダから別の場所を開くか、上のアップロードから追加できます。' : '上のボタンから別のフォルダを開くか、アップロードから追加できます。'}</p>
                    </div>
                )}

                {/* エクスプローラーと同じく、フォルダの中のフォルダも並べ、押すとその中へ入る */}
                {subfolders.length > 0 && (
                    <ul className={styles['material-gallery__folders']} aria-label="フォルダ">
                        {subfolders.map(folder => (
                            <li key={folder.path}>
                                <Link to={hrefFor(folder.path)} preventScrollReset className={styles['folder-tile']}>
                                    <Icon icon="solar:folder-linear" width="22" className="shrink-0 text-app-primary-light" />
                                    <span className={styles['folder-tile__name']}>{folder.name}</span>
                                    <span className={styles['folder-tile__count']}>{folder.totalCount}</span>
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}

                {entries.length > 0 && (
                    <div
                        ref={gridRef}
                        className={[styles['material-gallery__grid'], isMultiSelecting === true ? styles['material-gallery__grid--selecting'] : ''].join(' ')}
                        role="listbox"
                        aria-label="素材"
                        aria-multiselectable="true"
                        tabIndex={0}
                        data-material-grid=""
                        onMouseMove={handleGridMouseMove}
                        onMouseLeave={() => {
                            hoveredPathRef.current = null;
                            selection.previewRange(orderedPaths, null);
                        }}
                    >
                        {entries.map(entry => (
                            <MaterialTile
                                key={entry.path}
                                entry={entry}
                                isSelected={selectedPaths.has(entry.path)}
                                isPreviewed={previewPaths.has(entry.path) === true && selectedPaths.has(entry.path) === false}
                                isCursor={entry.path === cursorPath}
                                onPointerDown={handleTilePointerDown}
                                onClick={event => handleTileClick(event, entry.path)}
                                onDoubleClick={() => {
                                    if (lastPointerTypeRef.current !== 'touch') {
                                        onOpen(entry.path);
                                    }
                                }}
                                onLongPress={() => handleTileLongPress(entry.path)}
                                onToggle={() => selection.toggle(orderedPaths, entry.path)}
                                onOpen={() => onOpen(entry.path)}
                                onContextMenu={(event) => {
                                    // タッチの長押しは選択に使うので、ブラウザの画像のメニューもアプリのメニューも出さない
                                    event.preventDefault();
                                    if (lastPointerTypeRef.current === 'touch') {
                                        return;
                                    }
                                    onContextMenu(entry.path, { x: event.clientX, y: event.clientY });
                                }}
                            />
                        ))}
                    </div>
                )}
            </div>
            {children}
        </section>
    );
}


interface MaterialTileProps {
    entry: MaterialEntry;
    isSelected: boolean;
    /** Shift を押しながら乗せたタイルまでの範囲に入っているか (クリックで選ばれる予告) */
    isPreviewed: boolean;
    /** Ctrl+矢印で動かしたキーボードのカーソルがあるか */
    isCursor: boolean;
    onPointerDown: (event: ReactPointerEvent) => void;
    onClick: (event: MouseEvent) => void;
    onDoubleClick: () => void;
    onLongPress: () => void;
    onToggle: () => void;
    onOpen: () => void;
    onContextMenu: (event: MouseEvent) => void;
}


/**
 * 素材の一覧の1枚 (サムネイル・名前・選択のチェック・拡大のボタン)
 */
function MaterialTile({ entry, isSelected, isPreviewed, isCursor, onPointerDown, onClick, onDoubleClick, onLongPress, onToggle, onOpen, onContextMenu }: MaterialTileProps) {
    const longPressHandlers = useLongPress(onLongPress);
    return (
        <div
            data-material-path={entry.path}
            role="option"
            aria-selected={isSelected}
            className={[
                styles['material-tile'],
                isSelected === true ? styles['material-tile--selected'] : '',
                isPreviewed === true ? styles['material-tile--previewed'] : '',
                isCursor === true ? styles['material-tile--cursor'] : '',
            ].join(' ')}
            onClick={onClick}
            onDoubleClick={onDoubleClick}
            onContextMenu={onContextMenu}
            onKeyDown={() => undefined}
            {...longPressHandlers}
            onPointerDown={(event) => {
                onPointerDown(event);
                longPressHandlers.onPointerDown(event);
            }}
        >
            <div className={styles['material-tile__thumb']}>
                <img
                    src={entry.thumbnailUrl}
                    alt={entry.name}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    onLoad={(event) => {
                        // 拡大表示の開閉でタイルと画像をつなぐため、読み込めた画像に印を付け、縦横比を覚えておく
                        const image = event.currentTarget;
                        image.dataset.loaded = '';
                        rememberAspectRatio(entry.path, image.naturalWidth, image.naturalHeight);
                    }}
                />
                {entry.kind === 'video' && (
                    <span className={styles['material-tile__kind']}>
                        <Icon icon="solar:videocamera-record-bold" width="12" />
                        <span>動画</span>
                    </span>
                )}
                {/* チェックは押しても一覧のフォーカスを奪わず、Space や矢印の操作を続けられるようにする */}
                <button
                    type="button"
                    tabIndex={-1}
                    className={[styles['material-tile__check'], isSelected === true ? styles['material-tile__check--checked'] : ''].join(' ')}
                    aria-label={`${entry.name} を${isSelected === true ? '選択から外す' : '選択に追加'}`}
                    aria-pressed={isSelected}
                    onPointerDown={event => event.stopPropagation()}
                    onMouseDown={event => event.preventDefault()}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggle();
                    }}
                    onDoubleClick={event => event.stopPropagation()}
                >
                    <Icon icon="material-symbols:check-rounded" width="16" />
                </button>
                <button
                    type="button"
                    tabIndex={-1}
                    className={styles['material-tile__zoom']}
                    aria-label={`${entry.name} を拡大表示`}
                    onPointerDown={event => event.stopPropagation()}
                    onMouseDown={event => event.preventDefault()}
                    onClick={(event) => {
                        event.stopPropagation();
                        onOpen();
                    }}
                    onDoubleClick={event => event.stopPropagation()}
                >
                    <Icon icon={entry.kind === 'video' ? 'solar:play-bold' : 'solar:magnifer-zoom-in-linear'} width="16" />
                </button>
            </div>
            <span className={styles['material-tile__name']}>{entry.name}</span>
        </div>
    );
}
