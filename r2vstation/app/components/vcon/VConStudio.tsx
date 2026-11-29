import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router';

import { Canvas2DEditor } from '~/components/vcon/Canvas2DEditor';
import { CharacterSettingsModal } from '~/components/vcon/CharacterSettingsModal';
import { LinkedSessionDrawer } from '~/components/vcon/LinkedSessionDrawer';
import { MaterialQuickModal } from '~/components/vcon/MaterialQuickModal';
import { PrevisCameraStrip } from '~/components/vcon/PrevisCameraStrip';
import { PrevisFinderOverlay } from '~/components/vcon/PrevisFinderOverlay';
import { StoryboardPane } from '~/components/vcon/StoryboardPane';
import { VConTimeline } from '~/components/vcon/VConTimeline';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { defaultPrevisCameraState } from '~/previs/camera-rig';
import {
    evaluateCutFramesAtTime,
    previsCameraToSerialized,
    serializedToPrevisCamera,
} from '~/previs/interpolation';
import { PrevisEngine } from '~/previs/previs-engine';

import styles from './VConStudio.module.scss';

import type { CanvasImageOption } from '~/components/vcon/Canvas2DEditor';
import type { DrawerSessionSummary, GeneralVideoOption } from '~/components/vcon/LinkedSessionDrawer';
import type { PrevisGuidesState, PrevisReferenceOverlayState } from '~/components/vcon/PrevisFinderOverlay';
import type { AudioFileOption, VConAudioTrackItem, VConCutItem } from '~/components/vcon/VConTimeline';
import type { PrevisCameraState } from '~/previs/camera-rig';
import type { FrameEasing, Layer2D, SerializedObjectPose, VConFrameData } from '~/previs/interpolation';
import type { FinderFrameRect, PrevisReadout, PrevisWorldData, ResolvedCharacterConfig } from '~/previs/previs-engine';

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
    onSaveVCon: (next: VConDocument) => Promise<boolean>;
    onLinkSession: (cutId: string, sessionId: string) => Promise<void>;
    onUnlinkSession: (cutId: string, sessionId: string) => Promise<void>;
    onSaveCharacter: (config: ResolvedCharacterConfig, scope: 'library' | 'project') => Promise<void>;
    onCaptureSnapshot: (blob: Blob, cutTitle: string) => Promise<void>;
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
    onSaveVCon,
    onLinkSession,
    onUnlinkSession,
    onSaveCharacter,
    onCaptureSnapshot,
    onExportMulticutToSession,
    onExportYmmp,
    onRunQuickMaterial,
    onNotify,
}: VConStudioProps) {
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const navigate = useNavigate();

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
    const isOverlayTextVisible = useSignal(true);
    const isCharModalOpen = useSignal(false);
    const quickMaterialTarget = useSignal<{ filePath: string; sec: number } | null>(null);
    const isExporting = useSignal(false);
    const cutThumbnails = useSignal<Record<string, string>>({});
    const worldReadyTick = useSignal(0);

    // 編集モード状態 (確定するまで vcon へ書き戻さず破棄可能)
    const editMode = useSignal<'none' | '3d' | '2d'>('none');
    const draftCamera = useSignal<PrevisCameraState>(defaultPrevisCameraState());
    const draftObjects = useSignal<Record<string, SerializedObjectPose>>({});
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
    const cutThumbUrlsRef = useRef<Record<string, string>>({});
    const cutThumbSigRef = useRef<Record<string, string>>({});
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

    // キャラ定義・ワールド読み込みの同期
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null) return;
        engine.setCharacters(characters);
        const worldKey = `${activeWorld?.id ?? 'default'}:${JSON.stringify(characters)}:${JSON.stringify(activeWorld)}`;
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
    }, [characters, activeWorld, resolveWorldBaseUrl, editMode, draftCamera, draftObjects, worldReadyTick]);

    // 3D カットの先頭フレームを軽量 PNG キャプチャし、絵コンテペインのサムネイルへ反映する
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null || worldReadyTick.value === 0) return;
        if (editMode.value !== 'none' || isPlaying.value === true) return;

        const cuts3d = vcon.value.cuts.filter((c) => c.mode === '3d');
        const active3dIds = new Set(cuts3d.map((c) => c.id));

        // 削除された、または 3D 以外へ変わったカットのサムネイル URL を解放する
        let removedAny = false;
        const nextMap = { ...cutThumbUrlsRef.current };
        for (const id of Object.keys(nextMap)) {
            if (active3dIds.has(id) === false) {
                URL.revokeObjectURL(nextMap[id]);
                delete nextMap[id];
                delete cutThumbSigRef.current[id];
                removedAny = true;
            }
        }
        if (removedAny === true) {
            cutThumbUrlsRef.current = nextMap;
            cutThumbnails.value = nextMap;
        }

        const charSig = JSON.stringify(characters);
        const pending: { cut: VConCutItem; world: PrevisWorldData | null; sig: string }[] = [];
        for (const cut of cuts3d) {
            const cutWorld = worlds.find((w) => w.id === cut.worldId) ?? worlds[0] ?? null;
            const sig = `${cutWorld?.id ?? 'default'}:${JSON.stringify(cutWorld)}:${charSig}:${JSON.stringify(cut.frames[0] ?? null)}`;
            if (cutThumbSigRef.current[cut.id] !== sig) {
                pending.push({ cut, world: cutWorld, sig });
            }
        }
        if (pending.length === 0) return;

        const jobId = ++cutThumbJobIdRef.current;
        let loadedWorldId: string | null = activeWorldRef.current?.id ?? null;
        let didSwitchWorld = false;

        const runCapture = async () => {
            for (const item of pending) {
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
                    const blob = await engine.captureShotBlob(320, 180);
                    if (cutThumbJobIdRef.current !== jobId) break;
                    const url = URL.createObjectURL(blob);
                    const prevUrl = cutThumbUrlsRef.current[item.cut.id];
                    if (prevUrl) URL.revokeObjectURL(prevUrl);
                    cutThumbUrlsRef.current = { ...cutThumbUrlsRef.current, [item.cut.id]: url };
                    cutThumbSigRef.current[item.cut.id] = item.sig;
                    cutThumbnails.value = { ...cutThumbUrlsRef.current };
                } catch {
                    // キャプチャ失敗時は次回更新で再試行できるようシグネチャを記録しない
                }
            }

            // 撮影が終わったら現在選択中・再生位置のワールドとフレーム状態へ即座に復元する
            if (cutThumbJobIdRef.current === jobId && editMode.peek() === 'none') {
                const currentWorld = activeWorldRef.current;
                if (didSwitchWorld === true && loadedWorldId !== (currentWorld?.id ?? null)) {
                    await engine.loadWorld(currentWorld, resolveWorldBaseUrl(currentWorld));
                }
                engine.applyFrameState(evaluatedStateRef.current.camera, evaluatedStateRef.current.objects);
            }
        };

        void runCapture();
        return () => {
            cutThumbJobIdRef.current += 1;
        };
    }, [vcon.value.cuts, worlds, characters, editMode.value, isPlaying.value, worldReadyTick.value, resolveWorldBaseUrl, editMode, isPlaying, cutThumbnails]);

    // アンマウント時に生成済み 3D サムネイルの Object URL をすべて解放する
    useEffect(() => () => {
        for (const url of Object.values(cutThumbUrlsRef.current)) {
            URL.revokeObjectURL(url);
        }
        cutThumbUrlsRef.current = {};
    }, []);

    // 確定モード中はタイムラインの評価結果を 3D エンジンへ反映する
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null || editMode.value === '3d') return;
        engine.setEditMode(false);
        engine.applyFrameState(evaluatedState.camera, evaluatedState.objects);
    }, [evaluatedState, editMode.value]);

    // ステージの ResizeObserver と撮影枠の更新
    useEffect(() => {
        const container = stageContainerRef.current;
        const engine = engineRef.current;
        if (container === null || engine === null) return;
        const syncSize = () => {
            const rect = container.getBoundingClientRect();
            const isEditing3D = editMode.peek() === '3d';
            const aspect = isEditing3D === true ? draftCamera.peek().aspect : evaluatedState.camera.aspect;
            const frame = computeFinderRect(rect.width, rect.height, aspect || 16 / 9, isEditing3D);
            finderRect.value = frame;
            engine.resize(rect.width, rect.height, frame);
        };
        syncSize();
        const observer = new ResizeObserver(syncSize);
        observer.observe(container);
        return () => observer.disconnect();
    }, [editMode, editMode.value, draftCamera, draftCamera.value.aspect, evaluatedState.camera.aspect, finderRect]);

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
     * 3D または 2D の全画面編集モードへ入る
     */
    const enterEditMode = () => {
        if (selectedCut === null || isDesktop === false) return;
        isPlaying.value = false;
        const targetFrame = selectedCut.frames.find((f) => f.id === selectedFrameId.value) ?? selectedCut.frames[0];
        if (!targetFrame) return;
        editingTargetRef.current = { cutId: selectedCut.id, frameId: targetFrame.id };
        selectedFrameId.value = targetFrame.id;
        if (selectedCut.mode === '3d') {
            const cam = serializedToPrevisCamera(targetFrame.camera);
            const objs = { ...worldDefaultPoses, ...(targetFrame.objects ?? {}) };
            draftCamera.value = cam;
            draftObjects.value = objs;
            editMode.value = '3d';
            const engine = engineRef.current;
            if (engine !== null) {
                engine.setEditMode(true);
                engine.applyFrameState(cam, objs);
            }
        } else if (selectedCut.mode === '2d') {
            draftLayers2D.value = [...(targetFrame.layers2d ?? [])];
            draftCanvasBg.value = targetFrame.canvasBg ?? 'black';
            editMode.value = '2d';
        }
    };

    /**
     * 編集モードの変更を編集開始時のキーフレームへ確定反映する
     */
    const commitEditMode = () => {
        const opened = editingTargetRef.current;
        editingTargetRef.current = null;
        const currentDoc = vcon.peek();
        const targetCut = (opened ? currentDoc.cuts.find((c) => c.id === opened.cutId) : null) ?? selectedCut;
        const targetFrame = targetCut
            ? ((opened ? targetCut.frames.find((f) => f.id === opened.frameId) : null)
                ?? targetCut.frames.find((f) => f.id === selectedFrameId.value)
                ?? targetCut.frames[0]
                ?? null)
            : null;
        if (targetCut === null || targetFrame === null) {
            engineRef.current?.setEditMode(false);
            editMode.value = 'none';
            onNotify('対象のキーフレームが見つからなくなったため確定を取りやめました。');
            return;
        }
        const targetCutId = targetCut.id;
        const targetFrameId = targetFrame.id;
        if (editMode.value === '3d') {
            const engine = engineRef.current;
            const latestObjects = engine ? engine.captureObjectPoses() : draftObjects.peek();
            const serializedCam = previsCameraToSerialized(draftCamera.peek());
            commitVConChange((prev) => ({
                ...prev,
                cuts: prev.cuts.map((cut) => {
                    if (cut.id !== targetCutId) return cut;
                    return {
                        ...cut,
                        frames: cut.frames.map((frame) => (
                            frame.id === targetFrameId
                                ? { ...frame, camera: serializedCam, objects: latestObjects }
                                : frame
                        )),
                    };
                }),
            }));
            engine?.setEditMode(false);
            onNotify('3D 構図をキーフレームへ確定保存しました。');
        } else if (editMode.value === '2d') {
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
     * 編集モードの変更を破棄して元の状態へ戻す
     */
    const discardEditMode = () => {
        editingTargetRef.current = null;
        engineRef.current?.setEditMode(false);
        editMode.value = 'none';
        onNotify('編集中の変更を破棄しました。');
    };

    // グローバルキーボードショートカット
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest('input, textarea, select')) return;

            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
                event.preventDefault();
                if (event.shiftKey) handleRedo();
                else handleUndo();
                return;
            }
            if (editMode.peek() !== 'none') {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    discardEditMode();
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
     * 選択カット範囲をプリビズ動画として書き出し新規生成セッションへ送る
     *
     * 3D カットはカットごとのワールドとキーフレーム補間を評価して撮影し、サーバーの MP4 書き出し本体へ渡す。
     */
    const handleSendRangeToSession = async () => {
        const ids = rangeCutIds.peek();
        if (ids.length === 0) return;
        isExporting.value = true;
        const engine = engineRef.current;
        let loadedWorldId: string | null = activeWorldRef.current?.id ?? null;
        let didSwitchWorld = false;
        try {
            // 未送信の編集内容があれば先に正本へ確定させてから書き出す
            await flushPendingSave();
            const blobs: { cutId: string; durationSec: number; blob: Blob }[] = [];
            for (const id of ids) {
                const cut = vcon.peek().cuts.find((c) => c.id === id);
                if (!cut || cut.mode !== '3d' || engine === null) continue;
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
                    const blob = await engine.captureShotBlob(1280, 720);
                    blobs.push({ cutId: cut.id, durationSec: cut.durationSec, blob });
                } else {
                    // 複数キーフレームを持つ 3D カットは最大 6fps (上限 24 枚) で補間サンプリングし、カメラワークを MP4 へ焼き込む
                    const sampleCount = Math.min(24, Math.max(2, Math.round(cut.durationSec * 6)));
                    const stepSec = cut.durationSec / sampleCount;
                    for (let step = 0; step < sampleCount; step++) {
                        const sampleTime = Math.min(cut.durationSec, (step + 0.5) * stepSec);
                        const state = evaluateCutFramesAtTime(cut.frames, sampleTime, defaultPoses);
                        engine.applyFrameState(state.camera, state.objects);
                        const blob = await engine.captureShotBlob(1280, 720);
                        blobs.push({ cutId: cut.id, durationSec: stepSec, blob });
                    }
                }
            }
            await onExportMulticutToSession({ cutIds: ids, blobs });
        } finally {
            const currentWorld = activeWorldRef.current;
            if (engine !== null && didSwitchWorld === true && loadedWorldId !== (currentWorld?.id ?? null)) {
                await engine.loadWorld(currentWorld, resolveWorldBaseUrl(currentWorld));
            }
            engine?.applyFrameState(evaluatedStateRef.current.camera, evaluatedStateRef.current.objects);
            isExporting.value = false;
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

    return (
        <div className={styles['vcon-studio']}>
            {/* トップバー */}
            <header className={styles['vcon-studio__header']}>
                <div className={styles['vcon-studio__head-left']}>
                    {isDesktop === true && isStoryboardOpen.value === false && (
                        <Tooltip content="絵コンテペインを開く">
                            <button
                                type="button"
                                className={styles['vcon-studio__icon-btn']}
                                aria-label="絵コンテペインを開く"
                                onClick={() => { isStoryboardOpen.value = true; }}
                            >
                                <Icon icon="material-symbols:left-panel-open" width={18} />
                            </button>
                        </Tooltip>
                    )}
                    <button
                        type="button"
                        className={styles['vcon-studio__project-btn']}
                        onClick={() => navigate('/')}
                    >
                        <Icon icon="solar:folder-with-files-linear" width={18} />
                        <span>{projectName}</span>
                        <Icon icon="material-symbols:swap-horiz" width={16} />
                    </button>
                    <span className={styles['vcon-studio__badge']}>Vコンテ・プリビズ</span>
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
                            <button
                                type="button"
                                className={styles['vcon-studio__btn']}
                                onClick={() => { isCharModalOpen.value = true; }}
                            >
                                <Icon icon="solar:user-id-linear" width={16} />
                                <span>キャラ設定</span>
                            </button>
                            <button
                                type="button"
                                className={[styles['vcon-studio__btn'], isOverlayTextVisible.value === true ? styles['vcon-studio__btn--on'] : ''].join(' ')}
                                onClick={() => { isOverlayTextVisible.value = !isOverlayTextVisible.value; }}
                            >
                                <Icon icon="material-symbols:subtitles-outline" width={16} />
                                <span>説明/セリフ</span>
                            </button>
                            <Tooltip content="全カットと BGM の設定から 01_Project/ へ .ymmp 土台を書き出す">
                                <button
                                    type="button"
                                    className={styles['vcon-studio__btn']}
                                    disabled={isExporting.value === true}
                                    onClick={() => {
                                        void flushPendingSave().then(() => onExportYmmp());
                                    }}
                                >
                                    <Icon icon="solar:export-linear" width={16} />
                                    <span>.ymmp 書き出し</span>
                                </button>
                            </Tooltip>
                            <Tooltip content="紐づけセッションドロワーを開閉">
                                <button
                                    type="button"
                                    className={[styles['vcon-studio__btn'], isSessionDrawerOpen.value === true ? styles['vcon-studio__btn--on'] : ''].join(' ')}
                                    onClick={() => { isSessionDrawerOpen.value = !isSessionDrawerOpen.value; }}
                                >
                                    <Icon icon="solar:clapperboard-play-linear" width={16} />
                                    <span>セッション</span>
                                </button>
                            </Tooltip>
                        </>
                    )}
                </div>
            </header>

            <div className={styles['vcon-studio__body']}>
                {/* 左ペイン: 折り畳み可能な絵コンテペイン (PC) */}
                {isDesktop === true && isStoryboardOpen.value === true && (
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
                        onDuplicateCut={(cutId) => {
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
                        }}
                        onDeleteCut={(cutId) => {
                            commitVConChange((prev) => {
                                if (prev.cuts.length <= 1) return prev;
                                return { ...prev, cuts: prev.cuts.filter((c) => c.id !== cutId) };
                            });
                        }}
                        onAddCut={(mode) => {
                            const created = createDefaultCut(mode, vcon.peek().cuts.length + 1);
                            commitVConChange((prev) => ({ ...prev, cuts: [...prev.cuts, created] }));
                            selectedCutId.value = created.id;
                            rangeCutIds.value = [created.id];
                            selectedFrameId.value = created.frames[0].id;
                        }}
                        onCollapse={() => { isStoryboardOpen.value = false; }}
                    />
                )}

                {/* 中央: 上ステージ + 下タイムライン */}
                <main className={styles['vcon-studio__center']}>
                    <div
                        ref={stageContainerRef}
                        className={[
                            styles['vcon-studio__stage'],
                            editMode.value !== 'none' ? styles['vcon-studio__stage--fullscreen'] : '',
                        ].join(' ')}
                    >
                        {/* 3D Canvas (3D モード時は表示、それ以外は隠して WebGL コンテキストを保つ) */}
                        <canvas
                            ref={canvasRef}
                            className={[
                                styles['vcon-studio__canvas'],
                                activeCut?.mode === '3d' ? '' : styles['vcon-studio__canvas--hidden'],
                            ].join(' ')}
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

                        {/* 確定モード時: 上部シーン説明・下部仮セリフオーバーレイ + 編集/素材クイックボタン */}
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

                                <div className={styles['vcon-studio__stage-hud']}>
                                    {isDesktop === true && (selectedCut?.mode === '3d' || selectedCut?.mode === '2d') && (
                                        <button
                                            type="button"
                                            className={[styles['vcon-studio__btn'], styles['vcon-studio__btn--primary']].join(' ')}
                                            onClick={enterEditMode}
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
                                            <span>このコマを切り出し・加工</span>
                                        </button>
                                    )}
                                </div>
                            </>
                        )}

                        {/* 3D 全画面編集モード時の上部ヒントと下部カメラバー */}
                        {editMode.value === '3d' && (
                            <>
                                <div className={styles['vcon-studio__edit-banner']}>
                                    <Icon icon="material-symbols:view-in-ar" width={17} />
                                    <span>
                                        3D 編集モード — 左ドラッグ:移動 / 右ドラッグ:見回し / Ctrl+左:回転 / ホイール:寄り / Alt+ホイール:焦点距離 / クリック:選択＆AF / W:移動ギズモ / E:回転ギズモ
                                    </span>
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
                                        void engine.captureShotBlob(1280, 720)
                                            .then((blob) => onCaptureSnapshot(blob, selectedCut?.title ?? 'Previs'))
                                            .finally(() => { isExporting.value = false; });
                                    }}
                                    onCommit={commitEditMode}
                                    onDiscard={discardEditMode}
                                />
                            </>
                        )}
                    </div>

                    {/* 下段: PC はフル2層タイムライン、スマホは軽量通し再生＆カット確認リスト */}
                    {isDesktop === true ? (
                        <VConTimeline
                            cuts={vcon.value.cuts}
                            audioTracks={vcon.value.audioTracks}
                            availableAudios={availableAudios}
                            bpm={vcon.value.bpm}
                            bpmOffsetSec={vcon.value.bpmOffsetSec}
                            currentSec={currentSec.value}
                            isPlaying={isPlaying.value}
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
                                }, false);
                            }}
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
                                }), false);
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
                                }), false);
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
                    ) : (
                        /* スマホ用の閲覧・通し再生・カット確認ビュー */
                        <div className={styles['vcon-studio__mobile-bar']}>
                            <div className={styles['vcon-studio__mobile-controls']}>
                                <button
                                    type="button"
                                    className={[styles['vcon-studio__btn'], styles['vcon-studio__btn--primary']].join(' ')}
                                    onClick={() => { isPlaying.value = !isPlaying.peek(); }}
                                >
                                    <Icon icon={isPlaying.value === true ? 'material-symbols:pause' : 'material-symbols:play-arrow'} width={18} />
                                    <span>{isPlaying.value === true ? '停止' : '通し再生'}</span>
                                </button>
                                <span className={styles['vcon-studio__mobile-time']}>
                                    {currentSec.value.toFixed(1)}s / {cutTimeline.totalSec.toFixed(1)}s
                                </span>
                                <span className={styles['vcon-studio__mobile-note']}>3D 編集は PC 専用</span>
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
                                        <span>{cut.durationSec.toFixed(1)}s · {cut.mode}</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                </main>

                {/* 右ペイン: 開閉式の紐づけセッションドロワー (PC) */}
                {isDesktop === true && isSessionDrawerOpen.value === true && (
                    <LinkedSessionDrawer
                        projectId={projectId}
                        selectedCut={selectedCut}
                        sessions={sessions}
                        generalVideos={generalVideos}
                        onClose={() => { isSessionDrawerOpen.value = false; }}
                        onLinkSession={(cutId, sessionId) => {
                            vcon.value = {
                                ...vcon.peek(),
                                cuts: vcon.peek().cuts.map((c) => (
                                    c.id === cutId
                                        ? { ...c, linkedSessionIds: [...new Set([...c.linkedSessionIds, sessionId])] }
                                        : c
                                )),
                            };
                            void flushPendingSave().then(() => onLinkSession(cutId, sessionId));
                        }}
                        onUnlinkSession={(cutId, sessionId) => {
                            vcon.value = {
                                ...vcon.peek(),
                                cuts: vcon.peek().cuts.map((c) => (
                                    c.id === cutId
                                        ? { ...c, linkedSessionIds: c.linkedSessionIds.filter((id) => id !== sessionId) }
                                        : c
                                )),
                            };
                            void flushPendingSave().then(() => onUnlinkSession(cutId, sessionId));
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
                )}
            </div>

            <CharacterSettingsModal
                isOpen={isCharModalOpen.value}
                characters={characters}
                onClose={() => { isCharModalOpen.value = false; }}
                onSaveCharacter={(config, scope) => {
                    void onSaveCharacter(config, scope).then(() => {
                        isCharModalOpen.value = false;
                        onNotify(`キャラクター「${config.name}」の設定を保存しました。`);
                    });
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
