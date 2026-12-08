import { Button, ButtonGroup, Input, Progress, Select, SelectItem, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { Link, useLoaderData, useSearchParams } from 'react-router';

import { ContextMenu } from '~/components/ContextMenu';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { MaterialBrowser } from '~/components/MaterialBrowser';
import { MaterialCompare } from '~/components/MaterialCompare';
import { MaterialGrid, gridColumnsFor } from '~/components/MaterialGrid';
import { MATERIAL_DEFAULTS, MATERIAL_TOOLS, MaterialSettings } from '~/components/MaterialSettings';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { mediaUrl } from '~/components/screens/viewModels';
import { UploadModal } from '~/components/UploadModal';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import EntryListSelection from '~/utils/EntryListSelection';
import { basename } from '~/utils/PromptDoc';

import styles from './MaterialsScreen.module.scss';

import type { MouseEvent } from 'react';
import type { ContextMenuPosition } from '~/components/ContextMenu';
import type { MaterialEntry } from '~/components/MaterialBrowser';
import type { MaterialOptionValues, MaterialToolId } from '~/components/MaterialSettings';
import type { MaterialsLoaderData } from '~/routes/projects.$projectId.materials';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';
import type { IEntryListSelectionResult } from '~/utils/EntryListSelection';


type MaterialJob = MaterialsLoaderData['jobs'][number];

/** 素材の一覧・右加工パネル・フォルダ木の既定サイズと UI ステートキー */
const BROWSER_WIDTH_DEFAULT_PX = 300;
const BROWSER_WIDTH_KEY = 'materials';
const CONTROLS_WIDTH_DEFAULT_PX = 340;
const CONTROLS_WIDTH_KEY = 'materials-controls';
const TREE_HEIGHT_DEFAULT_PX = 220;
const TREE_HEIGHT_KEY = 'materials-tree-h';

/** ジョブの処理の表示名 (マスクの確認を含む) */
const JOB_TOOL_LABELS: Record<MaterialJob['options']['tool'], string> = {
    'image-ben3': '画像の背景除去 (BEN3)',
    'image-rmbg': '画像の背景除去 (RMBG 2.0)',
    'image-anime-matte': '画像の背景除去 (アニメ)',
    'image-color-deburn': '画像の色ムラ除去',
    'image-anime-dehalo': '画像の撮影馴染み補正',
    'video-ben3': '動画の背景除去 (BEN3)',
    'video-rmbg': '動画の背景除去 (RMBG 2.0)',
    'video-anime-dehalo': '動画の撮影馴染み補正',
    'matanyone2': 'MatAnyone2',
    'sam3': 'SAM 3.1 の切り抜き',
    'sam3-preview': 'SAM 3.1 のマスクの確認',
};

/** ジョブの状態の表示名 */
const JOB_STATUS_LABELS: Record<MaterialJob['worker']['status'], string> = {
    queued: '順番待ち',
    running: '処理中',
    cancelling: '取り消し中',
    cancelled: '取り消し済み',
    succeeded: '保存前',
    failed: '失敗',
};

/** 実行中の状態 */
const RUNNING_STATUSES = new Set(['queued', 'running', 'cancelling']);


/**
 * 素材ツール: 作品と Library の素材を選んで背景除去・切り抜きをかけ、結果を見比べて良ければ入力の隣に保存する
 *
 * PC は左に素材のファイラー、中央に入力と結果の見比べ、右に処理の設定と進み具合を並べる。
 * スマホは下端のタブで「素材」と「処理」を切り替える。
 */
export function MaterialsScreen() {
    const data = useLoaderData() as MaterialsLoaderData;
    const [searchParams] = useSearchParams();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const operation = useOperation();
    const uploadOperation = useOperation();
    const referenceOperation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    const initialPath = searchParams.get('path');
    // 一覧の選択 (Finder と同じ): 選んだ素材の集合・リード・次の Shift の起点
    const selectedPaths = useSignal<ReadonlySet<string>>(new Set(initialPath !== null ? [initialPath] : []));
    const selectedPath = useSignal<string | null>(initialPath);
    const anchorIndex = useSignal<number | null>(null);
    // 並べて1枚にするときの並び (プレビューの上で並べ替えた順。選択に無いパスは使わない)
    const gridOrder = useSignal<string[]>([]);
    // 直前に保存した素材ツールの結果 (参照欄に足せるように、結果の横に出す)
    const lastSavedPath = useSignal<string | null>(null);
    const selectedJobId = useSignal<string | null>(null);
    const toolByKind = useSignal<{ image: MaterialToolId; video: MaterialToolId }>({ image: 'image-ben3', video: 'video-rmbg' });
    const optionValues = useSignal<Record<MaterialToolId, MaterialOptionValues>>(structuredClone(MATERIAL_DEFAULTS));
    const previewSeconds = useSignal(0);
    const initialCutoutPath = useSignal('');
    const mobileTab = useSignal<'files' | 'process'>(initialPath !== null ? 'process' : 'files');
    const browserWidth = useSignal(data.uiState.columnWidths[BROWSER_WIDTH_KEY] ?? BROWSER_WIDTH_DEFAULT_PX);
    const controlsWidth = useSignal(data.uiState.columnWidths[CONTROLS_WIDTH_KEY] ?? CONTROLS_WIDTH_DEFAULT_PX);
    // 加工パネルは既定で閉じて素材ビューワーを広く見せる (現在実行中のジョブがあるときだけ開く)
    const isProcessOpen = useSignal(data.jobs.some(job => RUNNING_STATUSES.has(job.worker.status)));
    const isResizingControls = useSignal(false);
    const activeFolder = useSignal<string | null>(null);
    // ギャラリー上で並べて1枚にするための複数選択を始めた直後 (1件選択中でも一覧に留まって2枚目を選べる)
    const isGallerySelecting = useSignal(false);
    const galleryMenu = useSignal<{ entry: MaterialEntry; position: ContextMenuPosition } | null>(null);
    const uploadFiles = useSignal<File[]>([]);
    const runningAction = useSignal<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    // URL の ?path=... が切り替わったときも対象の素材へ選択を合わせる
    useEffect(() => {
        if (initialPath === null || initialPath === selectedPath.peek()) {
            return;
        }
        isGallerySelecting.value = false;
        selectedPaths.value = new Set([initialPath]);
        selectedPath.value = initialPath;
        mobileTab.value = 'process';
    }, [initialPath, selectedPaths, selectedPath, mobileTab, isGallerySelecting]);

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    const projectPath = `/projects/${data.project.id}`;
    const entries: MaterialEntry[] = data.materials.map(material => ({
        path: material.path,
        name: material.name,
        folder: material.folder,
        folderName: material.folderName,
        sessionName: material.sessionName,
        // loader は画像と動画だけを返す (型は文字列なので、ここで2種類に絞る)
        kind: material.kind === 'video' ? 'video' : 'image',
        thumbnailUrl: mediaUrl('thumbnails', material.path),
    }));
    const rootLabels = new Map([[data.project.path, data.project.name], ['Library', 'Library']]);
    // 1件だけ選んでいるときは、その1件に処理をかける。複数のときは並べて1枚にする
    const isComposing = selectedPaths.value.size >= 2;
    const singlePath = selectedPaths.value.size === 1 ? [...selectedPaths.value][0] : null;
    const selected = isGallerySelecting.value === false && singlePath !== null
        ? entries.find(entry => entry.path === singlePath) ?? null
        : null;
    // 現在開いているフォルダ内の素材一覧 (中央のサムネイル俯瞰グリッドと前後送りに使う)
    const folderEntries = (activeFolder.value !== null
        ? entries.filter(entry => entry.folder === activeFolder.value)
        : entries
    ).sort((left, right) => left.name.localeCompare(right.name, 'ja'));
    const selectedFolderIndex = selected !== null ? folderEntries.findIndex(entry => entry.path === selected.path) : -1;
    const prevFolderEntry = selectedFolderIndex > 0 ? folderEntries[selectedFolderIndex - 1] : null;
    const nextFolderEntry = selectedFolderIndex >= 0 && selectedFolderIndex < folderEntries.length - 1
        ? folderEntries[selectedFolderIndex + 1]
        : null;
    // 並べる順: 並べ替えた順を先に、まだ並べていない選択は選んだ順で後ろに足す
    const gridPaths = [
        ...gridOrder.value.filter(path => selectedPaths.value.has(path)),
        ...[...selectedPaths.value].filter(path => gridOrder.value.includes(path) === false),
    ];
    const gridEntries = gridPaths.map(path => entries.find(entry => entry.path === path)).filter(entry => entry !== undefined);
    const hasVideoInGrid = gridEntries.some(entry => entry.kind === 'video');
    // 参照欄に足す先は、この作品で直前に開いていたセッション (なければ足す操作を出さない)
    // root の loader はセッションを移っても読み直されないので、この画面の loader が返す UI ステートから決める
    const lastSessionID = data.uiState.lastSessionID;
    const lastSessionPath = lastSessionID !== null && data.sessions.some(session => session.id === lastSessionID) === true
        ? `${projectPath}/sessions/${lastSessionID}`
        : null;
    // スナックバーのボタンは保存した時点の関数を持ち続けるので、押したときの行き先はこの ref から読む
    const lastSessionPathRef = useRef(lastSessionPath);
    lastSessionPathRef.current = lastSessionPath;
    // 選んだ素材が 03_Previs/Exports/ の PNG なら、作品フォルダからのパス (プリビズの撮影画面で開ける)
    const previsExportPrefix = `${data.project.path}/03_Previs/Exports/`;
    const selectedPrevisExport = selected !== null && selected.path.startsWith(previsExportPrefix) === true && /\.png$/i.test(selected.path) === true
        ? selected.path.slice(data.project.path.length + 1)
        : null;
    const jobs = data.jobs;
    // 見比べに出すジョブ: 選んだジョブ、なければ選んだ素材の最新のジョブ
    const shownJob = isComposing === true ? null : jobs.find(job => job.id === selectedJobId.value) ?? jobs.find(job => job.input.path === singlePath) ?? null;
    const tool = selected !== null ? toolByKind.value[selected.kind] : null;
    const toolInfo = MATERIAL_TOOLS.find(item => item.id === tool) ?? null;
    const values = tool !== null ? optionValues.value[tool] : {};
    const characters = [...new Set(data.materials
        .map(material => /^Library\/Characters\/([^/]+)\//.exec(material.path)?.[1])
        .filter((name): name is string => name !== undefined))];
    const isWorkerOnline = data.worker.isOnline === true;
    const runBlockedReason = isComposing === true ? null : selected === null
        ? (isDesktop === true ? '中央の一覧から、処理する画像か動画を選んでください。' : '一覧タブから、処理する画像か動画を選んでください。')
        : isWorkerOnline === false ? 'Worker を起動すると実行できます。' : null;

    /**
     * 一覧の選択を反映する (1件のときは URL のクエリも置き換え、再読み込みしても同じ素材を開く)
     *
     * @param result 選択の計算結果
     * @param shouldOpen スマホで処理の面へ移るときは true
     */
    const applySelection = (result: IEntryListSelectionResult, shouldOpen: boolean) => {
        selectedPaths.value = result.selectedUUIDs;
        selectedPath.value = result.currentUUID;
        anchorIndex.value = result.anchorIndex;
        selectedJobId.value = null;
        lastSavedPath.value = null;
        const single = result.selectedUUIDs.size === 1 ? [...result.selectedUUIDs][0] : null;
        // 選ぶたびに loader を走らせないよう、URL だけを置き換える
        window.history.replaceState(window.history.state, '', `${projectPath}/materials${single !== null ? `?path=${encodeURIComponent(single)}` : ''}`);
        if (shouldOpen === true) {
            mobileTab.value = 'process';
        }
    };

    /**
     * 1件だけを選んで処理の面を開く (アップロード直後・処理の一覧から)
     *
     * @param path 選ぶ素材
     */
    const selectOnly = (path: string) => {
        isGallerySelecting.value = false;
        const orderedPaths = folderEntries.map(entry => entry.path);
        const index = orderedPaths.indexOf(path);
        applySelection({ selectedUUIDs: new Set([path]), currentUUID: path, anchorIndex: index >= 0 ? index : null }, true);
    };

    /**
     * ギャラリー上で複数選択を切り替える (1件選択中はギャラリーに留まり、2件以上で組画像合成へ進む)
     *
     * @param path 切り替える素材のパス
     */
    const toggleGallerySelect = (path: string) => {
        const orderedPaths = folderEntries.map(entry => entry.path);
        const snapshot = { selectedUUIDs: selectedPaths.value, currentUUID: selectedPath.value, anchorIndex: anchorIndex.value };
        const next = EntryListSelection.toggleAdditive(orderedPaths, snapshot, path);
        isGallerySelecting.value = next.selectedUUIDs.size === 1;
        applySelection(next, false);
    };

    /**
     * ギャラリーカードをクリックしたときの選択・拡大を制御する (Shift / Ctrl・Cmd による Finder 型複数選択に対応)
     *
     * @param event クリックイベント
     * @param path 対象素材のパス
     */
    const handleGalleryCardClick = (event: MouseEvent, path: string) => {
        const orderedPaths = folderEntries.map(entry => entry.path);
        const snapshot = { selectedUUIDs: selectedPaths.value, currentUUID: selectedPath.value, anchorIndex: anchorIndex.value };
        if (event.shiftKey === true) {
            event.preventDefault();
            const next = EntryListSelection.extendRange(orderedPaths, snapshot, path, event.ctrlKey || event.metaKey);
            isGallerySelecting.value = next.selectedUUIDs.size === 1;
            applySelection(next, false);
            return;
        }
        if (event.ctrlKey === true || event.metaKey === true || isGallerySelecting.value === true) {
            event.preventDefault();
            toggleGallerySelect(path);
            return;
        }
        selectOnly(path);
    };

    /**
     * 押したボタンを読み込み中にしながら操作する
     *
     * @param key 読み込み中にするボタンの識別子
     * @param task 操作
     */
    const withRunning = async (key: string, task: () => Promise<void>) => {
        runningAction.value = key;
        try {
            await task();
        } finally {
            runningAction.value = null;
        }
    };

    /**
     * 選んだ素材に処理をかける
     *
     * @param options Worker へ渡す処理と設定
     * @param label スナックバーに出す処理の名前
     */
    const execute = (options: Record<string, unknown>, label: string) => withRunning(`execute:${String(options.tool)}`, async () => {
        if (selected === null) {
            return;
        }
        const useInitialCutout = options.tool === 'matanyone2' && initialCutoutPath.value !== '';
        const result = await operation.run<MaterialJob>({
            intent: 'executeMaterial',
            path: selected.path,
            options,
            ...(useInitialCutout === true ? { initialCutoutPath: initialCutoutPath.value } : {}),
        });
        if (isSucceeded(result) === false) {
            return;
        }
        selectedJobId.value = result.result.id;
        void showSnackbar('success', `${selected.name} の${label}を始めました。進み具合は結果の欄に出ます。`);
    });

    /**
     * いまの処理と設定で実行する
     */
    const runCurrentTool = () => {
        if (tool === null || toolInfo === null) {
            return;
        }
        void execute({ tool, ...values }, JOB_TOOL_LABELS[tool]);
    };

    /**
     * SAM 3.1 の対象の説明文で、1フレームだけのマスクを確かめる
     */
    const previewSamMask = () => {
        const sam = optionValues.value.sam3;
        void execute({ tool: 'sam3-preview', prompt: sam.prompt, preview_seconds: previewSeconds.value, mp4_background: sam.mp4_background }, 'マスクの確認');
    };

    /**
     * 設定の1項目を変える
     *
     * @param key 設定のキー
     * @param value 新しい値
     */
    const changeOption = (key: string, value: string | number | boolean) => {
        if (tool === null) {
            return;
        }
        optionValues.value = { ...optionValues.value, [tool]: { ...optionValues.value[tool], [key]: value } };
    };

    /**
     * プリセット選択などで複数項目をまとめて更新する
     *
     * @param patch 上書きするキーと値
     */
    const changeOptions = (patch: MaterialOptionValues) => {
        if (tool === null) {
            return;
        }
        optionValues.value = { ...optionValues.value, [tool]: { ...optionValues.value[tool], ...patch } };
    };

    /**
     * 実行中の処理を取り消す
     *
     * @param job 対象のジョブ
     */
    const cancelJob = (job: MaterialJob) => withRunning(`cancel:${job.id}`, async () => {
        const result = await operation.run({ intent: 'cancelMaterial', jobID: job.id });
        if (isSucceeded(result) === true) {
            void showSnackbar('success', '取り消しを頼みました。止まったら結果を破棄できます。');
        }
    });

    /**
     * 結果を入力の隣に保存する
     *
     * @param job 対象のジョブ
     */
    const saveJob = (job: MaterialJob) => withRunning(`save:${job.id}`, async () => {
        const result = await operation.run<{ path: string }>({ intent: 'saveMaterial', jobID: job.id });
        if (isSucceeded(result) === false) {
            return;
        }
        selectedJobId.value = null;
        announceSaved(result.result.path);
    });

    /**
     * 選んだ画像を、いまの並びで1枚に並べて1枚目の隣に保存する
     */
    const saveGrid = () => withRunning('composeGrid', async () => {
        const result = await operation.run<{ path: string; name: string }>({ intent: 'composeGrid', paths: gridPaths });
        if (isSucceeded(result) === false) {
            return;
        }
        announceSaved(result.result.path);
    });

    /**
     * 保存した結果を結果の横に出し、保存先と名前をスナックバーで知らせる (直前のセッションがあれば参照欄に足せる)
     *
     * @param savedPath 保存したファイルの、作品の置き場からの相対パス
     */
    const announceSaved = (savedPath: string) => {
        lastSavedPath.value = savedPath;
        // 保存先は作品の中なら作品のフォルダからのパスで書き、スマホの狭い幅でも読める長さにする
        const folder = savedPath.split('/').slice(0, -1).join('/');
        const shownFolder = folder.startsWith(`${data.project.path}/`) === true ? folder.slice(data.project.path.length + 1) : folder;
        void showSnackbar('success', `${basename(savedPath)} を ${shownFolder} に保存しました。`, lastSessionPath !== null ? {
            action: { label: '参照欄に追加', icon: 'solar:add-square-linear', onPress: () => appendToSession(savedPath) },
        } : undefined);
    };

    /**
     * 保存した結果を、直前に開いていたセッションの参照欄の末尾に足す
     *
     * @param path 足すファイルの、作品の置き場からの相対パス
     */
    const appendToSession = (path: string) => withRunning(`append:${path}`, async () => {
        const target = lastSessionPathRef.current;
        if (target === null) {
            return;
        }
        const result = await referenceOperation.run<{ name: string }>({ intent: 'appendReferences', paths: [path] }, target);
        if (isSucceeded(result) === false) {
            return;
        }
        void showSnackbar('success', `${basename(path)} を「${result.result.name}」の参照欄に追加しました。`);
    });

    /**
     * 結果を保存せずに捨てる
     *
     * @param job 対象のジョブ
     */
    const discardJob = (job: MaterialJob) => withRunning(`discard:${job.id}`, async () => {
        const result = await operation.run({ intent: 'discardMaterial', jobID: job.id });
        if (isSucceeded(result) === false) {
            return;
        }
        if (selectedJobId.value === job.id) {
            selectedJobId.value = null;
        }
        void showSnackbar('success', '結果を破棄しました。入力の素材はそのままです。');
    });

    /**
     * 選んだ保存先へファイルを1件ずつアップロードし、最後のファイルを選ぶ
     *
     * @param destination 保存先
     */
    const upload = async (destination: UploadDestination) => {
        let lastPath: string | null = null;
        for (const file of uploadFiles.value) {
            const form = new FormData();
            form.set('intent', 'uploadReference');
            form.set('file', file);
            form.set('kind', destination.kind);
            // ライブラリへの保存は、作品の画面からでも scope で指定する
            if (destination.scope === 'library') {
                form.set('scope', 'library');
                form.set('character', destination.character);
            }
            const result = await uploadOperation.run<{ path: string }>(form);
            if (result.ok === false) {
                void showSnackbar('error', `${file.name} を保存できませんでした。${result.error}`);
                continue;
            }
            lastPath = result.result.path;
        }
        uploadFiles.value = [];
        if (lastPath !== null) {
            selectOnly(lastPath);
            void showSnackbar('success', `${basename(lastPath)} を ${describeUploadDestination(destination)} に保存しました。続けて処理を選べます。`);
        }
    };

    const header = (
        // 素材画面は作品内の素材ビューワー兼・必要時の加工場。左上に全画面共通の作品切替ボタンを置く
        <ScreenHeader
            leading={<ProjectSwitcherButton projectId={data.project.id} projectName={data.project.name} compact={isDesktop === false} />}
            icon={isDesktop === true ? 'solar:gallery-wide-linear' : undefined}
            title="素材"
            // スマホは素材の一覧とプレビュー/処理を同じ対象の2つの面として、上端で切り替える
            facets={isDesktop === false ? {
                ariaLabel: '素材の面',
                items: [{ key: 'files', label: '一覧', icon: 'solar:folder-linear' }, { key: 'process', label: '表示・加工', icon: 'solar:gallery-wide-linear' }],
                selectedKey: mobileTab.value,
                onChange: (key) => {
                    mobileTab.value = key as typeof mobileTab.value;
                },
            } : undefined}
            actions={(
                <div className="flex items-center gap-1.5">
                    {isDesktop === true && (
                        <Button
                            size="sm"
                            variant={isProcessOpen.value === true || isComposing === true ? 'solid' : 'flat'}
                            color={isProcessOpen.value === true || isComposing === true ? 'primary' : 'default'}
                            startContent={<Icon icon="solar:magic-stick-3-linear" width="17" />}
                            onPress={() => {
                                isProcessOpen.value = !isProcessOpen.value;
                            }}
                        >
                            {jobs.length > 0 ? `加工ツール (${jobs.length})` : '加工ツール'}
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="flat"
                        color="primary"
                        isIconOnly={isDesktop === false}
                        aria-label="素材をアップロード"
                        startContent={isDesktop === true ? <Icon icon="solar:upload-linear" width="18" /> : undefined}
                        onPress={() => fileInputRef.current?.click()}
                    >
                        {isDesktop === true ? 'アップロード' : <Icon icon="solar:upload-linear" width="18" />}
                    </Button>
                </div>
            )}
        />
    );

    const browser = (
        <MaterialBrowser
            entries={entries}
            rootLabels={rootLabels}
            selection={{ selectedUUIDs: selectedPaths.value, currentUUID: selectedPath.value, anchorIndex: anchorIndex.value }}
            onSelectionChange={applySelection}
            treeHeightPx={data.uiState.columnWidths[TREE_HEIGHT_KEY] ?? TREE_HEIGHT_DEFAULT_PX}
            onTreeHeightCommit={heightPx => saveUIState({ columnWidths: { [TREE_HEIGHT_KEY]: heightPx } })}
            onActiveFolderChange={(folderPath) => {
                activeFolder.value = folderPath;
            }}
            onFolderClick={() => {
                // フォルダを選んだらそのフォルダ内のサムネイルグリッドをすぐ中央へ開く
                isGallerySelecting.value = false;
                applySelection({ selectedUUIDs: new Set(), currentUUID: null, anchorIndex: null }, false);
            }}
            treeOnly={isDesktop === true}
            // スマホは選んだ画像を一覧の下端から並べる面へ送る (PC は右の列にいつも出ている)
            onCompose={isDesktop === false ? () => {
                mobileTab.value = 'process';
            } : undefined}
        />
    );

    // 選択中の素材を解除して中央をフォルダ俯瞰グリッドへ戻す
    const clearSelection = () => {
        isGallerySelecting.value = false;
        applySelection({ selectedUUIDs: new Set(), currentUUID: null, anchorIndex: null }, false);
    };
    const viewerKeyActionsRef = useRef({
        selectPrev: () => { if (prevFolderEntry !== null) selectOnly(prevFolderEntry.path); },
        selectNext: () => { if (nextFolderEntry !== null) selectOnly(nextFolderEntry.path); },
        clear: clearSelection,
    });
    viewerKeyActionsRef.current = {
        selectPrev: () => { if (prevFolderEntry !== null) selectOnly(prevFolderEntry.path); },
        selectNext: () => { if (nextFolderEntry !== null) selectOnly(nextFolderEntry.path); },
        clear: clearSelection,
    };

    // ビューワー表示中は左右キーで前後の素材へ送り、Escape でグリッド一覧へ戻れるようにする (モーダル・動画・ツリー上の操作は奪わない)
    const isSingleViewerActive = selected !== null;
    useEffect(() => {
        if (isSingleViewerActive === false) {
            return;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, video, [contenteditable="true"], [role="dialog"], [role="menu"], [role="tree"], [role="treeitem"]') !== null) {
                return;
            }
            if (document.querySelector('[role="dialog"], [role="menu"]') !== null) {
                return;
            }
            if (event.key === 'ArrowLeft') {
                event.preventDefault();
                viewerKeyActionsRef.current.selectPrev();
            } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                viewerKeyActionsRef.current.selectNext();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                viewerKeyActionsRef.current.clear();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isSingleViewerActive]);

    // 加工パネルを開くか (2枚以上選択でグリッド合成中、または明示的に開いているとき)
    const isControlsShown = isComposing === true || isProcessOpen.value === true;

    const galleryScrollRef = usePreservedScroll<HTMLDivElement>(`material-gallery:${data.project.id}:${activeFolder.value ?? 'all'}`);

    // 画像を2枚以上選んだら並べて1枚合成、未選択なら中央いっぱいにフォルダ内サムネイルグリッド、1件選択ならビューワーを表示する
    const compare = isComposing === true && hasVideoInGrid === false ? (
        <MaterialGrid
            items={gridEntries.map(entry => ({ path: entry.path, name: entry.name, url: mediaUrl('files', entry.path) }))}
            onReorder={(paths) => {
                gridOrder.value = paths;
            }}
        />
    ) : selected === null ? (
        <section className={styles['material-gallery']} aria-label="フォルダ内の素材一覧">
            <header className={styles['material-gallery__header']}>
                <Icon icon="solar:folder-open-linear" width="16" className="shrink-0 text-primary" />
                <span className={styles['material-gallery__folder']}>
                    {activeFolder.value !== null ? basename(activeFolder.value) : 'すべての素材'}
                </span>
                <span className={styles['material-gallery__count']}>{folderEntries.length} 件</span>
                <span className={styles['material-gallery__hint']}>
                    {isDesktop === true
                        ? 'クリックで拡大 · チェック/Ctrl で複数選んで1枚に合成 · 右クリックで操作'
                        : 'タップで拡大表示 · 長押しで操作'}
                </span>
            </header>
            {isGallerySelecting.value === true && selectedPaths.value.size === 1 && singlePath !== null && (
                <div className={styles['material-gallery__selection-bar']} role="status">
                    <Icon icon="solar:check-square-linear" width="16" className="shrink-0 text-primary" />
                    <span className="min-w-0 flex-1">
                        1 件選択中 — もう1枚選ぶと「並べて1枚に」へ進めます
                    </span>
                    <Button
                        size="sm"
                        variant="flat"
                        color="primary"
                        startContent={<Icon icon="solar:magnifer-zoom-in-linear" width="15" />}
                        onPress={() => selectOnly(singlePath)}
                    >
                        拡大して見る
                    </Button>
                    <Button
                        size="sm"
                        variant="light"
                        startContent={<Icon icon="solar:close-circle-linear" width="15" />}
                        onPress={clearSelection}
                    >
                        選択を解除
                    </Button>
                </div>
            )}
            {folderEntries.length === 0 ? (
                <div className={styles['material-gallery__empty']}>
                    <Icon icon="solar:gallery-wide-linear" width="32" />
                    <p>このフォルダにはまだ画像・動画がありません。左のフォルダ木から別のフォルダを選ぶか、上のアップロードから追加できます。</p>
                </div>
            ) : (
                <div
                    ref={galleryScrollRef}
                    className={`${styles['material-gallery__grid']} scrollbar-thin`}
                    onClick={(event) => {
                        // グリッドの余白クリックで複数選択を解除する (Finder と同じ)
                        if (event.target === event.currentTarget && selectedPaths.value.size > 0) {
                            clearSelection();
                        }
                    }}
                >
                    {folderEntries.map((entry) => {
                        const isCardSelected = selectedPaths.value.has(entry.path);
                        return (
                            <div
                                key={entry.path}
                                className={[
                                    styles['material-gallery__card'],
                                    isCardSelected === true ? styles['material-gallery__card--selected'] : '',
                                ].join(' ')}
                                onContextMenu={(event) => {
                                    event.preventDefault();
                                    galleryMenu.value = { entry, position: { x: event.clientX, y: event.clientY } };
                                }}
                            >
                                <Tooltip content={isCardSelected === true ? '選択を外す' : '複数選択して並べて1枚にする'}>
                                    <button
                                        type="button"
                                        className={[
                                            styles['material-gallery__check'],
                                            isCardSelected === true ? styles['material-gallery__check--checked'] : '',
                                        ].join(' ')}
                                        aria-label={`${entry.name} を${isCardSelected === true ? '選択解除' : '選択'}`}
                                        aria-pressed={isCardSelected}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            toggleGallerySelect(entry.path);
                                        }}
                                    >
                                        {isCardSelected === true && <Icon icon="material-symbols:check" width="15" />}
                                    </button>
                                </Tooltip>
                                <button
                                    type="button"
                                    className="flex flex-1 flex-col gap-1.5 text-left"
                                    onClick={event => handleGalleryCardClick(event, entry.path)}
                                >
                                    <div className={styles['material-gallery__thumb']}>
                                        <img src={entry.thumbnailUrl} alt={entry.name} loading="lazy" decoding="async" />
                                        <span className={styles['material-gallery__kind']}>
                                            <Icon icon={entry.kind === 'video' ? 'solar:videocamera-record-linear' : 'solar:gallery-linear'} width="12" />
                                            <span>{entry.kind === 'video' ? '動画' : '画像'}</span>
                                        </span>
                                    </div>
                                    <span className={styles['material-gallery__name']}>{entry.name}</span>
                                </button>
                            </div>
                        );
                    })}
                </div>
            )}
            <ContextMenu
                position={galleryMenu.value?.position ?? null}
                ariaLabel={`${galleryMenu.value?.entry.name ?? '素材'} の操作`}
                onClose={() => {
                    galleryMenu.value = null;
                }}
                items={galleryMenu.value === null ? [] : [
                    {
                        key: 'view',
                        label: galleryMenu.value.entry.kind === 'video' ? 'プレイヤーで再生' : '拡大して見る',
                        icon: galleryMenu.value.entry.kind === 'video' ? 'solar:play-circle-linear' : 'solar:magnifer-zoom-in-linear',
                        onAction: () => {
                            if (galleryMenu.value !== null) selectOnly(galleryMenu.value.entry.path);
                        },
                    },
                    ...(galleryMenu.value.entry.kind === 'image' ? [{
                        key: 'multi-select',
                        label: selectedPaths.value.has(galleryMenu.value.entry.path) === true
                            ? '複数選択から外す'
                            : '複数選択して並べて1枚にする',
                        icon: 'solar:widget-4-linear',
                        onAction: () => {
                            if (galleryMenu.value !== null) toggleGallerySelect(galleryMenu.value.entry.path);
                        },
                    }] : []),
                    ...(lastSessionPath !== null ? [{
                        key: 'append',
                        label: '直前のセッションの参照欄に追加',
                        icon: 'solar:add-square-linear',
                        onAction: () => {
                            if (galleryMenu.value !== null) void appendToSession(galleryMenu.value.entry.path);
                        },
                    }] : []),
                    {
                        key: 'process',
                        label: '背景除去・切り抜き加工を開く',
                        icon: 'solar:magic-stick-3-linear',
                        onAction: () => {
                            if (galleryMenu.value !== null) {
                                selectOnly(galleryMenu.value.entry.path);
                                isProcessOpen.value = true;
                            }
                        },
                    },
                ]}
            />
        </section>
    ) : (
        <MaterialCompare
            input={{ name: selected.name, path: selected.path, url: mediaUrl('files', selected.path), kind: selected.kind }}
            resultState={shownJob !== null ? shownJob.worker : null}
            resultFiles={shownJob?.files ?? []}
            resultLabel={shownJob !== null ? `${JOB_TOOL_LABELS[shownJob.options.tool]} · ${basename(shownJob.input.path)}` : ''}
            showResultPane={shownJob !== null}
            resultHeaderActions={shownJob !== null && shownJob.worker.status === 'succeeded' ? (
                <>
                    <span className="rounded-full bg-warning/20 px-2 py-0.5 text-xs font-bold text-warning">未保存</span>
                    {shownJob.options.tool !== 'sam3-preview' && (
                        <Button
                            size="sm"
                            color="primary"
                            isLoading={runningAction.value === `save:${shownJob.id}`}
                            startContent={runningAction.value !== `save:${shownJob.id}` ? <Icon icon="solar:diskette-linear" width="16" /> : undefined}
                            onPress={() => void saveJob(shownJob)}
                        >
                            入力の隣に保存
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="flat"
                        color="danger"
                        isLoading={runningAction.value === `discard:${shownJob.id}`}
                        startContent={runningAction.value !== `discard:${shownJob.id}` ? <Icon icon="solar:trash-bin-trash-linear" width="16" /> : undefined}
                        onPress={() => void discardJob(shownJob)}
                    >
                        破棄
                    </Button>
                </>
            ) : undefined}
            headerActions={(
                <>
                    <Tooltip content="フォルダのサムネイル一覧へ戻る (Esc)">
                        <Button
                            size="sm"
                            variant="light"
                            startContent={<Icon icon="solar:widget-2-linear" width="16" />}
                            onPress={clearSelection}
                        >
                            一覧へ
                        </Button>
                    </Tooltip>
                    {folderEntries.length > 1 && (
                        <ButtonGroup size="sm" variant="flat" className="shrink-0">
                            <Tooltip content="前の素材 (←)">
                                <Button
                                    isIconOnly
                                    isDisabled={prevFolderEntry === null}
                                    aria-label="前の素材"
                                    onPress={() => {
                                        if (prevFolderEntry !== null) selectOnly(prevFolderEntry.path);
                                    }}
                                >
                                    <Icon icon="solar:alt-arrow-left-linear" width="16" />
                                </Button>
                            </Tooltip>
                            <Tooltip content="次の素材 (→)">
                                <Button
                                    isIconOnly
                                    isDisabled={nextFolderEntry === null}
                                    aria-label="次の素材"
                                    onPress={() => {
                                        if (nextFolderEntry !== null) selectOnly(nextFolderEntry.path);
                                    }}
                                >
                                    <Icon icon="solar:alt-arrow-right-linear" width="16" />
                                </Button>
                            </Tooltip>
                        </ButtonGroup>
                    )}
                    {lastSessionPath !== null && (
                        <Button
                            size="sm"
                            variant="flat"
                            isLoading={runningAction.value === `append:${selected.path}`}
                            startContent={runningAction.value !== `append:${selected.path}` ? <Icon icon="solar:add-square-linear" width="16" /> : undefined}
                            onPress={() => void appendToSession(selected.path)}
                        >
                            参照欄に追加
                        </Button>
                    )}
                    {/* プリビズで書き出した画像は、描いたワールドとショットを撮影画面で開いてアングルを調整し直せる */}
                    {selectedPrevisExport !== null && (
                        <Button
                            as={Link}
                            to={`${projectPath}/previs?image=${encodeURIComponent(selectedPrevisExport)}`}
                            size="sm"
                            variant="flat"
                            startContent={<Icon icon="solar:camera-linear" width="16" />}
                        >
                            プリビズで開く
                        </Button>
                    )}
                    {isDesktop === true && isProcessOpen.value === false && (
                        <Button
                            size="sm"
                            variant="flat"
                            color="primary"
                            startContent={<Icon icon="solar:magic-stick-3-linear" width="16" />}
                            onPress={() => {
                                isProcessOpen.value = true;
                            }}
                        >
                            加工する
                        </Button>
                    )}
                </>
            )}
        />
    );

    const controls = (
        <div className={styles['material-controls']}>
            {/* Worker が起動していないときは、何をすれば使えるかを先に出す (並べて1枚には Worker を使わないので出さない) */}
            {isWorkerOnline === false && isComposing === false && (
                <div className={styles['worker-offline']} role="status">
                    <p className="flex items-center gap-1.5 font-bold">
                        <Icon icon="solar:danger-triangle-linear" width="18" />
                        Worker に接続できません
                    </p>
                    <p className="mt-1">GPU マシンの r2vstation-worker フォルダで、次のコマンドを実行してください。起動すると、この画面からすぐに使えます。</p>
                    <code className={styles['worker-offline__command']}>uv run task serve</code>
                </div>
            )}

            {selected !== null && toolInfo !== null && (
                <section className={styles['material-controls__section']}>
                    <div className={styles['material-controls__tool-grid']} role="group" aria-label="素材の加工方法">
                        {MATERIAL_TOOLS.filter(item => item.kind === selected.kind).map(item => (
                            <Button
                                key={item.id}
                                size="sm"
                                variant={item.id === tool ? 'solid' : 'flat'}
                                className="min-w-0 gap-1 px-2.5"
                                color={item.id === tool ? 'primary' : 'default'}
                                aria-pressed={item.id === tool}
                                startContent={<Icon icon={item.icon} width="14" />}
                                onPress={() => {
                                    toolByKind.value = { ...toolByKind.value, [selected.kind]: item.id };
                                }}
                            >
                                {item.label}
                            </Button>
                        ))}
                    </div>
                    <p className={styles['material-controls__description']}>{toolInfo.description}</p>

                    {/* SAM 3.1 は対象を英語で書き、実行前に1フレームのマスクで確かめられる */}
                    {tool === 'sam3' && (
                        <div className="flex flex-col gap-2">
                            <Input
                                size="sm"
                                label="切り抜く対象 (英語の説明)"
                                placeholder="person"
                                description="例: person、girl with long hair、red umbrella"
                                value={String(values.prompt ?? '')}
                                onValueChange={value => changeOption('prompt', value)}
                            />
                            <div className="flex items-end gap-2">
                                <Input
                                    size="sm"
                                    type="number"
                                    label="確かめる時刻 (秒)"
                                    min={0}
                                    step={0.5}
                                    defaultValue={String(previewSeconds.value)}
                                    className="w-36"
                                    onValueChange={(text) => {
                                        const seconds = Number(text);
                                        if (text !== '' && Number.isFinite(seconds) && seconds >= 0) {
                                            previewSeconds.value = seconds;
                                        }
                                    }}
                                />
                                <Button
                                    size="md"
                                    variant="flat"
                                    className="flex-1"
                                    isDisabled={runBlockedReason !== null || String(values.prompt ?? '').trim() === ''}
                                    isLoading={runningAction.value === 'execute:sam3-preview'}
                                    startContent={runningAction.value !== 'execute:sam3-preview' ? <Icon icon="solar:eye-linear" width="18" /> : undefined}
                                    onPress={previewSamMask}
                                >
                                    マスクを確認
                                </Button>
                            </div>
                        </div>
                    )}

                    {/* MatAnyone2 は、手で作ったマスクを初期マスクにできる (なければ自動で作る) */}
                    {tool === 'matanyone2' && (
                        <Select
                            size="sm"
                            variant="bordered"
                            classNames={{ trigger: 'border-1 border-app-light' }}
                            label="初期マスク (任意)"
                            selectedKeys={new Set([initialCutoutPath.value === '' ? '__auto' : initialCutoutPath.value])}
                            disallowEmptySelection
                            onSelectionChange={(keys) => {
                                const key = String([...keys][0] ?? '__auto');
                                initialCutoutPath.value = key === '__auto' ? '' : key;
                            }}
                            items={[{ key: '__auto', label: 'なし (背景除去で自動で作る)' }, ...entries.filter(entry => entry.kind === 'image').map(entry => ({ key: entry.path, label: entry.path }))]}
                        >
                            {item => <SelectItem key={item.key}>{item.label}</SelectItem>}
                        </Select>
                    )}

                    <MaterialSettings
                        tool={toolInfo.id}
                        values={values}
                        onChange={changeOption}
                        onChangeMany={changeOptions}
                        onReset={() => {
                            optionValues.value = { ...optionValues.value, [toolInfo.id]: structuredClone(MATERIAL_DEFAULTS[toolInfo.id]) };
                        }}
                    />

                    <Button
                        color="primary"
                        className="font-bold"
                        isDisabled={runBlockedReason !== null}
                        isLoading={runningAction.value === `execute:${toolInfo.id}`}
                        startContent={runningAction.value !== `execute:${toolInfo.id}` ? <Icon icon="solar:magic-stick-3-linear" width="20" /> : undefined}
                        onPress={runCurrentTool}
                    >
                        {toolInfo.runLabel}
                    </Button>
                </section>
            )}
            {/* 2件以上を選んだら、並べて1枚にする */}
            {isComposing === true && (
                <section className={styles['material-controls__section']}>
                    <p className="font-bold">並べて1枚に</p>
                    {hasVideoInGrid === true ? (
                        <p className={styles['material-controls__blocked']}>並べて1枚にできるのは画像だけです。動画を選択から外すと並べられます。</p>
                    ) : (
                        <p className={styles['material-controls__description']}>
                            選んだ {gridEntries.length} 枚を {gridColumnsFor(gridEntries.length)} 列に並べ、余白は黒で埋めます。
                            {isDesktop === true ? 'プレビューの画像をドラッグすると並びを直せます。' : 'プレビューの画像を長押しして動かすと並びを直せます。'}
                            保存すると、左上の画像の隣に置きます。
                        </p>
                    )}
                    <Button
                        color="primary"
                        className="font-bold"
                        isDisabled={hasVideoInGrid === true}
                        isLoading={runningAction.value === 'composeGrid'}
                        startContent={runningAction.value !== 'composeGrid' ? <Icon icon="solar:widget-4-linear" width="20" /> : undefined}
                        onPress={() => void saveGrid()}
                    >
                        並べて保存
                    </Button>
                    <Button
                        size="sm"
                        variant="flat"
                        startContent={<Icon icon="solar:widget-2-linear" width="16" />}
                        onPress={clearSelection}
                    >
                        選択を解除して一覧へ戻る
                    </Button>
                </section>
            )}

            {/* 保存した結果は、そのまま直前のセッションの参照欄に足せる */}
            {lastSavedPath.value !== null && (
                <section className={`${styles['material-controls__section']} ${styles['job-actions']}`}>
                    <div className="flex items-center gap-2">
                        <img src={mediaUrl('thumbnails', lastSavedPath.value)} alt="" className={styles['job-row__thumbnail']} />
                        <p className="min-w-0 flex-1 text-sm leading-[1.6]">
                            <span className="block text-xs text-app-light">保存しました</span>
                            <span className="block truncate font-bold">{basename(lastSavedPath.value)}</span>
                        </p>
                    </div>
                    {lastSessionPath !== null && (
                        <Button
                            size="sm"
                            variant="flat"
                            color="primary"
                            isLoading={runningAction.value === `append:${lastSavedPath.value}`}
                            startContent={runningAction.value !== `append:${lastSavedPath.value}` ? <Icon icon="solar:add-square-linear" width="18" /> : undefined}
                            onPress={() => lastSavedPath.value !== null && void appendToSession(lastSavedPath.value)}
                        >
                            参照欄に追加
                        </Button>
                    )}
                </section>
            )}

            {runBlockedReason !== null && <p className={styles['material-controls__blocked']}>{runBlockedReason}</p>}

            {/* 見比べている結果の操作 (保存・破棄・取り消し) */}
            {shownJob !== null && (
                <JobActions
                    job={shownJob}
                    runningAction={runningAction.value}
                    onCancel={() => void cancelJob(shownJob)}
                    onSave={() => void saveJob(shownJob)}
                    onDiscard={() => void discardJob(shownJob)}
                    // Worker に届かないときは切り抜きに進めない (理由は上に出している)
                    onCutWithPrompt={shownJob.options.tool === 'sam3-preview' && isWorkerOnline === true ? () => {
                        toolByKind.value = { ...toolByKind.value, video: 'sam3' };
                        void execute({ tool: 'sam3', ...optionValues.value.sam3 }, '切り抜き');
                    } : null}
                />
            )}

            <section className={styles['material-controls__section']}>
                <h2 className={styles['material-controls__heading']}>
                    <Icon icon="solar:history-linear" width="16" />
                    この作品の処理
                    <span className={styles['material-controls__count']}>{jobs.length}</span>
                </h2>
                {jobs.length === 0 && <p className={styles['material-controls__description']}>まだ処理はありません。保存も破棄もしていない結果は、保存か破棄をするまでここに残ります。</p>}
                <ul className="flex flex-col gap-1">
                    {jobs.map(job => (
                        <li key={job.id}>
                            <button
                                type="button"
                                className={[styles['job-row'], job.id === shownJob?.id ? styles['job-row--current'] : ''].join(' ')}
                                onClick={() => {
                                    selectOnly(job.input.path);
                                    selectedJobId.value = job.id;
                                }}
                            >
                                <img src={mediaUrl('thumbnails', job.input.path)} alt="" loading="lazy" className={styles['job-row__thumbnail']} />
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm">{basename(job.input.path)}</span>
                                    <span className="block truncate text-xs text-app-placeholder">
                                        {JOB_TOOL_LABELS[job.options.tool]} · {dayjs(job.createdAt).format('M/D HH:mm')}
                                    </span>
                                </span>
                                <span className={[styles['job-row__status'], styles[`job-row__status--${job.worker.status}`]].join(' ')}>
                                    {RUNNING_STATUSES.has(job.worker.status) === true ? `${Math.round(job.worker.progress * 100)}%` : JOB_STATUS_LABELS[job.worker.status]}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            </section>
        </div>
    );

    const modals = (
        <>
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,video/*"
                className="hidden"
                onChange={(event) => {
                    const files = [...(event.target.files ?? [])];
                    event.target.value = '';
                    if (files.length > 0) {
                        uploadFiles.value = files;
                    }
                }}
            />
            <UploadModal
                files={uploadFiles.value}
                canUseProject={true}
                characters={characters}
                onUpload={upload}
                onRemember={(destination) => {
                    saveUIState({ lastUploadDestination: rememberUploadDestination(destination, data.project.id) });
                }}
                onClose={() => {
                    uploadFiles.value = [];
                }}
            />
        </>
    );

    // スマホは「素材」と「処理」を下端のタブで切り替える
    if (isDesktop === false) {
        return (
            <div className={styles['materials-mobile']}>
                {header}
                <main className={styles['materials-mobile__content']}>
                    {mobileTab.value === 'files' ? browser : (
                        <div className={`${styles['materials-mobile__process']} scrollbar-thin`}>
                            <div className={styles['materials-mobile__compare']}>{compare}</div>
                            {controls}
                        </div>
                    )}
                </main>
                {modals}
            </div>
        );
    }

    return (
        <div className={styles['materials']}>
            {header}
            <div className={styles['materials__body']}>
                <aside className={styles['materials__browser']} style={{ width: browserWidth.value }}>
                    {browser}
                    <ListPaneResizeHandle
                        widthPx={browserWidth.value}
                        ariaLabel="素材の一覧の幅を調整"
                        onWidthChange={(widthPx) => {
                            browserWidth.value = widthPx;
                        }}
                        onWidthCommit={widthPx => saveUIState({ columnWidths: { [BROWSER_WIDTH_KEY]: widthPx } })}
                    />
                </aside>
                <main className={styles['materials__compare']}>{compare}</main>
                <aside
                    className={[
                        styles['materials__controls'],
                        isControlsShown === false ? styles['materials__controls--collapsed'] : '',
                        isResizingControls.value === true ? styles['materials__controls--resizing'] : '',
                    ].join(' ')}
                    style={{ width: isControlsShown === true ? controlsWidth.value : 0 }}
                    aria-hidden={isControlsShown === false ? true : undefined}
                >
                    {isControlsShown === true && (
                        <ListPaneResizeHandle
                            edge="left"
                            widthPx={controlsWidth.value}
                            minWidthPx={260}
                            maxWidthPx={560}
                            restMinWidthPx={browserWidth.value + 320}
                            ariaLabel="加工パネルの幅を調整"
                            onDraggingChange={(dragging) => {
                                isResizingControls.value = dragging;
                            }}
                            onWidthChange={(widthPx) => {
                                controlsWidth.value = widthPx;
                            }}
                            onWidthCommit={widthPx => saveUIState({ columnWidths: { [CONTROLS_WIDTH_KEY]: widthPx } })}
                        />
                    )}
                    <div className={`${styles['materials__controls-inner']} scrollbar-thin`} style={{ width: controlsWidth.value }}>
                        {controls}
                    </div>
                </aside>
            </div>
            {modals}
        </div>
    );
}


interface JobActionsProps {
    job: MaterialJob;
    runningAction: string | null;
    onCancel: () => void;
    onSave: () => void;
    onDiscard: () => void;
    /** マスクの確認の結果から、同じ説明文で切り抜く (マスクの確認のときだけ) */
    onCutWithPrompt: (() => void) | null;
}


/**
 * 見比べている結果の状態と操作
 */
function JobActions({ job, runningAction, onCancel, onSave, onDiscard, onCutWithPrompt }: JobActionsProps) {
    const status = job.worker.status;
    const isRunning = RUNNING_STATUSES.has(status);
    const isPreview = job.options.tool === 'sam3-preview';
    return (
        <section className={`${styles['material-controls__section']} ${styles['job-actions']}`}>
            <p className="flex items-center gap-1.5 text-sm font-bold">
                <Icon icon={status === 'succeeded' ? 'solar:check-circle-linear' : status === 'failed' ? 'solar:danger-triangle-linear' : 'solar:hourglass-linear'} width="18" />
                {JOB_TOOL_LABELS[job.options.tool]} · {JOB_STATUS_LABELS[status]}
            </p>
            {isRunning === true && (
                <Progress size="sm" aria-label="処理の進み具合" value={Math.round(job.worker.progress * 100)} showValueLabel label={job.worker.message !== status ? job.worker.message : undefined} />
            )}
            {status === 'failed' && <p className="text-xs leading-[1.6] text-danger">{job.worker.error ?? '失敗の理由は記録されていません。'}</p>}
            {/* マスクの確認は保存せず、良ければ同じ説明文で切り抜きに進む */}
            {status === 'succeeded' && isPreview === true && (
                <p className="text-xs leading-[1.6] text-app-light">マスクが対象を覆っていれば、同じ説明文で切り抜きます。ずれていれば説明文を変えて確かめ直します。</p>
            )}
            <div className="flex flex-wrap gap-2">
                {isRunning === true && (
                    <Button
                        size="sm"
                        variant="flat"
                        isDisabled={status === 'cancelling'}
                        isLoading={runningAction === `cancel:${job.id}`}
                        startContent={runningAction !== `cancel:${job.id}` ? <Icon icon="solar:close-circle-linear" width="18" /> : undefined}
                        onPress={onCancel}
                    >
                        取り消す
                    </Button>
                )}
                {status === 'succeeded' && isPreview === false && (
                    <Button
                        size="sm"
                        color="primary"
                        isLoading={runningAction === `save:${job.id}`}
                        startContent={runningAction !== `save:${job.id}` ? <Icon icon="solar:diskette-linear" width="18" /> : undefined}
                        onPress={onSave}
                    >
                        入力の隣に保存
                    </Button>
                )}
                {status === 'succeeded' && onCutWithPrompt !== null && (
                    <Button size="sm" color="primary" startContent={<Icon icon="solar:magic-stick-3-linear" width="18" />} onPress={onCutWithPrompt}>
                        この説明文で切り抜く
                    </Button>
                )}
                {isRunning === false && (
                    <Button
                        size="sm"
                        variant="flat"
                        color="danger"
                        isLoading={runningAction === `discard:${job.id}`}
                        startContent={runningAction !== `discard:${job.id}` ? <Icon icon="solar:trash-bin-trash-linear" width="18" /> : undefined}
                        onPress={onDiscard}
                    >
                        破棄
                    </Button>
                )}
            </div>
        </section>
    );
}
