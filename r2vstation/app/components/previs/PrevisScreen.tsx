import { Button, Input, Select, SelectItem, Switch, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useLoaderData, useSearchParams } from 'react-router';

import { ContextMenu } from '~/components/ContextMenu';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { PrevisCameraStrip } from '~/components/previs/PrevisCameraStrip';
import { PrevisFinderOverlay } from '~/components/previs/PrevisFinderOverlay';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { mediaUrl } from '~/components/screens/viewModels';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { defaultPrevisCameraState } from '~/previs/camera-rig';
import { PrevisEngine } from '~/previs/previs-engine';
import { buildWorldDefaultPoses, computeFinderRect, outputSizeForAspect, previsCameraToShotCamera, shotCameraToPrevisCamera } from '~/previs/previs-shot';
import { previsCameraDrafts, previsGuides } from '~/stores/previsCamera';

import styles from './PrevisScreen.module.scss';

import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { PrevisCameraStripAction } from '~/components/previs/PrevisCameraStrip';
import type { PrevisReferenceOverlayState } from '~/components/previs/PrevisFinderOverlay';
import type { PrevisCameraState } from '~/previs/camera-rig';
import type { FinderFrameRect, PrevisReadout } from '~/previs/previs-engine';
import type { PrevisLoaderData } from '~/routes/projects.$projectId.previs';


type WorldView = PrevisLoaderData['worlds'][number];
type ShotView = WorldView['shots'][number];
/** 撮影画面で自動保存するショットの設定の変更 */
type ShotSettingsPatch = { name?: string; output?: { width: number; height: number }; depth?: { nearMeters?: number; farMeters?: number; excludeFloor?: boolean } };
type CaptureResult = {
    shot: ShotView;
    rendered: { colorRootPath: string; depthRootPath: string; colorPath: string; revision: number; isReused: boolean };
};

/** ショットの一覧と設定のペインの既定の幅と UI ステートキー */
const PANE_WIDTH_DEFAULT_PX = 320;
const PANE_WIDTH_KEY = 'previs';
/** 書き出しの長辺の選択肢 (px) */
const LONG_SIDES = [1280, 1920, 2560, 3840];
/** 撮影枠の周りに空ける余白 (カメラ操作バーはビューポートの下に置くので、枠の情報表示と角の印が収まる分だけ空ける) */
const DESKTOP_FINDER_INSETS = { top: 20, right: 28, bottom: 20, left: 28 };
const MOBILE_FINDER_INSETS = { top: 10, right: 10, bottom: 10, left: 10 };
/** ショットの名前と深度の範囲の自動保存を待つ時間 */
const AUTOSAVE_DELAY_MS = 500;


/**
 * 3D プリビズの撮影画面: ワールド (シーン) とショットを選び、カメラのアングル・レンズ・ボケ・ピントを調整して静止画と深度画像を書き出す
 *
 * PC は左にワールドとショットの一覧と書き出しの設定、右に広いビューポートとその下のカメラ操作バーを置く。
 * スマホは上端で「ショット」と「カメラ」を切り替え、カメラではビューポートの下に操作バーを置く。
 * ワールドの配置やモデリングは AI エージェントの担当なので、この画面ではオブジェクトを動かさない。
 */
export function PrevisScreen() {
    const data = useLoaderData() as PrevisLoaderData;
    const [searchParams, setSearchParams] = useSearchParams();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const saveOperation = useOperation();
    const captureOperation = useOperation();
    const shotOperation = useOperation();
    const referenceOperation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    const paneWidth = useSignal(data.uiState.columnWidths[PANE_WIDTH_KEY] ?? PANE_WIDTH_DEFAULT_PX);
    const mobileTab = useSignal<'shots' | 'camera'>(searchParams.has('shotId') === true ? 'camera' : 'shots');
    const runningAction = useSignal<string | null>(null);
    const isWorldLoading = useSignal(false);
    const shotMenu = useSignal<{ shot: ShotView; position: ContextMenuPosition } | null>(null);
    const finderRect = useSignal<FinderFrameRect>({ x: 0, y: 0, width: 640, height: 360 });
    const readout = useSignal<PrevisReadout>({ horizonY: 180, eyeHeight: 1.45 });
    const isFocusAuto = useSignal(true);
    const isFaceFocus = useSignal(true);
    const reference = useSignal<PrevisReferenceOverlayState>({ url: null, name: '', isVisible: false, opacity: 0.45 });
    // ショットがまだないワールドで動かしたカメラ (ショットへ保存するまで操作バーに表示する値)
    const freeCamera = useSignal<PrevisCameraState | null>(null);
    // 自動保存の入力中の値 (保存が返ってくるまで、読み直した正本で入力を巻き戻さない)
    const nameInput = useSignal('');
    const nearInput = useSignal('');
    const farInput = useSignal('');

    // PC とスマホの切り替えでキャンバスの要素が作り直されたらエンジンをつなぎ直すため、要素を状態として持つ
    const [canvasElement, setCanvasElement] = useState<HTMLCanvasElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const engineRef = useRef<PrevisEngine | null>(null);
    const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // まだ送っていないショットの設定の変更 (キーは `ワールド ID/ショット ID`)。続けて別の項目を変えても前の変更を捨てないよう、ショットごとにまとめる
    const pendingSavesRef = useRef(new Map<string, { worldId: string; shotId: string; patch: ShotSettingsPatch }>());
    // 設定の保存は1つの口で送るため、前の要求が打ち切られないよう順に送る
    const saveChainRef = useRef<Promise<void>>(Promise.resolve());
    // 保存したショットのカメラを当てている最中は、カメラの変化を「まだ撮影していない調整」として記録しない
    const isApplyingRef = useRef(false);
    // エンジンへカメラを当て終えたショットのキー。当てる前のリサイズで既定のカメラを調整中のアングルとして記録しないために使う
    const appliedKeyRef = useRef<string | null>(null);

    // 選んでいるワールドとショット (URL が正。id が重複したワールドは選べない)
    const usableWorlds = data.worlds.filter(world => world.duplicateIdFolders.length === 0);
    const duplicatedWorlds = data.worlds.filter(world => world.duplicateIdFolders.length > 0);
    const world = usableWorlds.find(entry => entry.id === searchParams.get('worldId')) ?? usableWorlds[0] ?? null;
    const shot = world?.shots.find(entry => entry.id === searchParams.get('shotId')) ?? world?.shots[0] ?? null;
    const characters = world !== null ? data.charactersByWorld[world.folder] ?? [] : [];
    const draftKey = world !== null && shot !== null ? `${data.project.id}/${world.id}/${shot.id}` : null;
    const savedCamera = shot !== null ? shotCameraToPrevisCamera(shot.camera) : defaultPrevisCameraState();
    const draftCamera = draftKey !== null ? previsCameraDrafts.value[draftKey] : undefined;
    const camera = draftCamera ?? (shot !== null ? savedCamera : freeCamera.value ?? savedCamera);
    // 撮影したアングルから動かしたか (保存と同じ丸めで比べる)
    const isCameraChanged = draftCamera !== undefined && shot !== null && JSON.stringify(previsCameraToShotCamera(draftCamera)) !== JSON.stringify(shot.camera);
    const longSide = shot !== null ? Math.max(shot.output.width, shot.output.height) : 1920;
    const outputSize = outputSizeForAspect(longSide, camera.aspect);
    const lastSessionID = data.uiState.lastSessionID;
    const lastSessionPath = lastSessionID !== null && data.sessions.some(session => session.id === lastSessionID) === true
        ? `/projects/${data.project.id}/sessions/${lastSessionID}`
        : null;

    // エンジンのコールバックとスナックバーのボタンは作った時点の関数を持ち続けるので、最新の選択は ref から読む
    const latestRef = useRef({ world, shot, draftKey, lastSessionPath, camera, characters });
    latestRef.current = { world, shot, draftKey, lastSessionPath, camera, characters };

    // 描画の結果に関わるワールドの内容だけで読み込み直しを判定する (ショットの追加や撮影の記録では読み直さない)
    const worldKey = world !== null ? JSON.stringify([world.folder, world.objects, world.characters, world.ambientLight, world.sunDirection, world.defaultOverrideColor, world.useFlatPrevisShading, characters]) : 'none';
    const shotKey = JSON.stringify([draftKey, shot?.camera, shot?.objects]);

    // 選んだショットが変わったときだけ、自動保存の入力欄を正本の値に合わせる (保存後の読み直しで入力中の文字を巻き戻さない)
    // 別のワールドに同じ id のショットがあっても入れ替わるよう、作品・ワールド・ショットを含むキーで判定する
    useEffect(() => {
        const current = latestRef.current.shot;
        if (current === null) return;
        nameInput.value = current.name;
        nearInput.value = String(current.depth.nearMeters);
        farInput.value = String(current.depth.farMeters);
    }, [draftKey, nameInput, nearInput, farInput]);

    /**
     * 選んでいるショットのカメラ (調整中ならそのアングル) と姿勢をエンジンへ当てる
     */
    const applyShotToEngine = () => {
        const engine = engineRef.current;
        if (engine === null) return;
        const current = latestRef.current;
        const nextCamera = (current.draftKey !== null ? previsCameraDrafts.peek()[current.draftKey] : undefined)
            ?? (current.shot !== null ? shotCameraToPrevisCamera(current.shot.camera) : defaultPrevisCameraState());
        isApplyingRef.current = true;
        try {
            // 前のショットの姿勢の上書きが残らないよう、ワールドの基本姿勢から当て直す
            engine.applyFrameState(nextCamera, { ...buildWorldDefaultPoses(current.world), ...(current.shot?.objects ?? {}) });
        } finally {
            isApplyingRef.current = false;
        }
        appliedKeyRef.current = current.draftKey;
        if (current.shot === null) freeCamera.value = null;
    };
    const applyShotToEngineRef = useRef(applyShotToEngine);
    applyShotToEngineRef.current = applyShotToEngine;

    // Three.js のエンジンの初期化と破棄。撮影だけの画面なので、クリックはオブジェクトを選ばずピント合わせに使う
    useEffect(() => {
        if (canvasElement === null) return;
        const engine = new PrevisEngine(canvasElement);
        engine.isObjectSelectable = false;
        engine.setEditMode(true);
        engine.onCameraChange = (state, nextReadout) => {
            readout.value = nextReadout;
            const { draftKey: key, shot: currentShot } = latestRef.current;
            if (isApplyingRef.current === true || appliedKeyRef.current !== key) return;
            // ショットがまだないワールドでは、保存先がないので操作バーの表示だけに使う
            if (key === null) {
                freeCamera.value = state;
                return;
            }
            const { [key]: previous, ...rest } = previsCameraDrafts.peek();
            // 撮影したアングルと同じに戻ったら (リサイズだけの変化も含む)、調整中のアングルとして持たない
            if (currentShot !== null && JSON.stringify(previsCameraToShotCamera(state)) === JSON.stringify(currentShot.camera)) {
                if (previous !== undefined) previsCameraDrafts.value = rest;
                return;
            }
            previsCameraDrafts.value = { ...rest, [key]: state };
        };
        engineRef.current = engine;
        return () => {
            engine.dispose();
            engineRef.current = null;
        };
    }, [canvasElement, readout, freeCamera]);

    // ワールドとキャラクターの読み込み
    useEffect(() => {
        const engine = engineRef.current;
        if (engine === null) return;
        const { world: current, characters: currentCharacters } = latestRef.current;
        let isCancelled = false;
        engine.setCharacters(currentCharacters);
        isWorldLoading.value = true;
        const baseUrl = current !== null ? `/api/files/${current.rootPath.split('/').map(encodeURIComponent).join('/')}/` : '';
        void engine.loadWorld(current, baseUrl).then(() => {
            // 読み込みの間に別のワールドへ切り替わっていれば古い結果を当てない
            if (isCancelled === true) return;
            engine.setFocusOptions(isFocusAuto.peek(), isFaceFocus.peek());
            applyShotToEngineRef.current();
        }).catch((error: unknown) => {
            void showSnackbar('error', `ワールドを読み込めませんでした。${error instanceof Error ? error.message : ''}`);
        }).finally(() => {
            if (isCancelled === false) isWorldLoading.value = false;
        });
        return () => {
            isCancelled = true;
        };
        // キャンバスが作り直されたら、新しいエンジンへワールドを読み込み直す
    }, [worldKey, canvasElement, isWorldLoading, isFocusAuto, isFaceFocus]);

    // ショットを切り替えたり、正本のショットのカメラが変わったりしたらエンジンへ当て直す
    useEffect(() => {
        if (isWorldLoading.peek() === true) return;
        applyShotToEngineRef.current();
    }, [shotKey, isWorldLoading]);

    // ステージの大きさと画面比率から撮影枠を決める
    useEffect(() => {
        const stage = stageRef.current;
        const engine = engineRef.current;
        if (stage === null || engine === null) return;
        const syncSize = () => {
            const rect = stage.getBoundingClientRect();
            const frame = computeFinderRect(rect.width, rect.height, latestRef.current.camera.aspect, isDesktop === true ? DESKTOP_FINDER_INSETS : MOBILE_FINDER_INSETS);
            finderRect.value = frame;
            engine.resize(rect.width, rect.height, frame);
        };
        syncSize();
        const observer = new ResizeObserver(syncSize);
        observer.observe(stage);
        return () => observer.disconnect();
    }, [camera.aspect, isDesktop, mobileTab.value, finderRect, canvasElement]);

    // 画面を離れるときとタブを閉じるときに、まだ送っていない設定の変更を捨てずに送る
    // この時点では画面の action の口 (fetcher) が使えないため、ページを離れても届く keepalive の要求で同じ action へ送る
    useEffect(() => {
        const actionUrl = `/projects/${data.project.id}/previs.data`;
        const sendPending = () => {
            if (autosaveTimerRef.current !== null) clearTimeout(autosaveTimerRef.current);
            autosaveTimerRef.current = null;
            const entries = [...pendingSavesRef.current.values()];
            pendingSavesRef.current.clear();
            for (const entry of entries) {
                void fetch(actionUrl, {
                    method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ intent: 'saveShot', worldId: entry.worldId, shot: { id: entry.shotId, ...entry.patch } }),
                }).catch((error: unknown) => console.error('Failed to save pending previs shot settings', error));
            }
        };
        window.addEventListener('pagehide', sendPending);
        return () => {
            window.removeEventListener('pagehide', sendPending);
            sendPending();
        };
    }, [data.project.id]);

    /**
     * 同じ操作の連打を防ぎ、処理中の表示を出す
     *
     * @param key 処理中の操作の識別子
     * @param task 実行する処理
     */
    const withRunning = async (key: string, task: () => Promise<void>) => {
        if (runningAction.peek() !== null) return;
        runningAction.value = key;
        try {
            await task();
        } finally {
            runningAction.value = null;
        }
    };

    /**
     * ワールドとショットを選ぶ (URL に載せる)
     *
     * @param worldId ワールドの id
     * @param shotId ショットの id (省略時はワールドの先頭)
     */
    const selectShot = (worldId: string, shotId?: string) => {
        setSearchParams(shotId !== undefined ? { worldId, shotId } : { worldId });
        if (isDesktop === false && shotId !== undefined) mobileTab.value = 'camera';
    };

    /**
     * まだ送っていないショットの設定の変更を、ショットごとに順に保存する
     *
     * @returns 送った保存がすべて終わったら解決する Promise
     */
    const flushShotSettings = (): Promise<void> => {
        if (autosaveTimerRef.current !== null) clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
        const entries = [...pendingSavesRef.current.values()];
        pendingSavesRef.current.clear();
        for (const entry of entries) {
            saveChainRef.current = saveChainRef.current.then(async () => {
                const result = await saveOperation.run({ intent: 'saveShot', worldId: entry.worldId, shot: { id: entry.shotId, ...entry.patch } });
                isSucceeded(result);
            });
        }
        return saveChainRef.current;
    };
    const flushShotSettingsRef = useRef(flushShotSettings);
    flushShotSettingsRef.current = flushShotSettings;

    // 別のショットやワールドへ切り替えたら、前のショットのまだ送っていない変更を確定させる
    useEffect(() => () => {
        void flushShotSettingsRef.current();
    }, [draftKey]);

    /**
     * ショットの名前・解像度・深度の範囲を保存する。待ち時間の間に続けて変えた項目は、ショットごとにまとめて送る
     *
     * @param patch 変える項目
     * @param delayMs 入力中の連続保存をまとめる待ち時間 (0 ならすぐ保存する)
     */
    const saveShotSettings = (patch: ShotSettingsPatch, delayMs = 0) => {
        const { world: currentWorld, shot: currentShot } = latestRef.current;
        if (currentWorld === null || currentShot === null) return;
        const key = `${currentWorld.id}/${currentShot.id}`;
        const previous = pendingSavesRef.current.get(key)?.patch ?? {};
        const merged: ShotSettingsPatch = { ...previous, ...patch, ...(previous.depth !== undefined || patch.depth !== undefined ? { depth: { ...previous.depth, ...patch.depth } } : {}) };
        pendingSavesRef.current.set(key, { worldId: currentWorld.id, shotId: currentShot.id, patch: merged });
        if (autosaveTimerRef.current !== null) clearTimeout(autosaveTimerRef.current);
        if (delayMs === 0) void flushShotSettings();
        else autosaveTimerRef.current = setTimeout(() => void flushShotSettingsRef.current(), delayMs);
    };

    /**
     * 書き出した画像を、直前に開いていたセッションの参照欄の末尾に追加する
     *
     * @param rootPath 画像の、作品の置き場からの相対パス
     */
    const appendToSession = async (rootPath: string) => {
        const target = latestRef.current.lastSessionPath;
        if (target === null) return;
        const result = await referenceOperation.run<{ name: string }>({ intent: 'appendReferences', paths: [rootPath] }, target);
        if (isSucceeded(result) === false) return;
        void showSnackbar('success', `${rootPath.split('/').at(-1)} を「${result.result.name}」の参照欄に追加しました。`);
    };

    /**
     * いまのアングルを撮影し、カラーと深度の画像を書き出す
     *
     * @param mode current は選んでいるショットを、new は新しいショットとして撮影する
     * @param isForced 同じアングルの画像があっても描き直すか
     */
    const capture = (mode: 'current' | 'new', isForced = false) => withRunning(mode === 'new' ? 'capture-new' : 'capture', async () => {
        const engine = engineRef.current;
        const { world: currentWorld, shot: currentShot, draftKey: currentKey } = latestRef.current;
        if (engine === null || currentWorld === null) return;
        // 名前や深度の範囲の変更を待ち時間の途中で捨てず、撮影に反映させる
        await flushShotSettings();
        const state: PrevisCameraState = { ...engine.rig.state, position: [...engine.rig.state.position] };
        const shotCamera = previsCameraToShotCamera(state);
        const output = outputSizeForAspect(currentShot !== null ? Math.max(currentShot.output.width, currentShot.output.height) : 1920, state.aspect);
        const shotInput = mode === 'current' && currentShot !== null
            ? { id: currentShot.id, camera: shotCamera, output }
            : { camera: shotCamera, output, objects: currentShot?.objects ?? {}, ...(currentShot !== null ? { depth: currentShot.depth } : {}) };
        const result = await captureOperation.run<CaptureResult>({ intent: 'captureShot', worldId: currentWorld.id, shot: shotInput, force: isForced });
        /**
         * アングルを保存したショットを選び、調整中のアングルとして持ち続けない (撮影の成否にかかわらずショットの正本になったため)
         *
         * @param savedShot アングルを保存したショット
         */
        const adoptSavedShot = (savedShot: ShotView) => {
            if (currentKey !== null) {
                const { [currentKey]: _captured, ...rest } = previsCameraDrafts.peek();
                previsCameraDrafts.value = rest;
            }
            if (savedShot.id !== currentShot?.id) selectShot(currentWorld.id, savedShot.id);
        };
        if (result.ok === false) {
            // 描画だけに失敗したときもアングルは保存済みなので、そのショットを選んで撮り直しの対象にする (空のショットを増やさない)
            const savedShot = (result as { shot?: ShotView }).shot;
            if (savedShot !== undefined) adoptSavedShot(savedShot);
            isSucceeded(result);
            return;
        }
        const { shot: savedShot, rendered } = result.result;
        adoptSavedShot(savedShot);
        const revision = `r${String(rendered.revision).padStart(2, '0')}`;
        const actions = [
            ...(latestRef.current.lastSessionPath !== null ? [{ label: '参照欄に追加', icon: 'solar:add-square-linear', onPress: () => appendToSession(rendered.colorRootPath) }] : []),
            ...(rendered.isReused === true ? [{ label: '撮り直す', icon: 'solar:restart-linear', onPress: () => capture('current', true) }] : []),
        ];
        void showSnackbar('success', rendered.isReused === true
            ? `${savedShot.name} は同じアングルの画像 (${revision}) がすでにあるので、それを使います。`
            : `${savedShot.name} を撮影し、カラーと深度の画像 (${revision}) を 03_Previs/Exports に保存しました。`, actions.length > 0 ? { actions } : undefined);
    });

    /**
     * ショットを複製して、複製したショットを選ぶ
     *
     * @param source 複製元のショット
     */
    const duplicateShot = (source: ShotView) => withRunning(`duplicate:${source.id}`, async () => {
        const currentWorld = latestRef.current.world;
        if (currentWorld === null) return;
        const result = await shotOperation.run<ShotView>({
            intent: 'saveShot', worldId: currentWorld.id,
            shot: { name: `${source.name} のコピー`, camera: source.camera, objects: source.objects, output: source.output, depth: source.depth },
        });
        if (isSucceeded(result) === false) return;
        selectShot(currentWorld.id, result.result.id);
        void showSnackbar('success', `${source.name} を複製しました。`);
    });

    /**
     * ショットをワールドから外す (書き出した画像は残し、スナックバーから元に戻せる)
     *
     * @param target 外すショット
     */
    const deleteShot = (target: ShotView) => withRunning(`delete:${target.id}`, async () => {
        const currentWorld = latestRef.current.world;
        if (currentWorld === null) return;
        // 外した後に未送信の設定が届くと同じ id のショットを作り直してしまうため、先に確定させる
        await flushShotSettings();
        const result = await shotOperation.run<{ shot: ShotView; index: number }>({ intent: 'deleteShot', worldId: currentWorld.id, shotId: target.id });
        if (isSucceeded(result) === false) return;
        const removed = result.result;
        void showSnackbar('success', `${target.name} をワールドから外しました。書き出した画像はそのまま残ります。`, {
            action: {
                label: '元に戻す',
                icon: 'solar:undo-left-linear',
                onPress: async () => {
                    const restored = await shotOperation.run({ intent: 'restoreShot', worldId: currentWorld.id, shot: removed.shot, index: removed.index });
                    if (isSucceeded(restored) === false) return;
                    void showSnackbar('success', `${target.name} を元に戻しました。`);
                },
            },
        });
    });

    /**
     * いまのアングルから新しいショットを作る (撮影はしない)
     */
    const createShot = () => withRunning('create', async () => {
        const engine = engineRef.current;
        const currentWorld = latestRef.current.world;
        if (currentWorld === null) return;
        const state = engine !== null ? { ...engine.rig.state, position: [...engine.rig.state.position] as [number, number, number] } : defaultPrevisCameraState();
        const result = await shotOperation.run<ShotView>({
            intent: 'saveShot', worldId: currentWorld.id,
            shot: { camera: previsCameraToShotCamera(state), output: outputSizeForAspect(1920, state.aspect) },
        });
        if (isSucceeded(result) === false) return;
        selectShot(currentWorld.id, result.result.id);
        void showSnackbar('success', `${result.result.name} を作りました。アングルを決めてシャッターで撮影します。`);
    });

    /**
     * カメラ操作バーからの変更をエンジンへ当てる (エンジンが調整中のアングルとして記録する)
     *
     * @param patch 変える項目
     */
    const updateCamera = (patch: Partial<PrevisCameraState>) => {
        const engine = engineRef.current;
        if (engine === null) return;
        const next = { ...engine.rig.state, ...patch, position: [...(patch.position ?? engine.rig.state.position)] as [number, number, number] };
        engine.rig.state = next;
        engine.rig.apply();
    };

    const isCapturing = runningAction.value === 'capture' || runningAction.value === 'capture-new';
    const stripActions: PrevisCameraStripAction[] = [
        {
            key: 'capture-new',
            icon: 'material-symbols:add-a-photo-outline',
            label: '別ショットとして保存',
            tooltip: 'いまのアングルを新しいショットとして撮影し、選んでいるショットはそのまま残す',
            isDisabled: world === null || shot === null || (runningAction.value !== null && isCapturing === false),
            isLoading: runningAction.value === 'capture-new',
            onPress: () => void capture('new'),
        },
        {
            key: 'capture',
            icon: 'material-symbols:photo-camera',
            label: shot !== null ? 'このショットを撮影' : '撮影',
            tooltip: 'いまのアングルをショットに保存し、カラーと深度の画像を書き出す',
            isPrimary: true,
            isDisabled: world === null || (runningAction.value !== null && isCapturing === false),
            isLoading: runningAction.value === 'capture',
            onPress: () => void capture(shot !== null ? 'current' : 'new'),
        },
    ];

    const header = (
        <ScreenHeader
            leading={<ProjectSwitcherButton projectId={data.project.id} projectName={data.project.name} compact={isDesktop === false} />}
            icon={isDesktop === true ? 'solar:camera-linear' : undefined}
            title="プリビズ"
            facets={isDesktop === false ? {
                ariaLabel: 'プリビズの面',
                items: [{ key: 'shots', label: 'ショット', icon: 'solar:gallery-wide-linear' }, { key: 'camera', label: 'カメラ', icon: 'solar:camera-linear' }],
                selectedKey: mobileTab.value,
                onChange: (key) => {
                    mobileTab.value = key as typeof mobileTab.value;
                },
            } : undefined}
        />
    );

    const latestOutput = shot?.outputs;
    const projectPath = data.project.path;
    const paneScrollRef = usePreservedScroll<HTMLDivElement>(`previs-pane:${data.project.id}:${world?.id ?? ''}`);
    const pane = (
        <div ref={paneScrollRef} className={`${styles['previs-pane']} scrollbar-thin`}>
            <div className={styles['previs-pane__world']}>
                <Select
                    size="sm"
                    className="min-w-0 flex-1"
                    aria-label="ワールド"
                    placeholder="ワールドがありません"
                    selectedKeys={world !== null ? [world.id] : []}
                    disabledKeys={duplicatedWorlds.map(entry => `${entry.folder}:duplicate`)}
                    isDisabled={data.worlds.length === 0}
                    startContent={<Icon icon="solar:box-linear" width="16" className="shrink-0" />}
                    onSelectionChange={(keys) => {
                        const key = [...keys][0];
                        if (typeof key === 'string' && key.endsWith(':duplicate') === false) selectShot(key);
                    }}
                >
                    {[
                        ...usableWorlds.map(entry => <SelectItem key={entry.id} description={`${entry.shots.length} ショット`}>{entry.name}</SelectItem>),
                        ...duplicatedWorlds.map(entry => (
                            <SelectItem key={`${entry.folder}:duplicate`} description={`id が ${entry.duplicateIdFolders.join('、')} と重複しています`}>{`${entry.name} (${entry.folder})`}</SelectItem>
                        )),
                    ]}
                </Select>
                <Tooltip content="いまのアングルから新しいショットを作る">
                    <Button
                        size="sm"
                        variant="flat"
                        color="primary"
                        isIconOnly
                        className="shrink-0"
                        aria-label="新しいショットを作る"
                        isDisabled={world === null}
                        isLoading={runningAction.value === 'create'}
                        onPress={() => void createShot()}
                    >
                        <Icon icon="solar:add-circle-linear" width="18" />
                    </Button>
                </Tooltip>
            </div>
            {duplicatedWorlds.length > 0 && (
                <p className={styles['previs-pane__warning']}>
                    <Icon icon="solar:danger-triangle-linear" width="16" className="shrink-0" />
                    <span>{duplicatedWorlds.map(entry => entry.folder).join('、')} の World.json の id が重複しているため開けません。複製したフォルダの id を別の値に書き換えてください。</span>
                </p>
            )}
            {world === null ? (
                <p className={styles['previs-pane__empty']}>
                    ワールドがまだありません。AI エージェントに 3D ワールドの作成を頼むと、ここでアングルを決めて静止画と深度画像を撮影できます。
                </p>
            ) : world.shots.length === 0 ? (
                <p className={styles['previs-pane__empty']}>
                    ショットがありません。ビューポートでアングルを決めてシャッターを押すと、最初のショットとして保存します。
                </p>
            ) : (
                <ul className={styles['shot-list']} aria-label="ショット">
                    {world.shots.map((entry) => {
                        const isSelected = entry.id === shot?.id;
                        const hasDraft = previsCameraDrafts.value[`${data.project.id}/${world.id}/${entry.id}`] !== undefined;
                        return (
                            <li key={entry.id}>
                                <div
                                    role="button"
                                    tabIndex={0}
                                    aria-current={isSelected === true ? 'true' : undefined}
                                    className={[styles['shot-list__item'], isSelected === true ? styles['shot-list__item--selected'] : ''].join(' ')}
                                    onClick={() => selectShot(world.id, entry.id)}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            selectShot(world.id, entry.id);
                                        }
                                    }}
                                    onContextMenu={(event) => {
                                        event.preventDefault();
                                        shotMenu.value = { shot: entry, position: { x: event.clientX, y: event.clientY } };
                                    }}
                                >
                                    <div className={styles['shot-list__thumbnail']}>
                                        {entry.outputs?.colorPath !== undefined
                                            ? <img src={mediaUrl('thumbnails', `${projectPath}/${entry.outputs.colorPath}`)} alt="" loading="lazy" />
                                            : <Icon icon="solar:camera-minimalistic-linear" width="20" />}
                                    </div>
                                    <div className={styles['shot-list__text']}>
                                        <span className={styles['shot-list__name']}>{entry.name}</span>
                                        <span className={styles['shot-list__meta']}>
                                            {Math.round(entry.camera.fovMm)}mm · {entry.camera.panFocus === true ? 'パンフォーカス' : `F${entry.camera.fStop}`}
                                            {entry.outputs !== undefined ? ` · r${String(entry.outputs.revision).padStart(2, '0')}` : ' · 未撮影'}
                                            {hasDraft === true && isSelected === false ? ' · 調整中' : ''}
                                        </span>
                                    </div>
                                    <Button
                                        size="sm"
                                        variant="light"
                                        isIconOnly
                                        aria-label={`${entry.name} の操作`}
                                        className="shrink-0"
                                        onPress={(event) => {
                                            const rect = (event.target as HTMLElement).getBoundingClientRect();
                                            shotMenu.value = { shot: entry, position: { x: rect.left, y: rect.bottom } };
                                        }}
                                    >
                                        <Icon icon="solar:menu-dots-bold" width="18" className="rotate-90" />
                                    </Button>
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}
            {world !== null && shot !== null && (
                <section className={styles['shot-settings']} aria-label={`${shot.name} の書き出し`}>
                    <Input
                        size="sm"
                        label="ショットの名前"
                        value={nameInput.value}
                        onValueChange={(value) => {
                            nameInput.value = value;
                            if (value.trim() !== '') saveShotSettings({ name: value.trim() }, AUTOSAVE_DELAY_MS);
                        }}
                    />
                    <Select
                        size="sm"
                        label="書き出しの解像度"
                        selectedKeys={[String(longSide)]}
                        onSelectionChange={(keys) => {
                            const key = [...keys][0];
                            if (key !== undefined) saveShotSettings({ output: outputSizeForAspect(Number(key), camera.aspect) });
                        }}
                        renderValue={() => `${outputSize.width} × ${outputSize.height}`}
                    >
                        {LONG_SIDES.map((side) => {
                            const size = outputSizeForAspect(side, camera.aspect);
                            return <SelectItem key={String(side)}>{`${size.width} × ${size.height}`}</SelectItem>;
                        })}
                    </Select>
                    <div className={styles['shot-settings__depth']}>
                        <Input
                            size="sm"
                            type="number"
                            label="深度の手前 (白)"
                            endContent={<span className="text-xs text-app-light">m</span>}
                            min={0}
                            step={0.1}
                            value={nearInput.value}
                            isInvalid={Number(nearInput.value) >= Number(farInput.value)}
                            onValueChange={(value) => {
                                nearInput.value = value;
                                const near = Number(value);
                                if (value !== '' && near >= 0 && near < Number(farInput.peek())) saveShotSettings({ depth: { nearMeters: near } }, AUTOSAVE_DELAY_MS);
                            }}
                        />
                        <Input
                            size="sm"
                            type="number"
                            label="深度の奥 (黒)"
                            endContent={<span className="text-xs text-app-light">m</span>}
                            min={0}
                            step={0.1}
                            value={farInput.value}
                            isInvalid={Number(nearInput.value) >= Number(farInput.value)}
                            onValueChange={(value) => {
                                farInput.value = value;
                                const far = Number(value);
                                if (value !== '' && far > Number(nearInput.peek())) saveShotSettings({ depth: { farMeters: far } }, AUTOSAVE_DELAY_MS);
                            }}
                        />
                    </div>
                    {Number(nearInput.value) >= Number(farInput.value) && (
                        <p className="text-xs leading-[1.6] text-danger">深度の手前の距離は奥の距離より小さくしてください。</p>
                    )}
                    <Switch
                        size="sm"
                        isSelected={shot.depth.excludeFloor}
                        onValueChange={value => saveShotSettings({ depth: { excludeFloor: value } })}
                    >
                        <span className="text-sm">深度画像から床を除く</span>
                    </Switch>
                    {latestOutput !== undefined && latestOutput.colorPath !== undefined && latestOutput.depthPath !== undefined ? (
                        <div className={styles['shot-settings__outputs']}>
                            {[{ kind: '画像', path: latestOutput.colorPath }, { kind: '深度', path: latestOutput.depthPath }].map(item => (
                                <figure key={item.kind} className={styles['output-card']}>
                                    <Link to={`/projects/${data.project.id}/materials?path=${encodeURIComponent(`${projectPath}/${item.path}`)}`} className={styles['output-card__image']} aria-label={`${item.kind}を素材で開く`}>
                                        <img src={mediaUrl('thumbnails', `${projectPath}/${item.path}`)} alt="" />
                                    </Link>
                                    <figcaption className={styles['output-card__caption']}>
                                        <span className="truncate">{item.kind} · r{String(latestOutput.revision).padStart(2, '0')}</span>
                                        {lastSessionPath !== null && (
                                            <Tooltip content="直前に開いていたセッションの参照欄に追加">
                                                <Button size="sm" variant="flat" isIconOnly aria-label={`${item.kind}を参照欄に追加`} onPress={() => void appendToSession(`${projectPath}/${item.path}`)}>
                                                    <Icon icon="solar:add-square-linear" width="16" />
                                                </Button>
                                            </Tooltip>
                                        )}
                                    </figcaption>
                                </figure>
                            ))}
                        </div>
                    ) : (
                        <p className={styles['previs-pane__hint']}>まだ撮影していません。シャッターを押すと、カラーと深度の画像を 03_Previs/Exports に書き出します。</p>
                    )}
                </section>
            )}
            <ContextMenu
                position={shotMenu.value?.position ?? null}
                ariaLabel={`${shotMenu.value?.shot.name ?? 'ショット'} の操作`}
                onClose={() => {
                    shotMenu.value = null;
                }}
                items={shotMenu.value === null ? [] : [
                    {
                        key: 'duplicate',
                        label: 'ショットを複製',
                        icon: 'solar:copy-linear',
                        onAction: () => {
                            if (shotMenu.value !== null) void duplicateShot(shotMenu.value.shot);
                        },
                    },
                    {
                        key: 'delete',
                        label: 'ワールドから外す',
                        icon: 'solar:trash-bin-trash-linear',
                        isDanger: true,
                        onAction: () => {
                            if (shotMenu.value !== null) void deleteShot(shotMenu.value.shot);
                        },
                    },
                ]}
            />
        </div>
    );

    const stage = (
        <div className={styles['previs-stage']}>
            <div ref={stageRef} className={styles['previs-stage__viewport']}>
                <canvas ref={setCanvasElement} className={styles['previs-stage__canvas']} />
                <PrevisFinderOverlay camera={camera} frame={finderRect.value} readout={readout.value} guides={previsGuides.value} reference={reference.value} isEditMode />
                {isWorldLoading.value === true && (
                    <div className={styles['previs-stage__loading']} role="status">
                        <Icon icon="svg-spinners:ring-resize" width="18" />
                        <span>ワールドを読み込んでいます</span>
                    </div>
                )}
                {world === null && (
                    <div className={styles['previs-stage__empty']}>
                        <Icon icon="solar:box-linear" width="40" />
                        <p>ワールドを作ると、ここでアングルを決めて撮影できます。</p>
                    </div>
                )}
            </div>
            <PrevisCameraStrip
                camera={camera}
                guides={previsGuides.value}
                reference={reference.value}
                isFocusAuto={isFocusAuto.value}
                isFaceFocus={isFaceFocus.value}
                placement="docked"
                onUpdateCamera={updateCamera}
                onUpdateGuides={(patch) => {
                    previsGuides.value = { ...previsGuides.peek(), ...patch };
                }}
                onUpdateReference={(next) => {
                    reference.value = next;
                }}
                onUpdateFocusOptions={(isAuto, isFace) => {
                    isFocusAuto.value = isAuto;
                    isFaceFocus.value = isFace;
                    engineRef.current?.setFocusOptions(isAuto, isFace);
                }}
                onResetCamera={() => {
                    const key = latestRef.current.draftKey;
                    if (key !== null) {
                        const { [key]: _discarded, ...rest } = previsCameraDrafts.peek();
                        previsCameraDrafts.value = rest;
                    }
                    applyShotToEngineRef.current();
                    if (isCameraChanged === true) void showSnackbar('info', '撮影したときのアングルに戻しました。');
                }}
                resetTooltip={shot !== null ? '撮影したときのアングルに戻す' : 'カメラを初期位置へ戻す'}
                actions={stripActions}
            />
        </div>
    );

    // スマホは「ショット」と「カメラ」を上端で切り替える
    if (isDesktop === false) {
        return (
            <div className={styles['previs-mobile']}>
                {header}
                <main className={styles['previs-mobile__content']}>
                    <div className={mobileTab.value === 'shots' ? styles['previs-mobile__pane'] : styles['previs-mobile__hidden']}>{pane}</div>
                    <div className={mobileTab.value === 'camera' ? styles['previs-mobile__camera'] : styles['previs-mobile__hidden']}>{stage}</div>
                </main>
            </div>
        );
    }

    return (
        <div className={styles['previs']}>
            {header}
            <div className={styles['previs__body']}>
                <aside className={styles['previs__pane']} style={{ width: paneWidth.value }}>
                    {pane}
                    <ListPaneResizeHandle
                        widthPx={paneWidth.value}
                        minWidthPx={260}
                        maxWidthPx={520}
                        ariaLabel="ショットの一覧の幅を調整"
                        onWidthChange={(widthPx) => {
                            paneWidth.value = widthPx;
                        }}
                        onWidthCommit={widthPx => saveUIState({ columnWidths: { [PANE_WIDTH_KEY]: widthPx } })}
                    />
                </aside>
                <main className={styles['previs__stage']}>{stage}</main>
            </div>
        </div>
    );
}
