import { Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { ContextMenu } from '~/components/ContextMenu';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { Canvas2DEditor } from '~/components/vcon/Canvas2DEditor';
import { CharacterSettingsModal } from '~/components/vcon/CharacterSettingsModal';
import { LinkedSessionDrawer } from '~/components/vcon/LinkedSessionDrawer';
import { MaterialQuickModal } from '~/components/vcon/MaterialQuickModal';
import { PrevisCameraStrip } from '~/components/vcon/PrevisCameraStrip';
import { PrevisFinderOverlay } from '~/components/vcon/PrevisFinderOverlay';
import { StoryboardPane } from '~/components/vcon/StoryboardPane';
import { VConProjectSettingsModal, resolveAspectPresetId } from '~/components/vcon/VConProjectSettingsModal';
import { VConTimeline } from '~/components/vcon/VConTimeline';
import { VerticalResizeHandle } from '~/components/VerticalResizeHandle';
import { UNDO_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { defaultPrevisCameraState } from '~/previs/camera-rig';
import {
    evaluateCutFramesAtTime,
    previsCameraToSerialized,
    serializedToPrevisCamera,
} from '~/previs/interpolation';
import { PrevisEngine } from '~/previs/previs-engine';
import {
    deleteCachedCutThumbnail,
    getCachedCutThumbSignature,
    getCachedCutThumbnails,
    setCachedCutThumbnail,
} from '~/stores/vconThumbCache';

import styles from './VConStudio.module.scss';

import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { CanvasImageOption } from '~/components/vcon/Canvas2DEditor';
import type { DrawerSessionSummary, GeneralVideoOption } from '~/components/vcon/LinkedSessionDrawer';
import type { PrevisGuidesState, PrevisReferenceOverlayState } from '~/components/vcon/PrevisFinderOverlay';
import type { VConAspectPreset } from '~/components/vcon/VConProjectSettingsModal';
import type { AudioFileOption, VConAudioTrackItem, VConCutItem } from '~/components/vcon/VConTimeline';
import type { PrevisCameraState } from '~/previs/camera-rig';
import type { FrameEasing, Layer2D, SerializedObjectPose, VConFrameData } from '~/previs/interpolation';
import type { FinderFrameRect, PrevisReadout, PrevisWorldData, ResolvedCharacterConfig } from '~/previs/previs-engine';

/** ワールド参照ごとの軽量リビジョン番号 (毎レンダーの JSON.stringify による CPU 浪費を防ぐ) */
const worldInstanceIds = new WeakMap<PrevisWorldData, number>();
let nextWorldInstanceId = 1;

/**
 * ワールド参照から軽量な識別キーを返す
 *
 * @param world ワールド定義
 * @returns 軽量な識別文字列
 */
function worldRevisionKey(world: PrevisWorldData | null): string {
    if (world === null) return 'default';
    let id = worldInstanceIds.get(world);
    if (id === undefined) {
        id = nextWorldInstanceId++;
        worldInstanceIds.set(world, id);
    }
    return `${world.id}#${id}`;
}

/** 各ペインの既定サイズ (px) */
const DEFAULT_STORYBOARD_WIDTH_PX = 316;
const DEFAULT_DRAWER_WIDTH_PX = 340;
const DEFAULT_TIMELINE_HEIGHT_PX = 248;

/** スマホ向けカット一覧で使う自然な日本語の種別ラベル */
const MOBILE_MODE_LABELS: Record<VConCutItem['mode'], string> = {
    blank: '黒',
    text: '字コンテ',
    '2d': '2D',
    '3d': '3D',
    video: '動画',
};

/** VCon.json のクライアント表現 */
export interface VConDocument {
    schemaVersion: 1;
    fps: number;
    resolution: { width: number; height: number };
    bpm: number | null;
    bpmOffsetSec: number;
    audioTracks: VConAudioTrackItem[];
    cuts: VConCutItem[];
    characterOverrides: Record<string, Partial<ResolvedCharacterConfig>>;
}

interface VConStudioProps {
    projectId: string;
    projectFolderPath: string;
    projectName: string;
    initialCutId?: string | null;
    initialVCon: VConDocument;
    worlds: PrevisWorldData[];
    characters: ResolvedCharacterConfig[];
    sessions: DrawerSessionSummary[];
    availableImages: CanvasImageOption[];
    availableAudios: AudioFileOption[];
    generalVideos: GeneralVideoOption[];
    initialLayout?: {
        storyboardWidthPx?: number;
        drawerWidthPx?: number;
        timelineHeightPx?: number;
    };
    onCommitLayout?: (patch: Record<string, number>) => void;
    onSaveVCon: (next: VConDocument) => Promise<boolean>;
    onLinkSession: (cutId: string, sessionId: string) => Promise<void>;
    onUnlinkSession: (cutId: string, sessionId: string) => Promise<void>;
    onSaveCharacter: (config: ResolvedCharacterConfig, scope: 'library' | 'project') => Promise<void>;
    onCaptureSnapshot: (blob: Blob, cutTitle: string) => Promise<void>;
    onExportAllVideo?: (payload: { cutIds: string[]; blobs: { cutId: string; durationSec: number; blob: Blob }[] }) => Promise<void>;
    onExportMulticutToSession: (payload: { cutIds: string[]; blobs: { cutId: string; durationSec: number; blob: Blob }[] }) => Promise<void>;
    onExportYmmp: () => Promise<void>;
    onRunQuickMaterial: (payload: {
        filePath: string;
        timeSec: number;
        tool: 'frame-only' | 'rmbg-image' | 'sam3-video';
        prompt?: string;
        destinationKind: 'Location' | 'Look' | 'Motion' | 'Other';
    }) => Promise<boolean>;
    onNotify: (message: string) => void;
}

/**
 * 新しい既定カットを生成する
 *
 * @param mode カット種別
 * @param index 通し番号 (1始まり)
 * @returns VConCutItem
 */
function createDefaultCut(mode: VConCutItem['mode'], index: number): VConCutItem {
    const id = `cut_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const frameId = `frm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    return {
        id,
        title: mode === 'blank' ? '黒カット' : `カット ${index}`,
        durationSec: 3,
        sceneDescription: '',
        dialogues: [],
        transitionIn: 'cut',
        transitionOut: 'cut',
        transitionDurationSec: 0.5,
        mode,
        frames: [{
            id: frameId,
            offsetSec: 0,
            easing: 'linear',
            camera: previsCameraToSerialized(defaultPrevisCameraState()),
            layers2d: [],
            canvasBg: 'black',
        }],
        linkedSessionIds: [],
    };
}

/**
 * 撮影枠の中央配置矩形を算出する (全画面編集モードでは枠外を少し広角で見渡せるよう余白を残す)
 *
 * @param width キャンバス幅
 * @param height キャンバス高さ
 * @param aspect 目標比率
 * @param isEditMode 編集モード中か
 * @returns FinderFrameRect
 */
function computeFinderRect(width: number, height: number, aspect: number, isEditMode: boolean): FinderFrameRect {
    const safeW = Math.max(width, 1);
    const safeH = Math.max(height, 1);
    const safeAspect = aspect > 0 ? aspect : 16 / 9;
    if (isEditMode === false) {
        // 確定プレビューでもカメラのアスペクト比 (9:16 等) をステージ内へ収めてフレーミングを一致させる
        let fw = safeW;
        let fh = fw / safeAspect;
        if (fh > safeH) {
            fh = safeH;
            fw = fh * safeAspect;
        }
        return {
            x: Math.round((safeW - fw) / 2),
            y: Math.round((safeH - fh) / 2),
            width: Math.max(Math.round(fw), 1),
            height: Math.max(Math.round(fh), 1),
        };
    }
    // 編集モードは下部にカメラバーがあるため、上寄りに 74% 程度のサイズで撮影枠を中央配置する
    const safeTop = 52;
    const safeBottom = 132;
    const availW = Math.max(width - 80, 200);
    const availH = Math.max(height - safeTop - safeBottom, 160);
    let fw = availW * 0.84;
    let fh = fw / safeAspect;
    if (fh > availH * 0.88) {
        fh = availH * 0.88;
        fw = fh * safeAspect;
    }
    return {
        x: Math.round((width - fw) / 2),
        y: Math.round(safeTop + (availH - fh) / 2),
        width: Math.round(fw),
        height: Math.round(fh),
    };
}

/**
 * ワールド定義から初期オブジェクト・キャラクター姿勢マップを構築する
 *
 * @param world 対象の 3D ワールド定義
 * @returns オブジェクト ID ごとの初期姿勢辞書
 */
function buildWorldDefaultPoses(world: PrevisWorldData | null): Record<string, SerializedObjectPose> {
    if (world === null) return {};
    const map: Record<string, SerializedObjectPose> = {};
    for (const obj of world.objects) {
        map[obj.id] = { position: [...obj.position], rotation: [...obj.rotation], scale: [...obj.scale] };
    }
    for (const ch of world.characters) {
        map[ch.id] = {
            position: [...ch.position],
            rotation: [0, ch.rotationY, 0],
            headYaw: ch.headYaw,
            headPitch: ch.headPitch,
            pose: ch.pose,
        };
    }
    return map;
}

/**
 * 字コンテ・絵コンテ・Vコンテ・3D プリビズを統合した制作スタジオ画面
 *
 * 左に折り畳める絵コンテペイン、中央上に確定プレイヤー (⇔ 全画面 3D/2D 編集モード)、
 * 中央下に2層タイムライン (上 BGM＋REAPER 風フェード、下 Flexbox カット列＋キーフレーム)、
 * 右に開閉式の紐づけセッションドロワーを配置する。
 */
export function VConStudio({
    projectId,
    projectFolderPath,
    projectName,
    initialCutId = null,
    initialVCon,
    worlds,
    characters,
    sessions,
    availableImages,
    availableAudios,
    generalVideos,
    initialLayout,
    onCommitLayout,
    onSaveVCon,
    onLinkSession,
    onUnlinkSession,
    onSaveCharacter,
    onCaptureSnapshot,
    onExportAllVideo,
    onExportMulticutToSession,
    onExportYmmp,
    onRunQuickMaterial,
    onNotify,
}: VConStudioProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);

    // ローカルの正本ドキュメントと Undo / Redo スタック
    const vcon = useSignal<VConDocument>(initialVCon);
    const undoStack = useSignal<VConDocument[]>([]);
    const redoStack = useSignal<VConDocument[]>([]);

    /**
     * 作品フォルダ内の相対パスを配信 URL へ変換する
     *
     * @param relativePath 作品フォルダからの相対パス
     * @returns /api/files の URL
     */
    const toProjectFileUrl = useCallback((relativePath: string): string => (
        `/api/files/${`${projectFolderPath}/${relativePath}`.split('/').map(encodeURIComponent).join('/')}`
    ), [projectFolderPath]);

    // 選択・再生・UI レイアウト状態 (?cut= 指定時はそのカットの開始時刻へプレイヘッドも合わせる)
    const initialCut = (initialCutId !== null ? initialVCon.cuts.find(c => c.id === initialCutId) : undefined) ?? initialVCon.cuts[0] ?? null;
    const initialCutStartSec = (() => {
        if (initialCut === null) return 0;
        let acc = 0;
        for (const cut of initialVCon.cuts) {
            if (cut.id === initialCut.id) return acc;
            acc += Math.max(cut.durationSec, 0.2);
        }
        return 0;
    })();
    const currentSec = useSignal(initialCutStartSec);
    const isPlaying = useSignal(false);
    const selectedCutId = useSignal<string | null>(initialCut?.id ?? null);
    const rangeCutIds = useSignal<string[]>(initialCut ? [initialCut.id] : []);
    const selectedFrameId = useSignal<string | null>(initialCut?.frames[0]?.id ?? null);
    const isStoryboardOpen = useSignal(true);
    const isSessionDrawerOpen = useSignal(typeof window === 'undefined' ? true : window.innerWidth >= 1440);
    const storyboardWidth = useSignal(initialLayout?.storyboardWidthPx ?? DEFAULT_STORYBOARD_WIDTH_PX);
    const drawerWidth = useSignal(initialLayout?.drawerWidthPx ?? DEFAULT_DRAWER_WIDTH_PX);
    const timelineHeight = useSignal(initialLayout?.timelineHeightPx ?? DEFAULT_TIMELINE_HEIGHT_PX);
    const isResizingPane = useSignal(false);
    const isOverlayTextVisible = useSignal(true);
    const isCharModalOpen = useSignal(false);
    const isProjectSettingsOpen = useSignal(false);
    const quickMaterialTarget = useSignal<{ filePath: string; sec: number } | null>(null);
    const stageMenu = useSignal<ContextMenuPosition | null>(null);
    const isExporting = useSignal(false);
    const isExportingVideo = useSignal(false);
    const isExportingYmmp = useSignal(false);
    const cutThumbnails = useSignal<Record<string, string>>(getCachedCutThumbnails(initialVCon.cuts.map((c) => c.id)));
    const worldReadyTick = useSignal(0);

    // プロジェクト設定のアスペクト比 (出力解像度は書き出し時に決め、ここでは縦横比の基準のみ扱う)
    const projectAspectPresetId = resolveAspectPresetId(vcon.value.resolution);
    const projectAspect = vcon.value.resolution.width / Math.max(vcon.value.resolution.height, 1);

    // 編集モード状態 (確定するまで vcon へ書き戻さず破棄可能。3D 編集ではカット内キーフレームを行き来してまとめて確定できる)
    const editMode = useSignal<'none' | '3d' | '2d'>('none');
    const draftCamera = useSignal<PrevisCameraState>(defaultPrevisCameraState());
    const draftObjects = useSignal<Record<string, SerializedObjectPose>>({});
    const draft3DFrames = useSignal<VConFrameData[]>([]);
    const draftLayers2D = useSignal<Layer2D[]>([]);
    const draftCanvasBg = useSignal<'black' | 'white'>('black');
    const guides = useSignal<PrevisGuidesState>({
        isThirdsVisible: true,
        isCenterVisible: false,
        isHorizonVisible: true,
        isFinderBlackout: false,
    });
    const referenceOverlay = useSignal<PrevisReferenceOverlayState>({
        url: null,
        name: '',
        isVisible: false,
        opacity: 0.45,
    });
    const isFocusAuto = useSignal(true);
    const isFaceFocus = useSignal(true);
    const transformMode = useSignal<'translate' | 'rotate'>('translate');
    const selectedObjectId = useSignal<string | null>(null);
    const finderRect = useSignal<FinderFrameRect>({ x: 0, y: 0, width: 640, height: 360 });
    const readout = useSignal<PrevisReadout>({ horizonY: 180, eyeHeight: 1.45 });

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const stageContainerRef = useRef<HTMLDivElement | null>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const engineRef = useRef<PrevisEngine | null>(null);
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const localRevisionRef = useRef(0);
    const savedRevisionRef = useRef(0);
    const inFlightSaveCountRef = useRef(0);
    const editingTargetRef = useRef<{ cutId: string; frameId: string } | null>(null);
    const onSaveVConRef = useRef(onSaveVCon);
    onSaveVConRef.current = onSaveVCon;
    const audioElementsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
    const lastWorldKeyRef = useRef<string>('');
    const cutThumbJobIdRef = useRef(0);

    /**
     * 現在のローカル VCon をサーバーへ即時保存する (保存成功まで dirty 状態を維持し、失敗時も再試行できる)
     *
     * @param doc 保存対象の VConDocument
     * @param revision この保存で確定させようとするリビジョン番号
     * @returns 保存に成功したら true
     */
    const persistVConNow = useCallback(async (doc: VConDocument, revision: number): Promise<boolean> => {
        inFlightSaveCountRef.current += 1;
        try {
            const isSuccess = await onSaveVCon(doc);
            if (isSuccess === true && revision > savedRevisionRef.current) {
                savedRevisionRef.current = revision;
            }
            return isSuccess;
        } finally {
            inFlightSaveCountRef.current = Math.max(0, inFlightSaveCountRef.current - 1);
        }
    }, [onSaveVCon]);

    /**
     * 保留中の自動保存タイマーや未保存変更があれば今すぐ書き出して完了を待つ
     */
    const flushPendingSave = useCallback(async () => {
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (savedRevisionRef.current < localRevisionRef.current) {
            await persistVConNow(vcon.peek(), localRevisionRef.current);
        }
    }, [persistVConNow, vcon]);

    // 外部 (MCP 等) の更新があれば、編集モード中でも未保存・保存中でもないときだけローカルへ反映する
    // 編集モードを破棄して終了した直後にもスキップしていた最新文書を取り込めるよう editMode.value を監視する
    const currentEditMode = editMode.value;
    useEffect(() => {
        if (currentEditMode !== 'none' || savedRevisionRef.current < localRevisionRef.current || inFlightSaveCountRef.current > 0) return;
        vcon.value = initialVCon;
        if (selectedCutId.peek() === null && initialVCon.cuts[0]) {
            selectedCutId.value = initialVCon.cuts[0].id;
            rangeCutIds.value = [initialVCon.cuts[0].id];
            selectedFrameId.value = initialVCon.cuts[0].frames[0]?.id ?? null;
        }
    }, [initialVCon, currentEditMode, vcon, selectedCutId, rangeCutIds, selectedFrameId]);

    // アンマウント時に未送信の変更があれば破棄せず keepalive POST で書き出す
    useEffect(() => () => {
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        if (savedRevisionRef.current < localRevisionRef.current) {
            void onSaveVConRef.current(vcon.peek());
        }
    }, [vcon]);

    /**
     * VCon を更新し、Undo スタックへ積んで自動保存を予約する
     *
     * @param updater 更新関数
     * @param shouldRecordUndo Undo 履歴へ残すか
     */
    const commitVConChange = useCallback((updater: (prev: VConDocument) => VConDocument, shouldRecordUndo = true) => {
        const prev = vcon.peek();
        const next = updater(prev);
        if (shouldRecordUndo === true) {
            undoStack.value = [...undoStack.peek().slice(-39), prev];
            redoStack.value = [];
        }
        vcon.value = next;
        const nextRevision = localRevisionRef.current + 1;
        localRevisionRef.current = nextRevision;
        if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
            saveTimerRef.current = null;
            void persistVConNow(vcon.peek(), localRevisionRef.current);
        }, 320);
    }, [vcon, undoStack, redoStack, persistVConNow]);

    // 各カットの累積開始・終了時刻を算出する
    const cutTimeline = useMemo(() => {
        const list: { cut: VConCutItem; index: number; startSec: number; endSec: number }[] = [];
        let acc = 0;
        vcon.value.cuts.forEach((cut, index) => {
            const dur = Math.max(cut.durationSec, 0.2);
            list.push({ cut, index, startSec: acc, endSec: acc + dur });
            acc += dur;
        });
        return { list, totalSec: acc };
    }, [vcon.value.cuts]);

    // 現在時刻に該当するカットとカット内時刻
    const activePlayback = useMemo(() => {
        const t = currentSec.value;
        const found = cutTimeline.list.find((entry) => t >= entry.startSec - 1e-4 && t < entry.endSec - 1e-4)
            ?? cutTimeline.list[cutTimeline.list.length - 1]
            ?? null;
        if (found === null) return null;
        const localSec = Math.min(Math.max(t - found.startSec, 0), found.cut.durationSec);
        return { ...found, localSec };
    }, [cutTimeline.list, currentSec.value]);

    const selectedCut = useMemo(
        () => vcon.value.cuts.find((c) => c.id === selectedCutId.value) ?? activePlayback?.cut ?? null,
        [vcon.value.cuts, selectedCutId.value, activePlayback],
    );

    const activeCut = editMode.value !== 'none' ? selectedCut : (activePlayback?.cut ?? selectedCut);
    const activeLocalSec = activePlayback !== null && activeCut?.id === activePlayback.cut.id ? activePlayback.localSec : 0;
    const activeWorld = useMemo(
        () => worlds.find((w) => w.id === activeCut?.worldId) ?? worlds[0] ?? null,
        [worlds, activeCut?.worldId],
    );

    // ワールド初期オブジェクト姿勢マップ
    const worldDefaultPoses = useMemo<Record<string, SerializedObjectPose>>(
        () => buildWorldDefaultPoses(activeWorld),
        [activeWorld],
    );

    /**
     * ワールドのアセット配信ベース URL を解決する
     *
     * @param world 対象の 3D ワールド定義
     * @returns ベース URL
     */
    const resolveWorldBaseUrl = useCallback((world: PrevisWorldData | null): string => {
        if (world === null) return '';
        if (world.rootPath !== undefined) {
            return `/api/files/${world.rootPath.split('/').map(encodeURIComponent).join('/')}/`;
        }
        return `${toProjectFileUrl(`03_Previs/Worlds/${world.name}`)}/`;
    }, [toProjectFileUrl]);

    // 現在時刻のフレーム評価結果
    const evaluatedState = useMemo(() => {
        if (activeCut === null) {
            return evaluateCutFramesAtTime([], 0, worldDefaultPoses);
        }
        return evaluateCutFramesAtTime(activeCut.frames, activeLocalSec, worldDefaultPoses);
    }, [activeCut, activeLocalSec, worldDefaultPoses]);
    const evaluatedStateRef = useRef(evaluatedState);
    evaluatedStateRef.current = evaluatedState;
    const activeWorldRef = useRef(activeWorld);
    activeWorldRef.current = activeWorld;

    // Three.js PrevisEngine の初期化と破棄
    useEffect(() => {
        const canvas = canvasRef.current;
        if (canvas === null) return;
        const engine = new PrevisEngine(canvas);
        engine.onCameraChange = (state, nextReadout) => {
            readout.value = nextReadout;
            if (editMode.peek() === '3d') {
                draftCamera.value = state;
            }
        };
        engine.onSelectObject = (id) => {
            selectedObjectId.value = id;
        };
        engine.onObjectTransform = (objectId, pose) => {
            if (editMode.peek() === '3d') {
                draftObjects.value = { ...draftObjects.peek(), [objectId]: pose };
            }
        };
        engineRef.current = engine;
        return () => {
            engine.dispose();
            engineRef.current = null;
        };
    }, [readout, editMode, draftCamera, selectedObjectId, draftObjects]);

    // キャラ定義の軽量シグネチャ (オブジェクト数が少ないのでメモ化で1回だけ作る)
    const charSig = useMemo(
        () => characters.map((c) => `${c.name}:${c.heightCm}:${c.headRatio}:${c.color}`).join('|'),
        [characters],
    );

    // キャラ定義・ワールド読み込みの同期
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null) return;
        engine.setCharacters(characters);
        const worldKey = `${worldRevisionKey(activeWorld)}:${charSig}`;
        if (lastWorldKeyRef.current === worldKey) return;
        lastWorldKeyRef.current = worldKey;
        const baseUrl = resolveWorldBaseUrl(activeWorld);
        void engine.loadWorld(activeWorld, baseUrl).then(() => {
            // 読み込み完了時点で別のワールドへ切り替わっていれば古い結果を適用しない
            if (lastWorldKeyRef.current !== worldKey) return;
            if (editMode.peek() === '3d') {
                engine.applyFrameState(draftCamera.peek(), draftObjects.peek());
            } else {
                const latestState = evaluatedStateRef.current;
                engine.applyFrameState(latestState.camera, latestState.objects);
            }
            worldReadyTick.value = worldReadyTick.peek() + 1;
        });
    }, [characters, charSig, activeWorld, resolveWorldBaseUrl, editMode, draftCamera, draftObjects, worldReadyTick]);

    // 3D カットの先頭フレームを超軽量 JPEG キャプチャ (MSAA なし・フレーム分散) し、絵コンテペインのサムネイルへ反映する
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null || worldReadyTick.value === 0) return;
        if (editMode.value !== 'none' || isPlaying.value === true) return;

        const cuts3d = vcon.value.cuts.filter((c) => c.mode === '3d');
        const active3dIds = new Set(cuts3d.map((c) => c.id));

        // 削除された、または 3D 以外へ変わったカットのサムネイルを解放する
        const nextMap: Record<string, string> = { ...getCachedCutThumbnails(cuts3d.map((c) => c.id)) };
        let changedAny = Object.keys(nextMap).length !== Object.keys(cutThumbnails.peek()).length;
        for (const id of Object.keys(cutThumbnails.peek())) {
            if (active3dIds.has(id) === false) {
                deleteCachedCutThumbnail(id);
                changedAny = true;
            }
        }
        if (changedAny === true) {
            cutThumbnails.value = nextMap;
        }

        const pending: { cut: VConCutItem; world: PrevisWorldData | null; sig: string }[] = [];
        for (const cut of cuts3d) {
            const cutWorld = worlds.find((w) => w.id === cut.worldId) ?? worlds[0] ?? null;
            const firstFrame = cut.frames[0];
            const camSig = firstFrame?.camera ? `${firstFrame.camera.position.join(',')}:${firstFrame.camera.target.join(',')}:${firstFrame.camera.fovMm}` : 'default';
            const sig = `${worldRevisionKey(cutWorld)}:${charSig}:${firstFrame?.id ?? 'none'}:${camSig}`;
            if (getCachedCutThumbSignature(cut.id) !== sig) {
                pending.push({ cut, world: cutWorld, sig });
            }
        }
        if (pending.length === 0) return;

        const jobId = ++cutThumbJobIdRef.current;
        let loadedWorldId: string | null = activeWorldRef.current?.id ?? null;
        let didSwitchWorld = false;

        const runCapture = async () => {
            try {
                for (const item of pending) {
                    // UI の操作・描画をブロックしないよう1枚ごとに次フレームへ譲る
                    await new Promise<void>((resolve) => { window.requestAnimationFrame(() => resolve()); });
                    if (cutThumbJobIdRef.current !== jobId || editMode.peek() !== 'none' || isPlaying.peek() === true) {
                        break;
                    }
                    const targetWorldId = item.world?.id ?? null;
                    if (loadedWorldId !== targetWorldId) {
                        await engine.loadWorld(item.world, resolveWorldBaseUrl(item.world));
                        loadedWorldId = targetWorldId;
                        didSwitchWorld = true;
                    }
                    if (cutThumbJobIdRef.current !== jobId) break;
                    const defaultPoses = buildWorldDefaultPoses(item.world);
                    const firstState = evaluateCutFramesAtTime(item.cut.frames, 0, defaultPoses);
                    engine.applyFrameState(firstState.camera, firstState.objects);
                    try {
                        const blob = await engine.captureThumbnailBlob(320, 180);
                        if (cutThumbJobIdRef.current !== jobId) break;
                        const url = URL.createObjectURL(blob);
                        setCachedCutThumbnail(item.cut.id, item.sig, url);
                        cutThumbnails.value = getCachedCutThumbnails(cuts3d.map((c) => c.id));
                    } catch {
                        // キャプチャ失敗時は次回更新で再試行できるようシグネチャを記録しない
                    }
                }
            } finally {
                // 撮影完了時はもちろん、再生・編集への割り込み中断時でも別ワールドや別フレームが残らないよう必ず復元する
                const currentWorld = activeWorldRef.current;
                if (didSwitchWorld === true && loadedWorldId !== (currentWorld?.id ?? null)) {
                    await engine.loadWorld(currentWorld, resolveWorldBaseUrl(currentWorld));
                }
                if (editMode.peek() === '3d') {
                    engine.applyFrameState(draftCamera.peek(), draftObjects.peek());
                } else {
                    engine.applyFrameState(evaluatedStateRef.current.camera, evaluatedStateRef.current.objects);
                }
            }
        };

        void runCapture();
        return () => {
            cutThumbJobIdRef.current += 1;
        };
    }, [vcon.value.cuts, worlds, charSig, editMode.value, isPlaying.value, worldReadyTick.value, resolveWorldBaseUrl, editMode, isPlaying, cutThumbnails, draftCamera, draftObjects]);

    // 確定モード中はタイムラインの評価結果を 3D エンジンへ反映する
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null || editMode.value === '3d') return;
        engine.setEditMode(false);
        engine.applyFrameState(evaluatedState.camera, evaluatedState.objects);
    }, [evaluatedState, editMode.value]);

    // ステージの ResizeObserver と撮影枠の更新 (確定モードは作品アスペクト比の枠ピッタリで描画し画角を編集モードと一致させる)
    useEffect(() => {
        const container = stageContainerRef.current;
        const engine = engineRef.current;
        if (container === null || engine === null) return;
        const syncSize = () => {
            const rect = container.getBoundingClientRect();
            const isEditing3D = editMode.peek() === '3d';
            const aspect = isEditing3D === true ? draftCamera.peek().aspect : projectAspect;
            const frame = computeFinderRect(rect.width, rect.height, aspect || 16 / 9, isEditing3D);
            finderRect.value = frame;
            if (isEditing3D === true) {
                engine.resize(rect.width, rect.height, frame);
            } else {
                engine.resize(frame.width, frame.height, { x: 0, y: 0, width: frame.width, height: frame.height });
            }
        };
        syncSize();
        const observer = new ResizeObserver(syncSize);
        observer.observe(container);
        return () => observer.disconnect();
    }, [editMode, editMode.value, draftCamera, draftCamera.value.aspect, projectAspect, finderRect]);

    // 動画モードカットの <video> 同期 (指定された outSec を越えた部分は最終フレームで停止して保持する)
    useEffect(() => {
        const video = videoRef.current;
        if (video === null || activeCut?.mode !== 'video' || !activeCut.videoSource) return;
        const { inSec, outSec } = activeCut.videoSource;
        const rawTarget = inSec + activeLocalSec;
        const isPastOut = rawTarget >= outSec - 0.02;
        const targetTime = Math.min(rawTarget, outSec);
        if (Math.abs(video.currentTime - targetTime) > 0.12) {
            video.currentTime = targetTime;
        }
        if (isPlaying.value === true && isPastOut === false && video.paused === true) {
            void video.play().catch(() => {});
        } else if ((isPlaying.value === false || isPastOut === true) && video.paused === false) {
            video.pause();
        }
    }, [activeCut, activeLocalSec, isPlaying.value]);

    // BGM トラックの同期再生と REAPER 風フェード音量適用
    useEffect(() => {
        const map = audioElementsRef.current;
        const activeIds = new Set(vcon.value.audioTracks.map((t) => t.id));
        // 削除されたトラックの Audio 要素を片付ける
        for (const [id, el] of map.entries()) {
            if (activeIds.has(id) === false) {
                el.pause();
                map.delete(id);
            }
        }
        for (const track of vcon.value.audioTracks) {
            const src = toProjectFileUrl(track.filePath);
            let el = map.get(track.id);
            if (!el) {
                el = new Audio(src);
                el.preload = 'auto';
                map.set(track.id, el);
            } else if (el.getAttribute('src') !== src) {
                el.src = src;
            }
            const t = currentSec.value;
            const itemLen = Math.max(track.outSec - track.inSec, 0.2);
            const rel = t - track.startSec;
            const isInside = rel >= 0 && rel <= itemLen && track.muted === false;
            if (isPlaying.value === true && isInside === true) {
                const desired = track.inSec + rel;
                if (Math.abs(el.currentTime - desired) > 0.25) {
                    el.currentTime = desired;
                }
                // VCon.json の volume は 0〜400 (%) 基準のため 0〜1 へ正規化する
                let gain = Math.min(Math.max(track.volume / 100, 0), 1);
                if (track.fadeInSec > 0 && rel < track.fadeInSec) {
                    gain *= rel / track.fadeInSec;
                }
                if (track.fadeOutSec > 0 && rel > itemLen - track.fadeOutSec) {
                    gain *= Math.max(0, (itemLen - rel) / track.fadeOutSec);
                }
                el.volume = Math.min(Math.max(gain, 0), 1);
                if (el.paused === true) {
                    void el.play().catch(() => {});
                }
            } else if (el.paused === false) {
                el.pause();
            }
        }
    }, [vcon.value.audioTracks, currentSec.value, isPlaying.value, toProjectFileUrl]);

    // アンマウント時に BGM 再生を停止する
    useEffect(() => () => {
        for (const el of audioElementsRef.current.values()) {
            el.pause();
        }
        audioElementsRef.current.clear();
    }, []);

    // タイムライン再生のフレームループ
    useEffect(() => {
        if (isPlaying.value === false) return;
        let rafId = 0;
        let prev = performance.now();
        const step = (now: number) => {
            const dt = Math.min((now - prev) / 1000, 0.1);
            prev = now;
            const next = currentSec.peek() + dt;
            if (next >= Math.max(cutTimeline.totalSec, 0.2)) {
                currentSec.value = 0;
                isPlaying.value = false;
                return;
            }
            currentSec.value = next;
            rafId = requestAnimationFrame(step);
        };
        rafId = requestAnimationFrame(step);
        return () => cancelAnimationFrame(rafId);
    }, [isPlaying.value, cutTimeline.totalSec, currentSec, isPlaying]);

    /**
     * Undo を実行する
     */
    const handleUndo = useCallback(() => {
        const stack = undoStack.peek();
        if (stack.length === 0) return;
        const previous = stack[stack.length - 1];
        undoStack.value = stack.slice(0, -1);
        redoStack.value = [...redoStack.peek(), vcon.peek()];
        vcon.value = previous;
        const nextRevision = localRevisionRef.current + 1;
        localRevisionRef.current = nextRevision;
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        void persistVConNow(previous, nextRevision);
        onNotify('直前の操作を元に戻しました。');
    }, [undoStack, redoStack, vcon, persistVConNow, onNotify]);

    /**
     * Redo を実行する
     */
    const handleRedo = useCallback(() => {
        const stack = redoStack.peek();
        if (stack.length === 0) return;
        const next = stack[stack.length - 1];
        redoStack.value = stack.slice(0, -1);
        undoStack.value = [...undoStack.peek(), vcon.peek()];
        vcon.value = next;
        const nextRevision = localRevisionRef.current + 1;
        localRevisionRef.current = nextRevision;
        if (saveTimerRef.current !== null) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }
        void persistVConNow(next, nextRevision);
        onNotify('操作をやり直しました。');
    }, [redoStack, undoStack, vcon, persistVConNow, onNotify]);

    /**
     * 3D または 2D の全画面編集モードへ入る (カット ID 省略時は現在選択中のカット)
     *
     * @param explicitCutId 明示指定のカット ID
     */
    const enterEditMode = (explicitCutId?: string) => {
        const targetCut = explicitCutId !== undefined
            ? vcon.peek().cuts.find((c) => c.id === explicitCutId) ?? null
            : selectedCut;
        if (targetCut === null || isDesktop === false) return;
        selectedCutId.value = targetCut.id;
        isPlaying.value = false;
        const targetFrame = targetCut.frames.find((f) => f.id === selectedFrameId.value) ?? targetCut.frames[0];
        if (!targetFrame) return;
        editingTargetRef.current = { cutId: targetCut.id, frameId: targetFrame.id };
        selectedFrameId.value = targetFrame.id;
        if (targetCut.mode === '3d') {
            draft3DFrames.value = targetCut.frames.map((frame) => ({
                ...frame,
                camera: frame.camera ? { ...frame.camera, position: [...frame.camera.position], target: [...frame.camera.target] } : undefined,
                objects: frame.objects ? { ...frame.objects } : undefined,
            }));
            const cam = { ...serializedToPrevisCamera(targetFrame.camera), aspect: projectAspect };
            const objs = { ...worldDefaultPoses, ...(targetFrame.objects ?? {}) };
            draftCamera.value = cam;
            draftObjects.value = objs;
            editMode.value = '3d';
            const engine = engineRef.current;
            if (engine !== null) {
                engine.setEditMode(true);
                engine.applyFrameState(cam, objs);
            }
        } else if (targetCut.mode === '2d') {
            draftLayers2D.value = [...(targetFrame.layers2d ?? [])];
            draftCanvasBg.value = targetFrame.canvasBg ?? 'black';
            editMode.value = '2d';
        }
    };

    /**
     * 3D 編集モードのまま、現在編集中のカメラと配置をドラフト配列へ退避する
     *
     * @returns 最新化済みのドラフトフレーム配列
     */
    const snapshotCurrent3DDraftFrame = (): VConFrameData[] => {
        const opened = editingTargetRef.current;
        const currentList = draft3DFrames.peek();
        if (opened === null) return currentList;
        const engine = engineRef.current;
        const latestObjects = engine ? engine.captureObjectPoses() : draftObjects.peek();
        const serializedCam = previsCameraToSerialized(draftCamera.peek());
        const nextList = currentList.map((frame) => (
            frame.id === opened.frameId
                ? { ...frame, camera: serializedCam, objects: latestObjects }
                : frame
        ));
        draft3DFrames.value = nextList;
        return nextList;
    };

    /**
     * 3D 編集モードを抜けずに別のキーフレームへ切り替える (確定前はすべて破棄可能)
     *
     * @param nextFrameId 切り替え先のキーフレーム ID
     */
    const switchEditing3DFrame = (nextFrameId: string) => {
        const opened = editingTargetRef.current;
        if (editMode.peek() !== '3d' || opened === null || opened.frameId === nextFrameId) return;
        const updatedList = snapshotCurrent3DDraftFrame();
        const nextFrame = updatedList.find((frame) => frame.id === nextFrameId);
        if (nextFrame === undefined) return;
        editingTargetRef.current = { cutId: opened.cutId, frameId: nextFrame.id };
        selectedFrameId.value = nextFrame.id;
        const cam = { ...serializedToPrevisCamera(nextFrame.camera), aspect: projectAspect };
        const objs = { ...worldDefaultPoses, ...(nextFrame.objects ?? {}) };
        draftCamera.value = cam;
        draftObjects.value = objs;
        engineRef.current?.applyFrameState(cam, objs);
    };

    /**
     * 3D 編集モードのまま新しいキーフレームをドラフトへ追加して編集対象にする
     */
    const addEditing3DFrame = () => {
        const opened = editingTargetRef.current;
        if (editMode.peek() !== '3d' || opened === null) return;
        const targetCut = vcon.peek().cuts.find((c) => c.id === opened.cutId);
        if (targetCut === undefined) return;
        const updatedList = snapshotCurrent3DDraftFrame();
        // 既存キーと重ならない時刻 (末尾付近または最大区間の真ん中) を自動で選ぶ
        const sorted = [...updatedList].sort((a, b) => a.offsetSec - b.offsetSec);
        let candidateOffset = Math.max(0.25, Math.round(targetCut.durationSec * 0.5 * 24) / 24);
        if (sorted.some((frame) => Math.abs(frame.offsetSec - candidateOffset) < 0.12)) {
            const nearEnd = Math.max(0.25, Math.round(Math.max(0.25, targetCut.durationSec - 0.25) * 24) / 24);
            candidateOffset = sorted.some((frame) => Math.abs(frame.offsetSec - nearEnd) < 0.12)
                ? Math.round((sorted[sorted.length - 1].offsetSec + targetCut.durationSec) * 0.5 * 24) / 24
                : nearEnd;
        }
        const engine = engineRef.current;
        const latestObjects = engine ? engine.captureObjectPoses() : draftObjects.peek();
        const newFrame: VConFrameData = {
            id: `frm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            offsetSec: Math.min(Math.max(0.1, candidateOffset), Math.max(0.1, targetCut.durationSec)),
            easing: 'ease-in-out',
            camera: previsCameraToSerialized(draftCamera.peek()),
            objects: latestObjects,
            layers2d: [],
            canvasBg: 'black',
        };
        const nextList = [...updatedList, newFrame].sort((a, b) => a.offsetSec - b.offsetSec);
        draft3DFrames.value = nextList;
        editingTargetRef.current = { cutId: opened.cutId, frameId: newFrame.id };
        selectedFrameId.value = newFrame.id;
        onNotify(`${newFrame.offsetSec.toFixed(2)}s のキーフレームを編集ドラフトへ追加しました。`);
    };

    /**
     * 編集モードの変更を編集開始時のキーフレームへ確定反映する
     */
    const commitEditMode = () => {
        const opened = editingTargetRef.current;
        const currentDoc = vcon.peek();
        const targetCut = (opened ? currentDoc.cuts.find((c) => c.id === opened.cutId) : null) ?? selectedCut;
        const targetFrame = targetCut
            ? ((opened ? targetCut.frames.find((f) => f.id === opened.frameId) : null)
                ?? targetCut.frames.find((f) => f.id === selectedFrameId.value)
                ?? targetCut.frames[0]
                ?? null)
            : null;
        if (targetCut === null || (editMode.value !== '3d' && targetFrame === null)) {
            editingTargetRef.current = null;
            draft3DFrames.value = [];
            engineRef.current?.setEditMode(false);
            editMode.value = 'none';
            onNotify('対象のキーフレームが見つからなくなったため確定を取りやめました。');
            return;
        }
        const targetCutId = targetCut.id;
        if (editMode.value === '3d') {
            const finalizedFrames = snapshotCurrent3DDraftFrame();
            editingTargetRef.current = null;
            draft3DFrames.value = [];
            commitVConChange((prev) => ({
                ...prev,
                cuts: prev.cuts.map((cut) => (cut.id === targetCutId ? { ...cut, frames: finalizedFrames } : cut)),
            }));
            engineRef.current?.setEditMode(false);
            onNotify('3D 構図をキーフレームへ確定保存しました。');
        } else if (editMode.value === '2d' && targetFrame !== null) {
            editingTargetRef.current = null;
            const targetFrameId = targetFrame.id;
            const nextLayers = [...draftLayers2D.peek()];
            const nextBg = draftCanvasBg.peek();
            commitVConChange((prev) => ({
                ...prev,
                cuts: prev.cuts.map((cut) => {
                    if (cut.id !== targetCutId) return cut;
                    return {
                        ...cut,
                        frames: cut.frames.map((frame) => (
                            frame.id === targetFrameId
                                ? { ...frame, layers2d: nextLayers, canvasBg: nextBg }
                                : frame
                        )),
                    };
                }),
            }));
            onNotify('2D 配置をキーフレームへ確定保存しました。');
        }
        editMode.value = 'none';
    };

    /**
     * 編集モードの変更を破棄して元の状態へ戻す (直前の編集内容を退避し、スナックバーから編集へ戻せるようにする)
     */
    const discardEditMode = () => {
        const prevMode = editMode.peek();
        const prevTarget = editingTargetRef.current;
        const prev3DFrames = prevMode === '3d' ? snapshotCurrent3DDraftFrame() : [];
        const prevCamera = { ...draftCamera.peek(), position: [...draftCamera.peek().position] as [number, number, number] };
        const prevObjects = { ...draftObjects.peek() };
        const prevLayers2D = [...draftLayers2D.peek()];
        const prevCanvasBg = draftCanvasBg.peek();

        editingTargetRef.current = null;
        draft3DFrames.value = [];
        engineRef.current?.setEditMode(false);
        editMode.value = 'none';

        void showSnackbar('info', '編集中の変更を破棄しました。', {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: prevMode !== 'none' && prevTarget !== null ? [{
                label: '編集へ戻る',
                icon: 'material-symbols:undo',
                onPress: () => {
                    selectedCutId.value = prevTarget.cutId;
                    selectedFrameId.value = prevTarget.frameId;
                    editingTargetRef.current = prevTarget;
                    if (prevMode === '3d') {
                        draft3DFrames.value = prev3DFrames;
                        draftCamera.value = prevCamera;
                        draftObjects.value = prevObjects;
                        editMode.value = '3d';
                        const engine = engineRef.current;
                        if (engine !== null) {
                            engine.setEditMode(true);
                            engine.applyFrameState(prevCamera, prevObjects);
                        }
                    } else if (prevMode === '2d') {
                        draftLayers2D.value = prevLayers2D;
                        draftCanvasBg.value = prevCanvasBg;
                        editMode.value = '2d';
                    }
                },
            }] : undefined,
        });
    };

    // グローバルキーボードショートカット
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target;
            // 入力欄・モーダル・メニュー操作中はスタジオ側のショートカットを奪わない
            if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return;

            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
                event.preventDefault();
                if (event.shiftKey) handleRedo();
                else handleUndo();
                return;
            }
            if (editMode.peek() !== 'none') {
                if (event.key === 'Escape') {
                    // 3D/2D 編集中の誤打鍵で作業が消えないよう、Escape 単体では破棄せず操作先を案内する
                    event.preventDefault();
                    onNotify('編集中です。変更を破棄するには下の「破棄」ボタンを押してください。');
                } else if (editMode.peek() === '3d' && event.key.toLowerCase() === 'w') {
                    transformMode.value = 'translate';
                    engineRef.current?.setTransformMode('translate');
                } else if (editMode.peek() === '3d' && event.key.toLowerCase() === 'e') {
                    transformMode.value = 'rotate';
                    engineRef.current?.setTransformMode('rotate');
                }
                return;
            }
            if (event.code === 'Space') {
                // ボタンやリンクにフォーカスがあるときはキーボード操作を優先する
                if (target instanceof Element && target.closest('button, a, [role="button"]')) return;
                event.preventDefault();
                isPlaying.value = !isPlaying.peek();
            } else if (event.code === 'Home') {
                event.preventDefault();
                currentSec.value = 0;
            } else if (event.code === 'ArrowRight') {
                event.preventDefault();
                currentSec.value = Math.min(cutTimeline.totalSec, Math.round((currentSec.peek() + 1 / 24) * 24) / 24);
            } else if (event.code === 'ArrowLeft') {
                event.preventDefault();
                currentSec.value = Math.max(0, Math.round((currentSec.peek() - 1 / 24) * 24) / 24);
            } else if (event.code === 'KeyJ') {
                event.preventDefault();
                currentSec.value = Math.max(0, Math.round((currentSec.peek() - 5) * 24) / 24);
            } else if (event.code === 'KeyL') {
                event.preventDefault();
                currentSec.value = Math.min(cutTimeline.totalSec, Math.round((currentSec.peek() + 5) * 24) / 24);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    });

    /**
     * カットを選択する (Shift 押下時は連続範囲を選択してマルチカット生成対象にする)
     *
     * @param cutId 選択するカット ID
     * @param isRangeSelect Shift 範囲選択か
     */
    const handleSelectCut = (cutId: string, isRangeSelect: boolean) => {
        const cuts = vcon.peek().cuts;
        if (isRangeSelect === true && selectedCutId.peek() !== null) {
            const a = cuts.findIndex((c) => c.id === selectedCutId.peek());
            const b = cuts.findIndex((c) => c.id === cutId);
            if (a !== -1 && b !== -1) {
                const start = Math.min(a, b);
                const end = Math.max(a, b);
                rangeCutIds.value = cuts.slice(start, end + 1).map((c) => c.id);
                return;
            }
        }
        selectedCutId.value = cutId;
        rangeCutIds.value = [cutId];
        const cut = cuts.find((c) => c.id === cutId);
        selectedFrameId.value = cut?.frames[0]?.id ?? null;
    };

    /**
     * 指定カット一覧に含まれる 3D カットの描画フレームを撮影して返す (完了後に必ず元のワールドと姿勢へ戻す)
     *
     * @param ids 書き出し対象のカット ID 一覧
     * @returns 3D カットごとの描画画像と表示秒数
     */
    const capture3DCutBlobs = async (ids: string[]): Promise<{ cutId: string; durationSec: number; blob: Blob }[]> => {
        const engine = engineRef.current;
        if (engine === null) return [];
        const { width, height } = vcon.peek().resolution;
        const outW = Math.max(width, 320);
        const outH = Math.max(height, 320);
        let loadedWorldId: string | null = activeWorldRef.current?.id ?? null;
        let didSwitchWorld = false;
        const blobs: { cutId: string; durationSec: number; blob: Blob }[] = [];
        try {
            for (const id of ids) {
                const cut = vcon.peek().cuts.find((c) => c.id === id);
                if (!cut || cut.mode !== '3d') continue;
                const cutWorld = worlds.find((w) => w.id === cut.worldId) ?? worlds[0] ?? null;
                const targetWorldId = cutWorld?.id ?? null;
                if (loadedWorldId !== targetWorldId) {
                    await engine.loadWorld(cutWorld, resolveWorldBaseUrl(cutWorld));
                    loadedWorldId = targetWorldId;
                    didSwitchWorld = true;
                }
                const defaultPoses = buildWorldDefaultPoses(cutWorld);
                const hasCameraOrObjectMotion = cut.frames.length > 1;
                if (hasCameraOrObjectMotion === false) {
                    const state = evaluateCutFramesAtTime(cut.frames, 0, defaultPoses);
                    engine.applyFrameState(state.camera, state.objects);
                    const blob = await engine.captureShotBlob(outW, outH);
                    blobs.push({ cutId: cut.id, durationSec: cut.durationSec, blob });
                } else {
                    // 複数キーフレームを持つ 3D カットは最大 6fps (上限 24 枚) で補間サンプリングし、カメラワークを MP4 へ焼き込む
                    const sampleCount = Math.min(24, Math.max(2, Math.round(cut.durationSec * 6)));
                    const stepSec = cut.durationSec / sampleCount;
                    for (let step = 0; step < sampleCount; step++) {
                        const sampleTime = Math.min(cut.durationSec, (step + 0.5) * stepSec);
                        const state = evaluateCutFramesAtTime(cut.frames, sampleTime, defaultPoses);
                        engine.applyFrameState(state.camera, state.objects);
                        const blob = await engine.captureShotBlob(outW, outH);
                        blobs.push({ cutId: cut.id, durationSec: stepSec, blob });
                    }
                }
            }
            return blobs;
        } finally {
            const currentWorld = activeWorldRef.current;
            if (didSwitchWorld === true && loadedWorldId !== (currentWorld?.id ?? null)) {
                await engine.loadWorld(currentWorld, resolveWorldBaseUrl(currentWorld));
            }
            engine.applyFrameState(evaluatedStateRef.current.camera, evaluatedStateRef.current.objects);
        }
    };

    /**
     * 選択カット範囲をプリビズ動画として書き出し新規生成セッションへ送る
     */
    const handleSendRangeToSession = async () => {
        const ids = rangeCutIds.peek();
        if (ids.length === 0 || isExporting.value === true) return;
        isExporting.value = true;
        try {
            // 未送信の編集内容があれば先に正本へ確定させてから書き出す
            await flushPendingSave();
            const blobs = await capture3DCutBlobs(ids);
            await onExportMulticutToSession({ cutIds: ids, blobs });
        } finally {
            isExporting.value = false;
        }
    };

    /**
     * Vコンテ全体を1本のプリビズ MP4 動画として書き出す
     */
    const handleRunExportAllVideo = async () => {
        const allIds = vcon.peek().cuts.map((c) => c.id);
        if (allIds.length === 0 || onExportAllVideo === undefined || isExportingVideo.value === true) return;
        isExportingVideo.value = true;
        try {
            await flushPendingSave();
            const blobs = await capture3DCutBlobs(allIds);
            await onExportAllVideo({ cutIds: allIds, blobs });
        } finally {
            isExportingVideo.value = false;
        }
    };

    // 選択中オブジェクトがキャラなら姿勢を返す
    const selectedCharMeta = useMemo(() => {
        if (selectedObjectId.value === null || activeWorld === null) return null;
        const ch = activeWorld.characters.find((item) => item.id === selectedObjectId.value);
        if (!ch) return null;
        const pose = draftObjects.value[ch.id]?.pose ?? ch.pose;
        return { id: ch.id, label: ch.characterName, pose };
    }, [selectedObjectId.value, activeWorld, draftObjects.value]);

    // 現在の仮セリフ
    const activeDialogueText = activeCut?.dialogues[0]?.text ?? '';

    /**
     * カットを指定 ID 順へ並び替える (絵コンテ・タイムライン共通)
     *
     * @param cutIds 新しい順番のカット ID 配列
     */
    const handleReorderCuts = useCallback((cutIds: string[]) => {
        commitVConChange((prev) => {
            const byId = new Map(prev.cuts.map((c) => [c.id, c]));
            const ordered = cutIds.map((id) => byId.get(id)).filter((c): c is VConCutItem => c !== undefined);
            if (ordered.length !== prev.cuts.length) return prev;
            return { ...prev, cuts: ordered };
        });
    }, [commitVConChange]);

    /**
     * 指定カットを直後に複製する
     *
     * @param cutId 複製元のカット ID
     */
    const handleDuplicateCut = useCallback((cutId: string) => {
        commitVConChange((prev) => {
            const idx = prev.cuts.findIndex((c) => c.id === cutId);
            if (idx === -1) return prev;
            const orig = prev.cuts[idx];
            const dup: VConCutItem = {
                ...orig,
                id: `cut_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                title: `${orig.title} (複製)`,
                frames: orig.frames.map((f) => ({ ...f, id: `frm_${Math.random().toString(36).slice(2, 8)}` })),
            };
            const copy = [...prev.cuts];
            copy.splice(idx + 1, 0, dup);
            return { ...prev, cuts: copy };
        });
    }, [commitVConChange]);

    /**
     * 指定カットを削除する (最後の1件は残し、スナックバーから元に戻せるようにする)
     *
     * @param cutId 削除するカット ID
     */
    const handleDeleteCut = useCallback((cutId: string) => {
        const currentCuts = vcon.peek().cuts;
        if (currentCuts.length <= 1) return;
        const target = currentCuts.find((c) => c.id === cutId);
        const targetIndex = currentCuts.findIndex((c) => c.id === cutId);
        const targetLabel = target ? `C${String(targetIndex + 1).padStart(2, '0')} ${target.title || '無題カット'}` : 'カット';
        commitVConChange((prev) => {
            if (prev.cuts.length <= 1) return prev;
            return { ...prev, cuts: prev.cuts.filter((c) => c.id !== cutId) };
        });
        void showSnackbar('info', `「${targetLabel}」を削除しました。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: [{
                label: '元に戻す',
                icon: 'material-symbols:undo',
                onPress: handleUndo,
            }],
        });
    }, [vcon, commitVConChange, handleUndo]);

    /**
     * プロジェクトのアスペクト比を変更し、3D カメラと 2D キャンバスへ即時反映する (FPS は常に 24fps 固定)
     *
     * @param preset 選んだアスペクト比プリセット
     */
    const handleSelectProjectAspect = useCallback((preset: VConAspectPreset) => {
        commitVConChange((prev) => ({
            ...prev,
            fps: 24,
            resolution: { width: preset.width, height: preset.height },
            cuts: prev.cuts.map((cut) => ({
                ...cut,
                frames: cut.frames.map((frame) => (
                    frame.camera !== undefined ? { ...frame, camera: { ...frame.camera, aspect: preset.ratio } } : frame
                )),
            })),
        }));
        onNotify(`プロジェクトのアスペクト比を ${preset.id} (24fps) に変更しました。`);
    }, [commitVConChange, onNotify]);

    /**
     * .ymmp 土台を loading 状態付きで書き出す
     */
    const handleRunExportYmmp = useCallback(async () => {
        if (isExportingYmmp.value === true) return;
        isExportingYmmp.value = true;
        try {
            await flushPendingSave();
            await onExportYmmp();
        } finally {
            isExportingYmmp.value = false;
        }
    }, [flushPendingSave, onExportYmmp, isExportingYmmp]);

    /**
     * 確定プレビュー中の 3D スナップを 03_Previs/Exports へ保存する
     */
    const handleCaptureCurrentStageSnapshot = useCallback(async () => {
        const engine = engineRef.current;
        if (engine === null || isExporting.value === true) return;
        isExporting.value = true;
        try {
            const { width, height } = vcon.peek().resolution;
            const blob = await engine.captureShotBlob(width, height);
            await onCaptureSnapshot(blob, activeCut?.title ?? 'Previs');
        } finally {
            isExporting.value = false;
        }
    }, [vcon, activeCut?.title, onCaptureSnapshot, isExporting]);

    // ステージ右クリックメニュー項目
    const stageMenuItems: ContextMenuItem[] = [
        ...(isDesktop === true && (selectedCut?.mode === '3d' || selectedCut?.mode === '2d') ? [{
            key: 'edit-stage',
            label: selectedCut.mode === '3d' ? '3D 編集モードを開く' : '2D 配置を編集',
            icon: selectedCut.mode === '3d' ? 'material-symbols:view-in-ar' : 'solar:gallery-edit-linear',
            onAction: () => enterEditMode(),
        }] : []),
        ...(activeCut?.mode === '3d' ? [{
            key: 'capture-snap',
            label: '現在の構図スナップを保存',
            icon: 'solar:camera-square-linear',
            isDisabled: isExporting.value === true,
            onAction: () => { void handleCaptureCurrentStageSnapshot(); },
        }] : []),
        ...(activeCut?.mode === 'video' && activeCut.videoSource !== undefined ? [{
            key: 'quick-mat',
            label: 'このフレームを切り出し・加工',
            icon: 'solar:magic-stick-3-linear',
            onAction: () => {
                quickMaterialTarget.value = {
                    filePath: activeCut.videoSource!.filePath,
                    sec: activeCut.videoSource!.inSec + activeLocalSec,
                };
            },
        }] : []),
        {
            key: 'toggle-overlay',
            label: isOverlayTextVisible.value === true ? 'シーン説明・仮セリフを非表示' : 'シーン説明・仮セリフを表示',
            icon: 'material-symbols:subtitles-outline',
            onAction: () => { isOverlayTextVisible.value = !isOverlayTextVisible.value; },
        },
        {
            key: 'project-settings',
            label: `プロジェクト設定 (${projectAspectPresetId} · 24fps)`,
            icon: 'solar:settings-linear',
            onAction: () => { isProjectSettingsOpen.value = true; },
        },
    ];

    return (
        <div className={styles['vcon-studio']}>
            {/* トップバー (OOUI 準拠: 左にペイン開閉・作品名・アスペクト設定、右に Undo/Redo・管理メニュー・右ペイン開閉) */}
            <header className={styles['vcon-studio__header']}>
                <div className={styles['vcon-studio__head-left']}>
                    {isDesktop === true && (
                        <Tooltip content={isStoryboardOpen.value === true ? '絵コンテペインを畳む' : '絵コンテペインを開く'}>
                            <button
                                type="button"
                                className={[styles['vcon-studio__icon-btn'], isStoryboardOpen.value === true ? styles['vcon-studio__icon-btn--on'] : ''].join(' ')}
                                aria-label={isStoryboardOpen.value === true ? '絵コンテペインを畳む' : '絵コンテペインを開く'}
                                aria-pressed={isStoryboardOpen.value}
                                onClick={() => { isStoryboardOpen.value = !isStoryboardOpen.value; }}
                            >
                                <Icon icon={isStoryboardOpen.value === true ? 'material-symbols:left-panel-close' : 'material-symbols:left-panel-open'} width={18} />
                            </button>
                        </Tooltip>
                    )}
                    <ProjectSwitcherButton
                        projectId={projectId}
                        projectName={projectName}
                        compact={isDesktop === false}
                    />
                    <Tooltip content="アスペクト比 (16:9 / 3:4 / 9:16) などのプロジェクト設定を開く">
                        <button
                            type="button"
                            className={styles['vcon-studio__aspect-btn']}
                            onClick={() => { isProjectSettingsOpen.value = true; }}
                        >
                            <Icon icon="solar:monitor-smartphone-linear" width={14} />
                            <span>{projectAspectPresetId} · 24fps</span>
                        </button>
                    </Tooltip>
                </div>

                <div className={styles['vcon-studio__head-actions']}>
                    {isDesktop === true && (
                        <>
                            <Tooltip content="元に戻す (Ctrl+Z)">
                                <button
                                    type="button"
                                    className={styles['vcon-studio__icon-btn']}
                                    disabled={undoStack.value.length === 0}
                                    aria-label="元に戻す"
                                    onClick={handleUndo}
                                >
                                    <Icon icon="material-symbols:undo" width={18} />
                                </button>
                            </Tooltip>
                            <Tooltip content="やり直す (Ctrl+Shift+Z)">
                                <button
                                    type="button"
                                    className={styles['vcon-studio__icon-btn']}
                                    disabled={redoStack.value.length === 0}
                                    aria-label="やり直す"
                                    onClick={handleRedo}
                                >
                                    <Icon icon="material-symbols:redo" width={18} />
                                </button>
                            </Tooltip>
                            <Dropdown placement="bottom-end">
                                <DropdownTrigger>
                                    <button
                                        type="button"
                                        className={styles['vcon-studio__btn']}
                                        disabled={isExportingYmmp.value === true || isExportingVideo.value === true}
                                    >
                                        <Icon
                                            icon={isExportingYmmp.value === true || isExportingVideo.value === true ? 'svg-spinners:ring-resize' : 'solar:export-linear'}
                                            width={16}
                                        />
                                        <span>{isExportingYmmp.value === true || isExportingVideo.value === true ? '書き出し中...' : '書き出し'}</span>
                                        <Icon icon="solar:alt-arrow-down-linear" width={12} />
                                    </button>
                                </DropdownTrigger>
                                <DropdownMenu
                                    aria-label="Vコンテの書き出し"
                                    onAction={(key) => {
                                        if (key === 'mp4') {
                                            void handleRunExportAllVideo();
                                        } else if (key === 'ymmp') {
                                            void handleRunExportYmmp();
                                        }
                                    }}
                                >
                                    <DropdownItem
                                        key="mp4"
                                        isDisabled={onExportAllVideo === undefined || vcon.value.cuts.length === 0 || isExportingVideo.value === true}
                                        description="全カット＋BGM を1本のプリビズ動画として 03_Previs/Exports/ へ保存"
                                        startContent={<Icon icon="solar:videocamera-record-linear" width={17} />}
                                    >
                                        Vコンテ全体 MP4 を書き出し
                                    </DropdownItem>
                                    <DropdownItem
                                        key="ymmp"
                                        isDisabled={isExportingYmmp.value === true}
                                        description="01_Project/ へ YMM4 プロジェクト土台を書き出す"
                                        startContent={<Icon icon="solar:file-send-linear" width={17} />}
                                    >
                                        YMM4 土台 (.ymmp) を書き出し
                                    </DropdownItem>
                                </DropdownMenu>
                            </Dropdown>
                            <Dropdown placement="bottom-end">
                                <DropdownTrigger>
                                    <button type="button" className={styles['vcon-studio__btn']}>
                                        <Icon icon="solar:settings-linear" width={16} />
                                        <span>設定</span>
                                        <Icon icon="solar:alt-arrow-down-linear" width={12} />
                                    </button>
                                </DropdownTrigger>
                                <DropdownMenu
                                    aria-label="Vコンテの設定"
                                    onAction={(key) => {
                                        if (key === 'project-settings') {
                                            isProjectSettingsOpen.value = true;
                                        } else if (key === 'characters') {
                                            isCharModalOpen.value = true;
                                        }
                                    }}
                                >
                                    <DropdownItem key="project-settings" description="アスペクト比 (16:9 / 3:4 / 9:16) · 24fps 固定" startContent={<Icon icon="solar:monitor-smartphone-linear" width={17} />}>
                                        プロジェクト設定
                                    </DropdownItem>
                                    <DropdownItem key="characters" description="積み木棒人間の身長・頭身・識別色" startContent={<Icon icon="solar:user-id-linear" width={17} />}>
                                        キャラクター設定
                                    </DropdownItem>
                                </DropdownMenu>
                            </Dropdown>
                            <Tooltip content={isSessionDrawerOpen.value === true ? '動画当て込みペインを閉じる' : '動画当て込みペインを開く'}>
                                <button
                                    type="button"
                                    className={[styles['vcon-studio__btn'], isSessionDrawerOpen.value === true ? styles['vcon-studio__btn--on'] : ''].join(' ')}
                                    aria-pressed={isSessionDrawerOpen.value}
                                    onClick={() => { isSessionDrawerOpen.value = !isSessionDrawerOpen.value; }}
                                >
                                    <Icon icon={isSessionDrawerOpen.value === true ? 'material-symbols:right-panel-close' : 'material-symbols:right-panel-open'} width={16} />
                                    <span>動画当て込み</span>
                                </button>
                            </Tooltip>
                        </>
                    )}
                </div>
            </header>

            <div className={styles['vcon-studio__body']}>
                {/* 左ペイン: スライド開閉＋ドラッグリサイズ対応の絵コンテペイン (PC) */}
                {isDesktop === true && (
                    <div
                        className={[
                            styles['vcon-studio__side-pane'],
                            styles['vcon-studio__side-pane--left'],
                            isStoryboardOpen.value === false ? styles['vcon-studio__side-pane--collapsed'] : '',
                            isResizingPane.value === true ? styles['vcon-studio__side-pane--resizing'] : '',
                        ].join(' ')}
                        style={{ width: isStoryboardOpen.value === true ? storyboardWidth.value : 0 }}
                        aria-hidden={isStoryboardOpen.value === false ? true : undefined}
                    >
                        <div className={styles['vcon-studio__side-inner']} style={{ width: storyboardWidth.value }}>
                            <StoryboardPane
                                projectFolderPath={projectFolderPath}
                                cuts={vcon.value.cuts}
                                worlds={worlds}
                                cutThumbnails={cutThumbnails.value}
                                selectedCutId={selectedCutId.value}
                                rangeCutIds={rangeCutIds.value}
                                onSelectCut={(cutId, isRange) => {
                                    handleSelectCut(cutId, isRange);
                                    const found = cutTimeline.list.find((e) => e.cut.id === cutId);
                                    if (found) currentSec.value = found.startSec;
                                }}
                                onUpdateCut={(cutId, patch) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (c.id === cutId ? { ...c, ...patch } : c)),
                                    }));
                                }}
                                onReorderCuts={handleReorderCuts}
                                onMoveCut={(cutId, dir) => {
                                    commitVConChange((prev) => {
                                        const idx = prev.cuts.findIndex((c) => c.id === cutId);
                                        const nextIdx = idx + dir;
                                        if (idx === -1 || nextIdx < 0 || nextIdx >= prev.cuts.length) return prev;
                                        const copy = [...prev.cuts];
                                        const [moved] = copy.splice(idx, 1);
                                        copy.splice(nextIdx, 0, moved);
                                        return { ...prev, cuts: copy };
                                    });
                                }}
                                onDuplicateCut={handleDuplicateCut}
                                onDeleteCut={handleDeleteCut}
                                onAddCut={(mode) => {
                                    const created = createDefaultCut(mode, vcon.peek().cuts.length + 1);
                                    commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                                    selectedCutId.value = created.id;
                                    rangeCutIds.value = [created.id];
                                    selectedFrameId.value = created.frames[0].id;
                                }}
                                onEnterEditMode={(cutId) => enterEditMode(cutId)}
                            />
                        </div>
                        {isStoryboardOpen.value === true && (
                            <ListPaneResizeHandle
                                edge="right"
                                widthPx={storyboardWidth.value}
                                minWidthPx={220}
                                maxWidthPx={520}
                                restMinWidthPx={480}
                                ariaLabel="絵コンテペインの幅を調整"
                                onDraggingChange={(dragging) => { isResizingPane.value = dragging; }}
                                onWidthChange={(widthPx) => { storyboardWidth.value = widthPx; }}
                                onWidthCommit={(widthPx) => onCommitLayout?.({ 'vcon-storyboard': widthPx })}
                            />
                        )}
                    </div>
                )}

                {/* 中央: 上ステージ + 上下リサイズハンドル + 下タイムライン */}
                <main className={styles['vcon-studio__center']}>
                    <div
                        ref={stageContainerRef}
                        className={[
                            styles['vcon-studio__stage'],
                            editMode.value !== 'none' ? styles['vcon-studio__stage--fullscreen'] : '',
                        ].join(' ')}
                        onContextMenu={(e) => {
                            if (editMode.value !== 'none') return;
                            e.preventDefault();
                            stageMenu.value = { x: e.clientX, y: e.clientY };
                        }}
                    >
                        {/* 3D Canvas (確定モードは作品アスペクト比の枠ピッタリで描画し編集モードの画角と一致させる) */}
                        <canvas
                            ref={canvasRef}
                            className={[
                                styles['vcon-studio__canvas'],
                                activeCut?.mode === '3d' ? '' : styles['vcon-studio__canvas--hidden'],
                                editMode.value === 'none' && activeCut?.mode === '3d' ? styles['vcon-studio__canvas--framed'] : '',
                            ].join(' ')}
                            style={editMode.value === 'none' && activeCut?.mode === '3d'
                                ? { width: `${finderRect.value.width}px`, height: `${finderRect.value.height}px` }
                                : undefined}
                        />

                        {/* 3D ファインダーオーバーレイ */}
                        {activeCut?.mode === '3d' && (
                            <PrevisFinderOverlay
                                camera={editMode.value === '3d' ? draftCamera.value : evaluatedState.camera}
                                frame={finderRect.value}
                                readout={readout.value}
                                guides={guides.value}
                                reference={referenceOverlay.value}
                                isEditMode={editMode.value === '3d'}
                            />
                        )}

                        {/* 2D コンテキャンバス */}
                        {activeCut?.mode === '2d' && (
                            <Canvas2DEditor
                                projectFolderPath={projectFolderPath}
                                layers={editMode.value === '2d' ? draftLayers2D.value : evaluatedState.layers2d}
                                canvasBg={editMode.value === '2d' ? draftCanvasBg.value : evaluatedState.canvasBg}
                                aspectRatio={vcon.value.resolution.width / Math.max(vcon.value.resolution.height, 1)}
                                isEditMode={editMode.value === '2d'}
                                availableImages={availableImages}
                                onChangeLayers={(next) => { draftLayers2D.value = next; }}
                                onChangeCanvasBg={(bg) => { draftCanvasBg.value = bg; }}
                                onCommit={commitEditMode}
                                onDiscard={discardEditMode}
                            />
                        )}

                        {/* 動画カット再生 */}
                        {activeCut?.mode === 'video' && activeCut.videoSource && (
                            <video
                                ref={videoRef}
                                className={styles['vcon-studio__video']}
                                src={toProjectFileUrl(activeCut.videoSource.filePath)}
                                muted={activeCut.videoSource.muted}
                                playsInline
                                disableRemotePlayback
                            />
                        )}

                        {/* 字コンテ / 黒カット / カット 0 件ガイド */}
                        {(activeCut?.mode === 'text' || activeCut?.mode === 'blank' || activeCut === null) && (
                            <div className={styles['vcon-studio__text-stage']}>
                                {activeCut?.mode === 'text' && (
                                    <div className={styles['vcon-studio__text-card']}>
                                        <span className={styles['vcon-studio__text-label']}>{activeCut.title}</span>
                                        <p>{activeCut.sceneDescription || '左の絵コンテペインにシーン説明を書くとここに表示されます'}</p>
                                    </div>
                                )}
                                {activeCut === null && (
                                    <div className={styles['vcon-studio__empty-guide']}>
                                        <Icon icon="solar:clapperboard-edit-linear" width={36} className={styles['vcon-studio__empty-icon']} />
                                        <p className={styles['vcon-studio__empty-title']}>まだカットがありません</p>
                                        <p className={styles['vcon-studio__empty-desc']}>
                                            字コンテ・3D プリビズ・2D コンテ・生成動画のどれからでも始められます。
                                        </p>
                                        <div className={styles['vcon-studio__empty-actions']}>
                                            <button
                                                type="button"
                                                className={[styles['vcon-studio__btn'], styles['vcon-studio__btn--primary']].join(' ')}
                                                onClick={() => {
                                                    const created = createDefaultCut('3d', 1);
                                                    commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                                                    selectedCutId.value = created.id;
                                                    rangeCutIds.value = [created.id];
                                                }}
                                            >
                                                <Icon icon="material-symbols:view-in-ar" width={16} />
                                                <span>3D プリビズから始める</span>
                                            </button>
                                            <button
                                                type="button"
                                                className={styles['vcon-studio__btn']}
                                                onClick={() => {
                                                    const created = createDefaultCut('text', 1);
                                                    commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                                                    selectedCutId.value = created.id;
                                                    rangeCutIds.value = [created.id];
                                                }}
                                            >
                                                <Icon icon="material-symbols:notes" width={16} />
                                                <span>字コンテから始める</span>
                                            </button>
                                            <button
                                                type="button"
                                                className={styles['vcon-studio__btn']}
                                                onClick={() => {
                                                    const created = createDefaultCut('2d', 1);
                                                    commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                                                    selectedCutId.value = created.id;
                                                    rangeCutIds.value = [created.id];
                                                }}
                                            >
                                                <Icon icon="solar:gallery-linear" width={16} />
                                                <span>2D コンテから始める</span>
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 確定モード時: 上部シーン説明・下部仮セリフオーバーレイ + 右上ステージ操作 + 右下編集/素材ボタン */}
                        {editMode.value === 'none' && (
                            <>
                                {isOverlayTextVisible.value === true && activeCut !== null && activeCut.sceneDescription.trim() !== '' && (
                                    <div className={styles['vcon-studio__overlay-top']}>
                                        <span>{activeCut.sceneDescription}</span>
                                    </div>
                                )}
                                {isOverlayTextVisible.value === true && activeDialogueText.trim() !== '' && (
                                    <div className={styles['vcon-studio__overlay-bottom']}>
                                        <span>{activeDialogueText}</span>
                                    </div>
                                )}

                                <div className={styles['vcon-studio__stage-tools']}>
                                    <Tooltip content={isOverlayTextVisible.value === true ? 'シーン説明・仮セリフを非表示' : 'シーン説明・仮セリフを表示'}>
                                        <button
                                            type="button"
                                            className={[
                                                styles['vcon-studio__stage-icon-btn'],
                                                isOverlayTextVisible.value === true ? styles['vcon-studio__stage-icon-btn--on'] : '',
                                            ].join(' ')}
                                            aria-label={isOverlayTextVisible.value === true ? 'シーン説明・仮セリフを非表示' : 'シーン説明・仮セリフを表示'}
                                            aria-pressed={isOverlayTextVisible.value}
                                            onClick={() => { isOverlayTextVisible.value = !isOverlayTextVisible.value; }}
                                        >
                                            <Icon icon="material-symbols:subtitles-outline" width={17} />
                                        </button>
                                    </Tooltip>
                                    {activeCut?.mode === '3d' && (
                                        <Tooltip content="現在の 3D 構図スナップを 03_Previs/Exports へ保存">
                                            <button
                                                type="button"
                                                className={styles['vcon-studio__stage-icon-btn']}
                                                disabled={isExporting.value === true}
                                                aria-label="現在の 3D 構図スナップを保存"
                                                onClick={() => { void handleCaptureCurrentStageSnapshot(); }}
                                            >
                                                <Icon icon={isExporting.value === true ? 'svg-spinners:ring-resize' : 'solar:camera-square-linear'} width={17} />
                                            </button>
                                        </Tooltip>
                                    )}
                                </div>

                                <div className={styles['vcon-studio__stage-hud']}>
                                    {isDesktop === true && (selectedCut?.mode === '3d' || selectedCut?.mode === '2d') && (
                                        <button
                                            type="button"
                                            className={[styles['vcon-studio__btn'], styles['vcon-studio__btn--primary']].join(' ')}
                                            onClick={() => enterEditMode()}
                                        >
                                            <Icon icon={selectedCut.mode === '3d' ? 'material-symbols:view-in-ar' : 'solar:gallery-edit-linear'} width={16} />
                                            <span>{selectedCut.mode === '3d' ? '3D 編集モードを開く' : '2D 配置を編集'}</span>
                                        </button>
                                    )}
                                    {activeCut?.mode === 'video' && activeCut.videoSource && (
                                        <button
                                            type="button"
                                            className={styles['vcon-studio__btn']}
                                            onClick={() => {
                                                quickMaterialTarget.value = {
                                                    filePath: activeCut.videoSource!.filePath,
                                                    sec: activeCut.videoSource!.inSec + activeLocalSec,
                                                };
                                            }}
                                        >
                                            <Icon icon="solar:magic-stick-3-linear" width={16} />
                                            <span>このフレームを切り出し・加工</span>
                                        </button>
                                    )}
                                </div>
                            </>
                        )}

                        {/* 3D 全画面編集モード時の上部ヒントと下部カメラバー */}
                        {editMode.value === '3d' && (
                            <>
                                <div className={styles['vcon-studio__edit-banner']}>
                                    <div className={styles['vcon-studio__edit-hint']}>
                                        <Icon icon="material-symbols:view-in-ar" width={17} />
                                        <span>
                                            3D 編集 — 左:移動 / 右:見回し / Ctrl+左:回転 / ホイール:寄り / W:移動 / E:回転
                                        </span>
                                    </div>
                                    <div className={styles['vcon-studio__edit-frames']} role="group" aria-label="キーフレーム切替">
                                        {draft3DFrames.value.map((frame, frameIndex) => {
                                            const isCurrentFrame = selectedFrameId.value === frame.id;
                                            return (
                                                <button
                                                    key={frame.id}
                                                    type="button"
                                                    className={[
                                                        styles['vcon-studio__frame-chip'],
                                                        isCurrentFrame === true ? styles['vcon-studio__frame-chip--on'] : '',
                                                    ].join(' ')}
                                                    onClick={() => switchEditing3DFrame(frame.id)}
                                                >
                                                    <Icon icon="material-symbols:diamond-outline" width={13} />
                                                    <span>{frameIndex === 0 ? '開始' : `${frame.offsetSec.toFixed(2)}s`}</span>
                                                </button>
                                            );
                                        })}
                                        <Tooltip content="現在の構図を元にキーフレームを追加">
                                            <button
                                                type="button"
                                                className={styles['vcon-studio__frame-add']}
                                                onClick={addEditing3DFrame}
                                            >
                                                <Icon icon="material-symbols:add" width={14} />
                                                <span>キー追加</span>
                                            </button>
                                        </Tooltip>
                                    </div>
                                </div>
                                <PrevisCameraStrip
                                    camera={draftCamera.value}
                                    guides={guides.value}
                                    reference={referenceOverlay.value}
                                    isFocusAuto={isFocusAuto.value}
                                    isFaceFocus={isFaceFocus.value}
                                    transformMode={transformMode.value}
                                    selectedObjectLabel={selectedCharMeta?.label ?? null}
                                    selectedCharacterPose={selectedCharMeta?.pose ?? null}
                                    isCapturing={isExporting.value}
                                    onUpdateCamera={(patch) => {
                                        const next = { ...draftCamera.peek(), ...patch };
                                        draftCamera.value = next;
                                        const engine = engineRef.current;
                                        if (engine !== null) {
                                            engine.rig.state = { ...next, position: [...next.position] };
                                            engine.rig.apply();
                                        }
                                    }}
                                    onUpdateGuides={(patch) => { guides.value = { ...guides.peek(), ...patch }; }}
                                    onUpdateReference={(next) => { referenceOverlay.value = next; }}
                                    onUpdateFocusOptions={(auto, face) => {
                                        isFocusAuto.value = auto;
                                        isFaceFocus.value = face;
                                        engineRef.current?.setFocusOptions(auto, face);
                                    }}
                                    onChangeTransformMode={(mode) => {
                                        transformMode.value = mode;
                                        engineRef.current?.setTransformMode(mode);
                                    }}
                                    onChangeCharacterPose={(pose) => {
                                        if (selectedCharMeta === null) return;
                                        const prevObj = draftObjects.peek()[selectedCharMeta.id] ?? { position: [0, 0, 0], rotation: [0, 0, 0] };
                                        const nextMap = { ...draftObjects.peek(), [selectedCharMeta.id]: { ...prevObj, pose } };
                                        draftObjects.value = nextMap;
                                        engineRef.current?.applyFrameState(draftCamera.peek(), nextMap);
                                    }}
                                    onResetCamera={() => {
                                        const reset = defaultPrevisCameraState();
                                        draftCamera.value = reset;
                                        const engine = engineRef.current;
                                        if (engine !== null) {
                                            engine.rig.state = { ...reset, position: [...reset.position] };
                                            engine.rig.apply();
                                        }
                                    }}
                                    onCaptureSnapshot={() => {
                                        const engine = engineRef.current;
                                        if (engine === null) return;
                                        isExporting.value = true;
                                        const { width, height } = vcon.peek().resolution;
                                        void engine.captureShotBlob(Math.max(width, 320), Math.max(height, 320))
                                            .then((blob) => onCaptureSnapshot(blob, selectedCut?.title ?? 'Previs'))
                                            .finally(() => { isExporting.value = false; });
                                    }}
                                    onCommit={commitEditMode}
                                    onDiscard={discardEditMode}
                                />
                            </>
                        )}
                    </div>

                    {/* 下段: PC は上下ドラッグリサイズ付き2層タイムライン、スマホは軽量通し再生＆カット確認リスト */}
                    {isDesktop === true ? (
                        <>
                            <VerticalResizeHandle
                                heightPx={timelineHeight.value}
                                minHeightPx={180}
                                maxHeightPx={480}
                                edge="top"
                                ariaLabel="タイムラインの高さを調整"
                                onHeightChange={(heightPx) => { timelineHeight.value = heightPx; }}
                                onHeightCommit={(heightPx) => onCommitLayout?.({ 'vcon-timeline-h': heightPx })}
                            />
                            <VConTimeline
                                cuts={vcon.value.cuts}
                                audioTracks={vcon.value.audioTracks}
                                availableAudios={availableAudios}
                                bpm={vcon.value.bpm}
                                bpmOffsetSec={vcon.value.bpmOffsetSec}
                                currentSec={currentSec.value}
                                isPlaying={isPlaying.value}
                                isExporting={isExporting.value}
                                heightPx={timelineHeight.value}
                                selectedCutId={selectedCutId.value}
                                rangeCutIds={rangeCutIds.value}
                                selectedFrameId={selectedFrameId.value}
                                onSeek={(sec) => { currentSec.value = sec; }}
                                onTogglePlay={() => { isPlaying.value = !isPlaying.peek(); }}
                                onSelectCut={handleSelectCut}
                                onSelectFrame={(cutId, frameId) => {
                                    selectedCutId.value = cutId;
                                    selectedFrameId.value = frameId;
                                    const cutEntry = cutTimeline.list.find((e) => e.cut.id === cutId);
                                    const frame = cutEntry?.cut.frames.find((f) => f.id === frameId);
                                    if (cutEntry && frame) {
                                        currentSec.value = cutEntry.startSec + frame.offsetSec;
                                    }
                                }}
                                onResizeCut={(cutId, nextDurationSec, isRollEdit) => {
                                    commitVConChange((prev) => {
                                        const idx = prev.cuts.findIndex((c) => c.id === cutId);
                                        if (idx === -1) return prev;
                                        const copy = [...prev.cuts];
                                        const current = copy[idx];
                                        const delta = nextDurationSec - current.durationSec;
                                        if (isRollEdit === true && idx + 1 < copy.length) {
                                            const nextCut = copy[idx + 1];
                                            const nextNeighborDur = Math.max(0.25, nextCut.durationSec - delta);
                                            const actualDelta = nextCut.durationSec - nextNeighborDur;
                                            copy[idx] = { ...current, durationSec: Math.max(0.25, current.durationSec + actualDelta) };
                                            copy[idx + 1] = { ...nextCut, durationSec: nextNeighborDur };
                                        } else {
                                            copy[idx] = { ...current, durationSec: nextDurationSec };
                                        }
                                        return { ...prev, cuts: copy };
                                    });
                                }}
                                onReorderCuts={handleReorderCuts}
                                onDuplicateCut={handleDuplicateCut}
                                onDeleteCut={handleDeleteCut}
                                onEnterEditMode={(cutId) => enterEditMode(cutId)}
                                onAddFrameAtPlayhead={() => {
                                    if (activePlayback === null) return;
                                    const offset = Math.round(activePlayback.localSec * 24) / 24;
                                    if (offset < 0.08) {
                                        onNotify('先頭フレームの直上には追加できません。少し後ろへ再生位置を動かしてください。');
                                        return;
                                    }
                                    const evalNow = evaluateCutFramesAtTime(activePlayback.cut.frames, offset, worldDefaultPoses);
                                    const newFrame: VConFrameData = {
                                        id: `frm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                                        offsetSec: offset,
                                        easing: 'ease-in-out',
                                        camera: previsCameraToSerialized(evalNow.camera),
                                        objects: evalNow.objects,
                                        layers2d: [...evalNow.layers2d],
                                        canvasBg: evalNow.canvasBg,
                                    };
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (
                                            c.id === activePlayback.cut.id
                                                ? { ...c, frames: [...c.frames, newFrame].sort((a, b) => a.offsetSec - b.offsetSec) }
                                                : c
                                        )),
                                    }));
                                    selectedFrameId.value = newFrame.id;
                                    onNotify(`${offset.toFixed(2)}s の位置にキーフレームを追加しました。`);
                                }}
                                onMoveFrame={(cutId, frameId, nextOffsetSec) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (
                                            c.id === cutId
                                                ? {
                                                    ...c,
                                                    frames: c.frames
                                                        .map((f) => (f.id === frameId ? { ...f, offsetSec: nextOffsetSec } : f))
                                                        .sort((a, b) => a.offsetSec - b.offsetSec),
                                                }
                                                : c
                                        )),
                                    }));
                                }}
                                onChangeFrameEasing={(cutId, frameId, easing: FrameEasing) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (
                                            c.id === cutId
                                                ? { ...c, frames: c.frames.map((f) => (f.id === frameId ? { ...f, easing } : f)) }
                                                : c
                                        )),
                                    }));
                                }}
                                onDeleteFrame={(cutId, frameId) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (
                                            c.id === cutId
                                                ? { ...c, frames: c.frames.filter((f) => f.id !== frameId || f.offsetSec <= 0.001) }
                                                : c
                                        )),
                                    }));
                                }}
                                onSplitCutAtPlayhead={() => {
                                    if (activePlayback === null) return;
                                    const orig = activePlayback.cut;
                                    const splitAt = Math.round(activePlayback.localSec * 24) / 24;
                                    if (splitAt < 0.25 || orig.durationSec - splitAt < 0.25) {
                                        onNotify('分割するにはカットの端から 0.25 秒以上離してください。');
                                        return;
                                    }
                                    const secondDuration = Math.round((orig.durationSec - splitAt) * 24) / 24;
                                    const cutWorld = worlds.find((w) => w.id === orig.worldId) ?? worlds[0] ?? null;
                                    const evalSplit = evaluateCutFramesAtTime(orig.frames, splitAt, buildWorldDefaultPoses(cutWorld));
                                    const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

                                    // 前半のキーフレーム・動画ソース・セリフを分割点までに収め、途中の補間が止まらないよう分割点の終端キーも残す
                                    const priorFrames = orig.frames.filter((f) => f.offsetSec < splitAt - 1e-4);
                                    const hasTrailingKey = orig.frames.some((f) => f.offsetSec > splitAt + 1e-4);
                                    const firstEndFrame: VConFrameData = {
                                        id: `frm_split_end_${suffix}`,
                                        offsetSec: splitAt,
                                        easing: 'linear',
                                        camera: previsCameraToSerialized(evalSplit.camera),
                                        objects: evalSplit.objects,
                                        layers2d: evalSplit.layers2d.map((layer) => ({ ...layer })),
                                        canvasBg: evalSplit.canvasBg,
                                    };
                                    const firstFrames = hasTrailingKey === true
                                        ? [...(priorFrames.length > 0 ? priorFrames : [orig.frames[0]]), firstEndFrame]
                                        : (priorFrames.length > 0 ? priorFrames : [orig.frames[0]]);
                                    const firstVideoSource = orig.videoSource
                                        ? {
                                            ...orig.videoSource,
                                            outSec: Math.max(orig.videoSource.inSec + 0.05, Math.min(orig.videoSource.outSec, orig.videoSource.inSec + splitAt)),
                                        }
                                        : undefined;

                                    // 後半は分割点の状態を先頭キーフレームへ据え、残りのキーフレーム・動画・セリフ・説明を引き継ぐ
                                    const secondStartFrame: VConFrameData = {
                                        id: `frm_split_${suffix}`,
                                        offsetSec: 0,
                                        easing: 'linear',
                                        camera: previsCameraToSerialized(evalSplit.camera),
                                        objects: evalSplit.objects,
                                        layers2d: evalSplit.layers2d.map((layer) => ({ ...layer })),
                                        canvasBg: evalSplit.canvasBg,
                                    };
                                    const trailingFrames: VConFrameData[] = orig.frames
                                        .filter((f) => f.offsetSec > splitAt + 1e-4)
                                        .map((f, idx) => ({
                                            ...f,
                                            id: `frm_s${idx}_${suffix}`,
                                            offsetSec: Math.round((f.offsetSec - splitAt) * 24) / 24,
                                        }));
                                    const secondVideoSource = orig.videoSource
                                        ? {
                                            ...orig.videoSource,
                                            inSec: Math.min(
                                                Math.max(orig.videoSource.inSec, orig.videoSource.outSec - 0.05),
                                                orig.videoSource.inSec + splitAt,
                                            ),
                                        }
                                        : undefined;
                                    const secondDialogues = orig.dialogues
                                        .filter((d) => d.offsetSec + d.durationSec > splitAt)
                                        .map((d, idx) => {
                                            const nextOffset = Math.max(0, d.offsetSec - splitAt);
                                            const nextDur = Math.max(0.1, Math.min(secondDuration - nextOffset, d.offsetSec + d.durationSec - Math.max(d.offsetSec, splitAt)));
                                            return { ...d, id: `dlg_s${idx}_${suffix}`, offsetSec: nextOffset, durationSec: nextDur };
                                        });

                                    const second: VConCutItem = {
                                        ...orig,
                                        id: `cut_${suffix}`,
                                        title: `${orig.title} (後半)`,
                                        durationSec: secondDuration,
                                        frames: [secondStartFrame, ...trailingFrames],
                                        videoSource: secondVideoSource,
                                        dialogues: secondDialogues,
                                        linkedSessionIds: [...orig.linkedSessionIds],
                                    };

                                    commitVConChange((prev) => {
                                        const idx = prev.cuts.findIndex((c) => c.id === orig.id);
                                        if (idx === -1) return prev;
                                        const copy = [...prev.cuts];
                                        copy[idx] = {
                                            ...copy[idx],
                                            durationSec: splitAt,
                                            frames: firstFrames.length > 0 ? firstFrames : [orig.frames[0]],
                                            videoSource: firstVideoSource,
                                        };
                                        copy.splice(idx + 1, 0, second);
                                        return { ...prev, cuts: copy };
                                    });
                                    onNotify('再生位置でカットを2つに分割し、後半へ状態を引き継ぎました。');
                                }}
                                onTrimCutToPlayhead={() => {
                                    if (activePlayback === null) return;
                                    const nextDur = Math.max(0.25, Math.round(activePlayback.localSec * 24) / 24);
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (c.id === activePlayback.cut.id ? { ...c, durationSec: nextDur } : c)),
                                    }));
                                    onNotify(`カット尺を ${nextDur.toFixed(2)}s へ切り詰めました。`);
                                }}
                                onAddCut={(mode) => {
                                    const created = createDefaultCut(mode, vcon.peek().cuts.length + 1);
                                    commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                                    selectedCutId.value = created.id;
                                    rangeCutIds.value = [created.id];
                                }}
                                onAddAudioTrack={(audio) => {
                                    const item: VConAudioTrackItem = {
                                        id: `aud_${Date.now().toString(36)}`,
                                        filePath: audio.filePath,
                                        label: audio.label,
                                        startSec: 0,
                                        inSec: 0,
                                        outSec: audio.durationSec ?? Math.max(cutTimeline.totalSec, 30),
                                        volume: 100,
                                        fadeInSec: 0,
                                        fadeOutSec: 1,
                                        muted: false,
                                    };
                                    commitVConChange((prev) => ({ ...prev, audioTracks: [...prev.audioTracks, item] }));
                                    onNotify(`BGM「${audio.label}」を追加しました。`);
                                }}
                                onUpdateAudioTrack={(id, patch) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        audioTracks: prev.audioTracks.map((t) => (t.id === id ? { ...t, ...patch } : t)),
                                    }));
                                }}
                                onDeleteAudioTrack={(id) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        audioTracks: prev.audioTracks.filter((t) => t.id !== id),
                                    }));
                                }}
                                onUpdateBpm={(nextBpm, nextOffset) => {
                                    commitVConChange((prev) => ({ ...prev, bpm: nextBpm, bpmOffsetSec: nextOffset }));
                                }}
                                onSendRangeToSession={() => { void handleSendRangeToSession(); }}
                            />
                        </>
                    ) : (
                        /* スマホ用の閲覧・通し再生・カット確認ビュー */
                        <div className={styles['vcon-studio__mobile-bar']}>
                            <div className={styles['vcon-studio__mobile-controls']}>
                                <div className="flex items-center gap-1">
                                    <button
                                        type="button"
                                        className={styles['vcon-studio__icon-btn']}
                                        aria-label="5秒巻き戻し"
                                        onClick={() => { currentSec.value = Math.max(0, Math.round((currentSec.peek() - 5) * 24) / 24); }}
                                    >
                                        <Icon icon="solar:rewind-5-seconds-back-linear" width={16} />
                                    </button>
                                    <button
                                        type="button"
                                        className={[styles['vcon-studio__icon-btn'], styles['vcon-studio__icon-btn--step']].join(' ')}
                                        aria-label="1秒巻き戻し"
                                        onClick={() => { currentSec.value = Math.max(0, Math.round((currentSec.peek() - 1) * 24) / 24); }}
                                    >
                                        <Icon icon="solar:rewind-back-linear" width={13} />
                                        <span>1s</span>
                                    </button>
                                    <button
                                        type="button"
                                        className={[styles['vcon-studio__btn'], styles['vcon-studio__btn--primary']].join(' ')}
                                        onClick={() => { isPlaying.value = !isPlaying.peek(); }}
                                    >
                                        <Icon icon={isPlaying.value === true ? 'material-symbols:pause' : 'material-symbols:play-arrow'} width={18} />
                                        <span>{isPlaying.value === true ? '停止' : '再生'}</span>
                                    </button>
                                    <button
                                        type="button"
                                        className={[styles['vcon-studio__icon-btn'], styles['vcon-studio__icon-btn--step']].join(' ')}
                                        aria-label="1秒早送り"
                                        onClick={() => { currentSec.value = Math.min(cutTimeline.totalSec, Math.round((currentSec.peek() + 1) * 24) / 24); }}
                                    >
                                        <Icon icon="solar:rewind-forward-linear" width={13} />
                                        <span>1s</span>
                                    </button>
                                    <button
                                        type="button"
                                        className={styles['vcon-studio__icon-btn']}
                                        aria-label="5秒早送り"
                                        onClick={() => { currentSec.value = Math.min(cutTimeline.totalSec, Math.round((currentSec.peek() + 5) * 24) / 24); }}
                                    >
                                        <Icon icon="solar:rewind-5-seconds-forward-linear" width={16} />
                                    </button>
                                </div>
                                <span className={[styles['vcon-studio__mobile-time'], 'tabular-nums'].join(' ')}>
                                    {currentSec.value.toFixed(1)}s / {cutTimeline.totalSec.toFixed(1)}s
                                </span>
                            </div>
                            <div className={styles['vcon-studio__mobile-cuts']}>
                                {cutTimeline.list.map(({ cut, index, startSec }) => (
                                    <button
                                        key={cut.id}
                                        type="button"
                                        className={[styles['vcon-studio__mobile-cut'], selectedCutId.value === cut.id ? styles['vcon-studio__mobile-cut--on'] : ''].join(' ')}
                                        onClick={() => {
                                            selectedCutId.value = cut.id;
                                            currentSec.value = startSec;
                                        }}
                                    >
                                        <strong>C{String(index + 1).padStart(2, '0')} {cut.title}</strong>
                                        <span>{cut.durationSec.toFixed(1)}s · {MOBILE_MODE_LABELS[cut.mode]}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </main>

                {/* 右ペイン: スライド開閉＋ドラッグリサイズ対応の紐づけセッションドロワー (PC) */}
                {isDesktop === true && (
                    <div
                        className={[
                            styles['vcon-studio__side-pane'],
                            styles['vcon-studio__side-pane--right'],
                            isSessionDrawerOpen.value === false ? styles['vcon-studio__side-pane--collapsed'] : '',
                            isResizingPane.value === true ? styles['vcon-studio__side-pane--resizing'] : '',
                        ].join(' ')}
                        style={{ width: isSessionDrawerOpen.value === true ? drawerWidth.value : 0 }}
                        aria-hidden={isSessionDrawerOpen.value === false ? true : undefined}
                    >
                        {isSessionDrawerOpen.value === true && (
                            <ListPaneResizeHandle
                                edge="left"
                                widthPx={drawerWidth.value}
                                minWidthPx={240}
                                maxWidthPx={560}
                                restMinWidthPx={480}
                                ariaLabel="セッションペインの幅を調整"
                                onDraggingChange={(dragging) => { isResizingPane.value = dragging; }}
                                onWidthChange={(widthPx) => { drawerWidth.value = widthPx; }}
                                onWidthCommit={(widthPx) => onCommitLayout?.({ 'vcon-drawer': widthPx })}
                            />
                        )}
                        <div className={styles['vcon-studio__side-inner']} style={{ width: drawerWidth.value }}>
                            <LinkedSessionDrawer
                                projectId={projectId}
                                selectedCut={selectedCut}
                                sessions={sessions}
                                generalVideos={generalVideos}
                                onClose={() => { isSessionDrawerOpen.value = false; }}
                                onLinkSession={async (cutId, sessionId) => {
                                    vcon.value = {
                                        ...vcon.peek(),
                                        cuts: vcon.peek().cuts.map((c) => (
                                            c.id === cutId
                                                ? { ...c, linkedSessionIds: [...new Set([...c.linkedSessionIds, sessionId])] }
                                                : c
                                        )),
                                    };
                                    await flushPendingSave();
                                    await onLinkSession(cutId, sessionId);
                                }}
                                onUnlinkSession={async (cutId, sessionId) => {
                                    vcon.value = {
                                        ...vcon.peek(),
                                        cuts: vcon.peek().cuts.map((c) => (
                                            c.id === cutId
                                                ? { ...c, linkedSessionIds: c.linkedSessionIds.filter((id) => id !== sessionId) }
                                                : c
                                        )),
                                    };
                                    await flushPendingSave();
                                    await onUnlinkSession(cutId, sessionId);
                                }}
                                onAssignVideoToCut={(cutId, source, takeRef) => {
                                    commitVConChange((prev) => ({
                                        ...prev,
                                        cuts: prev.cuts.map((c) => (
                                            c.id === cutId
                                                ? {
                                                    ...c,
                                                    mode: 'video',
                                                    videoSource: source,
                                                    selectedTakeRef: takeRef,
                                                    linkedSessionIds: takeRef
                                                        ? [...new Set([...c.linkedSessionIds, takeRef.sessionId])]
                                                        : c.linkedSessionIds,
                                                }
                                                : c
                                        )),
                                    }));
                                    onNotify(`動画をカットへ当て込みました (${source.inSec.toFixed(1)}s〜${source.outSec.toFixed(1)}s)。`);
                                }}
                                onOpenQuickMaterial={(filePath, sec) => {
                                    quickMaterialTarget.value = { filePath, sec };
                                }}
                            />
                        </div>
                    </div>
                )}
            </div>

            <ContextMenu
                position={stageMenu.value}
                ariaLabel="ステージの操作"
                items={stageMenuItems}
                onClose={() => { stageMenu.value = null; }}
            />

            <VConProjectSettingsModal
                isOpen={isProjectSettingsOpen.value}
                resolution={vcon.value.resolution}
                onSelectAspect={handleSelectProjectAspect}
                onClose={() => { isProjectSettingsOpen.value = false; }}
            />

            <CharacterSettingsModal
                isOpen={isCharModalOpen.value}
                characters={characters}
                onClose={() => { isCharModalOpen.value = false; }}
                onSaveCharacter={async (config, scope) => {
                    await onSaveCharacter(config, scope);
                    isCharModalOpen.value = false;
                }}
            />

            <MaterialQuickModal
                isOpen={quickMaterialTarget.value !== null}
                projectId={projectId}
                projectFolderPath={projectFolderPath}
                sourceFilePath={quickMaterialTarget.value?.filePath ?? null}
                initialSec={quickMaterialTarget.value?.sec ?? 0}
                onClose={() => { quickMaterialTarget.value = null; }}
                onRunExtractAndProcess={onRunQuickMaterial}
            />
        </div>
    );
}
