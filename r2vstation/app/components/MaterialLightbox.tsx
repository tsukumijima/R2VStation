import { Button, Slider, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';

import { JOB_STATUS_LABELS, JOB_TOOL_LABELS, RUNNING_STATUSES } from '~/components/MaterialCompareModal';
import { aspectRatioOf, canAnimateMaterialImage, findTileImage, flyMaterialImage, rememberAspectRatio } from '~/components/MaterialTransition';
import { mediaUrl } from '~/components/screens/viewModels';
import { VideoPlayer } from '~/components/VideoPlayer';

import styles from './MaterialLightbox.module.scss';

import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from 'react';
import type { MaterialJob } from '~/components/MaterialCompareModal';
import type { MaterialEntry } from '~/components/MaterialFolderTree';


// 情報パネルを開いているか (既定では閉じて画像を広く見せ、開いたら別の素材を開いても開いたままにする。このタブを開いている間だけ覚える)
let isInfoOpenRemembered = false;

/** 隣り合う素材の間の隙間 (送るときに、前後の素材の境目が分かるようにする) */
const SLIDE_GAP = 24;
/** 上のバーの高さ */
const BAR_HEIGHT = 52;
/** 位置を合わせるときのアニメーション */
const EASING = 'cubic-bezier(0.26, 0.68, 0.55, 0.99)';
/** 開閉のフェードの時間 (ミリ秒) */
const FADE_MS = 180;
/** 動いたとみなすまでの距離 */
const AXIS_LOCK_DISTANCE = 8;
/** 同じ場所を素早く2回タップしたら拡大・縮小する (写真アプリと同じ) */
const DOUBLE_TAP_INTERVAL = 300;
const DOUBLE_TAP_DISTANCE = 30;
/** 拡大率は、拡大していないときの表示の大きさを 1 とした倍率で持つ (拡大のボタンを押すと 2 倍にする) */
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const DEFAULT_ZOOM = 2;
const ZOOM_STEP = 0.5;
/** 縦画面で情報を下のシートに出す条件 (スマホとタブレットの縦持ち) */
const PORTRAIT_MEDIA_QUERY = '(max-width: 1023px) and (orientation: portrait)';

/** 1回のタッチの記録 (動き始めた向きで、横の送り・縦のシート・下へ引いて閉じる、のどれかに決める) */
interface TouchTrack {
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    startTime: number;
    axis: 'X' | 'Y' | null;
    /** 縦に動かしたとき、何を動かすか */
    verticalTarget: 'Sheet' | 'Dismiss' | 'Scroll' | null;
    /** 拡大している間に触り始めたときの、表示する場所のずれ (拡大していないときは null) */
    pan: { x: number; y: number } | null;
}

/** 2本の指でのピンチの記録 (前回の指の間の距離と、2本の指の中点) */
interface PinchTrack {
    distance: number;
    centerX: number;
    centerY: number;
}


/**
 * 次の描画まで待つ
 *
 * @returns 次の描画の直前に解決される Promise
 */
function nextFrame(): Promise<void> {
    return new Promise(resolve => window.requestAnimationFrame(() => resolve()));
}

/**
 * 指定した時間だけ待つ
 *
 * @param ms 待つ時間 (ミリ秒)
 * @returns 時間が経ったら解決される Promise
 */
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => window.setTimeout(resolve, ms));
}


interface MaterialLightboxProps {
    /** URL が指す表示中の素材 (null なら閉じている) */
    path: string | null;
    /** いまのフォルダの素材 (前後の送りに使う並び) */
    entries: MaterialEntry[];
    /** いまのフォルダの表示名 */
    folderLabel: string;
    isDesktop: boolean;
    /** この作品の加工の処理 (情報パネルに、表示中の素材の処理を出す) */
    jobs: MaterialJob[];
    /** 直前のセッションの参照欄に追加できるか */
    canAppend: boolean;
    /** 参照欄に追加している最中の素材 */
    appendingPath: string | null;
    /** プリビズの書き出しなら、撮影画面の URL */
    previsHrefFor: (path: string) => string | null;
    /** 前後へ送ったときに、URL の表示中の素材を置き換える */
    onNavigate: (path: string) => void;
    /** 閉じる (URL から表示中の素材を外す。積んだ履歴があれば戻る) */
    onClose: () => void;
    /** 閉じる前に、一覧でその素材を選び、タイルが見える位置までスクロールさせる */
    reveal: (path: string) => void;
    onDownload: (path: string) => void;
    onAppend: (path: string) => void;
    /** 拡大表示を閉じて、この素材を加工パネルで開く */
    onProcess: (path: string) => void;
    /** 加工の処理を見比べのモーダルで開く */
    onOpenJob: (jobId: string) => void;
}


/**
 * 一覧から選んだ素材の拡大表示
 *
 * PC は一覧の上に浮かぶダイアログとして開き、後ろのフォルダと一覧が透けて見えるようにする。スマホは画面いっぱいに開く。
 * 前・今・次の3枚を横に並べ、矢印キー・矢印のボタン・スワイプで送る。画像は 4 倍まで拡大でき、拡大中は縮小図で表示している場所を示す。
 * 開閉は URL (?preview=) に従い、一覧のタイルとの間を画像が拡大・縮小していくように見せる。
 */
export function MaterialLightbox(props: MaterialLightboxProps) {
    const { path, entries, folderLabel, isDesktop, jobs, canAppend, appendingPath, previsHrefFor, onNavigate, onClose, reveal, onDownload, onAppend, onProcess, onOpenJob } = props;
    // 表示中の素材 (送ったときは URL の更新を待たずに切り替え、閉じるアニメーションの間は閉じる前の素材のまま残す)
    const shownPath = useSignal<string | null>(null);
    const isVisible = useSignal(false);
    const isInfoOpen = useSignal(isInfoOpenRemembered);
    const isPortrait = useSignal(false);
    const viewportWidth = useSignal(1280);
    const viewportHeight = useSignal(800);
    const isControlVisible = useSignal(true);
    // 読み込めた原寸の画像 (読み込むまではサムネイルを下に敷いておく) と、画像や動画の縦横の大きさ
    const loadedPaths = useSignal<ReadonlySet<string>>(new Set());
    const dimensions = useSignal<ReadonlyMap<string, { width: number; height: number }>>(new Map());

    // 横のずれ (指で引いている量か、送るアニメーションの行き先) と、下へ引いて閉じるときの縦のずれ
    const dragX = useSignal(0);
    const dismissY = useSignal(0);
    // 指に追従している間と、送った直後に位置を戻す瞬間は、アニメーションを止める
    const isFollowingFinger = useSignal(false);
    const isSnapping = useSignal(false);
    const isSliding = useSignal(false);
    // シートの閉じ具合 (0 で開いている、1 で閉じている)。指で引いている間だけ値を持つ
    const sheetDragProgress = useSignal<number | null>(null);

    const zoom = useSignal(MIN_ZOOM);
    const panX = useSignal(0);
    const panY = useSignal(0);
    const isZoomFollowing = useSignal(false);
    const zoomBox = useSignal({ imageWidth: 0, imageHeight: 0, stageWidth: 0, stageHeight: 0 });

    const rootRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const infoScrollRef = useRef<HTMLDivElement | null>(null);
    const isClosingRef = useRef(false);
    const pendingOpenRef = useRef(false);
    const lastEntryRef = useRef<MaterialEntry | null>(null);
    const moveQueueRef = useRef<Promise<void>>(Promise.resolve());
    const finishSlideRef = useRef<(() => Promise<void>) | null>(null);
    const controlTimerRef = useRef<number | null>(null);
    const touchRef = useRef<TouchTrack | null>(null);
    const pinchRef = useRef<PinchTrack | null>(null);
    const stageTouchCountRef = useRef(0);
    const lastTouchTimeRef = useRef(0);
    const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
    const panStartRef = useRef<{ pointerId: number; x: number; y: number; panX: number; panY: number } | null>(null);
    const isZoomMapDraggingRef = useRef(false);

    const shown = shownPath.value;
    const index = shown !== null ? entries.findIndex(entry => entry.path === shown) : -1;
    const currentEntry = index >= 0 ? entries[index] : (shown !== null && lastEntryRef.current?.path === shown ? lastEntryRef.current : null);
    if (currentEntry !== null) {
        lastEntryRef.current = currentEntry;
    }
    const prevEntry = index > 0 ? entries[index - 1] : null;
    const nextEntry = index >= 0 && index < entries.length - 1 ? entries[index + 1] : null;
    const isImage = currentEntry?.kind === 'image';
    const isZoomed = zoom.value > MIN_ZOOM;

    // ---------- 開閉 ----------

    // 非同期の処理 (送り・閉じる・キー操作) からは、いつも最新の props と並びを参照する
    const latestRef = useRef({ props, entries });
    useEffect(() => {
        latestRef.current = { props, entries };
    });
    // 開閉の effect からも、描画ごとに作り直す開閉の関数を参照できるようにする
    const lifecycleRef = useRef<{ runClose: () => Promise<void>; resetZoom: (isInstant?: boolean) => void; showControl: () => void } | null>(null);
    useEffect(() => {
        lifecycleRef.current = { runClose, resetZoom, showControl };
    });

    /**
     * 前後の素材のパスを、最新の並びから求める
     *
     * @param from 起点の素材
     * @param delta 1 なら次、-1 なら前
     * @returns 隣の素材のパス (もうなければ null)
     */
    const neighborOf = (from: string, delta: 1 | -1): string | null => {
        const list = latestRef.current.entries;
        const position = list.findIndex(entry => entry.path === from);
        return position === -1 ? null : list[position + delta]?.path ?? null;
    };

    /**
     * 拡大していないときの画像の表示の大きさと、画像を表示する領域の大きさを取り直す
     */
    const measureZoomBox = () => {
        const image = stageRef.current?.querySelector<HTMLImageElement>('img[data-lightbox-current]');
        if (image === undefined || image === null || stageRef.current === null) {
            return;
        }
        // offsetWidth と offsetHeight は transform の拡大を含まない、元の表示の大きさを返す
        zoomBox.value = {
            imageWidth: image.offsetWidth,
            imageHeight: image.offsetHeight,
            stageWidth: stageRef.current.clientWidth,
            stageHeight: stageRef.current.clientHeight,
        };
    };

    /**
     * 拡大した画像の端が、表示する領域の内側に入り込まないところまでだけずらす
     *
     * @param x 横のずれ (px)
     * @param y 縦のずれ (px)
     */
    const setPan = (x: number, y: number) => {
        const box = zoomBox.peek();
        const maxX = Math.max(0, (box.imageWidth * zoom.peek() - box.stageWidth) / 2);
        const maxY = Math.max(0, (box.imageHeight * zoom.peek() - box.stageHeight) / 2);
        panX.value = Math.min(Math.max(x, -maxX), maxX);
        panY.value = Math.min(Math.max(y, -maxY), maxY);
    };

    /**
     * 操作のボタン (前後の矢印と縮小図) を出し、しばらく動かさなければ隠す
     */
    const showControl = () => {
        isControlVisible.value = true;
        if (controlTimerRef.current !== null) {
            window.clearTimeout(controlTimerRef.current);
        }
        controlTimerRef.current = window.setTimeout(() => {
            isControlVisible.value = false;
        }, 3000);
    };

    /**
     * 拡大率を変える (拡大の中心にする位置が動かないようにする)
     *
     * @param value 新しい拡大率
     * @param focus 拡大の中心にする画面上の位置 (指定がなければ表示する領域の中心)
     */
    const setZoom = (value: number, focus: { clientX: number; clientY: number } | null = null) => {
        measureZoomBox();
        const next = Math.min(Math.max(value, MIN_ZOOM), MAX_ZOOM);
        const ratio = next / zoom.peek();
        let focusX = 0;
        let focusY = 0;
        if (focus !== null && stageRef.current !== null) {
            const rect = stageRef.current.getBoundingClientRect();
            focusX = focus.clientX - (rect.left + rect.width / 2);
            focusY = focus.clientY - (rect.top + rect.height / 2);
        }
        zoom.value = next;
        setPan(focusX - (focusX - panX.peek()) * ratio, focusY - (focusY - panY.peek()) * ratio);
        showControl();
    };

    /**
     * 元の大きさに戻す
     *
     * @param isInstant アニメーションせずに戻すなら true (隣へ送ったとき・閉じる前)
     */
    const resetZoom = (isInstant = false) => {
        isZoomFollowing.value = isInstant;
        zoom.value = MIN_ZOOM;
        panX.value = 0;
        panY.value = 0;
        // アニメーションなしで戻したときは、戻した位置が描画されてから、次に拡大するときのアニメーションを戻す
        if (isInstant === true) {
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
                isZoomFollowing.value = false;
            }));
        }
    };

    /**
     * 拡大していれば元の大きさに戻し、していなければ 2 倍にする
     */
    const toggleZoom = () => {
        if (zoom.peek() > MIN_ZOOM) {
            resetZoom();
        } else {
            setZoom(DEFAULT_ZOOM);
        }
    };

    /**
     * 情報パネルを開閉し、次に開くときのために覚えておく
     *
     * @param value 開くなら true
     */
    const setInfoOpen = (value: boolean) => {
        isInfoOpen.value = value;
        isInfoOpenRemembered = value;
    };

    /**
     * 閉じるアニメーション (開くときの逆に、画像が一覧のタイルの位置まで縮んでいくように見せる) を行ってから外す
     */
    const runClose = async () => {
        const current = shownPath.peek();
        if (current === null || isClosingRef.current === true) {
            return;
        }
        isClosingRef.current = true;
        let flight: ReturnType<typeof flyMaterialImage> | null = null;
        let tileImage: HTMLImageElement | null = null;
        if (canAnimateMaterialImage() === true) {
            // 拡大したまま閉じると、拡大した画像からタイルへ縮んでいくように見えるので、先に元の大きさへ戻す
            if (zoom.peek() > MIN_ZOOM) {
                resetZoom(true);
                await nextFrame();
            }
            latestRef.current.props.reveal(current);
            await nextFrame();
            // 戻る先のタイルが画面に見えているときだけ、画像をタイルの位置まで縮めていく (見えていなければフェードだけで閉じる)
            const image = rootRef.current?.querySelector<HTMLImageElement>('img[data-lightbox-current]') ?? null;
            tileImage = findTileImage(current);
            const tileRect = tileImage?.getBoundingClientRect();
            if (image !== null && tileImage !== null && tileRect !== undefined && tileRect.bottom > 0 && tileRect.top < window.innerHeight && image.offsetWidth > 0) {
                flight = flyMaterialImage(image.currentSrc || image.src, image.getBoundingClientRect(), tileRect);
                image.style.visibility = 'hidden';
                tileImage.style.visibility = 'hidden';
            }
        } else {
            latestRef.current.props.reveal(current);
        }
        isVisible.value = false;
        await (flight !== null ? Promise.all([flight.finished, sleep(FADE_MS)]) : sleep(FADE_MS));
        tileImage?.style.removeProperty('visibility');
        flight?.element.remove();
        // 閉じている間に別の素材を開いていなければ、表示を外して状態を初期化する
        isClosingRef.current = false;
        if (latestRef.current.props.path !== null) {
            shownPath.value = latestRef.current.props.path;
            pendingOpenRef.current = true;
            return;
        }
        shownPath.value = null;
        dragX.value = 0;
        dismissY.value = 0;
        sheetDragProgress.value = null;
        resetZoom(true);
    };

    // URL の表示中の素材に合わせて開閉する (閉じるボタン・Esc・ブラウザの戻る、のどれで閉じても同じ動きにする)
    useEffect(() => {
        if (path !== null) {
            if (isClosingRef.current === true) {
                return;
            }
            if (shownPath.peek() === null) {
                pendingOpenRef.current = true;
                shownPath.value = path;
            } else if (shownPath.peek() !== path) {
                // ブラウザの進む・戻るで別の素材を指したときは、そのまま差し替える
                lifecycleRef.current?.resetZoom(true);
                shownPath.value = path;
            }
        } else if (shownPath.peek() !== null) {
            void lifecycleRef.current?.runClose();
        }
    }, [path, shownPath]);

    // 開いた直後に、一覧のタイルの画像が拡大表示の画像の位置まで拡大していくように見せ、暗幕と枠をフェードインする
    useLayoutEffect(() => {
        if (pendingOpenRef.current === false || shown === null) {
            return;
        }
        pendingOpenRef.current = false;
        rootRef.current?.focus({ preventScroll: true });
        lifecycleRef.current?.showControl();
        window.requestAnimationFrame(() => {
            isVisible.value = true;
        });
        if (canAnimateMaterialImage() === false || aspectRatioOf(shown) === null) {
            return;
        }
        const tileImage = findTileImage(shown);
        const target = rootRef.current?.querySelector<HTMLImageElement>('img[data-lightbox-current]') ?? null;
        if (tileImage === null || target === null) {
            return;
        }
        const to = target.getBoundingClientRect();
        if (to.width === 0 || to.height === 0) {
            return;
        }
        const flight = flyMaterialImage(tileImage.currentSrc || tileImage.src, tileImage.getBoundingClientRect(), to);
        target.style.visibility = 'hidden';
        tileImage.style.visibility = 'hidden';
        void flight.finished.then(async () => {
            // 原寸の画像のデコードが終わってから入れ替え、入れ替えの瞬間に画像が消えて見えないようにする (数百ミリ秒で諦めて入れ替える)
            await Promise.race([target.decode().catch(() => undefined), sleep(300)]);
            target.style.removeProperty('visibility');
            tileImage.style.removeProperty('visibility');
            flight.element.remove();
        });
    }, [shown, isVisible]);

    // 表示中の素材が一覧からなくなったら (エクスプローラーで動かされたなど)、閉じる
    const isShownMissing = shown !== null && index === -1 && isClosingRef.current === false;
    useEffect(() => {
        if (isShownMissing === true) {
            latestRef.current.props.onClose();
        }
    }, [isShownMissing]);

    // 表示する素材が替わったら、情報パネルを先頭までスクロールし、キー操作を受け取れるようにフォーカスを戻す
    useEffect(() => {
        if (shown === null) {
            return;
        }
        infoScrollRef.current?.scrollTo({ top: 0 });
    }, [shown]);

    // 縦画面かどうかと、画面の大きさを追う (縦画面では情報を下のシートに出す)
    useEffect(() => {
        const query = window.matchMedia(PORTRAIT_MEDIA_QUERY);
        const update = () => {
            isPortrait.value = query.matches;
            viewportWidth.value = window.innerWidth;
            viewportHeight.value = window.innerHeight;
        };
        update();
        query.addEventListener('change', update);
        window.addEventListener('resize', update);
        return () => {
            query.removeEventListener('change', update);
            window.removeEventListener('resize', update);
            if (controlTimerRef.current !== null) {
                window.clearTimeout(controlTimerRef.current);
            }
        };
    }, [isPortrait, viewportWidth, viewportHeight]);

    // ---------- 送り ----------

    /**
     * 隣の素材を今の位置まで滑らせてから、表示中の素材を差し替える
     *
     * 送るアニメーションの途中でもう一度押されたら、途中の送りをすぐに完了させてから続けて次へ送る。
     *
     * @param delta 1 なら次、-1 なら前
     */
    const startSlide = async (delta: 1 | -1) => {
        if (shownPath.peek() === null || isClosingRef.current === true) {
            return;
        }
        if (finishSlideRef.current !== null) {
            await finishSlideRef.current();
        }
        const current = shownPath.peek();
        if (current === null) {
            return;
        }
        const neighbor = neighborOf(current, delta);
        if (neighbor === null) {
            // もう隣がないときは、元の位置へ戻す
            isFollowingFinger.value = false;
            dragX.value = 0;
            return;
        }
        isSliding.value = true;
        isFollowingFinger.value = false;
        const width = stageRef.current?.clientWidth ?? window.innerWidth;
        dragX.value = -delta * (width + SLIDE_GAP);

        // アニメーションが終わったとき (途中でもう一度押されたときはその時点) に、表示中の素材を隣へ差し替える
        let isFinished = false;
        const finish = async () => {
            if (isFinished === true) {
                return;
            }
            isFinished = true;
            finishSlideRef.current = null;
            // 滑らせている間に閉じたり別の素材を開いたりしたら、差し替えずに位置だけを戻して終える
            if (shownPath.peek() !== current || isClosingRef.current === true) {
                isSliding.value = false;
                dragX.value = 0;
                return;
            }
            // 差し替えと同時に位置を戻す (隣の素材の要素がそのまま中央の枠へ移るので、見た目は動かない)
            isSnapping.value = true;
            resetZoom(true);
            shownPath.value = neighbor;
            dragX.value = 0;
            latestRef.current.props.onNavigate(neighbor);
            await nextFrame();
            await nextFrame();
            isSnapping.value = false;
            isSliding.value = false;
        };
        finishSlideRef.current = finish;
        window.setTimeout(() => void finish(), 300);
    };

    /**
     * 前後へ送る (矢印キー・矢印のボタン・スワイプで共通。連打されたときも押した回数だけ順に送る)
     *
     * @param delta 1 なら次、-1 なら前
     * @returns 送り終わったら解決される Promise
     */
    const move = (delta: 1 | -1) => {
        moveQueueRef.current = moveQueueRef.current.then(() => startSlide(delta));
        return moveQueueRef.current;
    };

    /**
     * 送っている途中に押された操作は、送りを完了させてから、画面に見えている素材を対象にする
     *
     * @returns 操作の対象にする素材のパス
     */
    const targetPathForAction = async (): Promise<string | null> => {
        if (finishSlideRef.current !== null) {
            await finishSlideRef.current();
        }
        return shownPath.peek();
    };

    // ---------- キーボード ----------

    const keyActionsRef = useRef({ move, toggleZoom, setZoom, resetZoom, setInfoOpen, targetPathForAction });
    useEffect(() => {
        keyActionsRef.current = { move, toggleZoom, setZoom, resetZoom, setInfoOpen, targetPathForAction };
    });
    useEffect(() => {
        // 左右で前後、Esc と Space で閉じる、I で情報、D でダウンロード、+ と - と 0 で拡大率
        const handleKeyDown = (event: KeyboardEvent) => {
            if (shownPath.peek() === null || isClosingRef.current === true) {
                return;
            }
            const target = event.target;
            if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]:not([data-material-lightbox])') !== null) {
                return;
            }
            // ショートカットの一覧や見比べのように、上に重なったモーダルを開いている間は、そのモーダルに任せる
            if (document.querySelector('[role="dialog"]:not([data-material-lightbox]), [role="menu"]') !== null) {
                return;
            }
            // Ctrl・Command・Alt と一緒に押したキーは、ブラウザのショートカットとしてブラウザに任せる
            if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) {
                return;
            }
            // 動画のシークバーを操作した後の左右と Space は、再生位置と再生の操作としてシークバーに任せる
            if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === ' ') && target instanceof Element && target.closest('[role="slider"]') !== null) {
                return;
            }
            const actions = keyActionsRef.current;
            const isImageShown = latestRef.current.entries.find(entry => entry.path === shownPath.peek())?.kind === 'image';
            switch (event.key) {
                case 'ArrowLeft': void actions.move(-1); break;
                case 'ArrowRight': void actions.move(1); break;
                // macOS のクイックルックと同じく、一覧で Space を押して開いたら、もう一度 Space を押すと閉じる
                case 'Escape':
                case ' ': latestRef.current.props.onClose(); break;
                case 'i':
                case 'I': actions.setInfoOpen(isInfoOpen.peek() === false); break;
                case 'd':
                case 'D': {
                    void actions.targetPathForAction().then((current) => {
                        if (current !== null) {
                            latestRef.current.props.onDownload(current);
                        }
                    });
                    break;
                }
                case '+':
                case '=': {
                    if (isImageShown === false) {
                        return;
                    }
                    actions.setZoom(zoom.peek() + ZOOM_STEP);
                    break;
                }
                case '-': {
                    if (isImageShown === false) {
                        return;
                    }
                    actions.setZoom(zoom.peek() - ZOOM_STEP);
                    break;
                }
                case '0': {
                    if (isImageShown === false) {
                        return;
                    }
                    actions.resetZoom();
                    break;
                }
                default: return;
            }
            event.preventDefault();
            // 拡大表示が扱ったキーは、一覧のキーの処理 (useMaterialKeyboard) へ伝えず、開き直しや選択の解除を起こさない
            event.stopImmediatePropagation();
        };
        // 一覧のキーの処理も window で受け取るので、それより先に受け取れるよう、キャプチャフェーズで受け取る
        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [shownPath, isInfoOpen, zoom]);

    // ---------- 拡大のジェスチャー (トラックパッドのピンチ・Ctrl+ホイール・Safari のジェスチャー) ----------

    const isShown = shown !== null;
    const gestureActionsRef = useRef({ setZoom });
    useEffect(() => {
        gestureActionsRef.current = { setZoom };
    });
    useEffect(() => {
        const stage = stageRef.current;
        if (isShown === false || stage === null) {
            return;
        }
        // Chrome・Edge・Firefox はピンチを Ctrl キー付きのホイールとして、Safari は独自のジェスチャーのイベントとして送ってくる
        // どちらも既定ではページ全体を拡大してしまうので、拡大表示の中では止めて画像の拡大に使う (止めるには passive でない登録が要る)
        let gestureTimer: number | null = null;
        let gestureStartZoom = MIN_ZOOM;
        let isGesturing = false;
        const followZoomGesture = () => {
            isZoomFollowing.value = true;
            if (gestureTimer !== null) {
                window.clearTimeout(gestureTimer);
            }
            gestureTimer = window.setTimeout(() => {
                isZoomFollowing.value = false;
            }, 150);
        };
        const isImageShown = () => latestRef.current.entries.find(entry => entry.path === shownPath.peek())?.kind === 'image';
        const handleWheel = (event: WheelEvent) => {
            if (event.ctrlKey === false) {
                return;
            }
            event.preventDefault();
            // Safari のジェスチャーのイベントで拡大している間に、同じピンチが Ctrl キー付きのホイールとしても届いたときは無視する
            if (isGesturing === true || isImageShown() === false) {
                return;
            }
            followZoomGesture();
            // ピンチは小さな量が続けて届き、マウスのホイールは1回で大きな量が届くので、1回あたりの変化に上限を設ける
            const delta = Math.min(Math.max(event.deltaY, -50), 50);
            gestureActionsRef.current.setZoom(zoom.peek() * Math.exp(-delta * 0.01), event);
        };
        // iPhone や iPad の画面を指でピンチしたときは Touch イベントで扱い、ジェスチャーのイベントは Mac のトラックパッドのピンチに使う
        const handleGestureStart = (event: Event) => {
            event.preventDefault();
            if (stageTouchCountRef.current > 0 || isImageShown() === false) {
                return;
            }
            isGesturing = true;
            gestureStartZoom = zoom.peek();
        };
        const handleGestureChange = (event: Event) => {
            event.preventDefault();
            if (isGesturing === false) {
                return;
            }
            followZoomGesture();
            const gesture = event as Event & { scale: number; clientX: number; clientY: number };
            gestureActionsRef.current.setZoom(gestureStartZoom * gesture.scale, gesture);
        };
        const handleGestureEnd = (event: Event) => {
            event.preventDefault();
            isGesturing = false;
        };
        stage.addEventListener('wheel', handleWheel, { passive: false });
        stage.addEventListener('gesturestart', handleGestureStart);
        stage.addEventListener('gesturechange', handleGestureChange);
        stage.addEventListener('gestureend', handleGestureEnd);
        return () => {
            stage.removeEventListener('wheel', handleWheel);
            stage.removeEventListener('gesturestart', handleGestureStart);
            stage.removeEventListener('gesturechange', handleGestureChange);
            stage.removeEventListener('gestureend', handleGestureEnd);
            if (gestureTimer !== null) {
                window.clearTimeout(gestureTimer);
            }
        };
    }, [isShown, isZoomFollowing, shownPath, zoom]);

    if (shown === null || currentEntry === null) {
        return null;
    }

    // ---------- 縦画面の情報のシート ----------

    const portrait = isPortrait.value;
    const sheetProgress = sheetDragProgress.value ?? (isInfoOpen.value === true ? 0 : 1);
    // シートを開いたときの画像の枠の高さ (16:9 の画像が幅いっぱいに収まる高さ) と、シートが動ける距離
    const openStageHeight = Math.round(viewportWidth.value * 9 / 16) + 24;
    const sheetRange = Math.max(viewportHeight.value - BAR_HEIGHT - openStageHeight, 1);
    const stageStyle: CSSProperties = portrait === true ? {
        // シートを開くと画像の枠はバーの下の 16:9 の範囲へ、閉じると画面全体へ広がる
        top: BAR_HEIGHT * (1 - sheetProgress),
        height: (BAR_HEIGHT + openStageHeight) * (1 - sheetProgress) + viewportHeight.value * sheetProgress - BAR_HEIGHT * (1 - sheetProgress),
        transition: sheetDragProgress.value !== null ? 'none' : `top 0.3s ${EASING}, height 0.3s ${EASING}`,
    } : {};
    const infoStyle: CSSProperties = portrait === true ? {
        top: BAR_HEIGHT + openStageHeight,
        transform: `translateY(${sheetProgress * 100}%)`,
        transition: sheetDragProgress.value !== null ? 'none' : `transform 0.3s ${EASING}`,
    } : {};

    /**
     * 指を離したときに、動いた量と速さからシートを開くか閉じるかを決める
     *
     * @param velocityY 指を離したときの縦の速さ (px/ms。下向きが正)
     */
    const settleSheet = (velocityY: number) => {
        const progress = sheetDragProgress.peek();
        sheetDragProgress.value = null;
        if (progress === null) {
            return;
        }
        setInfoOpen(Math.abs(velocityY) > 0.4 ? velocityY < 0 : progress < 0.5);
    };

    // ---------- タッチの操作 ----------

    const backdropOpacity = Math.max(0, 1 - Math.abs(dismissY.value) / 500);
    const trackStyle: CSSProperties = {
        transform: `translate3d(${dragX.value}px, ${dismissY.value}px, 0)`,
        transition: isFollowingFinger.value === true || isSnapping.value === true ? 'none' : `transform 0.3s ${EASING}`,
    };

    /**
     * タッチの記録を始める
     *
     * @param event タッチのイベント
     * @returns タッチの記録
     */
    const beginTouch = (event: ReactTouchEvent): TouchTrack => {
        const point = event.touches[0];
        lastTouchTimeRef.current = Date.now();
        return {
            startX: point.clientX, startY: point.clientY, lastY: point.clientY,
            lastTime: event.timeStamp, velocityY: 0, startTime: event.timeStamp,
            axis: null, verticalTarget: null,
            pan: zoom.peek() > MIN_ZOOM ? { x: panX.peek(), y: panY.peek() } : null,
        };
    };

    /**
     * 2本の指の間の距離と中点を測る
     *
     * @param event タッチのイベント
     * @returns ピンチの記録
     */
    const measurePinch = (event: ReactTouchEvent): PinchTrack => {
        const [first, second] = [event.touches[0], event.touches[1]];
        return {
            distance: Math.max(Math.hypot(second.clientX - first.clientX, second.clientY - first.clientY), 1),
            centerX: (first.clientX + second.clientX) / 2,
            centerY: (first.clientY + second.clientY) / 2,
        };
    };

    /**
     * 2本目の指が置かれたときに、1本指で始めた操作をやめて、画像とシートを元の位置へ戻す
     */
    const cancelOneFingerDrag = () => {
        touchRef.current = null;
        isFollowingFinger.value = false;
        isZoomFollowing.value = false;
        dragX.value = 0;
        dismissY.value = 0;
        sheetDragProgress.value = null;
    };

    /**
     * 縦の速さを記録する
     *
     * @param track タッチの記録
     * @param event タッチのイベント
     */
    const trackVelocity = (track: TouchTrack, event: ReactTouchEvent) => {
        const y = event.touches[0].clientY;
        const elapsed = Math.max(event.timeStamp - track.lastTime, 1);
        track.velocityY = (y - track.lastY) / elapsed;
        track.lastY = y;
        track.lastTime = event.timeStamp;
    };

    /**
     * 横に引いている間は、素材の並び全体を指に合わせてずらす (もう隣がない向きへは重く引っ張られるようにする)
     *
     * @param dx 指の横の移動量
     */
    const followHorizontal = (dx: number) => {
        const hasNeighbor = dx < 0 ? nextEntry !== null : prevEntry !== null;
        dragX.value = hasNeighbor === true ? dx : dx * 0.25;
    };

    /**
     * 横に引いて離したときに、前後へ送るか元に戻すかを決める (幅の2割以上引いたか、素早く払ったら送る)
     *
     * @param event タッチのイベント
     * @param track タッチの記録
     */
    const finishHorizontal = (event: ReactTouchEvent, track: TouchTrack) => {
        const dx = event.changedTouches[0].clientX - track.startX;
        const elapsed = Math.max(event.timeStamp - track.startTime, 1);
        const width = stageRef.current?.clientWidth ?? window.innerWidth;
        if (Math.abs(dx) > width * 0.2 || (Math.abs(dx) > 30 && Math.abs(dx) / elapsed > 0.5)) {
            void move(dx < 0 ? 1 : -1);
        } else {
            dragX.value = 0;
        }
    };

    const handleStageTouchStart = (event: ReactTouchEvent) => {
        stageTouchCountRef.current = event.touches.length;
        // 動画の操作バーのシークやボタンは、送りや閉じる操作にしない
        if (event.target instanceof Element && event.target.closest('[role="slider"], button, input') !== null) {
            touchRef.current = null;
            return;
        }
        // 2本目の指が置かれたら、1本指の操作をやめて元の位置へ戻し、ピンチでの拡大・縮小を始める (画像のときだけ)
        if (event.touches.length >= 2) {
            cancelOneFingerDrag();
            lastTapRef.current = null;
            if (event.touches.length === 2 && isSliding.peek() === false && isImage === true) {
                pinchRef.current = measurePinch(event);
                isZoomFollowing.value = true;
                lastTouchTimeRef.current = Date.now();
            } else {
                pinchRef.current = null;
                isZoomFollowing.value = false;
            }
            return;
        }
        if (event.touches.length !== 1 || isSliding.peek() === true) {
            touchRef.current = null;
            return;
        }
        touchRef.current = beginTouch(event);
        // 拡大している間は、指に合わせて表示する場所をずらすので、アニメーションを止める
        if (touchRef.current.pan !== null) {
            isZoomFollowing.value = true;
        }
        showControl();
    };

    const handleStageTouchMove = (event: ReactTouchEvent) => {
        // ピンチしている間は、2本の指の間隔の変化に合わせて中点を中心に拡大・縮小し、中点の動きに合わせて表示する場所をずらす
        const pinch = pinchRef.current;
        if (pinch !== null) {
            if (event.touches.length !== 2) {
                return;
            }
            const next = measurePinch(event);
            setZoom(zoom.peek() * next.distance / pinch.distance, { clientX: next.centerX, clientY: next.centerY });
            setPan(panX.peek() + next.centerX - pinch.centerX, panY.peek() + next.centerY - pinch.centerY);
            pinchRef.current = next;
            return;
        }
        const touch = touchRef.current;
        if (touch === null || event.touches.length !== 1) {
            return;
        }
        const dx = event.touches[0].clientX - touch.startX;
        const dy = event.touches[0].clientY - touch.startY;
        trackVelocity(touch, event);
        if (touch.axis === null) {
            if (Math.hypot(dx, dy) < AXIS_LOCK_DISTANCE) {
                return;
            }
            touch.axis = Math.abs(dx) > Math.abs(dy) ? 'X' : 'Y';
            if (touch.axis === 'Y' && touch.pan === null) {
                // 縦画面では上下でシートを開閉し、シートを閉じているときに下へ引いたら拡大表示を閉じる (写真アプリと同じ)
                const isOpeningOrClosingSheet = portrait === true && (isInfoOpen.peek() === true || dy < 0);
                touch.verticalTarget = isOpeningOrClosingSheet === true ? 'Sheet' : 'Dismiss';
            }
        }
        // 拡大している間は、送りやシートの操作ではなく、拡大した画像の表示する場所を指に合わせてずらす
        if (touch.pan !== null) {
            setPan(touch.pan.x + dx, touch.pan.y + dy);
            showControl();
            return;
        }
        isFollowingFinger.value = true;
        if (touch.axis === 'X') {
            followHorizontal(dx);
        } else if (touch.verticalTarget === 'Sheet') {
            const base = isInfoOpen.peek() === true ? 0 : 1;
            sheetDragProgress.value = Math.min(Math.max(base + dy / sheetRange, 0), 1);
        } else if (touch.verticalTarget === 'Dismiss') {
            dismissY.value = Math.max(dy, 0);
        }
    };

    const handleStageTouchEnd = (event: ReactTouchEvent) => {
        stageTouchCountRef.current = event.touches.length;
        // ピンチの途中で指を離したときはピンチを終え、拡大したまま1本の指が残っていれば、残った指で表示する場所をずらせるようにする
        if (pinchRef.current !== null) {
            if (event.touches.length >= 2) {
                return;
            }
            pinchRef.current = null;
            lastTouchTimeRef.current = Date.now();
            isZoomFollowing.value = false;
            if (event.touches.length === 1 && zoom.peek() > MIN_ZOOM) {
                touchRef.current = beginTouch(event);
                isZoomFollowing.value = true;
            }
            return;
        }
        const track = touchRef.current;
        if (track === null) {
            return;
        }
        touchRef.current = null;
        lastTouchTimeRef.current = Date.now();
        isFollowingFinger.value = false;
        if (track.pan !== null) {
            isZoomFollowing.value = false;
        } else if (track.axis === 'X') {
            finishHorizontal(event, track);
        } else if (track.verticalTarget === 'Sheet') {
            settleSheet(track.velocityY);
        } else if (track.verticalTarget === 'Dismiss') {
            // 十分に下へ引いたか、素早く払ったら閉じる
            if (dismissY.peek() > 120 || track.velocityY > 0.5) {
                onClose();
            } else {
                dismissY.value = 0;
            }
        }

        // 動かさずに離したタッチ (タップ) が直前のタップと同じ場所で素早く続いたら、ダブルタップとして拡大・縮小する (画像のときだけ)
        const isTap = track.axis === null && event.timeStamp - track.startTime < DOUBLE_TAP_INTERVAL;
        if (isTap === false || isImage === false) {
            lastTapRef.current = null;
            return;
        }
        const point = event.changedTouches[0];
        const lastTap = lastTapRef.current;
        const isDoubleTap = lastTap !== null
            && event.timeStamp - lastTap.time < DOUBLE_TAP_INTERVAL
            && Math.hypot(point.clientX - lastTap.x, point.clientY - lastTap.y) < DOUBLE_TAP_DISTANCE;
        if (isDoubleTap === false) {
            lastTapRef.current = { time: event.timeStamp, x: point.clientX, y: point.clientY };
            return;
        }
        lastTapRef.current = null;
        if (zoom.peek() > MIN_ZOOM) {
            resetZoom();
        } else {
            setZoom(DEFAULT_ZOOM, point);
        }
    };

    // シートの上でも横に引けば前後へ送り、中身が一番上までスクロールされているときに下へ引くとシートを閉じる (写真アプリと同じ)
    const handleSheetTouchStart = (event: ReactTouchEvent) => {
        if (event.touches.length >= 2) {
            cancelOneFingerDrag();
            return;
        }
        if (portrait === false || event.touches.length !== 1 || isSliding.peek() === true) {
            touchRef.current = null;
            return;
        }
        touchRef.current = beginTouch(event);
        touchRef.current.pan = null;
    };

    const handleSheetTouchMove = (event: ReactTouchEvent) => {
        const touch = touchRef.current;
        if (touch === null || portrait === false) {
            return;
        }
        const dx = event.touches[0].clientX - touch.startX;
        const dy = event.touches[0].clientY - touch.startY;
        trackVelocity(touch, event);
        if (touch.axis === null) {
            if (Math.hypot(dx, dy) < AXIS_LOCK_DISTANCE) {
                return;
            }
            touch.axis = Math.abs(dx) > Math.abs(dy) ? 'X' : 'Y';
            const isAtTop = (infoScrollRef.current?.scrollTop ?? 0) <= 0;
            if (touch.axis === 'Y') {
                touch.verticalTarget = dy > 0 && isAtTop === true ? 'Sheet' : 'Scroll';
            }
        }
        if (touch.axis === 'X') {
            isFollowingFinger.value = true;
            followHorizontal(dx);
            return;
        }
        if (touch.verticalTarget === 'Sheet') {
            sheetDragProgress.value = Math.min(Math.max(dy / sheetRange, 0), 1);
        }
    };

    const handleSheetTouchEnd = (event: ReactTouchEvent) => {
        const track = touchRef.current;
        if (track === null) {
            return;
        }
        touchRef.current = null;
        lastTouchTimeRef.current = Date.now();
        isFollowingFinger.value = false;
        if (track.axis === 'X') {
            finishHorizontal(event, track);
        } else if (track.verticalTarget === 'Sheet') {
            settleSheet(track.velocityY);
        }
    };

    /**
     * 画像の外の部分をマウスでクリックしたら閉じる (指で触ったときは、送りやシートの操作と紛れるので閉じない)
     *
     * @param event クリックのイベント
     */
    const handleStageClick = (event: ReactMouseEvent) => {
        if (event.target !== event.currentTarget || Date.now() - lastTouchTimeRef.current < 800) {
            return;
        }
        onClose();
    };

    // ---------- 拡大 ----------

    const zoomStyle: CSSProperties = {
        transform: `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${zoom.value})`,
        transition: isZoomFollowing.value === true ? 'none' : `transform 0.2s ${EASING}`,
        cursor: isZoomed === true ? (isZoomFollowing.value === true ? 'grabbing' : 'grab') : 'zoom-in',
    };
    // 縮小図の中で、いま表示している範囲を示す枠の位置と大きさ (縮小図の大きさに対する割合)
    const box = zoomBox.value;
    const scaledWidth = box.imageWidth * zoom.value;
    const scaledHeight = box.imageHeight * zoom.value;
    const viewWidth = scaledWidth > 0 ? Math.min(1, box.stageWidth / scaledWidth) : 1;
    const viewHeight = scaledHeight > 0 ? Math.min(1, box.stageHeight / scaledHeight) : 1;
    const zoomViewStyle: CSSProperties = scaledWidth > 0 && scaledHeight > 0 ? {
        left: `${(0.5 - panX.value / scaledWidth - viewWidth / 2) * 100}%`,
        top: `${(0.5 - panY.value / scaledHeight - viewHeight / 2) * 100}%`,
        width: `${viewWidth * 100}%`,
        height: `${viewHeight * 100}%`,
    } : {};

    // 拡大している間は、画像をマウスでドラッグして表示する場所をずらす (指での操作は Touch イベントで扱う)
    const handleImagePointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
        if (zoom.peek() <= MIN_ZOOM || event.pointerType === 'touch') {
            return;
        }
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        measureZoomBox();
        panStartRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, panX: panX.peek(), panY: panY.peek() };
        isZoomFollowing.value = true;
    };
    const handleImagePointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
        const start = panStartRef.current;
        if (start === null || start.pointerId !== event.pointerId) {
            return;
        }
        setPan(start.panX + event.clientX - start.x, start.panY + event.clientY - start.y);
        showControl();
    };
    const handleImagePointerUp = (event: ReactPointerEvent<HTMLImageElement>) => {
        const start = panStartRef.current;
        if (start === null || start.pointerId !== event.pointerId) {
            return;
        }
        panStartRef.current = null;
        isZoomFollowing.value = false;
    };

    // 縮小図を押したりドラッグしたりした位置が、表示する領域の中心に来るようにずらす
    const moveToZoomMapPoint = (event: ReactPointerEvent<HTMLDivElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        setPan((0.5 - x) * zoomBox.peek().imageWidth * zoom.peek(), (0.5 - y) * zoomBox.peek().imageHeight * zoom.peek());
    };

    // ---------- 表示 ----------

    const slides: { key: string; offset: number; entry: MaterialEntry | null }[] = [
        { key: prevEntry !== null ? prevEntry.path : 'empty-prev', offset: -1, entry: prevEntry },
        { key: currentEntry.path, offset: 0, entry: currentEntry },
        { key: nextEntry !== null ? nextEntry.path : 'empty-next', offset: 1, entry: nextEntry },
    ];
    const currentJobs = jobs.filter(job => job.input.path === currentEntry.path);
    const previsHref = previsHrefFor(currentEntry.path);
    const dimension = dimensions.value.get(currentEntry.path) ?? null;
    const isAppending = appendingPath === currentEntry.path;

    /**
     * 画像の表示の大きさを、読み込みを待たずに縦横比から決める
     *
     * 読み込む前の画像は大きさを持たず、開くときにタイルの画像が拡大していく先の位置と大きさを決められないため。
     *
     * @param entry 素材
     * @returns 画像の大きさのスタイル
     */
    const imageSizeStyle = (entry: MaterialEntry): CSSProperties => {
        const ratio = aspectRatioOf(entry.path);
        return ratio !== null
            ? { width: `min(100cqw, calc(100cqh * ${ratio}))`, aspectRatio: String(ratio) }
            : { maxWidth: '100%', maxHeight: '100%' };
    };

    /**
     * 画像を読み込めたときに、縦横の大きさを覚え、下に敷いたサムネイルを外す
     *
     * @param entry 素材
     * @param image 読み込めた画像
     */
    const handleImageLoad = (entry: MaterialEntry, image: HTMLImageElement) => {
        rememberAspectRatio(entry.path, image.naturalWidth, image.naturalHeight);
        loadedPaths.value = new Set([...loadedPaths.peek(), entry.path]);
        dimensions.value = new Map([...dimensions.peek(), [entry.path, { width: image.naturalWidth, height: image.naturalHeight }]]);
    };

    /**
     * 上のバーの1つのボタン
     *
     * @param options ボタンの中身と操作
     * @returns ボタン
     */
    const barButton = (options: { key: string; label: string; icon: string; onPress?: () => void; href?: string; isActive?: boolean; isLoading?: boolean }) => (
        <Tooltip key={options.key} content={options.label} placement="bottom">
            {options.href !== undefined ? (
                <Button as={Link} to={options.href} isIconOnly radius="full" variant="light" aria-label={options.label} className={styles['material-lightbox__button']}>
                    <Icon icon={options.icon} width="22" />
                </Button>
            ) : (
                <Button
                    isIconOnly
                    radius="full"
                    variant={options.isActive === true ? 'flat' : 'light'}
                    color={options.isActive === true ? 'primary' : 'default'}
                    aria-label={options.label}
                    aria-pressed={options.isActive}
                    isLoading={options.isLoading === true}
                    className={styles['material-lightbox__button']}
                    onPress={options.onPress}
                >
                    <Icon icon={options.icon} width="22" />
                </Button>
            )}
        </Tooltip>
    );

    const lightbox = (
        <div
            ref={rootRef}
            className={[
                styles['material-lightbox'],
                isVisible.value === true ? styles['material-lightbox--visible'] : '',
                isDesktop === true ? styles['material-lightbox--dialog'] : '',
                portrait === true ? styles['material-lightbox--portrait'] : '',
                isInfoOpen.value === true ? styles['material-lightbox--info'] : '',
                isControlVisible.value === true ? styles['material-lightbox--control'] : '',
            ].join(' ')}
            style={{ '--lightbox-dim': backdropOpacity } as CSSProperties}
            role="dialog"
            aria-modal="true"
            aria-label={`${currentEntry.name} の拡大表示`}
            tabIndex={-1}
            data-material-lightbox=""
            onMouseMove={showControl}
            onClick={(event) => {
                // PC のダイアログの外側 (暗幕) を押したら閉じる
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <div className={styles['material-lightbox__frame']}>
                <div className={styles['material-lightbox__main']}>
                    {/* 上のバー: 閉じる・名前と位置・拡大・参照欄・プリビズ・加工・ダウンロード・情報 */}
                    <div className={styles['material-lightbox__bar']} style={{ opacity: backdropOpacity }}>
                        <Tooltip content={isDesktop === true ? '一覧へ戻る (Esc)' : '一覧へ戻る'} placement="bottom">
                            <Button isIconOnly radius="full" variant="light" aria-label="一覧へ戻る" className={styles['material-lightbox__button']} onPress={onClose}>
                                <Icon icon="solar:arrow-left-linear" width="22" />
                            </Button>
                        </Tooltip>
                        <div className={styles['material-lightbox__title']}>
                            <span className={styles['material-lightbox__name']}>{currentEntry.name}</span>
                            {index >= 0 && <span className={styles['material-lightbox__position']}>{index + 1} / {entries.length}</span>}
                        </div>
                        {isImage === true && isDesktop === true && barButton({ key: 'zoom', label: isZoomed === true ? '元の大きさに戻す (0)' : '拡大 (+)', icon: isZoomed === true ? 'solar:magnifer-zoom-out-linear' : 'solar:magnifer-zoom-in-linear', onPress: toggleZoom })}
                        {canAppend === true && isDesktop === true && barButton({ key: 'append', label: '直前のセッションの参照欄に追加', icon: 'solar:add-square-linear', isLoading: isAppending, onPress: () => void targetPathForAction().then(target => target !== null && onAppend(target)) })}
                        {previsHref !== null && isDesktop === true && barButton({ key: 'previs', label: 'プリビズで開く', icon: 'solar:camera-linear', href: previsHref })}
                        {barButton({ key: 'process', label: '加工する', icon: 'solar:magic-stick-3-linear', onPress: () => void targetPathForAction().then(target => target !== null && onProcess(target)) })}
                        {isDesktop === true && barButton({ key: 'download', label: 'ダウンロード (D)', icon: 'solar:download-minimalistic-linear', onPress: () => void targetPathForAction().then(target => target !== null && onDownload(target)) })}
                        {barButton({ key: 'info', label: isInfoOpen.value === true ? '情報を閉じる (I)' : '情報を開く (I)', icon: isInfoOpen.value === true ? 'solar:info-circle-bold' : 'solar:info-circle-linear', isActive: isInfoOpen.value, onPress: () => setInfoOpen(isInfoOpen.peek() === false) })}
                    </div>

                    {/* 前・今・次の3枚を横に並べ、指の動きに合わせて全体をずらす */}
                    <div
                        ref={stageRef}
                        className={styles['material-lightbox__stage']}
                        style={stageStyle}
                        onClick={handleStageClick}
                        onTouchStart={handleStageTouchStart}
                        onTouchMove={handleStageTouchMove}
                        onTouchEnd={handleStageTouchEnd}
                        onTouchCancel={handleStageTouchEnd}
                    >
                        <div className={styles['material-lightbox__track']} style={trackStyle} onClick={handleStageClick}>
                            {slides.map(slide => (
                                <div
                                    key={slide.key}
                                    className={styles['material-lightbox__slide']}
                                    style={{ left: `calc(${slide.offset * 100}% + ${slide.offset * SLIDE_GAP}px)` }}
                                    onClick={handleStageClick}
                                >
                                    {slide.entry === null ? null : slide.entry.kind === 'video' ? (
                                        slide.offset === 0 ? (
                                            <div className={styles['material-lightbox__video']}>
                                                <VideoPlayer
                                                    key={slide.entry.path}
                                                    src={mediaUrl('files', slide.entry.path)}
                                                    poster={slide.entry.thumbnailUrl}
                                                    autoPlay
                                                    onLoadedMetadata={(video) => {
                                                        const entry = slide.entry;
                                                        if (entry !== null) {
                                                            dimensions.value = new Map([...dimensions.peek(), [entry.path, { width: video.videoWidth, height: video.videoHeight }]]);
                                                        }
                                                    }}
                                                />
                                            </div>
                                        ) : (
                                            // 隣の動画はプレイヤーを作らず、代表のフレームだけを見せる
                                            <img className={styles['material-lightbox__image']} src={slide.entry.thumbnailUrl} alt="" draggable={false} style={imageSizeStyle(slide.entry)} />
                                        )
                                    ) : (
                                        <img
                                            className={[styles['material-lightbox__image'], loadedPaths.value.has(slide.entry.path) === true ? styles['material-lightbox__image--loaded'] : ''].join(' ')}
                                            src={mediaUrl('files', slide.entry.path)}
                                            alt={slide.entry.name}
                                            decoding="async"
                                            draggable={false}
                                            data-lightbox-current={slide.offset === 0 ? '' : undefined}
                                            style={{
                                                ...imageSizeStyle(slide.entry),
                                                // 原寸の画像を読み込むまでは、一覧で読み込み済みのサムネイルを下に敷いておく
                                                ...(loadedPaths.value.has(slide.entry.path) === false ? { backgroundImage: `url("${slide.entry.thumbnailUrl}")` } : {}),
                                                ...(slide.offset === 0 ? zoomStyle : {}),
                                            }}
                                            onLoad={(event) => {
                                                const entry = slide.entry;
                                                if (entry !== null) {
                                                    handleImageLoad(entry, event.currentTarget);
                                                }
                                            }}
                                            onDoubleClick={(event) => {
                                                if (slide.offset !== 0) {
                                                    return;
                                                }
                                                if (zoom.peek() > MIN_ZOOM) {
                                                    resetZoom();
                                                } else {
                                                    setZoom(DEFAULT_ZOOM, event);
                                                }
                                            }}
                                            onPointerDown={slide.offset === 0 ? handleImagePointerDown : undefined}
                                            onPointerMove={slide.offset === 0 ? handleImagePointerMove : undefined}
                                            onPointerUp={slide.offset === 0 ? handleImagePointerUp : undefined}
                                            onPointerCancel={slide.offset === 0 ? handleImagePointerUp : undefined}
                                        />
                                    )}
                                </div>
                            ))}
                        </div>
                        <button
                            type="button"
                            className={[styles['material-lightbox__nav'], styles['material-lightbox__nav--prev'], prevEntry === null ? styles['material-lightbox__nav--hidden'] : ''].join(' ')}
                            aria-label="前の素材 (←)"
                            onClick={(event) => {
                                event.stopPropagation();
                                void move(-1);
                            }}
                        >
                            <Icon icon="solar:alt-arrow-left-linear" width="30" />
                        </button>
                        <button
                            type="button"
                            className={[styles['material-lightbox__nav'], styles['material-lightbox__nav--next'], nextEntry === null ? styles['material-lightbox__nav--hidden'] : ''].join(' ')}
                            aria-label="次の素材 (→)"
                            onClick={(event) => {
                                event.stopPropagation();
                                void move(1);
                            }}
                        >
                            <Icon icon="solar:alt-arrow-right-linear" width="30" />
                        </button>
                    </div>

                    {/* 拡大している間は、画像のどこを表示しているかを示す縮小図と、拡大率のスライダーを出す (マウスを動かしている間だけ) */}
                    {isZoomed === true && isImage === true && (
                        <div className={styles['material-lightbox__zoom']}>
                            <div
                                className={styles['material-lightbox__zoom-map']}
                                onPointerDown={(event) => {
                                    event.currentTarget.setPointerCapture(event.pointerId);
                                    isZoomMapDraggingRef.current = true;
                                    isZoomFollowing.value = true;
                                    measureZoomBox();
                                    moveToZoomMapPoint(event);
                                }}
                                onPointerMove={(event) => {
                                    if (isZoomMapDraggingRef.current === true) {
                                        moveToZoomMapPoint(event);
                                        showControl();
                                    }
                                }}
                                onPointerUp={() => {
                                    isZoomMapDraggingRef.current = false;
                                    isZoomFollowing.value = false;
                                }}
                                onPointerCancel={() => {
                                    isZoomMapDraggingRef.current = false;
                                    isZoomFollowing.value = false;
                                }}
                            >
                                <img className={styles['material-lightbox__zoom-image']} src={currentEntry.thumbnailUrl} alt="" draggable={false} />
                                <div className={styles['material-lightbox__zoom-view']} style={zoomViewStyle} />
                            </div>
                            <div className={styles['material-lightbox__zoom-slider']}>
                                <Button isIconOnly size="sm" radius="full" variant="light" aria-label="縮小 (-)" onPress={() => setZoom(zoom.peek() - ZOOM_STEP)}>
                                    <Icon icon="solar:minus-circle-linear" width="18" />
                                </Button>
                                <Slider
                                    size="sm"
                                    aria-label="拡大率"
                                    minValue={MIN_ZOOM}
                                    maxValue={MAX_ZOOM}
                                    step={0.1}
                                    value={zoom.value}
                                    className="flex-1"
                                    onChange={value => setZoom(Array.isArray(value) ? value[0] : value)}
                                />
                                <Button isIconOnly size="sm" radius="full" variant="light" aria-label="拡大 (+)" onPress={() => setZoom(zoom.peek() + ZOOM_STEP)}>
                                    <Icon icon="solar:add-circle-linear" width="18" />
                                </Button>
                                <span className={styles['material-lightbox__zoom-value']}>{zoom.value.toFixed(1)}x</span>
                            </div>
                        </div>
                    )}
                </div>

                {/* 情報: 横画面では右からせり出すパネル、縦画面では下から出るシート */}
                <aside
                    className={styles['material-lightbox__info']}
                    style={infoStyle}
                    aria-label="素材の情報"
                    onTouchStart={handleSheetTouchStart}
                    onTouchMove={handleSheetTouchMove}
                    onTouchEnd={handleSheetTouchEnd}
                    onTouchCancel={handleSheetTouchEnd}
                >
                    {portrait === true ? (
                        <button type="button" className={styles['material-lightbox__sheet-handle']} aria-label="情報を閉じる" onClick={() => setInfoOpen(false)} />
                    ) : (
                        <div className={styles['material-lightbox__info-header']}>
                            <span className="font-bold">情報</span>
                            <Button size="sm" variant="light" isIconOnly aria-label="情報を閉じる" onPress={() => setInfoOpen(false)}>
                                <Icon icon="solar:alt-arrow-right-linear" width="18" />
                            </Button>
                        </div>
                    )}
                    <div ref={infoScrollRef} className={`${styles['material-lightbox__info-scroll']} scrollbar-thin`}>
                        <p className={styles['material-lightbox__info-name']}>{currentEntry.name}</p>
                        <dl className={styles['material-lightbox__info-list']}>
                            <dt>場所</dt>
                            <dd>{currentEntry.folderName ?? folderLabel}</dd>
                            <dt>種類</dt>
                            <dd>{currentEntry.kind === 'video' ? '動画' : '画像'}</dd>
                            <dt>大きさ</dt>
                            <dd className="tabular-nums">{dimension !== null ? `${dimension.width} × ${dimension.height}` : '読み込み中'}</dd>
                            <dt>パス</dt>
                            <dd className={styles['material-lightbox__info-path']}>{currentEntry.path}</dd>
                        </dl>
                        <div className={styles['material-lightbox__info-actions']}>
                            <Button size="sm" color="primary" startContent={<Icon icon="solar:magic-stick-3-linear" width="17" />} onPress={() => onProcess(currentEntry.path)}>
                                加工する
                            </Button>
                            {canAppend === true && (
                                <Button size="sm" variant="flat" isLoading={isAppending} startContent={isAppending === false ? <Icon icon="solar:add-square-linear" width="17" /> : undefined} onPress={() => onAppend(currentEntry.path)}>
                                    参照欄に追加
                                </Button>
                            )}
                            {previsHref !== null && (
                                <Button as={Link} to={previsHref} size="sm" variant="flat" startContent={<Icon icon="solar:camera-linear" width="17" />}>
                                    プリビズで開く
                                </Button>
                            )}
                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:download-minimalistic-linear" width="17" />} onPress={() => onDownload(currentEntry.path)}>
                                ダウンロード
                            </Button>
                        </div>
                        <h3 className={styles['material-lightbox__info-heading']}>この素材の加工</h3>
                        {currentJobs.length === 0 ? (
                            <p className={styles['material-lightbox__info-empty']}>まだ加工していません。「加工する」から背景除去や切り抜きをかけられます。</p>
                        ) : (
                            <ul className="flex flex-col gap-1">
                                {currentJobs.map(job => (
                                    <li key={job.id}>
                                        <button type="button" className={styles['material-lightbox__job']} onClick={() => onOpenJob(job.id)}>
                                            <Icon icon="solar:posts-carousel-horizontal-linear" width="16" className="shrink-0" />
                                            <span className="min-w-0 flex-1 truncate">{JOB_TOOL_LABELS[job.options.tool]}</span>
                                            <span className={styles['material-lightbox__job-status']}>
                                                {RUNNING_STATUSES.has(job.worker.status) === true ? `${Math.round(job.worker.progress * 100)}%` : JOB_STATUS_LABELS[job.worker.status]}
                                            </span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </aside>
            </div>
        </div>
    );

    return createPortal(lightbox, document.body);
}
