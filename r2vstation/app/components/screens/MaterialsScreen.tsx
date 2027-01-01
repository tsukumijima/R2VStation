import { Button, Input, ModalBody, ModalContent, ModalHeader, Select, SelectItem, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { useLoaderData, useLocation, useNavigate, useSearchParams } from 'react-router';

import { AppModal } from '~/components/AppModal';
import { ContextMenu } from '~/components/ContextMenu';
import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { JOB_STATUS_LABELS, JOB_TOOL_LABELS, JobActions, MaterialCompareModal, RUNNING_STATUSES } from '~/components/MaterialCompareModal';
import { MaterialComposeModal } from '~/components/MaterialComposeModal';
import { buildFolderTree, MaterialFolderTree } from '~/components/MaterialFolderTree';
import { MaterialGallery } from '~/components/MaterialGallery';
import { MaterialLightbox } from '~/components/MaterialLightbox';
import { MaterialSelectionBar } from '~/components/MaterialSelectionBar';
import { MATERIAL_DEFAULTS, MATERIAL_TOOLS, MaterialSettings } from '~/components/MaterialSettings';
import { MaterialShortcutModal } from '~/components/MaterialShortcutModal';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { mediaUrl } from '~/components/screens/viewModels';
import { UploadModal } from '~/components/UploadModal';
import { showSnackbar } from '~/contexts/snackbar';
import { findGridTarget, useMaterialKeyboard } from '~/hooks/useMaterialKeyboard';
import { useMaterialSelection } from '~/hooks/useMaterialSelection';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import { basename } from '~/utils/PromptDoc';

import styles from './MaterialsScreen.module.scss';

import type { ContextMenuItem, ContextMenuPosition } from '~/components/ContextMenu';
import type { MaterialJob } from '~/components/MaterialCompareModal';
import type { MaterialEntry } from '~/components/MaterialFolderTree';
import type { MaterialBreadcrumb } from '~/components/MaterialGallery';
import type { MaterialOptionValues, MaterialToolId } from '~/components/MaterialSettings';
import type { MaterialsLoaderData } from '~/routes/projects.$projectId.materials';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


/** フォルダの木・右加工パネルの既定の幅と UI ステートキー */
const BROWSER_WIDTH_DEFAULT_PX = 260;
const BROWSER_WIDTH_KEY = 'materials';
const CONTROLS_WIDTH_DEFAULT_PX = 340;
const CONTROLS_WIDTH_KEY = 'materials-controls';

/** 一度にダウンロードできる素材の数 (1件ずつ保存させるので、多すぎるとブラウザが固まる) */
const MAX_DOWNLOAD_COUNT = 50;

/** 一覧から拡大表示を開いたときに、積んだ履歴に付ける印 (閉じるときにその履歴を戻すため) */
interface MaterialsLocationState {
    isMaterialPreviewPushed?: boolean;
}


/**
 * 素材のパスから、親フォルダのパスを返す
 *
 * @param path 作品の置き場からの相対パス
 * @returns 親フォルダの、作品の置き場からの相対パス
 */
function parentFolderOf(path: string): string {
    return path.split('/').slice(0, -1).join('/');
}


/**
 * 素材: 作品と Library の素材を、エクスプローラーとクイックルックのように見て選び、加工ツールで背景除去・切り抜きをかける
 *
 * 場所 (いまのフォルダ)・選択 (一覧の上の素材の集合)・開く (拡大表示と加工) を別々の状態として持つ。
 * いまのフォルダと拡大表示している素材は URL (?folder= と ?preview=) が正本で、ブラウザの戻るで拡大表示だけを閉じられる。
 * PC は左にフォルダの木、中央に一覧、右に必要なときだけ加工パネルを置く。スマホは一覧を主役にし、フォルダと加工は下から出すシートで開く。
 */
export function MaterialsScreen() {
    const data = useLoaderData() as MaterialsLoaderData;
    const [searchParams] = useSearchParams();
    const location = useLocation();
    const navigate = useNavigate();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const operation = useOperation();
    const uploadOperation = useOperation();
    const referenceOperation = useOperation();
    const saveUIState = useSaveUIState();
    const selection = useMaterialSelection();
    useRevalidateOnChanges();

    // 直前に保存した素材ツールの結果 (参照欄に追加できるように、加工パネルに出す)
    const lastSavedPath = useSignal<string | null>(null);
    // 加工パネルで進み具合を出しているジョブと、見比べのモーダルで開いているジョブ
    const selectedJobId = useSignal<string | null>(null);
    const compareJobId = useSignal<string | null>(null);
    const toolByKind = useSignal<{ image: MaterialToolId; video: MaterialToolId }>({ image: 'image-ben3', video: 'video-rmbg' });
    const optionValues = useSignal<Record<MaterialToolId, MaterialOptionValues>>(structuredClone(MATERIAL_DEFAULTS));
    const previewSeconds = useSignal(0);
    const initialCutoutPath = useSignal('');
    const browserWidth = useSignal(data.uiState.columnWidths[BROWSER_WIDTH_KEY] ?? BROWSER_WIDTH_DEFAULT_PX);
    const controlsWidth = useSignal(data.uiState.columnWidths[CONTROLS_WIDTH_KEY] ?? CONTROLS_WIDTH_DEFAULT_PX);
    // 加工パネルは既定で閉じて一覧を広く見せる (実行中のジョブがあるときだけ開く)
    const isProcessOpen = useSignal(data.jobs.some(job => RUNNING_STATUSES.has(job.worker.status)));
    const isProcessSheetOpen = useSignal(false);
    const isFolderSheetOpen = useSignal(false);
    const isShortcutOpen = useSignal(false);
    const isResizingControls = useSignal(false);
    // 並べて1枚にするモーダルで並べる画像 (null なら閉じている)
    const composePaths = useSignal<string[] | null>(null);
    const contextMenu = useSignal<{ path: string; position: ContextMenuPosition } | null>(null);
    const uploadFiles = useSignal<File[]>([]);
    const runningAction = useSignal<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const gridRef = useRef<HTMLDivElement | null>(null);
    // 外から開いたときやアップロードした後に、一覧に出たら見える位置まで送る素材
    const pendingRevealRef = useRef<string | null>(null);
    // 拡大表示を閉じる操作が続けて届いたときに、履歴を2回戻らないようにする
    const isClosingPreviewRef = useRef(false);

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    const projectPath = `/projects/${data.project.id}`;
    const materialsPath = `${projectPath}/materials`;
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
    const folders = buildFolderTree(entries, rootLabels);

    // ***** 場所 (いまのフォルダ) *****

    const folderParam = searchParams.get('folder');
    const previewParam = searchParams.get('preview');
    // 他の画面の「素材ツールで開く」から来たときの、開く素材 (後方互換)
    const legacyPath = searchParams.get('path');
    const requestedFolder = folderParam ?? (previewParam !== null ? parentFolderOf(previewParam) : legacyPath !== null ? parentFolderOf(legacyPath) : null);
    // 指定がないか、指したフォルダが消えたとき (エクスプローラーで動かされたなど) は、素材のある最初のフォルダを開く
    const currentFolder = requestedFolder !== null && folders.some(folder => folder.path === requestedFolder)
        ? requestedFolder
        : folders.find(folder => folder.fileCount > 0)?.path ?? folders[0]?.path ?? null;
    const currentDepth = currentFolder !== null ? currentFolder.split('/').length - 1 : -1;
    const folderEntries = entries
        .filter(entry => entry.folder === currentFolder)
        .sort((left, right) => left.name.localeCompare(right.name, 'ja'));
    const orderedPaths = folderEntries.map(entry => entry.path);
    const subfolders = folders.filter(folder => (currentFolder !== null ? folder.path.startsWith(`${currentFolder}/`) : true) && folder.depth === currentDepth + 1);
    const breadcrumbs: MaterialBreadcrumb[] = currentFolder === null ? [] : currentFolder.split('/').map((_, index, parts) => {
        const path = parts.slice(0, index + 1).join('/');
        return { path, label: folders.find(folder => folder.path === path)?.name ?? parts[index] };
    });
    const folderLabel = breadcrumbs.at(-1)?.label ?? '';

    /**
     * URL のクエリを組み立てる
     *
     * @param folder 開くフォルダ
     * @param preview 拡大表示する素材
     * @returns 先頭の ? を含むクエリ (何もなければ空文字)
     */
    const searchFor = (folder: string | null, preview: string | null = null) => {
        const params = new URLSearchParams();
        if (folder !== null) {
            params.set('folder', folder);
        }
        if (preview !== null) {
            params.set('preview', preview);
        }
        const query = params.toString();
        return query === '' ? '' : `?${query}`;
    };
    const hrefForFolder = (folder: string) => `${materialsPath}${searchFor(folder)}`;

    // フォルダを移ったら、前のフォルダで選んでいた素材は操作の対象から外す (外から開いた素材のように、移った先の素材はそのまま残す)
    useEffect(() => {
        const selected = [...selection.selectedPaths.peek()];
        if (selected.some(path => parentFolderOf(path) !== currentFolder) === true) {
            selection.reset();
        }
        contextMenu.value = null;
    }, [currentFolder, selection, contextMenu]);

    // 他の画面の「素材ツールで開く」(?path=) は、その素材の親フォルダを開き、素材を選んで加工パネルを開いたところに着地させる
    const entriesRef = useRef(entries);
    entriesRef.current = entries;
    const isDesktopRef = useRef(isDesktop);
    isDesktopRef.current = isDesktop;
    useEffect(() => {
        if (legacyPath === null) {
            return;
        }
        const parent = parentFolderOf(legacyPath);
        const siblings = entriesRef.current
            .filter(entry => entry.folder === parent)
            .sort((left, right) => left.name.localeCompare(right.name, 'ja'))
            .map(entry => entry.path);
        selection.selectOnly(siblings, legacyPath);
        if (isDesktopRef.current === true) {
            isProcessOpen.value = true;
        } else {
            isProcessSheetOpen.value = true;
        }
        pendingRevealRef.current = legacyPath;
        void navigate(`${materialsPath}?${new URLSearchParams({ folder: parent }).toString()}`, { replace: true, preventScrollReset: true });
    }, [legacyPath, selection, isProcessOpen, isProcessSheetOpen, navigate, materialsPath]);

    // 外から開いた素材やアップロードした素材が一覧に出たら、そのタイルが見える位置まで送る
    useEffect(() => {
        const path = pendingRevealRef.current;
        if (path === null) {
            return;
        }
        const tile = gridRef.current?.querySelector(`[data-material-path="${CSS.escape(path)}"]`);
        if (tile !== null && tile !== undefined) {
            tile.scrollIntoView({ block: 'nearest' });
            pendingRevealRef.current = null;
        }
    });

    // ***** 開く (拡大表示) *****

    const isPreviewPushed = (location.state as MaterialsLocationState | null)?.isMaterialPreviewPushed === true;
    useEffect(() => {
        if (previewParam === null) {
            isClosingPreviewRef.current = false;
        }
    }, [previewParam]);

    /**
     * 素材を拡大表示で開く (履歴を積み、ブラウザの戻るで拡大表示だけを閉じられるようにする)
     *
     * @param path 開く素材
     */
    const openPreview = (path: string) => {
        contextMenu.value = null;
        void navigate(`${materialsPath}${searchFor(currentFolder, path)}`, { state: { isMaterialPreviewPushed: true } satisfies MaterialsLocationState, preventScrollReset: true });
    };

    /**
     * 拡大表示の中で前後へ送ったときに、URL の素材を置き換える (送るたびに履歴を積まない)
     *
     * @param path 表示している素材
     */
    const navigatePreview = (path: string) => {
        void navigate(`${materialsPath}${searchFor(currentFolder, path)}`, { replace: true, state: location.state as MaterialsLocationState | null, preventScrollReset: true });
    };

    /**
     * 拡大表示を閉じる (一覧から開いたなら積んだ履歴を戻し、URL を直接開いたなら拡大表示だけを外す)
     */
    const closePreview = () => {
        if (previewParam === null || isClosingPreviewRef.current === true) {
            return;
        }
        isClosingPreviewRef.current = true;
        if (isPreviewPushed === true) {
            void navigate(-1);
        } else {
            void navigate(`${materialsPath}${searchFor(currentFolder)}`, { replace: true, preventScrollReset: true });
        }
    };

    /**
     * 素材のタイルが見える位置まで一覧をスクロールさせる
     *
     * @param path 素材のパス
     */
    const reveal = (path: string) => {
        gridRef.current?.querySelector(`[data-material-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' });
    };

    // ***** 選択と、選択への操作 *****

    const selectedPaths = selection.selectedPaths.value;
    // 選んだ順 (並べて1枚にするときの初期の並び) と、一覧の並び順の両方で持つ
    const selectedInOrder = folderEntries.filter(entry => selectedPaths.has(entry.path));
    const singleSelected = selectedInOrder.length === 1 ? selectedInOrder[0] : null;
    const scrollRef = usePreservedScroll<HTMLDivElement>(`material-gallery:${data.project.id}:${currentFolder ?? 'none'}`);

    // 参照欄に足す先は、この作品で直前に開いていたセッション (なければ足す操作を出さない)
    // root の loader はセッションを移っても読み直されないので、この画面の loader が返す UI ステートから決める
    const lastSessionID = data.uiState.lastSessionID;
    const lastSessionPath = lastSessionID !== null && data.sessions.some(session => session.id === lastSessionID) === true
        ? `${projectPath}/sessions/${lastSessionID}`
        : null;
    // スナックバーのボタンは保存した時点の関数を持ち続けるので、押したときの行き先はこの ref から読む
    const lastSessionPathRef = useRef(lastSessionPath);
    lastSessionPathRef.current = lastSessionPath;

    /**
     * 素材が 03_Previs/Exports/ の PNG なら、プリビズの撮影画面で開く URL を返す
     *
     * @param path 素材のパス
     * @returns 撮影画面の URL (プリビズの書き出しでなければ null)
     */
    const previsHrefFor = (path: string): string | null => {
        const prefix = `${data.project.path}/03_Previs/Exports/`;
        return path.startsWith(prefix) === true && /\.png$/i.test(path) === true
            ? `${projectPath}/previs?image=${encodeURIComponent(path.slice(data.project.path.length + 1))}`
            : null;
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
     * 素材を、直前に開いていたセッションの参照欄の末尾に追加する
     *
     * @param paths 追加するファイルの、作品の置き場からの相対パス
     */
    const appendToSession = (paths: string[]) => withRunning(`append:${paths.join('\n')}`, async () => {
        const target = lastSessionPathRef.current;
        if (target === null || paths.length === 0) {
            return;
        }
        const result = await referenceOperation.run<{ name: string }>({ intent: 'appendReferences', paths }, target);
        if (isSucceeded(result) === false) {
            return;
        }
        void showSnackbar('success', paths.length === 1
            ? `${basename(paths[0])} を「${result.result.name}」の参照欄に追加しました。`
            : `${paths.length} 件の素材を「${result.result.name}」の参照欄に追加しました。`);
    });
    const appendingPaths = runningAction.value?.startsWith('append:') === true ? runningAction.value.slice('append:'.length).split('\n') : [];

    /**
     * 素材をブラウザのダウンロードフォルダへ1件ずつ保存する
     *
     * @param paths 保存する素材
     */
    const downloadPaths = async (paths: string[]) => {
        if (paths.length === 0) {
            return;
        }
        if (paths.length > MAX_DOWNLOAD_COUNT) {
            void showSnackbar('warning', `一度にダウンロードできるのは ${MAX_DOWNLOAD_COUNT} 件までです。選択を ${MAX_DOWNLOAD_COUNT} 件以下にしてからダウンロードしてください。`);
            return;
        }
        for (const [index, path] of paths.entries()) {
            const link = document.createElement('a');
            link.href = mediaUrl('files', path);
            link.download = basename(path);
            document.body.append(link);
            link.click();
            link.remove();
            // 続けて保存させるとブラウザが2件目以降を落とすことがあるので、少し間を空ける
            if (index < paths.length - 1) {
                await new Promise(resolve => window.setTimeout(resolve, 200));
            }
        }
        void showSnackbar('success', paths.length === 1 ? `${basename(paths[0])} のダウンロードを始めました。` : `${paths.length} 件の素材のダウンロードを始めました。`);
    };

    /**
     * 加工パネルを開く (PC は右のパネル、スマホは下から出すシート)
     */
    const openProcessPanel = () => {
        if (isDesktop === true) {
            isProcessOpen.value = true;
        } else {
            isProcessSheetOpen.value = true;
        }
    };

    /**
     * 素材を1件だけ選んで加工パネルで開く (拡大表示から来たときは拡大表示を閉じる)
     *
     * @param path 加工する素材
     */
    const startProcess = (path: string) => {
        selection.selectOnly(orderedPaths, path);
        selectedJobId.value = null;
        openProcessPanel();
        closePreview();
    };

    useMaterialKeyboard({
        selection,
        isLightboxOpen: previewParam !== null,
        orderedPaths,
        getTarget: (path, direction) => findGridTarget(gridRef.current, orderedPaths, path, direction),
        open: openPreview,
        reveal,
        download: () => void downloadPaths(selectedInOrder.map(entry => entry.path)),
        openShortcuts: () => {
            isShortcutOpen.value = true;
        },
    });

    // ***** 加工 *****

    const jobs = data.jobs;
    const processTarget = singleSelected;
    // 加工パネルに出すジョブ: 選んだジョブ、なければ加工する素材の最新のジョブ
    const shownJob = processTarget === null
        ? null
        : jobs.find(job => job.id === selectedJobId.value && job.input.path === processTarget.path) ?? jobs.find(job => job.input.path === processTarget.path) ?? null;
    const compareJob = jobs.find(job => job.id === compareJobId.value) ?? null;
    const tool = processTarget !== null ? toolByKind.value[processTarget.kind] : null;
    const toolInfo = MATERIAL_TOOLS.find(item => item.id === tool) ?? null;
    const values = tool !== null ? optionValues.value[tool] : {};
    const characters = [...new Set(data.materials
        .map(material => /^Library\/Characters\/([^/]+)\//.exec(material.path)?.[1])
        .filter((name): name is string => name !== undefined))];
    const isWorkerOnline = data.worker.isOnline === true;
    const runBlockedReason = processTarget === null
        ? (selectedInOrder.length >= 2 ? '加工は1件ずつ行います。一覧で加工する素材を1件だけ選んでください。' : '一覧で、加工する画像か動画を1件選んでください。')
        : isWorkerOnline === false ? 'Worker を起動すると実行できます。' : null;

    /**
     * 選んだ素材に処理をかける
     *
     * @param options Worker へ渡す処理と設定
     * @param label スナックバーに出す処理の名前
     */
    const execute = (options: Record<string, unknown>, label: string) => withRunning(`execute:${String(options.tool)}`, async () => {
        if (processTarget === null) {
            return;
        }
        const useInitialCutout = options.tool === 'matanyone2' && initialCutoutPath.value !== '';
        const result = await operation.run<MaterialJob>({
            intent: 'executeMaterial',
            path: processTarget.path,
            options,
            ...(useInitialCutout === true ? { initialCutoutPath: initialCutoutPath.value } : {}),
        });
        if (isSucceeded(result) === false) {
            return;
        }
        const jobId = result.result.id;
        selectedJobId.value = jobId;
        void showSnackbar('success', `${processTarget.name} の${label}を始めました。進み具合は加工パネルに出ます。`, {
            action: {
                label: '見比べる',
                icon: 'solar:posts-carousel-horizontal-linear',
                onPress: () => {
                    compareJobId.value = jobId;
                },
            },
        });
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
     * 保存した結果を加工パネルに出し、保存先と名前をスナックバーで知らせる (直前のセッションがあれば参照欄に追加できる)
     *
     * @param savedPath 保存したファイルの、作品の置き場からの相対パス
     */
    const announceSaved = (savedPath: string) => {
        lastSavedPath.value = savedPath;
        // 保存先は作品の中なら作品のフォルダからのパスで書き、スマホの狭い幅でも読める長さにする
        const folder = parentFolderOf(savedPath);
        const shownFolder = folder.startsWith(`${data.project.path}/`) === true ? folder.slice(data.project.path.length + 1) : folder;
        void showSnackbar('success', `${basename(savedPath)} を ${shownFolder} に保存しました。`, lastSessionPath !== null ? {
            action: { label: '参照欄に追加', icon: 'solar:add-square-linear', onPress: () => void appendToSession([savedPath]) },
        } : undefined);
    };

    // 結果の保存・破棄・取り消し (加工パネルと見比べのモーダルで共通)
    const jobHandlers = {
        runningAction: runningAction.value,
        onCancel: (job: MaterialJob) => void withRunning(`cancel:${job.id}`, async () => {
            const result = await operation.run({ intent: 'cancelMaterial', jobID: job.id });
            if (isSucceeded(result) === true) {
                void showSnackbar('success', '取り消しを頼みました。止まったら結果を破棄できます。');
            }
        }),
        onSave: (job: MaterialJob) => void withRunning(`save:${job.id}`, async () => {
            const result = await operation.run<{ path: string }>({ intent: 'saveMaterial', jobID: job.id });
            if (isSucceeded(result) === false) {
                return;
            }
            selectedJobId.value = null;
            compareJobId.value = null;
            announceSaved(result.result.path);
        }),
        onDiscard: (job: MaterialJob) => void withRunning(`discard:${job.id}`, async () => {
            const result = await operation.run({ intent: 'discardMaterial', jobID: job.id });
            if (isSucceeded(result) === false) {
                return;
            }
            if (selectedJobId.value === job.id) {
                selectedJobId.value = null;
            }
            if (compareJobId.value === job.id) {
                compareJobId.value = null;
            }
            void showSnackbar('success', '結果を破棄しました。入力の素材はそのままです。');
        }),
        // Worker に届かないときは切り抜きに進めない (理由は加工パネルに出している)
        onCutWithPrompt: isWorkerOnline === true ? () => {
            toolByKind.value = { ...toolByKind.value, video: 'sam3' };
            compareJobId.value = null;
            void execute({ tool: 'sam3', ...optionValues.value.sam3 }, '切り抜き');
        } : null,
    };

    /**
     * 選んだ画像を、いまの並びで1枚に並べて1枚目の隣に保存する
     *
     * @param paths 並べる画像 (左上から)
     */
    const saveGrid = (paths: string[]) => withRunning('composeGrid', async () => {
        const result = await operation.run<{ path: string; name: string }>({ intent: 'composeGrid', paths });
        if (isSucceeded(result) === false) {
            return;
        }
        composePaths.value = null;
        announceSaved(result.result.path);
        // 保存した画像は同じフォルダに出るので、選んで見える位置まで送る (一覧に出る前なので、Shift の起点は持たない)
        selection.reset();
        selection.toggle([], result.result.path);
        pendingRevealRef.current = result.result.path;
    });

    /**
     * 選んだ保存先へファイルを1件ずつアップロードし、最後のファイルのフォルダを開いて選ぶ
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
            const folder = parentFolderOf(lastPath);
            if (folder !== currentFolder) {
                void navigate(hrefForFolder(folder), { preventScrollReset: true });
            }
            // 一覧に出る前なので、Shift の起点は持たずに選ぶ
            selection.reset();
            selection.toggle([], lastPath);
            pendingRevealRef.current = lastPath;
            void showSnackbar('success', `${basename(lastPath)} を ${describeUploadDestination(destination)} に保存しました。続けて加工できます。`);
        }
    };

    // ***** 右クリックのメニュー *****

    const menuItems: ContextMenuItem[] = (() => {
        const target = contextMenu.value;
        if (target === null) {
            return [];
        }
        const entry = folderEntries.find(item => item.path === target.path);
        if (entry === undefined) {
            return [];
        }
        // 選択に含まれる素材を右クリックしたときは選択の全件に、含まれない素材のときはその1件に効かせる
        const targets = selectedPaths.has(entry.path) === true ? selectedInOrder : [entry];
        const targetPaths = targets.map(item => item.path);
        const previsHref = targets.length === 1 ? previsHrefFor(entry.path) : null;
        return [
            { key: 'open', label: entry.kind === 'video' ? 'プレイヤーで再生' : '拡大表示', icon: entry.kind === 'video' ? 'solar:play-circle-linear' : 'solar:maximize-square-linear', onAction: () => openPreview(entry.path) },
            ...(targets.length === 1 ? [{ key: 'process', label: '加工する', icon: 'solar:magic-stick-3-linear', onAction: () => startProcess(entry.path) }] : []),
            ...(targets.length >= 2 && targets.every(item => item.kind === 'image') === true ? [{ key: 'compose', label: `${targets.length} 枚を並べて1枚に`, icon: 'solar:widget-4-linear', onAction: () => { composePaths.value = targetPaths; } }] : []),
            ...(lastSessionPath !== null ? [{ key: 'append', label: targets.length === 1 ? '直前のセッションの参照欄に追加' : `${targets.length} 件を直前のセッションの参照欄に追加`, icon: 'solar:add-square-linear', onAction: () => void appendToSession(targetPaths) }] : []),
            ...(previsHref !== null ? [{ key: 'previs', label: 'プリビズで開く', icon: 'solar:camera-linear', onAction: () => void navigate(previsHref) }] : []),
            { key: 'download', label: targets.length === 1 ? 'ダウンロード' : `${targets.length} 件をダウンロード`, icon: 'solar:download-minimalistic-linear', onAction: () => void downloadPaths(targetPaths) },
            {
                key: 'select',
                label: selectedPaths.has(entry.path) === true ? '選択から外す' : '選択に追加',
                icon: selectedPaths.has(entry.path) === true ? 'solar:minus-square-linear' : 'solar:check-square-linear',
                onAction: () => selection.toggle(orderedPaths, entry.path),
            },
        ];
    })();

    // ***** 表示 *****

    const header = (
        // 素材画面は作品内の素材のファイラー兼・必要なときの加工場。左上に全画面共通の作品切替ボタンを置く
        <ScreenHeader
            leading={<ProjectSwitcherButton projectId={data.project.id} projectName={data.project.name} compact={isDesktop === false} />}
            icon={isDesktop === true ? 'solar:gallery-wide-linear' : undefined}
            title="素材"
            actions={(
                <div className="flex items-center gap-1.5">
                    {isDesktop === true ? (
                        <Button
                            size="sm"
                            variant={isProcessOpen.value === true ? 'solid' : 'flat'}
                            color={isProcessOpen.value === true ? 'primary' : 'default'}
                            startContent={<Icon icon="solar:magic-stick-3-linear" width="17" />}
                            onPress={() => {
                                isProcessOpen.value = !isProcessOpen.value;
                            }}
                        >
                            {jobs.length > 0 ? `加工ツール (${jobs.length})` : '加工ツール'}
                        </Button>
                    ) : (
                        <Button
                            size="sm"
                            variant="flat"
                            isIconOnly
                            aria-label={jobs.length > 0 ? `加工ツール (処理 ${jobs.length} 件)` : '加工ツール'}
                            className="relative overflow-visible"
                            onPress={() => {
                                isProcessSheetOpen.value = true;
                            }}
                        >
                            <Icon icon="solar:magic-stick-3-linear" width="18" />
                            {jobs.length > 0 && <span className={styles['materials__badge']}>{jobs.length}</span>}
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

    const gallery = (
        <MaterialGallery
            // フォルダを移ったら一覧を作り直し、スクロール位置をそのフォルダで前に見ていた位置 (なければ先頭) にする
            key={currentFolder ?? 'none'}
            entries={folderEntries}
            subfolders={subfolders}
            breadcrumbs={breadcrumbs}
            hrefFor={hrefForFolder}
            selection={selection}
            isDesktop={isDesktop}
            scrollRef={scrollRef}
            gridRef={gridRef}
            onOpen={openPreview}
            onContextMenu={(path, position) => {
                // エクスプローラーと同じく、選んでいない素材を右クリックしたら、先にその1件だけを選ぶ
                if (selection.selectedPaths.peek().has(path) === false) {
                    selection.selectOnly(orderedPaths, path);
                }
                contextMenu.value = { path, position };
            }}
            onOpenFolderPicker={() => {
                isFolderSheetOpen.value = true;
            }}
            onOpenShortcuts={() => {
                isShortcutOpen.value = true;
            }}
        >
            <MaterialSelectionBar
                count={selectedInOrder.length}
                hasVideo={selectedInOrder.some(entry => entry.kind === 'video')}
                isDesktop={isDesktop}
                canAppend={lastSessionPath !== null}
                isAppending={appendingPaths.length > 0}
                previsHref={singleSelected !== null ? previsHrefFor(singleSelected.path) : null}
                onClear={() => selection.clear()}
                onOpen={() => {
                    if (singleSelected !== null) {
                        openPreview(singleSelected.path);
                    }
                }}
                onProcess={() => {
                    if (singleSelected !== null) {
                        startProcess(singleSelected.path);
                    }
                }}
                onAppend={() => void appendToSession(selectedInOrder.map(entry => entry.path))}
                onCompose={() => {
                    // 選んだ順に並べて開く
                    composePaths.value = [...selectedPaths].filter(path => orderedPaths.includes(path));
                }}
                onDownload={() => void downloadPaths(selectedInOrder.map(entry => entry.path))}
            />
        </MaterialGallery>
    );

    const controls = (
        // 加工パネルの中の矢印キーや Space は、一覧の選択を動かさずにパネルの部品に任せる
        <div className={styles['material-controls']} data-material-keyboard="ignore">
            {/* Worker が起動していないときは、何をすれば使えるかを先に出す */}
            {isWorkerOnline === false && (
                <div className={styles['worker-offline']} role="status">
                    <p className="flex items-center gap-1.5 font-bold">
                        <Icon icon="solar:danger-triangle-linear" width="18" />
                        Worker に接続できません
                    </p>
                    <p className="mt-1">GPU マシンの r2vstation-worker フォルダで、次のコマンドを実行してください。起動すると、この画面からすぐに使えます。</p>
                    <code className={styles['worker-offline__command']}>uv run task serve</code>
                </div>
            )}

            {/* 何を加工するのかを、パネルの先頭でいつも見せる */}
            {processTarget !== null && (
                <div className={styles['material-controls__target']}>
                    <img src={processTarget.thumbnailUrl} alt="" className={styles['job-row__thumbnail']} />
                    <p className="min-w-0 flex-1 leading-[1.6]">
                        <span className="block text-xs text-app-placeholder">加工する素材</span>
                        <span className="block truncate text-sm font-bold">{processTarget.name}</span>
                    </p>
                    <Tooltip content="拡大表示">
                        <Button size="sm" variant="light" isIconOnly aria-label={`${processTarget.name} を拡大表示`} onPress={() => openPreview(processTarget.path)}>
                            <Icon icon="solar:maximize-square-linear" width="18" />
                        </Button>
                    </Tooltip>
                </div>
            )}

            {processTarget !== null && toolInfo !== null && (
                <section className={styles['material-controls__section']}>
                    <div className={styles['material-controls__tool-grid']} role="group" aria-label="素材の加工方法">
                        {MATERIAL_TOOLS.filter(item => item.kind === processTarget.kind).map(item => (
                            <Button
                                key={item.id}
                                size="sm"
                                variant={item.id === tool ? 'solid' : 'flat'}
                                className="min-w-0 gap-1 px-2.5"
                                color={item.id === tool ? 'primary' : 'default'}
                                aria-pressed={item.id === tool}
                                startContent={<Icon icon={item.icon} width="14" />}
                                onPress={() => {
                                    toolByKind.value = { ...toolByKind.value, [processTarget.kind]: item.id };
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

            {runBlockedReason !== null && <p className={styles['material-controls__blocked']}>{runBlockedReason}</p>}

            {/* 加工する素材の最新の結果は、進み具合と保存・破棄をここに出し、大きく見比べたいときはモーダルで開く */}
            {shownJob !== null && (
                <JobActions
                    job={shownJob}
                    {...jobHandlers}
                    onCompare={() => {
                        compareJobId.value = shownJob.id;
                    }}
                />
            )}

            {/* 保存した結果は、そのまま直前のセッションの参照欄に追加できる */}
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
                            isLoading={appendingPaths.includes(lastSavedPath.value) === true}
                            startContent={appendingPaths.includes(lastSavedPath.value) === false ? <Icon icon="solar:add-square-linear" width="18" /> : undefined}
                            onPress={() => lastSavedPath.value !== null && void appendToSession([lastSavedPath.value])}
                        >
                            参照欄に追加
                        </Button>
                    )}
                </section>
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
                                className={[styles['job-row'], job.id === compareJob?.id ? styles['job-row--current'] : ''].join(' ')}
                                onClick={() => {
                                    compareJobId.value = job.id;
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

    const overlays = (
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
            <ContextMenu
                position={contextMenu.value?.position ?? null}
                ariaLabel={`${contextMenu.value !== null ? basename(contextMenu.value.path) : '素材'} の操作`}
                items={menuItems}
                onClose={() => {
                    contextMenu.value = null;
                }}
            />
            <MaterialLightbox
                path={previewParam}
                entries={folderEntries}
                folderLabel={folderLabel}
                isDesktop={isDesktop}
                jobs={jobs}
                canAppend={lastSessionPath !== null}
                appendingPath={appendingPaths.length === 1 ? appendingPaths[0] : null}
                previsHrefFor={previsHrefFor}
                onNavigate={navigatePreview}
                onClose={closePreview}
                reveal={(path) => {
                    // 閉じたら最後に見ていた素材を選び (複数選んでいてその中の1件なら選択を残す)、一覧でキー操作を続けられるようにする
                    if (selection.selectedPaths.peek().has(path) === false || selection.selectedPaths.peek().size === 1) {
                        selection.selectOnly(orderedPaths, path);
                    }
                    reveal(path);
                    gridRef.current?.focus({ preventScroll: true });
                }}
                onDownload={path => void downloadPaths([path])}
                onAppend={path => void appendToSession([path])}
                onProcess={startProcess}
                onOpenJob={(jobId) => {
                    compareJobId.value = jobId;
                }}
            />
            <MaterialCompareModal
                job={compareJob}
                {...jobHandlers}
                onClose={() => {
                    compareJobId.value = null;
                }}
            />
            <MaterialComposeModal
                entries={composePaths.value === null ? null : composePaths.value.map(path => folderEntries.find(entry => entry.path === path)).filter(entry => entry !== undefined)}
                isDesktop={isDesktop}
                isSaving={runningAction.value === 'composeGrid'}
                onSave={paths => void saveGrid(paths)}
                onClose={() => {
                    composePaths.value = null;
                }}
            />
            <MaterialShortcutModal
                isOpen={isShortcutOpen.value}
                onOpenChange={(isOpen) => {
                    isShortcutOpen.value = isOpen;
                }}
            />
        </>
    );

    // スマホは一覧を主役にし、フォルダの木と加工パネルは下から出すシートで開く
    if (isDesktop === false) {
        return (
            <div className={styles['materials-mobile']}>
                {header}
                <main className={styles['materials-mobile__content']}>{gallery}</main>
                <AppModal
                    isOpen={isFolderSheetOpen.value}
                    onOpenChange={(isOpen) => {
                        isFolderSheetOpen.value = isOpen;
                    }}
                    sheetHeight="full"
                    scrollBehavior="inside"
                >
                    <ModalContent>
                        <ModalHeader className="flex items-center gap-2">
                            <Icon icon="solar:folder-open-linear" width="20" />
                            フォルダを開く
                        </ModalHeader>
                        <ModalBody className="flex min-h-0 flex-col px-1 pb-3">
                            <MaterialFolderTree
                                folders={folders}
                                currentFolder={currentFolder}
                                hrefFor={hrefForFolder}
                                onNavigate={() => {
                                    isFolderSheetOpen.value = false;
                                }}
                            />
                        </ModalBody>
                    </ModalContent>
                </AppModal>
                <AppModal
                    isOpen={isProcessSheetOpen.value}
                    onOpenChange={(isOpen) => {
                        isProcessSheetOpen.value = isOpen;
                    }}
                    sheetHeight="full"
                    scrollBehavior="inside"
                >
                    <ModalContent>
                        <ModalHeader className="flex items-center gap-2">
                            <Icon icon="solar:magic-stick-3-linear" width="20" />
                            加工ツール
                        </ModalHeader>
                        <ModalBody className="px-0 pb-2">{controls}</ModalBody>
                    </ModalContent>
                </AppModal>
                {overlays}
            </div>
        );
    }

    return (
        <div className={styles['materials']}>
            {header}
            <div className={styles['materials__body']}>
                <aside className={styles['materials__browser']} style={{ width: browserWidth.value }}>
                    <MaterialFolderTree folders={folders} currentFolder={currentFolder} hrefFor={hrefForFolder} />
                    <ListPaneResizeHandle
                        widthPx={browserWidth.value}
                        ariaLabel="フォルダの木の幅を調整"
                        onWidthChange={(widthPx) => {
                            browserWidth.value = widthPx;
                        }}
                        onWidthCommit={widthPx => saveUIState({ columnWidths: { [BROWSER_WIDTH_KEY]: widthPx } })}
                    />
                </aside>
                <main className={styles['materials__gallery']}>{gallery}</main>
                <aside
                    className={[
                        styles['materials__controls'],
                        isProcessOpen.value === false ? styles['materials__controls--collapsed'] : '',
                        isResizingControls.value === true ? styles['materials__controls--resizing'] : '',
                    ].join(' ')}
                    style={{ width: isProcessOpen.value === true ? controlsWidth.value : 0 }}
                    aria-hidden={isProcessOpen.value === false ? true : undefined}
                    aria-label="加工ツール"
                >
                    {isProcessOpen.value === true && (
                        <ListPaneResizeHandle
                            edge="left"
                            widthPx={controlsWidth.value}
                            minWidthPx={260}
                            maxWidthPx={560}
                            restMinWidthPx={browserWidth.value + 420}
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
            {overlays}
        </div>
    );
}
