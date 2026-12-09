import { Button, ButtonGroup, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData, useNavigate } from 'react-router';

import { AppModal } from '~/components/AppModal';
import { AppShell, resolveSessionPaneCollapsed, useWindowWidth } from '~/components/AppShell';
import { DesignIntentModal } from '~/components/DesignIntentModal';
import { GenerateBar, findCapability } from '~/components/GenerateBar';
import { CUT_RATING_LABELS, formatTakeName } from '~/components/GenerateViewModels';
import { ProjectSwitcherButton } from '~/components/ProjectSwitcherButton';
import { PromptEditor } from '~/components/PromptEditor';
import { PromptVersionDiffModal } from '~/components/PromptVersionDiffModal';
import { QcCriteriaDrawer } from '~/components/QcCriteriaDrawer';
import { ReferencePanel } from '~/components/ReferencePanel';
import { ReferencePickerModal } from '~/components/ReferencePickerModal';
import {
    findCapabilityEntry,
    toApprovalItem,
    toCatalogItem,
    toCostEstimate,
    toDesignIntentItem,
    restoreVersionComposition,
    toEngineOptions,
    toMonthlyBudget,
    toQcCriteriaItem,
    toReferenceItem,
    toTakeItem,
} from '~/components/screens/viewModels';
import { SessionList } from '~/components/SessionList';
import handleStyles from '~/components/SheetDragHandle.module.scss';
import { formatCutName } from '~/components/TakeCuts';
import { TakePanel } from '~/components/TakePanel';
import { UploadModal } from '~/components/UploadModal';
import { AutoPolicyPanel, defaultSessionAutoPolicy } from '~/components/vcon/AutoPolicyPanel';
import { MaterialQuickModal } from '~/components/vcon/MaterialQuickModal';
import { VerticalResizeHandle } from '~/components/VerticalResizeHandle';
import { UNDO_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import { showSnackbar } from '~/contexts/snackbar';
import { useGenerationApproval } from '~/hooks/useGenerationApproval';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSheetDrag } from '~/hooks/useSheetDrag';
import { useSaveUIState } from '~/hooks/useUIState';
import { isSessionPaneCollapsed } from '~/stores/navigation';
import { adoptStoredUploadDestination, describeUploadDestination, lastUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import { computeOverallVideoRating } from '~/utils/overallVideoRating';
import { expandPromptDoc, formatEstimate, getReferenceLimitProblems, isSameIdentity } from '~/utils/PromptDoc';
import { stableStringify } from '~/utils/stableStringify';
import { createUUID } from '~/utils/uuid';

import styles from './SessionScreen.module.scss';

import type { ReactNode } from 'react';
import type { CutRatingValue, EngineSettings, PromptDoc, QcCriteriaInput, RatingAxis, RatingValue, ReferenceItem, SessionKind, TakeItem } from '~/components/GenerateViewModels';
import type { PromptEditorHandle } from '~/components/PromptEditor';
import type { PromptVersionEntry } from '~/components/PromptVersionDiffModal';
import type { DraftReference, GenerationData, GenerationEstimate, ReferenceView, SessionDetailView, TakeView } from '~/components/screens/viewModels';
import type { SessionAutoPolicy } from '~/components/vcon/AutoPolicyPanel';
import type { OperationResult } from '~/hooks/useOperation';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


/** 作品のホーム・セッション・テイクの route が受け取る loader のデータ */
type SessionScreenData = ProjectLoaderData & { session?: SessionDetailView; take?: TakeView; generation?: GenerationData };
type Composition = SessionDetailView['draft'];

/** プロンプトを打っている間、下書きの保存を待つ時間 (ミリ秒) */
const PROMPT_SAVE_DEBOUNCE_MS = 800;

/** 参照や設定を変えたときに、下書きの保存を待つ時間 (ミリ秒)。続けて操作したときにまとめる */
const DRAFT_SAVE_DEBOUNCE_MS = 150;

/** 確認済みにするテイクを、まとめて1回で送るまで待つ時間 (ミリ秒)。画面に入ったカードが続けて既読になるときにまとめる */
const VIEWED_FLUSH_DELAY_MS = 250;

/** 畳んだフォームの帯の高さ (端末の下端の余白を除く、px) */
const SHEET_PEEK_PX = 124;


/**
 * 生成画面 (作品のホーム・セッション・テイクの route で使う)
 *
 * PC は左からセッションの一覧・フォーム (参照・プロンプト・生成バー)・結果の流れと地図を並べる。
 * スマホは結果の流れを画面いっぱいに出し、下端から引き出すシートにフォームを置く。
 * サーバーからの変化の通知を受けて loader を読み直し、エクスプローラーでの操作をすぐ映す。
 */
export function SessionScreen() {
    const data = useLoaderData() as SessionScreenData;
    const navigate = useNavigate();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const operation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    // セッション一覧とフォームの幅、参照欄の高さを UI ステートに残し、次回の起動でも同じ配置で開く
    const shellLayout = {
        sessionPaneWidthPx: data.uiState.columnWidths['session-list'],
        onSessionWidthCommit: (widthPx: number) => saveUIState({ columnWidths: { 'session-list': widthPx } }),
        formPaneWidthPx: data.uiState.columnWidths.editor,
        onFormWidthCommit: (widthPx: number) => saveUIState({ columnWidths: { editor: widthPx } }),
        referenceHeightPx: data.uiState.columnWidths['session-ref-h'],
        onReferenceHeightCommit: (heightPx: number) => saveUIState({ columnWidths: { 'session-ref-h': heightPx } }),
    };

    const projectId = data.project.id;
    const projectPath = `/projects/${projectId}`;
    // 再生や評価で人間が確認したテイクを即座にサイドバーの未確認バッジへ反映する
    const optimisticViewedIds = useSignal<ReadonlySet<string>>(new Set());
    const currentSession = data.session;
    // 新しく作ったセッションが上に来るよう、作成日時の新しい順に並べる
    const sessions = [...data.sessions]
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
        .map((entry) => {
            if (currentSession === undefined || entry.id !== currentSession.id || entry.unviewedTakeCount === 0 || optimisticViewedIds.value.size === 0) {
                return entry;
            }
            const remainingUnviewed = new Set(
                currentSession.takes
                    .filter(take => take.status === 'completed' && take.isUnviewed === true && optimisticViewedIds.value.has(take.id) === false)
                    .map(take => take.groupID ?? take.id),
            ).size;
            return remainingUnviewed === entry.unviewedTakeCount ? entry : { ...entry, unviewedTakeCount: remainingUnviewed };
        });

    /**
     * 新しいセッションを作って開く
     *
     * @param kind 作るセッションの種類
     */
    const createSession = async (kind: SessionKind) => {
        const result = await operation.run<{ id: string; name: string }>({ intent: 'createSession', name: '', kind }, projectPath);
        if (isSucceeded(result) === true) {
            void showSnackbar('success', `${kind === 'image' ? '画像の' : ''}セッション「${result.result.name}」を作りました。参照を並べてプロンプトを書けます。`);
            navigate(`${projectPath}/sessions/${result.result.id}`);
        }
    };

    /**
     * セッションの名前を変える (改名は対象のセッションの route へ送る)
     *
     * @param sessionId 対象のセッション
     * @param name 新しい名前
     * @returns 変えられたら true
     */
    const renameSession = async (sessionId: string, name: string): Promise<boolean> => {
        const result = await operation.run({ intent: 'renameSession', name }, `${projectPath}/sessions/${sessionId}`);
        if (isSucceeded(result) === true) {
            void showSnackbar('success', `セッションの名前を「${name}」に変えました。フォルダの名前も変わっています。`);
            return true;
        }
        return false;
    };

    const sessionPane = (
        <SessionList
            currentProjectId={projectId}
            currentProjectName={data.project.name}
            sessions={sessions}
            currentSessionId={data.session?.id ?? null}
            onCreateSession={createSession}
            onRenameSession={renameSession}
        />
    );

    // PC でセッション未選択の作品ホームを開いたとき、既存セッションがあれば直近または最新セッションへ自動遷移して空画面を挟まない
    const autoTargetSessionId = data.session === undefined && isDesktop === true && sessions.length > 0
        ? (sessions.find(item => item.id === data.uiState.lastSessionID)?.id ?? sessions[0].id)
        : null;
    useEffect(() => {
        if (autoTargetSessionId !== null) {
            navigate(`${projectPath}/sessions/${autoTargetSessionId}`, { replace: true });
        }
    }, [autoTargetSessionId, navigate, projectPath]);

    // セッションを選んでいない作品のホーム (セッションの一覧は畳まずに出す)
    if (data.session === undefined) {
        return (
            <AppShell
                sessionPane={sessionPane}
                isSessionPaneCollapsed={false}
                formPane={null}
                mainPane={(
                    <ProjectHome
                        missingFolders={data.project.missingFolders}
                        hasSessions={sessions.length > 0}
                        onCreateSession={createSession}
                        onCreateMissingFolders={async () => {
                            const result = await operation.run({ intent: 'createMissingFolders' }, projectPath);
                            if (isSucceeded(result) === true) {
                                void showSnackbar('success', `足りないフォルダ (${data.project.missingFolders.join('・')}) を作りました。`);
                            }
                        }}
                    />
                )}
                mobileContent={sessionPane}
                {...shellLayout}
            />
        );
    }

    return (
        <SessionWorkspace
            key={data.session.id}
            data={data as SessionScreenData & { session: SessionDetailView }}
            sessionPane={sessionPane}
            shellLayout={shellLayout}
            onRememberUpload={(destination) => {
                saveUIState({ lastUploadDestination: rememberUploadDestination(destination, projectId) });
            }}
            onMarkTakesViewedOptimistic={(takeIds) => {
                const next = new Set(optimisticViewedIds.value);
                for (const id of takeIds) {
                    next.add(id);
                }
                optimisticViewedIds.value = next;
            }}
        />
    );
}


// ***** 作品のホーム *****

interface ProjectHomeProps {
    missingFolders: string[];
    hasSessions: boolean;
    onCreateSession: (kind: SessionKind) => Promise<void>;
    onCreateMissingFolders: () => Promise<void>;
}

/**
 * セッションを選んでいないときの案内 (新しいセッションと、足りないフォルダの作成の提案)
 */
function ProjectHome({ missingFolders, hasSessions, onCreateSession, onCreateMissingFolders }: ProjectHomeProps) {
    const isCreatingFolders = useSignal(false);
    const creatingKind = useSignal<SessionKind | null>(null);

    /**
     * 新しいセッションを作り、作り終わるまでボタンを読み込み中にする
     *
     * @param kind 作るセッションの種類
     */
    const create = async (kind: SessionKind) => {
        creatingKind.value = kind;
        try {
            await onCreateSession(kind);
        } finally {
            creatingKind.value = null;
        }
    };

    return (
        <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
            <Icon icon="solar:clapperboard-play-linear" width="48" className="text-app-light" />
            <p className="text-sm leading-[1.6] text-app-light">
                {hasSessions === true ? '左の一覧からセッションを開くか、新しく作ります。' : 'まだセッションがありません。作ると、参照を並べてプロンプトを書けます。'}
            </p>
            {/* 左の一覧の作成のボタンと同じ名前・アイコン・見た目にそろえる */}
            <div className="flex flex-wrap justify-center gap-2">
                <Button
                    color="primary"
                    variant="flat"
                    isLoading={creatingKind.value === 'video'}
                    isDisabled={creatingKind.value === 'image'}
                    startContent={creatingKind.value !== 'video' ? <Icon icon="solar:videocamera-add-linear" width="20" /> : undefined}
                    onPress={() => void create('video')}
                >
                    動画を作る
                </Button>
                <Button
                    color="primary"
                    variant="flat"
                    isLoading={creatingKind.value === 'image'}
                    isDisabled={creatingKind.value === 'video'}
                    startContent={creatingKind.value !== 'image' ? <Icon icon="solar:gallery-add-linear" width="20" /> : undefined}
                    onPress={() => void create('image')}
                >
                    画像を作る
                </Button>
            </div>
            {/* 型に合っていない作品フォルダは、移動や改名をせず、足りないフォルダの作成だけを提案する */}
            {missingFolders.length > 0 && (
                <div className="mt-2 max-w-md rounded-lg bg-warning/10 p-3 text-left text-sm leading-[1.6]">
                    <p className="flex items-start gap-1.5 text-warning">
                        <Icon icon="solar:danger-triangle-linear" width="18" className="mt-0.5 shrink-0" />
                        この作品フォルダには {missingFolders.join('・')} がありません。今あるフォルダは動かさずに、足りないフォルダだけを作れます。
                    </p>
                    <Button
                        size="sm"
                        variant="flat"
                        className="mt-2"
                        isLoading={isCreatingFolders.value}
                        startContent={isCreatingFolders.value === false ? <Icon icon="solar:add-folder-linear" width="18" /> : undefined}
                        onPress={async () => {
                            isCreatingFolders.value = true;
                            try {
                                await onCreateMissingFolders();
                            } finally {
                                isCreatingFolders.value = false;
                            }
                        }}
                    >
                        足りないフォルダを作る
                    </Button>
                </div>
            )}
        </div>
    );
}


// ***** セッション *****

interface SessionWorkspaceProps {
    data: SessionScreenData & { session: SessionDetailView };
    sessionPane: ReactNode;
    /** ペインの幅と高さ (UI ステートの値と、変えたときの保存) */
    shellLayout: {
        sessionPaneWidthPx?: number;
        onSessionWidthCommit: (widthPx: number) => void;
        formPaneWidthPx?: number;
        onFormWidthCommit: (widthPx: number) => void;
        referenceHeightPx?: number;
        onReferenceHeightCommit: (heightPx: number) => void;
    };
    /** アップロードで選んだ保存先を UI ステートに覚える */
    onRememberUpload: (destination: UploadDestination) => void;
    /** 確認済みにしたテイクを左サイドバーの未確認バッジへ即時反映する */
    onMarkTakesViewedOptimistic: (takeIds: string[]) => void;
}

/** 置き場所を選んでから切り出すフレーム */
interface PendingFrame {
    takeId: string;
    seconds: number;
    /** 置き場所の面に出すファイル名 (保存する名前の見込み) */
    file: File;
}


/**
 * 開いているセッションのフォームと結果の流れ
 *
 * 下書き (参照・プロンプト・生成の設定) は手元に持って即座に描き、少し待ってからまとめて保存する。
 * 読み直した下書きが手元の保存済みの内容と違うとき (エクスプローラーや MCP での変更) だけ、手元を置き換える。
 */
function SessionWorkspace({ data, sessionPane, shellLayout, onRememberUpload, onMarkTakesViewedOptimistic }: SessionWorkspaceProps) {
    const { session, project } = data;
    const sessionTakes = session.takes;
    const navigate = useNavigate();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const windowWidth = useWindowWidth();
    // このセッションへの操作は、送り先をこのセッションの route に固定する
    // 送り先を省くと、別のセッションへ移った直後の保存 (画面を離れるときの下書き・メモ) が移動先へ届き、移動先を上書きするため
    const editingSessionPath = `/projects/${project.id}/sessions/${session.id}`;
    const draftOperation = useOperation(editingSessionPath);
    const takeOperation = useOperation(editingSessionPath);
    const approveGeneration = useGenerationApproval();
    const finalizeEstimateOperation = useOperation(editingSessionPath);
    const referenceOperation = useOperation(editingSessionPath);
    const frameOperation = useOperation(editingSessionPath);
    const approvalOperation = useOperation(editingSessionPath);
    const recoveryOperation = useOperation(editingSessionPath);
    const policyOperation = useOperation(editingSessionPath);
    const materialOperation = useOperation(editingSessionPath);
    const qcCriteriaOperation = useOperation(editingSessionPath);
    const designIntentOperation = useOperation(editingSessionPath);
    const cutExportOperation = useOperation(editingSessionPath);
    const libraryOperation = useOperation('/library');
    const editorHandleRef = useRef<PromptEditorHandle | null>(null);
    const viewedSentRef = useRef<Set<string>>(new Set());
    // 確認済みにする送信を待っているテイクと、まとめて送るまでのタイマー
    const pendingViewedIdsRef = useRef<Set<string>>(new Set());
    const viewedFlushTimerRef = useRef<number | null>(null);

    const draft = useSignal<Composition>(session.draft);
    const recoveryTarget = useSignal<TakeItem | null>(null);
    const providerJobId = useSignal('');
    const referenceHeight = useSignal<number>(shellLayout.referenceHeightPx ?? 174);
    const autoPolicy = useSignal<SessionAutoPolicy>(session.autoPolicy ?? defaultSessionAutoPolicy());

    useEffect(() => {
        if (shellLayout.referenceHeightPx !== undefined) {
            referenceHeight.value = shellLayout.referenceHeightPx;
        }
    }, [shellLayout.referenceHeightPx, referenceHeight]);
    const isAutoPolicyOpen = useSignal(false);
    // 結果の流れの上部の帯の直下に、事前検品要件の引き出しを開いているか
    const isQcCriteriaOpen = useSignal(false);
    const isDesignIntentOpen = useSignal(false);
    const isVersionDiffOpen = useSignal(false);
    const diffTargetVersion = useSignal<number | null>(null);
    const quickMaterialTarget = useSignal<{ takeId: string; filePath: string; initialSec: number } | null>(null);
    const uploadFiles = useSignal<File[]>([]);
    const pendingFrame = useSignal<PendingFrame | null>(null);
    const isPickerOpen = useSignal(false);
    // 参照ピッカーを開いたときだけ全カタログをオンデマンド取得する (初期遷移のペイロードと走査を省く)
    const pickerCatalog = useSignal<ReferenceView[]>([]);
    const isPickerLoading = useSignal(false);
    const pickerOpenValue = isPickerOpen.value;
    useEffect(() => {
        if (pickerOpenValue === false) {
            return;
        }
        const controller = new AbortController();
        isPickerLoading.value = true;
        void fetch(`/api/references?projectId=${encodeURIComponent(project.id)}`, { signal: controller.signal })
            .then(async (response) => {
                const payload = await response.json() as { references?: ReferenceView[]; error?: string };
                if (response.ok === false || Array.isArray(payload.references) === false) {
                    throw new Error(payload.error ?? '参照一覧を読み込めませんでした。');
                }
                pickerCatalog.value = payload.references;
            })
            .catch((error: unknown) => {
                if (controller.signal.aborted === true) return;
                const reason = error instanceof Error ? error.message : String(error);
                void showSnackbar('error', `参照一覧を読み込めませんでした。${reason}`);
            })
            .finally(() => {
                if (controller.signal.aborted === false) {
                    isPickerLoading.value = false;
                }
            });
        return () => {
            controller.abort();
        };
    }, [pickerOpenValue, project.id, data, pickerCatalog, isPickerLoading]);

    // 別の作品へ移ったら、前の作品のピッカー用カタログを破棄する
    useEffect(() => {
        pickerCatalog.value = [];
    }, [project.id, pickerCatalog]);
    const previewRefId = useSignal<string | null>(null);
    // スマホのフォームのシートを引き出しているか
    const isSheetOpen = useSignal(false);
    // 自分で生成したときに結果の流れを一番下へ送り、そのテイクを選ぶ合図
    const revealRequest = useSignal<{ takeId: string; key: number } | null>(null);
    // 評価・不採用を押した直後に見た目を先に変えるための上書き (読み直したら捨てる)
    const takeOverrides = useSignal<ReadonlyMap<string, Partial<TakeItem>>>(new Map());
    const currentTakeId = useSignal<string | null>(data.take?.id ?? null);
    // 下書きのテイクごとの本生成の見積もり (選んだときに1回だけ問い合わせる)
    const finalizeQuotes = useSignal<ReadonlyMap<string, GenerationEstimate | null>>(new Map());

    const saveTimerRef = useRef<number | null>(null);
    const isSavingRef = useRef(false);
    // 保存を求めた回数 (保存中に増えたら、前の保存が終わってから最新の内容をまとめて1回送る)
    const saveRequestCountRef = useRef(0);
    const lastSavedKeyRef = useRef(stableStringify(session.draft));
    // テイクの操作は順に送る (同じ口で続けて送ると前の要求が打ち切られるため)
    const takeQueueRef = useRef<Promise<unknown>>(Promise.resolve());
    // カットの書き出しは時間がかかることがあるので、評価の操作を待たせないよう別の口で順に送る
    const cutExportQueueRef = useRef<Promise<unknown>>(Promise.resolve());
    const sheetRef = useRef<HTMLElement | null>(null);
    const sheetTravelPx = useRef(0);
    const { distancePx, dragHandlers, onClick: onSheetHandleClick } = useSheetDrag({
        direction: isSheetOpen.value === true ? 'down' : 'up',
        isEnabled: isDesktop === false,
        onCommit: () => { isSheetOpen.value = !isSheetOpen.peek(); },
        onTap: () => { isSheetOpen.value = !isSheetOpen.peek(); },
    });

    const projectPath = `/projects/${project.id}`;
    const sessionPath = `${projectPath}/sessions/${session.id}`;

    // 読み直した下書きが、手元で保存した内容と違うときだけ取り込む (保存待ちや保存中は手元を優先する)
    useEffect(() => {
        const serverKey = stableStringify(session.draft);
        if (saveTimerRef.current === null && isSavingRef.current === false && serverKey !== lastSavedKeyRef.current) {
            lastSavedKeyRef.current = serverKey;
            draft.value = session.draft;
        }
    }, [session.draft, draft]);

    // 読み直したテイクが届いたら、先に変えておいた見た目を捨てる
    useEffect(() => {
        takeOverrides.value = new Map();
    }, [sessionTakes, takeOverrides]);

    // 読み直した自律生成ポリシーを同期する (送信中の未確定編集は上書きしない)
    const confirmedAutoPolicyRef = useRef<SessionAutoPolicy>(session.autoPolicy ?? defaultSessionAutoPolicy());
    const pendingAutoPolicyRef = useRef<SessionAutoPolicy | null>(null);
    const isSavingPolicyRef = useRef(false);
    useEffect(() => {
        const serverPolicy = session.autoPolicy ?? defaultSessionAutoPolicy();
        confirmedAutoPolicyRef.current = serverPolicy;
        if (isSavingPolicyRef.current === false && pendingAutoPolicyRef.current === null) {
            autoPolicy.value = serverPolicy;
        }
    }, [session.autoPolicy, autoPolicy]);

    // 画面を離れるときに、待っている下書きを保存する
    useEffect(() => () => {
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
            void flushRef.current();
        }
    }, []);

    /**
     * いまの下書きを保存する
     *
     * 保存は1件ずつ順に送る。前の保存の途中で届いた編集は、前の保存が終わってから最新の内容で1回だけ送る。
     * 並べて送ると、サーバーに遅れて届いた古い内容が新しい内容を上書きすることがあるため。
     */
    const flush = async () => {
        saveTimerRef.current = null;
        saveRequestCountRef.current += 1;
        // 保存中なら、いまの保存が終わった後に送り直すので、求めた回数を増やすだけにする
        if (isSavingRef.current === true) {
            return;
        }
        isSavingRef.current = true;
        try {
            let handledCount: number;
            do {
                handledCount = saveRequestCountRef.current;
                const sending = draft.value;
                const result = await draftOperation.run({ intent: 'saveDraft', draft: sending });
                if (result.ok === true) {
                    lastSavedKeyRef.current = stableStringify(sending);
                } else if (saveRequestCountRef.current === handledCount && saveTimerRef.current === null) {
                    // 続けて送る保存があるときは、その結果に任せて失敗を出さない
                    void showSnackbar('error', `編集内容を保存できませんでした。${result.error}`);
                }
            } while (saveRequestCountRef.current !== handledCount);
        } finally {
            isSavingRef.current = false;
        }
    };
    const flushRef = useRef(flush);
    flushRef.current = flush;

    /**
     * 下書きを変えて、少し待ってから保存する
     *
     * @param next 新しい下書き
     * @param delayMs 保存を待つ時間 (ミリ秒)
     */
    const updateDraft = (next: Composition, delayMs = DRAFT_SAVE_DEBOUNCE_MS) => {
        draft.value = next;
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
        }
        saveTimerRef.current = window.setTimeout(() => void flushRef.current(), delayMs);
    };

    /**
     * テイクの操作を順番に送る
     *
     * @param body action へ送る内容
     * @returns action の結果
     */
    const runTakeOperation = (body: Record<string, unknown>): Promise<OperationResult> => {
        const next = takeQueueRef.current.then(() => takeOperation.run(body));
        takeQueueRef.current = next.catch(() => undefined);
        return next;
    };

    /**
     * 評価・メモ・不採用の操作を元に戻す
     *
     * スナックバーの「元に戻す」はその通知の操作だけを戻し、Ctrl/Cmd+Z は直前の操作を戻す。
     *
     * @param operationId 戻す操作の ID (省略時は直前の操作)
     */
    const undoTakeOperation = async (operationId?: string) => {
        const result = await runTakeOperation({ intent: 'undoTakeOperation', ...(operationId !== undefined ? { operationId } : {}) });
        if (isSucceeded(result) === true) {
            void showSnackbar('success', operationId !== undefined ? 'テイクの操作を元に戻しました。' : '直前のテイクの操作を元に戻しました。');
        }
    };

    /**
     * 操作の結果から、その操作だけを戻すスナックバーの「元に戻す」を作る
     *
     * @param result 評価・不採用の操作の結果 (成功したもの)
     * @returns スナックバーの操作ボタン
     */
    const undoActionFor = (result: { result: unknown }) => {
        const operationId = (result.result as { operationId?: string } | null)?.operationId;
        return { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => void undoTakeOperation(operationId) };
    };

    // ***** 参照 *****

    const sessionReferences = data.references as ReferenceView[];
    const catalog = pickerCatalog.value.length > 0 ? [...sessionReferences, ...pickerCatalog.value] : sessionReferences;
    // 説明文と現在地は loader から引くので、読み直すたびに作り直す (現在地は記録したパスではなく身元で求める)
    const references = draft.value.references.map(reference => toReferenceItem(reference, catalog, session.referenceAvailability));
    const generation = data.generation;
    // 生成バーには、このセッションの種類 (動画か画像か) で使えるエンジンだけを出す
    const engines = generation !== undefined ? toEngineOptions(generation.capabilities.filter(entry => entry.kind === session.kind)) : [];
    const { model } = findCapability(engines, draft.value.engine as EngineSettings);
    const characters = data.characterNames;

    /**
     * 参照を参照欄の末尾へ足す
     *
     * @param added 足す参照 (作品の置き場からのパスと身元と種類)
     */
    const addReferences = (added: Omit<DraftReference, 'refId'>[]) => {
        // 同じファイルを二重に足さない (改名された参照もあるので、パスではなく身元で比べる)
        const fresh = added
            .filter(reference => draft.value.references.some(existing => isSameIdentity(existing.identity, reference.identity)) === false)
            .map(reference => ({ ...reference, refId: createUUID() }));
        // 参照を1件だけ受け付けるモデルでは、追加した参照で置き換える
        // 本文のチップは refId で参照を指すので、置き換える前の参照の refId を引き継いで対応を保つ
        const replacing = fresh.at(-1);
        if (model.referenceLimits.total === 1 && replacing !== undefined) {
            updateDraft({ ...draft.value, references: [{ ...replacing, refId: draft.value.references[0]?.refId ?? replacing.refId }] });
            return;
        }
        updateDraft({ ...draft.value, references: [...draft.value.references, ...fresh] });
    };

    /**
     * 選んだ保存先へファイルを1件ずつアップロードし、参照欄へ足す
     *
     * @param destination 保存先
     */
    const upload = async (destination: UploadDestination) => {
        const added: Omit<DraftReference, 'refId'>[] = [];
        for (const file of uploadFiles.value) {
            const form = new FormData();
            form.set('intent', 'uploadReference');
            form.set('file', file);
            form.set('kind', destination.kind);
            // ライブラリへは作品を持たない route へ送る (作品の route は作品の参照として保存するため)
            let result: OperationResult<DraftReference>;
            if (destination.scope === 'library') {
                form.set('character', destination.character);
                result = await libraryOperation.run<DraftReference>(form);
            } else {
                result = await referenceOperation.run<DraftReference>(form, sessionPath);
            }
            if (result.ok === false) {
                void showSnackbar('error', `${file.name} を保存できませんでした。${result.error}`);
                continue;
            }
            added.push({ path: result.result.path, identity: result.result.identity, kind: result.result.kind });
        }
        uploadFiles.value = [];
        if (added.length > 0) {
            // ピッカー未開のまま直接アップロードしても、再取得を待たずにサムネイルとファイル名を表示できるように補う
            const uploadedItems: ReferenceView[] = added.map(item => ({
                path: item.path,
                name: item.path.split('/').at(-1) ?? item.path,
                identity: item.identity,
                kind: item.kind,
                description: '',
                category: item.path.startsWith('Library/Characters/') ? 'character' : 'reference',
            }));
            pickerCatalog.value = [...pickerCatalog.value, ...uploadedItems];
            addReferences(added);
            void showSnackbar('success', `${added.length} 件を ${describeUploadDestination(destination)} に保存して、参照に追加しました。`);
        }
    };

    /**
     * 保存した素材を、参照欄の末尾へ足す (サーバーが身元で重ならないように足し、上限も確かめる)
     *
     * @param path 作品の置き場からの相対パス
     * @param name 素材のファイル名 (スナックバーの文言用)
     */
    const appendReference = async (path: string, name: string) => {
        // 手元で保存を待っている下書きを先に送り、サーバーで足した参照を後から上書きしないようにする
        if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current);
            await flushRef.current();
        }
        const result = await referenceOperation.run<SessionDetailView>({ intent: 'appendReferences', paths: [path] }, sessionPath);
        if (isSucceeded(result) === false) {
            return;
        }
        // 応答を待つ間に書いた内容を失わないよう、返った下書きで置き換えず、今回足したファイルの参照だけをいまの下書きの末尾へ足す
        // (返った下書きとの差を取ると、待つ間に外した参照まで戻ってしまう)
        const appended = result.result.draft.references.filter(reference => reference.path === path
            && draft.value.references.some(existing => isSameIdentity(existing.identity, reference.identity)) === false);
        updateDraft({ ...draft.value, references: [...draft.value.references, ...appended] });
        void showSnackbar('success', `${name} を参照欄に追加しました。プロンプトの中で参照として使えます。`);
    };

    /**
     * 動画のフレームを切り出して画像として保存し、参照欄へ足すか素材ツールで開くかをその場で選べるようにする
     *
     * @param takeId 切り出すテイク
     * @param seconds 切り出す時刻 (秒)
     * @param destination 保存先 (参照のアップロードと同じ選択)
     */
    const captureFrame = async (takeId: string, seconds: number, destination: UploadDestination) => {
        const stored = rememberUploadDestination(destination, project.id);
        if (stored === null) {
            return;
        }
        const result = await frameOperation.run<{ path: string; name: string }>({ intent: 'captureFrame', takeID: takeId, seconds, destination: stored });
        if (isSucceeded(result) === false) {
            return;
        }
        const { path, name } = result.result;
        void showSnackbar('success', `${name} を ${describeUploadDestination(destination)} に保存しました。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: [
                { label: '参照欄に追加', icon: 'solar:add-square-linear', onPress: () => appendReference(path, name) },
                { label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', onPress: () => navigate(`${projectPath}/materials?path=${encodeURIComponent(path)}`) },
            ],
        });
    };

    // ***** テイク *****

    const takes = sessionTakes
        .filter(take => take.status !== 'deleted')
        .map(take => ({ ...toTakeItem(take, sessionTakes, generation?.capabilities ?? [], data.estimatedDurationSeconds?.[take.id] ?? null), ...takeOverrides.value.get(take.id) }));
    // 承認待ちと待ち行列のテイクは、結果の流れのカードの中で内容と見積もりを見て投入する (画像の組は先頭が見積もりを持つ)
    const approvals = sessionTakes
        .filter(take => (take.status === 'reserved' || take.status === 'queued') && (take.groupIndex ?? 1) === 1)
        .map(take => toApprovalItem(take, { projectName: project.name, sessionName: session.name }, generation?.capabilities ?? []));

    /**
     * テイクの見た目を先に変える
     *
     * @param takeIds 対象
     * @param patch 変える項目 (テイクごと)
     */
    const overrideTakes = (takeIds: string[], patch: (take: TakeItem) => Partial<TakeItem>) => {
        const next = new Map(takeOverrides.value);
        for (const take of takes.filter(item => takeIds.includes(item.takeId))) {
            next.set(take.takeId, { ...next.get(take.takeId), ...patch(take) });
        }
        takeOverrides.value = next;
    };

    /**
     * テイクの名前を並べる (スナックバーの文言用)
     *
     * @param takeIds 対象
     * @returns 「Take03・Take04」の形
     */
    const takeNames = (takeIds: string[]) => takes.filter(take => takeIds.includes(take.takeId)).map(formatTakeName).join('・');

    /**
     * カットの名前を並べる (スナックバーの文言用。4件以上は件数にまとめる)
     *
     * @param targets 対象のカット
     * @returns 「Take03 C2・Take04 C1」か「5 カット」の形
     */
    const cutNames = (targets: { takeId: string; cutId: string }[]) => {
        if (targets.length > 3) {
            return `${targets.length} カット`;
        }
        return targets.flatMap(({ takeId, cutId }) => {
            const take = takes.find(item => item.takeId === takeId);
            const cut = take?.cuts?.find(item => item.cutId === cutId);
            return take !== undefined && cut !== undefined ? [formatCutName(take, cut)] : [];
        }).join('・');
    };

    /**
     * カットの見た目を先に変える
     *
     * @param targets 対象のカット
     * @param patch 変える項目
     */
    const overrideCuts = (targets: { takeId: string; cutId: string }[], patch: { rating?: CutRatingValue | null; memo?: string }) => {
        const keys = new Set(targets.map(({ takeId, cutId }) => `${takeId}:${cutId}`));
        overrideTakes([...new Set(targets.map(target => target.takeId))], (take) => {
            const cuts = take.cuts?.map(cut => keys.has(`${take.takeId}:${cut.cutId}`) ? { ...cut, ...patch } : cut) ?? null;
            if (patch.rating === undefined || cuts === null) {
                return { cuts, isUnviewed: false };
            }
            // サーバーと同じ規則で、カードの総合星と絞り込みが読み直しを待たずにカットの評価と揃うよう全体評価も求め直す
            // 改修前の全体評価は、カットを評価した時点で手動の固定を外してカットの評価からの算出へ切り替わる
            const isManual = take.isVideoRatingManual === true && take.isLegacyRating === false;
            return {
                cuts,
                ratings: isManual === true ? take.ratings : { ...take.ratings, video: computeOverallVideoRating(cuts.map(cut => cut.rating)) },
                isVideoRatingManual: isManual,
                isLegacyRating: false,
                isUnviewed: false,
            };
        });
    };

    const limitProblems = getReferenceLimitProblems(references, model.referenceLimits);
    const promptText = expandPromptDoc(draft.value.prompt as PromptDoc, references, []);
    const isOverPromptLimit = model.promptMaxChars !== null && promptText.length > model.promptMaxChars;
    // 見積もりは保存済みの下書きで loader が作るので、手元の変更が保存されて読み直されるまでは「計算中」にする
    const isDraftSaved = stableStringify(draft.value) === stableStringify(session.draft);
    const quote = isDraftSaved === true ? generation?.estimate ?? null : null;
    // 空のプロンプトでの意図しない課金を防ぎ、公式仕様でプロンプトを省略できるモデルだけ空のまま生成できる
    const isPromptEmpty = model.isPromptOptional === false && promptText.trim() === '';
    const selectedEngine = engines.find(engine => engine.engineId === (draft.value.engine as EngineSettings).engineId);
    const localProblems = [
        ...(isPromptEmpty === true ? ['プロンプトを書くと生成できます'] : []),
        ...limitProblems,
        // 参照が必須のモデルは、参照を1件以上追加するまで生成できない
        ...(model.requiresReference === true && references.length === 0 ? [`${model.label} は参照を1件以上追加すると生成できます`] : []),
        ...(isOverPromptLimit === true ? [`プロンプトが ${promptText.length - (model.promptMaxChars ?? 0)} 文字多すぎます`] : []),
    ];
    const blockedReasons = [
        // 投入の処理がないエンジンが下書きに保存されていたときも、押せない理由を先に出す
        ...(selectedEngine?.unavailableReason !== null && selectedEngine?.unavailableReason !== undefined ? [selectedEngine.unavailableReason] : []),
        ...localProblems,
        // 手元で分かる問題がないときだけ、サーバーが見積もれなかった理由 (参照のファイルが見つからないなど) を出す
        ...(localProblems.length === 0 && isDraftSaved === true && generation?.estimateError !== undefined ? [generation.estimateError] : []),
    ];

    /**
     * 待ち行列に積んだテイクについて、次に何が起きるかを伝える文を作る
     *
     * @param take 積んだテイク
     * @param estimateJpy 承認した見積もり
     * @param estimateUsd 承認した見積もりのドルの額
     * @returns スナックバーの文
     */
    const queuedMessage = (take: TakeView, estimateJpy: number, estimateUsd: number | undefined): string => {
        const takeEngine = take.engine;
        // 課金のないエンジン (Runway Unlimited) では金額を出さない
        const isBillable = takeEngine !== undefined && findCapabilityEntry(generation?.capabilities ?? [], takeEngine)?.isBillable !== false;
        const price = isBillable === true ? `${formatEstimate(estimateJpy, estimateUsd)} で` : '';
        // 画像の組は、何枚を同時に作るかも添える
        const count = (take.groupSize ?? 1) > 1 ? ` (${take.groupSize}枚)` : '';
        return `${formatTakeName({ number: take.number })}${count} を${price}待ち行列に積みました。順番が来たら投入し、届いたら結果の流れの一番下に並びます。`;
    };

    /**
     * いまの下書きを、画面に出している見積もりの金額で投入する
     */
    const generate = async () => {
        if (quote === null) {
            return;
        }
        const result = await approveGeneration<TakeView>({
            intent: 'generate', projectID: project.id, sessionID: session.id, composition: draft.value, approvedEstimateJpy: quote.cost.estimatedJpy,
        });
        if (isSucceeded(result) === false) {
            return;
        }
        // 生成したら結果の流れの一番下へ送り、スマホではシートを畳んで結果が入るのを見せる
        revealRequest.value = { takeId: result.result.id, key: (revealRequest.value?.key ?? 0) + 1 };
        isSheetOpen.value = false;
        void showSnackbar('success', queuedMessage(result.result, quote.cost.estimatedJpy, quote.cost.usd));
    };

    // 完了した下書きのテイクを選んだら、本生成の見積もりを1回だけ問い合わせる
    const currentTake = sessionTakes.find(take => take.id === currentTakeId.value);
    const currentTakeEngine = currentTake?.engine;
    const canFinalize = currentTake !== undefined && currentTake.status === 'completed' && currentTakeEngine?.draft === true && currentTake.job?.engineJobId !== undefined;
    useEffect(() => {
        if (canFinalize === false || currentTake === undefined || finalizeQuotes.peek().has(currentTake.id) === true) {
            return;
        }
        const takeId = currentTake.id;
        finalizeQuotes.value = new Map(finalizeQuotes.peek()).set(takeId, null);
        void finalizeEstimateOperation.run<GenerationEstimate>({ intent: 'estimateGeneration', draftTakeID: takeId }).then((result) => {
            // 見積もれない下書き (有効期限切れなど) は本生成を出さず、理由を伝える
            if (result.ok === false) {
                void showSnackbar('warning', `${formatTakeName({ number: currentTake.number })} は本生成できません。${result.error}`);
                return;
            }
            finalizeQuotes.value = new Map(finalizeQuotes.peek()).set(takeId, result.result);
        });
    }, [canFinalize, currentTake, finalizeQuotes, finalizeEstimateOperation]);
    const finalizeQuote = currentTake !== undefined ? finalizeQuotes.value.get(currentTake.id) ?? null : null;

    // ***** フォーム *****

    const referencePanel = (
        <ReferencePanel
            references={references}
            limits={model.referenceLimits}
            layout={isDesktop === true ? 'grid' : 'row'}
            heightPx={isDesktop === true ? referenceHeight.value : undefined}
            onReorder={(refIds) => {
                const byId = new Map(draft.value.references.map(reference => [reference.refId, reference]));
                updateDraft({ ...draft.value, references: refIds.map(refId => byId.get(refId)).filter((reference): reference is DraftReference => reference !== undefined) });
            }}
            onUploadFiles={(files) => {
                uploadFiles.value = files;
            }}
            onPickFromFolder={() => {
                isPickerOpen.value = true;
            }}
            onInsertIntoPrompt={(refId) => {
                editorHandleRef.current?.insertReference(refId);
            }}
            onEditDescription={async (refId, description) => {
                // 説明文は身元で引き当てた現在のファイルに付ける (旧パスに置かれた別のファイルに付けない)
                const reference = references.find(item => item.refId === refId);
                if (reference === undefined || reference.isMissing === true) {
                    void showSnackbar('error', 'この参照のファイルが見つからないため、説明文を保存できません。参照を選び直してください。');
                    return;
                }
                const result = await referenceOperation.run({ intent: 'saveReferenceDescription', path: reference.path, description }, sessionPath);
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', '参照の説明文を保存しました。');
                }
            }}
            onToggleIncludeAudio={(refId, includeAudio) => {
                const nextRefs = draft.value.references.map(ref => (
                    ref.refId === refId ? { ...ref, includeAudio } : ref
                ));
                updateDraft({ ...draft.value, references: nextRefs });
                void showSnackbar('success', includeAudio === false
                    ? 'この動画参照は音声を除去し、映像のみで送信する設定にしました。'
                    : 'この動画参照は元の音声を含めて送信する設定に戻しました。');
            }}
            onRemove={(refId) => {
                const previous = draft.value;
                const removed = previous.references.find(reference => reference.refId === refId);
                updateDraft({ ...previous, references: previous.references.filter(reference => reference.refId !== refId) });
                const removedName = references.find(item => item.refId === removed?.refId)?.name ?? '参照';
                void showSnackbar('success', `${removedName} を参照から外しました。ファイルは残っています。`, {
                    timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                    action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => updateDraft({ ...draft.value, references: previous.references }) },
                });
            }}
            onOpenInMaterials={(refId) => {
                const reference = references.find(item => item.refId === refId);
                navigate(`${projectPath}/materials${reference !== undefined && reference.isMissing === false ? `?path=${encodeURIComponent(reference.path)}` : ''}`);
            }}
            previewRefId={previewRefId.value}
            onPreviewRefIdChange={(refId) => {
                previewRefId.value = refId;
            }}
        />
    );

    const generateBarProps = {
        engines,
        value: draft.value.engine as EngineSettings,
        onChange: (engine: EngineSettings) => updateDraft({ ...draft.value, engine }),
        estimate: quote !== null ? toCostEstimate(quote.cost) : null,
        budget: generation !== undefined ? toMonthlyBudget(generation.monthlyUsage) : { limitJpy: null, usedJpy: 0, committedJpy: 0 },
        blockedReasons,
        isEstimatePending: isDraftSaved === false || (generation?.estimate === undefined && generation?.estimateError === undefined),
        onGenerate: generate,
        // スマホで引き出したシートでは、スナックバーを下端の生成バーの上に出す
        isSnackbarAnchor: isDesktop === false && isSheetOpen.value === true,
    };

    /**
     * セッション単位の宣言的な自律生成ポリシーを更新して直列に保存する (連続操作の打ち切りを防ぎ、失敗時は確定済み値へ戻す)
     *
     * @param next 新しいポリシー
     */
    const saveAutoPolicy = async (next: SessionAutoPolicy) => {
        autoPolicy.value = next;
        pendingAutoPolicyRef.current = next;
        if (isSavingPolicyRef.current === true) {
            return;
        }
        isSavingPolicyRef.current = true;
        try {
            while (pendingAutoPolicyRef.current !== null) {
                const target = pendingAutoPolicyRef.current;
                pendingAutoPolicyRef.current = null;
                const result = await policyOperation.run({ intent: 'updateSessionAutoPolicy', policy: target });
                if (isSucceeded(result) === true) {
                    confirmedAutoPolicyRef.current = target;
                    // 後続の未送信変更がなければ成功通知を出す
                    if (pendingAutoPolicyRef.current === null) {
                        void showSnackbar('success', target.enabled === true
                            ? '自律生成ポリシーを有効にして保存しました。枠内であれば AI が自動投入できます。'
                            : '自律生成ポリシーを停止にしました。');
                    }
                } else if (pendingAutoPolicyRef.current === null) {
                    // 後続の新しい編集が入っていなければ、サーバー確定済みの値へ見た目を戻す
                    autoPolicy.value = confirmedAutoPolicyRef.current;
                }
            }
        } finally {
            isSavingPolicyRef.current = false;
        }
    };

    const activeAutoProviderCount = Object.values(autoPolicy.value.providers).filter(provider => provider.enabled === true).length;

    /**
     * 指定した版の番号から、プロンプト・参照・生成設定をフォームへ復元する
     *
     * @param versionNumber 復元する版の番号
     */
    const restoreVersion = (versionNumber: number) => {
        const version = session.versions.find(item => item.version === versionNumber);
        if (version === undefined) {
            void showSnackbar('error', `版 v${versionNumber} の記録が見つかりません。`);
            return;
        }
        const previous = draft.value;
        const restored = restoreVersionComposition(version);
        // 復元元の版に参照記録がない場合 (Runway 履歴から復元した版など) は現在の参照欄を消さずに保護する
        const keptCurrentReferences = restored.composition.references.length === 0 && previous.references.length > 0;
        const nextDraft: Composition = keptCurrentReferences === true
            ? { ...restored.composition, references: previous.references }
            : restored.composition;
        updateDraft(nextDraft, 0);
        // 定型文ブロックが当時と同じ中身で戻ったかどうかと、参照保護の有無をそのまま伝える
        const blockNote = restored.inlinedNames.length > 0
            ? `定型文 (${restored.inlinedNames.join('・')}) は元が変わっているので、当時の中身を普通の文として入れました。`
            : restored.usesBlocks === true && restored.hasSnapshots === false
                ? '定型文ブロックは当時の中身の記録がないため、いまの中身で戻っています。'
                : '';
        const refNote = keptCurrentReferences === true
            ? '元の版に参照記録がないため、現在の参照欄はそのまま残しています。'
            : '';
        const baseMessage = keptCurrentReferences === true
            ? `プロンプト・生成設定を v${version.version} から復元しました。`
            : `プロンプト・参照・生成設定を v${version.version} から復元しました。`;
        void showSnackbar('success', `${baseMessage}${refNote}${blockNote}`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => updateDraft(previous, 0) },
        });
    };

    /**
     * テイクからプロンプト・参照・生成設定をフォームへ復元する (版がない Runway 履歴も全文と可能な設定を復元する)
     *
     * @param takeId 復元元のテイク ID
     */
    const restoreFromTake = (takeId: string) => {
        const take = sessionTakes.find(item => item.id === takeId);
        if (take === undefined) {
            void showSnackbar('error', '対象のテイクが見つかりません。');
            return;
        }
        if (take.version > 0 && session.versions.some(item => item.version === take.version) === true) {
            restoreVersion(take.version);
            return;
        }
        if (take.sentPrompt === undefined) {
            void showSnackbar('error', 'このテイクを送ったときのプロンプト記録がありません。');
            return;
        }
        const previous = draft.value;
        const nextEngine = structuredClone(previous.engine);
        if (take.runwaySource !== undefined) {
            const rs = take.runwaySource;
            if (rs.mode !== undefined && engines.some(engine => engine.engineId === rs.mode) === true) {
                nextEngine.engineId = rs.mode;
            }
            if (rs.resolution !== '') {
                nextEngine.resolution = rs.resolution;
            }
            if (rs.ratio !== '') {
                nextEngine.ratio = rs.ratio;
            }
            if (rs.duration > 0) {
                nextEngine.duration = rs.duration;
            }
            nextEngine.generateAudio = rs.hasAudio;
        }
        const paragraphs = take.sentPrompt.split('\n').map(line => (line === '' ? [] : [{ type: 'text' as const, text: line }]));
        const nextDraft: Composition = {
            engine: nextEngine,
            references: take.sentReferences !== undefined && take.sentReferences.length > 0 ? structuredClone(take.sentReferences) : previous.references,
            prompt: { segments: [{ type: 'text', paragraphs }] },
        };
        updateDraft(nextDraft, 0);
        void showSnackbar('success', `${formatTakeName({ number: take.number })} のプロンプトと設定をフォームへ復元しました。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => updateDraft(previous, 0) },
        });
    };

    // セッション内で復元可能な版一覧 (新しい順) と最新の復元元テイク
    const restorableVersions = [...session.versions].sort((left, right) => right.version - left.version);
    const latestPromptTake = [...sessionTakes].reverse().find(item => item.status !== 'deleted' && item.sentPrompt !== undefined) ?? null;
    const latestVersion = restorableVersions[0] ?? null;

    /**
     * プロンプト全文から、見出し行 (【...】・# 見出し・空行) を除いた実質的な冒頭プレビューを抽出する
     *
     * @param fullText プロンプト全文
     * @returns 見分けやすい64文字以内の要約
     */
    const summarizePromptBody = (fullText: string): string => {
        const lines = fullText
            .split('\n')
            .map(line => line.trim())
            .filter(line => line !== '');
        const bodyLine = lines.find(line => /^【[^】]+】$/.test(line) === false && /^#{1,6}\s+/.test(line) === false && /^[-=]{3,}$/.test(line) === false)
            ?? lines[0]
            ?? '(空のプロンプト)';
        const cleaned = bodyLine.replace(/^【[^】]+】\s*/, '').trim() || bodyLine;
        return cleaned.length > 64 ? `${cleaned.slice(0, 63)}…` : cleaned;
    };

    /**
     * 指定バージョンに紐づくテイク番号の範囲表記 (例: Take01〜08) を作る
     *
     * @param versionNumber バージョン番号
     * @returns テイク範囲ラベル (該当なしなら空文字)
     */
    const formatVersionTakeRange = (versionNumber: number): string => {
        const nums = sessionTakes
            .filter(item => item.status !== 'deleted' && item.version === versionNumber)
            .map(item => item.number)
            .sort((a, b) => a - b);
        if (nums.length === 0) return '';
        if (nums.length === 1) return formatTakeName({ number: nums[0] });
        return `${formatTakeName({ number: nums[0] })}〜${String(nums[nums.length - 1]).padStart(2, '0')}`;
    };

    /**
     * 版の Composition を履歴・差分比較モーダル用の表示データへ整形する
     *
     * @param versionNumber 版番号 (下書きは 0)
     * @param createdAt 作成日時 ISO 文字列
     * @param composition 対象の入力内容
     * @param expandedText 展開済みのプロンプト全文
     * @returns PromptVersionEntry
     */
    const toPromptVersionEntry = (
        versionNumber: number,
        createdAt: string,
        composition: Composition,
        expandedText: string,
    ): PromptVersionEntry => {
        const compEngine = composition.engine as EngineSettings;
        const engineOption = engines.find(item => item.engineId === compEngine.engineId);
        const cap = findCapability(engines, compEngine);
        const nums = versionNumber > 0
            ? sessionTakes
                .filter(item => item.status !== 'deleted' && item.version === versionNumber)
                .map(item => item.number)
                .sort((a, b) => a - b)
            : [];
        return {
            version: versionNumber,
            createdAt,
            takeRangeLabel: versionNumber > 0 ? formatVersionTakeRange(versionNumber) : '',
            takeCount: nums.length,
            promptText: expandedText,
            engineLabel: engineOption?.label ?? compEngine.engineId,
            model: cap.model.label || compEngine.model,
            resolution: compEngine.resolution,
            ratio: compEngine.ratio,
            durationSec: session.kind === 'video' ? compEngine.duration : undefined,
            hasAudio: session.kind === 'video' ? compEngine.generateAudio : undefined,
            references: composition.references.map(ref => ({
                id: `${ref.kind}:${ref.path}`,
                label: ref.path.split('/').pop() ?? ref.path,
                kind: ref.kind,
                muted: ref.kind === 'video' && ref.includeAudio === false,
            })),
        };
    };

    // 履歴・差分比較モーダルが開いているときだけ全版の展開済みテキストと設定一覧を構築する
    const versionDiffEntries: PromptVersionEntry[] = isVersionDiffOpen.value === true
        ? restorableVersions.map((ver) => {
            const restored = restoreVersionComposition(ver);
            const verRefs = restored.composition.references.map(ref => toReferenceItem(ref, data.references, session.referenceAvailability));
            const expandedText = expandPromptDoc(restored.composition.prompt as PromptDoc, verRefs, []);
            return toPromptVersionEntry(ver.version, ver.createdAt, restored.composition, expandedText);
        })
        : [];
    const currentDraftDiffEntry: PromptVersionEntry | null = isVersionDiffOpen.value === true
        ? toPromptVersionEntry(0, new Date().toISOString(), draft.value, promptText)
        : null;

    /**
     * 2つの参照リストが、送信するファイル内容と順番・音声有無の観点で一致するかを判定する
     *
     * @param left 比較元の参照リスト
     * @param right 比較先の参照リスト
     * @returns 同じ参照構成なら true
     */
    const areReferencesMatching = (left: Composition['references'], right: Composition['references']): boolean => {
        if (left.length !== right.length) {
            return false;
        }
        return left.every((item, index) => {
            const other = right[index];
            return item.kind === other.kind
                && item.identity.fingerprint === other.identity.fingerprint
                && (item.includeAudio !== false) === (other.includeAudio !== false);
        });
    };

    /**
     * 復元候補の Composition が現在のフォーム下書きと完全一致するかを判定する
     *
     * @param target 復元後の下書き候補
     * @returns 復元してもフォームの内容が一切変わらないなら true
     */
    const isCompositionMatchingDraft = (target: Composition): boolean => {
        if (stableStringify(target.engine) !== stableStringify(draft.value.engine)) {
            return false;
        }
        if (areReferencesMatching(target.references, draft.value.references) === false) {
            return false;
        }
        const targetRefs = target.references.map(ref => toReferenceItem(ref, data.references, session.referenceAvailability));
        const targetPromptText = expandPromptDoc(target.prompt as PromptDoc, targetRefs, []);
        return targetPromptText === promptText;
    };

    /**
     * 指定した版を復元した場合の下書きと現在の下書きが一致するかを判定する
     *
     * @param version 対象の版
     * @returns 復元しても変化がなければ true
     */
    const isVersionMatchingDraft = (version: SessionDetailView['versions'][number]): boolean => {
        const restored = restoreVersionComposition(version).composition;
        const keptCurrentReferences = restored.references.length === 0 && draft.value.references.length > 0;
        const candidate: Composition = keptCurrentReferences === true
            ? { ...restored, references: draft.value.references }
            : restored;
        return isCompositionMatchingDraft(candidate);
    };

    /**
     * 指定したテイクから復元した場合の下書きと現在の下書きが一致するかを判定する
     *
     * @param takeId 対象のテイク ID
     * @returns 復元しても変化がなければ true
     */
    const isTakeMatchingDraft = (takeId: string): boolean => {
        const take = sessionTakes.find(item => item.id === takeId);
        if (take === undefined) {
            return false;
        }
        if (take.version > 0) {
            const matchedVersion = session.versions.find(item => item.version === take.version);
            if (matchedVersion !== undefined) {
                return matchingVersionNumbers.has(matchedVersion.version);
            }
        }
        if (take.sentPrompt === undefined) {
            return false;
        }
        const nextEngine = structuredClone(draft.value.engine);
        if (take.runwaySource !== undefined) {
            const rs = take.runwaySource;
            if (rs.mode !== undefined && engines.some(engine => engine.engineId === rs.mode) === true) {
                nextEngine.engineId = rs.mode;
            }
            if (rs.resolution !== '') {
                nextEngine.resolution = rs.resolution;
            }
            if (rs.ratio !== '') {
                nextEngine.ratio = rs.ratio;
            }
            if (rs.duration > 0) {
                nextEngine.duration = rs.duration;
            }
            nextEngine.generateAudio = rs.hasAudio;
        }
        const paragraphs = take.sentPrompt.split('\n').map(line => (line === '' ? [] : [{ type: 'text' as const, text: line }]));
        const candidate: Composition = {
            engine: nextEngine,
            references: take.sentReferences !== undefined && take.sentReferences.length > 0 ? structuredClone(take.sentReferences) : draft.value.references,
            prompt: { segments: [{ type: 'text', paragraphs }] },
        };
        return isCompositionMatchingDraft(candidate);
    };

    // 現在のフォーム下書きと完全一致する版番号の集合 (復元しても変化しないボタン・選択肢を無効化する)
    const matchingVersionNumbers = new Set<number>(
        restorableVersions.filter(ver => isVersionMatchingDraft(ver) === true).map(ver => ver.version),
    );
    const isDraftMatchingLatestRestore = latestVersion !== null
        ? matchingVersionNumbers.has(latestVersion.version)
        : latestPromptTake !== null && isTakeMatchingDraft(latestPromptTake.id);

    const restoreTrigger = (latestVersion !== null || latestPromptTake !== null) ? (
        <div className="flex shrink-0 items-center gap-1">
            <ButtonGroup size="sm" variant="flat" color={isDraftMatchingLatestRestore === true ? 'default' : 'primary'} className="shrink-0">
                <Tooltip content={isDraftMatchingLatestRestore === true
                    ? (latestVersion !== null ? `現在のフォームは最新版 (v${latestVersion.version}) と同じ内容です` : '現在のフォームは最新テイクと同じ内容です')
                    : 'このセッションで最後に使ったプロンプト・参照・生成設定をフォームへ復元します'}
                >
                    <span className="inline-flex">
                        <Button
                            isDisabled={isDraftMatchingLatestRestore === true}
                            startContent={<Icon icon="solar:restart-linear" width="15" />}
                            onPress={() => {
                                if (latestVersion !== null) {
                                    restoreVersion(latestVersion.version);
                                } else if (latestPromptTake !== null) {
                                    restoreFromTake(latestPromptTake.id);
                                }
                            }}
                        >
                            {latestVersion !== null ? `設定を復元 (v${latestVersion.version})` : `設定を復元 (${formatTakeName({ number: latestPromptTake!.number })})`}
                        </Button>
                    </span>
                </Tooltip>
                {restorableVersions.length > 1 && (
                    <Dropdown placement="top-start">
                        <DropdownTrigger>
                            <Button isIconOnly aria-label="別の版を選んで復元" className="border-l border-white/15">
                                <Icon icon="solar:alt-arrow-down-linear" width="14" />
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label="復元する版を選ぶ"
                            className="max-h-72 max-w-md overflow-y-auto"
                            disabledKeys={[...matchingVersionNumbers].map(String)}
                            onAction={(key) => {
                                if (key === 'open-diff') {
                                    diffTargetVersion.value = latestVersion?.version ?? null;
                                    isVersionDiffOpen.value = true;
                                    return;
                                }
                                restoreVersion(Number(key));
                            }}
                        >
                            {[
                                <DropdownItem
                                    key="open-diff"
                                    description="全版のプロンプト差分 (diff) と設定変更を並べて見比べます"
                                    startContent={<Icon icon="solar:code-square-linear" width="15" />}
                                >
                                    {`履歴と差分を比較 (全 ${restorableVersions.length} 版)`}
                                </DropdownItem>,
                                ...restorableVersions.map((ver) => {
                                    const takeRange = formatVersionTakeRange(ver.version);
                                    const verRefs = ver.composition.references.map(ref => toReferenceItem(ref, data.references, session.referenceAvailability));
                                    const expandedText = expandPromptDoc(ver.composition.prompt as PromptDoc, verRefs, []);
                                    const previewText = summarizePromptBody(expandedText);
                                    const refCount = ver.composition.references.length;
                                    const isSameAsDraft = matchingVersionNumbers.has(ver.version);
                                    return (
                                        <DropdownItem
                                            key={String(ver.version)}
                                            description={isSameAsDraft === true ? `現在のフォームと一致 · ${previewText}` : previewText}
                                            startContent={<Icon icon={isSameAsDraft === true ? 'solar:check-circle-linear' : 'solar:history-linear'} width="15" />}
                                        >
                                            {[
                                                `v${ver.version}`,
                                                ...(takeRange !== '' ? [takeRange] : []),
                                                ver.composition.engine.model,
                                                ...(refCount > 0 ? [`参照 ${refCount}件`] : []),
                                            ].join(' · ')}
                                        </DropdownItem>
                                    );
                                }),
                            ]}
                        </DropdownMenu>
                    </Dropdown>
                )}
            </ButtonGroup>
            {restorableVersions.length >= 1 && (
                <Tooltip content={`プロンプト版の履歴と差分 (diff) を比較 (全 ${restorableVersions.length} 版)`}>
                    <Button
                        size="sm"
                        variant="flat"
                        isIconOnly
                        aria-label="プロンプト版の履歴と差分を比較"
                        onPress={() => {
                            diffTargetVersion.value = latestVersion?.version ?? null;
                            isVersionDiffOpen.value = true;
                        }}
                    >
                        <Icon icon="solar:history-linear" width="16" />
                    </Button>
                </Tooltip>
            )}
        </div>
    ) : undefined;

    const formContent = (
        <>
            {referencePanel}
            {isDesktop === true && (
                <VerticalResizeHandle
                    heightPx={referenceHeight.value}
                    minHeightPx={84}
                    maxHeightPx={380}
                    edge="bottom"
                    ariaLabel="参照欄の高さを調整"
                    onHeightChange={(heightPx) => {
                        referenceHeight.value = heightPx;
                    }}
                    onHeightCommit={shellLayout.onReferenceHeightCommit}
                />
            )}
            <PromptEditor
                value={draft.value.prompt as PromptDoc}
                onChange={prompt => updateDraft({ ...draft.value, prompt: prompt as Composition['prompt'] }, PROMPT_SAVE_DEBOUNCE_MS)}
                references={references}
                maxChars={model.promptMaxChars}
                editorHandleRef={editorHandleRef}
                footerActions={restoreTrigger}
                onNotify={(level, text) => void showSnackbar(level, text)}
                onPreviewReference={(refId) => {
                    previewRefId.value = refId;
                }}
            />
            <div className={styles['auto-policy-bar']}>
                <div className={styles['auto-policy-bar__row']}>
                    <button
                        type="button"
                        className={[
                            styles['auto-policy-bar__summary'],
                            autoPolicy.value.enabled === true ? styles['auto-policy-bar__summary--enabled'] : '',
                        ].join(' ')}
                        aria-haspopup="dialog"
                        onClick={() => {
                            isAutoPolicyOpen.value = true;
                        }}
                    >
                        <Icon icon="solar:cpu-bolt-linear" width="16" />
                        <span>LLM 自律生成ポリシー</span>
                        <Icon icon="solar:settings-linear" width="14" />
                    </button>
                    <button
                        type="button"
                        className={[
                            styles['auto-policy-bar__badge'],
                            autoPolicy.value.enabled === true ? styles['auto-policy-bar__badge--enabled'] : '',
                        ].join(' ')}
                        aria-pressed={autoPolicy.value.enabled}
                        onClick={() => {
                            const nextEnabled = autoPolicy.value.enabled === false;
                            if (nextEnabled === true) {
                                isAutoPolicyOpen.value = true;
                            }
                            void saveAutoPolicy({ ...autoPolicy.value, enabled: nextEnabled });
                        }}
                    >
                        <Icon icon={autoPolicy.value.enabled === true ? 'material-symbols:check-circle' : 'material-symbols:pause-circle-outline'} width="13" />
                        <span>{autoPolicy.value.enabled === true ? `有効 (${activeAutoProviderCount}件)` : '停止中'}</span>
                    </button>
                </div>
            </div>
            <GenerateBar {...generateBarProps} />
        </>
    );

    const modals = (
        <>
            <UploadModal
                files={uploadFiles.value}
                canUseProject={true}
                characters={characters}
                onUpload={upload}
                onRemember={onRememberUpload}
                onClose={() => {
                    uploadFiles.value = [];
                }}
            />
            {/* このフレームを使うで置き場所を選ぶときも、参照のアップロードと同じ選択の面を使う */}
            <UploadModal
                title="このフレームの置き場所を選ぶ"
                files={pendingFrame.value !== null ? [pendingFrame.value.file] : []}
                canUseProject={true}
                characters={characters}
                onUpload={async (destination) => {
                    const frame = pendingFrame.value;
                    pendingFrame.value = null;
                    if (frame !== null) {
                        await captureFrame(frame.takeId, frame.seconds, destination);
                    }
                }}
                onRemember={() => undefined}
                onClose={() => {
                    pendingFrame.value = null;
                }}
            />
            <ReferencePickerModal
                isOpen={isPickerOpen.value}
                isLoading={isPickerLoading.value}
                // いまのモデルで使えない種類の参照は選ぶ面に出さない (閉じている間は1,000件超の変換を省く)
                references={isPickerOpen.value === true ? pickerCatalog.value.map(toCatalogItem).filter(reference => model.referenceLimits[reference.kind] > 0) : []}
                // 選んだ状態は、身元で引き当てた現在地で示す
                selectedPaths={new Set(references.filter(item => item.isMissing === false).map(item => item.path))}
                onToggle={(reference: ReferenceItem) => {
                    const exists = draft.value.references.some(item => isSameIdentity(item.identity, reference.identity));
                    if (exists === true) {
                        updateDraft({ ...draft.value, references: draft.value.references.filter(item => isSameIdentity(item.identity, reference.identity) === false) });
                    } else {
                        addReferences([{ path: reference.path, identity: reference.identity, kind: reference.kind }]);
                    }
                }}
                onClose={() => {
                    isPickerOpen.value = false;
                }}
            />
            <MaterialQuickModal
                isOpen={quickMaterialTarget.value !== null}
                projectId={project.id}
                projectFolderPath={project.path}
                sourceFilePath={quickMaterialTarget.value?.filePath ?? null}
                initialSec={quickMaterialTarget.value?.initialSec ?? 0}
                onClose={() => {
                    quickMaterialTarget.value = null;
                }}
                onRunExtractAndProcess={async (payload) => {
                    const target = quickMaterialTarget.value;
                    if (target === null) return false;
                    const destination = { scope: 'project' as const, kind: payload.destinationKind };
                    if (payload.tool === 'frame-only') {
                        const frameResult = await frameOperation.run<{ path: string; name: string }>({
                            intent: 'captureFrame',
                            takeID: target.takeId,
                            seconds: payload.timeSec,
                            destination: { projectID: project.id, kind: destination.kind },
                        });
                        if (isSucceeded(frameResult) === false) return false;
                        void showSnackbar('success', `${frameResult.result.name} を 02_Reference/${destination.kind} に保存しました。`, {
                            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                            action: { label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', onPress: () => navigate(`${projectPath}/materials?path=${encodeURIComponent(frameResult.result.path)}`) },
                        });
                        return true;
                    }
                    if (payload.tool === 'rmbg-image') {
                        let imagePath = payload.filePath;
                        // 動画テイクは先に指定時刻の原寸フレームを切り出してから背景除去へ渡す
                        if (session.kind === 'video') {
                            const frameResult = await frameOperation.run<{ path: string; name: string }>({
                                intent: 'captureFrame',
                                takeID: target.takeId,
                                seconds: payload.timeSec,
                                destination: { projectID: project.id, kind: payload.destinationKind },
                            });
                            if (isSucceeded(frameResult) === false) return false;
                            imagePath = frameResult.result.path;
                        }
                        const rmbgResult = await materialOperation.run({
                            intent: 'executeMaterial',
                            path: imagePath,
                            options: { tool: 'image-ben3' },
                        });
                        if (isSucceeded(rmbgResult) === false) return false;
                        void showSnackbar('success', 'BEN3 で背景除去を開始しました。素材ツールで結果を確認して保存できます。', {
                            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                            action: { label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', onPress: () => navigate(`${projectPath}/materials?path=${encodeURIComponent(imagePath)}`) },
                        });
                        return true;
                    }
                    const samResult = await materialOperation.run({
                        intent: 'executeMaterial',
                        path: payload.filePath,
                        options: {
                            tool: 'sam3',
                            method: 'matting',
                            prompt: payload.prompt?.trim() || 'person',
                            output_format: 'H.264 MP4',
                            mp4_background: 'GB (Green Background)',
                        },
                    });
                    if (isSucceeded(samResult) === false) return false;
                    void showSnackbar('success', 'SAM 3.1 の動画切り抜きを開始しました。素材ツールで結果を確認して保存できます。', {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: { label: '素材ツールで開く', icon: 'solar:magic-stick-3-linear', onPress: () => navigate(`${projectPath}/materials?path=${encodeURIComponent(payload.filePath)}`) },
                    });
                    return true;
                }}
            />
            <PromptVersionDiffModal
                isOpen={isVersionDiffOpen.value}
                versions={versionDiffEntries}
                currentDraft={currentDraftDiffEntry}
                initialTargetVersion={diffTargetVersion.value}
                matchingVersionNumbers={matchingVersionNumbers}
                onClose={() => {
                    isVersionDiffOpen.value = false;
                }}
                onRestoreVersion={restoreVersion}
            />
            <AppModal
                isOpen={isAutoPolicyOpen.value}
                onOpenChange={(isOpen) => {
                    isAutoPolicyOpen.value = isOpen;
                }}
                size="2xl"
                backdrop="blur"
            >
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:cpu-bolt-linear" width="20" className="text-primary" />
                        <span>LLM 自律生成ポリシー</span>
                    </ModalHeader>
                    <ModalBody className="pb-5">
                        <p className="text-xs leading-[1.6] text-app-light">
                            AI エージェントが自律的に生成・リテイクを実行する際の上限回数や金額枠を設定します。変更すると自動で保存されます。
                        </p>
                        <AutoPolicyPanel
                            policy={autoPolicy.value}
                            onChange={(next) => void saveAutoPolicy(next)}
                        />
                    </ModalBody>
                </ModalContent>
            </AppModal>
        </>
    );

    // Vコンテは封印しているため、テイクを Vコンテのカットへ当て込む操作も画面に出さない
    // /**
    //  * 選んだ動画テイクをこのセッションが紐づく Vコンテのカットへ直接当て込む
    //  *
    //  * @param takeId 当て込むテイク ID
    //  */
    // const assignTakeToVCon = async (takeId: string) => {
    //     const result = await takeOperation.run<{ updatedCutIds: string[]; firstCutId: string }>({
    //         intent: 'assignTakeToVConCuts',
    //         takeID: takeId,
    //     });
    //     if (isSucceeded(result) === false) {
    //         return;
    //     }
    //     const count = result.result.updatedCutIds.length;
    //     const firstCutId = result.result.firstCutId;
    //     void showSnackbar('success', `${takeNames([takeId])} を Vコンテの ${count} カットへ当て込みました。`, {
    //         timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
    //         action: {
    //             label: 'Vコンテで確認',
    //             icon: 'solar:clapperboard-edit-linear',
    //             onPress: () => navigate(`${projectPath}/vcon?cut=${encodeURIComponent(firstCutId)}`),
    //         },
    //     });
    // };

    // ***** 結果の流れ *****

    const isCollapsed = resolveSessionPaneCollapsed(isSessionPaneCollapsed.value, windowWidth);
    // const hasLinkedCuts = session.linkedCutIds !== undefined && session.linkedCutIds.length > 0;
    const designIntent = toDesignIntentItem(session.designIntent);
    // 設計意図は画像と動画のどちらのセッションでも記録する (参照やレイアウトを選んだ理由は画像の生成にもある)
    const designIntentButton = (
        <Tooltip content="このセッションの設計意図 (プロンプトに書かない感情の背景・所作や参照を選んだ理由・あえて省いた要素) を開きます">
            <Button
                size="sm"
                variant={isDesignIntentOpen.value === true ? 'flat' : 'light'}
                color={isDesignIntentOpen.value === true ? 'primary' : 'default'}
                className="shrink-0"
                aria-haspopup="dialog"
                startContent={<Icon icon="solar:lightbulb-linear" width="16" />}
                onPress={() => {
                    isDesignIntentOpen.value = true;
                }}
            >
                設計意図{designIntent.version !== null ? ` v${designIntent.version}` : ''}
            </Button>
        </Tooltip>
    );
    const designIntentModal = (
        <DesignIntentModal
            isOpen={isDesignIntentOpen.value}
            intent={designIntent}
            onClose={() => {
                isDesignIntentOpen.value = false;
            }}
            onSave={async (text: string) => {
                const result = await designIntentOperation.run({ intent: 'saveSessionDesignIntent', text });
                if (isSucceeded(result) === false) {
                    return false;
                }
                void showSnackbar('success', designIntent.isFrozen === true
                    ? 'この版で生成したテイクの記録は残したまま、設計意図を新しい版として保存しました。'
                    : '設計意図を保存しました。AI エージェントも生成と検品の前にこの内容を読みます。');
                return true;
            }}
        />
    );
    const qcCriteria = toQcCriteriaItem(session.qcCriteria);
    // 事前検品要件はカットを AI が検品する動画のセッションだけで編集する
    const qcCriteriaButton = session.kind === 'video' ? (
        <Tooltip content={isQcCriteriaOpen.value === true ? '事前検品要件を閉じます' : 'このセッションの事前検品要件 (必須要素・致命的な NG・カットごとの期待内容) を開きます'}>
            <Button
                size="sm"
                variant={isQcCriteriaOpen.value === true ? 'flat' : 'light'}
                color={isQcCriteriaOpen.value === true ? 'primary' : 'default'}
                className="shrink-0"
                aria-expanded={isQcCriteriaOpen.value}
                startContent={<Icon icon="solar:clipboard-check-linear" width="16" />}
                onPress={() => {
                    isQcCriteriaOpen.value = isQcCriteriaOpen.value === false;
                }}
            >
                検品要件{qcCriteria.version !== null ? ` v${qcCriteria.version}` : ''}
            </Button>
        </Tooltip>
    ) : null;
    const toolbarLeading = isDesktop === true ? (
        <div className={styles['session-heading']}>
            <Tooltip content={isCollapsed === true ? 'セッションの一覧を開く' : 'セッションの一覧を畳む'}>
                <Button
                    size="sm"
                    variant="light"
                    isIconOnly
                    aria-label={isCollapsed === true ? 'セッションの一覧を開く' : 'セッションの一覧を畳む'}
                    aria-expanded={isCollapsed === false}
                    onPress={() => {
                        isSessionPaneCollapsed.value = isCollapsed === false;
                    }}
                >
                    <Icon icon="solar:sidebar-minimalistic-linear" width="20" />
                </Button>
            </Tooltip>
            {/* 一覧を畳んでいる間は、左上に作品切替ボタンと現在のセッション名を出して操作性を保つ */}
            {isCollapsed === true && (
                <>
                    <ProjectSwitcherButton projectId={project.id} projectName={project.name} compact />
                    <Tooltip content={`${project.name} / ${session.name}`} placement="bottom">
                        <span className={styles['session-heading__name']}>{session.name}</span>
                    </Tooltip>
                </>
            )}
            {designIntentButton}
            {qcCriteriaButton}
            {/* Vコンテは封印しているため、紐づく Vコンテ画面へ戻るボタンを出さない
            hasLinkedCuts === true && (
                <Tooltip content="このセッションが紐づく Vコンテ画面へ戻ります">
                    <Button
                        size="sm"
                        variant="flat"
                        color="primary"
                        className="shrink-0"
                        startContent={<Icon icon="solar:clapperboard-edit-linear" width="15" />}
                        onPress={() => navigate(`${projectPath}/vcon?cut=${encodeURIComponent(session.linkedCutIds?.[0] ?? '')}`)}
                    >
                        Vコンテ ({session.linkedCutIds!.length}カット)
                    </Button>
                </Tooltip>
            )
            */}
        </div>
    ) : undefined;

    const takePanel = (
        <TakePanel
            sessionId={session.id}
            kind={session.kind}
            takes={takes}
            initialTakeId={data.take?.id ?? null}
            onCurrentTakeChange={(takeId, isExplicit) => {
                currentTakeId.value = takeId;
                // テイクを替えるたびに loader を走らせないよう、URL だけをテイクの場所へ置き換える
                if (isExplicit === true) {
                    window.history.replaceState(window.history.state, '', `${sessionPath}/takes/${takeId}`);
                }
            }}
            layout={isDesktop === true ? 'desktop' : 'mobile'}
            toolbarLeading={toolbarLeading}
            approvals={approvals}
            budget={generation !== undefined ? toMonthlyBudget(generation.monthlyUsage) : null}
            revealRequest={revealRequest.value}
            onRate={async (takeIds: string[], axis: RatingAxis, value: RatingValue | null) => {
                // 音声には3段階の評価だけを適用する
                const ratings = axis === 'video' ? { video: value } : value === 4 || value === 5 ? null : { audio: value };
                if (ratings === null) return;
                overrideTakes(takeIds, take => ({ ratings: { ...take.ratings, ...ratings }, isUnviewed: false }));
                onMarkTakesViewedOptimistic(takeIds);
                const result = await runTakeOperation({ intent: 'rateTakes', takeIDs: takeIds, ratings });
                if (isSucceeded(result) === true) {
                    // 画像は評価が1つだけなので、映像と音声を言い分けない (動画の映像の評価は onOverrideVideoRating が受け持つ)
                    const axisName = session.kind === 'image' ? '' : axis === 'video' ? '映像' : '音声';
                    const valueLabel = value === null ? '' : session.kind === 'image' || axis === 'video' ? `★${value}` : ['', '部分的に使える', '使える', '本命'][value];
                    const label = value === null ? `${axisName}の評価を外しました` : `${axisName === '' ? '評価' : axisName}を「${valueLabel}」にしました`;
                    // Vコンテは封印しているため、本命にしたテイクをカットへ当て込む操作は出さない
                    void showSnackbar('success', `${takeNames(takeIds)} の${label}。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: undoActionFor(result),
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            onSetRejected={async (takeIds, isRejected) => {
                overrideTakes(takeIds, () => ({ isRejected, isUnviewed: false }));
                onMarkTakesViewedOptimistic(takeIds);
                const result = await runTakeOperation({ intent: 'setRejected', takeIDs: takeIds, isRejected });
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', isRejected === true
                        ? `${takeNames(takeIds)} を不採用にしました (Rejected フォルダへ移しました)。`
                        : `${takeNames(takeIds)} を不採用から戻しました。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: undoActionFor(result),
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            onUndo={() => void undoTakeOperation()}
            onRateCuts={async (targets, value) => {
                overrideCuts(targets, { rating: value });
                onMarkTakesViewedOptimistic([...new Set(targets.map(target => target.takeId))]);
                const result = await runTakeOperation({ intent: 'rateCuts', targets: targets.map(({ takeId, cutId }) => ({ takeId, cutId })), rating: value });
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', value === null
                        ? `${cutNames(targets)} の評価を外しました。`
                        : `${cutNames(targets)} を「${CUT_RATING_LABELS[value]}」(★${value}) にしました。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: undoActionFor(result),
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            onCutMemoChange={async (takeId, cutId, memo) => {
                overrideCuts([{ takeId, cutId }], { memo });
                onMarkTakesViewedOptimistic([takeId]);
                const result = await runTakeOperation({ intent: 'saveCutMemo', target: { takeId, cutId }, memo });
                if (result.ok === false) {
                    takeOverrides.value = new Map();
                    void showSnackbar('error', `${cutNames([{ takeId, cutId }])} のメモを保存できませんでした。入力した内容は欄に残しているので、もう一度フォーカスを外すと保存し直します。${result.error}`);
                    return false;
                }
                void showSnackbar('success', `${cutNames([{ takeId, cutId }])} のメモを保存しました。`);
                return true;
            }}
            onExportCuts={async (targets) => {
                // 書き出しは評価の操作とは別の口で、1件ずつ順に送る
                const running = cutExportQueueRef.current.then(() => cutExportOperation.run<{ exports: { path: string; method: 'lossless_copy' | 'smart_cut' | 'reencode_crf10'; isExisting: boolean }[] }>({
                    intent: 'exportCuts',
                    targets: targets.map(({ takeId, cutId }) => ({ takeId, cutId })),
                }));
                cutExportQueueRef.current = running.catch(() => undefined);
                const result = await running;
                if (isSucceeded(result) === false) {
                    return;
                }
                const { exports } = result.result;
                const created = exports.filter(entry => entry.isExisting === false);
                const existingCount = exports.length - created.length;
                // 書き出し方ごとの件数 (無劣化のコピーか、境界のフレームだけか、区間全体を再エンコードしたか) と、書き出し済みのファイルを返した件数を添える
                const methodNotes = ([
                    ['lossless_copy', '無劣化でコピー'],
                    ['smart_cut', '境界のフレームだけ再エンコード'],
                    ['reencode_crf10', '区間全体を高画質で再エンコード'],
                ] as const).flatMap(([method, label]) => {
                    const count = created.filter(entry => entry.method === method).length;
                    return count === 0 ? [] : [exports.length === 1 ? label : `${label} ${count} 件`];
                });
                if (exports.length === 1) {
                    const fileName = exports[0].path.split('/').at(-1);
                    void showSnackbar('success', existingCount === 1
                        ? `${fileName} は書き出し済みだったため、05_Export/Cuts の既存のファイルをそのまま使います。`
                        : `${fileName} を 05_Export/Cuts に書き出しました (${methodNotes[0]})。`);
                    return;
                }
                const notes = [...methodNotes, ...(existingCount > 0 ? [`書き出し済みのため既存のファイルを使用 ${existingCount} 件`] : [])];
                void showSnackbar('success', `${exports.length} カットを 05_Export/Cuts に書き出しました (${notes.join('・')})。`);
            }}
            onOverrideVideoRating={async (takeIds, value) => {
                overrideTakes(takeIds, take => ({
                    // 固定を外したときは、サーバーと同じくカットの評価から求め直す (カット解析の前なら未評価に戻る)
                    ratings: { ...take.ratings, video: value ?? (take.cuts !== null ? computeOverallVideoRating(take.cuts.map(cut => cut.rating)) : null) },
                    isVideoRatingManual: value !== null,
                    isLegacyRating: false,
                    isUnviewed: false,
                }));
                onMarkTakesViewedOptimistic(takeIds);
                // 動画の映像の評価を指定すると手動の固定になり、null を指定すると固定を外してカットの評価からの算出へ戻る
                const result = await runTakeOperation({ intent: 'rateTakes', takeIDs: takeIds, ratings: { video: value } });
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', value === null
                        ? `${takeNames(takeIds)} の映像の全体評価の固定を外しました。カットの評価から自動で求めます。`
                        : `${takeNames(takeIds)} の映像の全体評価を★${value}に固定しました。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: undoActionFor(result),
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            toolbarDrawer={session.kind === 'video' ? (
                <QcCriteriaDrawer
                    isOpen={isQcCriteriaOpen.value}
                    criteria={qcCriteria}
                    onClose={() => {
                        isQcCriteriaOpen.value = false;
                    }}
                    onSave={async (criteria: QcCriteriaInput) => {
                        // カット別の参照は、操作層がパスから身元を調べ直すので、パスだけを送る
                        const result = await qcCriteriaOperation.run({
                            intent: 'saveSessionQcCriteria',
                            criteria: { ...criteria, cutExpectations: criteria.cutExpectations.map(row => ({ ...row, references: row.references.map(reference => reference.path) })) },
                        });
                        if (isSucceeded(result) === false) {
                            return false;
                        }
                        void showSnackbar('success', qcCriteria.isFrozen === true
                            ? '凍結済みの版は残したまま、事前検品要件を新しい版として保存しました。'
                            : '事前検品要件を保存しました。AI の検品はこの要件と照らし合わせます。');
                        return true;
                    }}
                />
            ) : undefined}
            onMemoChange={async (takeId, memo, field) => {
                if (field === 'memo') {
                    overrideTakes([takeId], () => ({ isUnviewed: false }));
                    onMarkTakesViewedOptimistic([takeId]);
                }
                const result = await runTakeOperation({ intent: 'saveTakeMemo', takeID: takeId, memo, field });
                if (result.ok === false) {
                    void showSnackbar('error', `感想を保存できませんでした。${result.error}`);
                } else {
                    void showSnackbar('success', field === 'memo' ? '人間の感想を保存しました。' : 'エージェントの感想を保存しました。');
                }
            }}
            // 本生成の解像度はサーバーが決める (いまは 1080p) ので、見積もった1件だけを出す
            finalizeOptions={canFinalize === true && finalizeQuote !== null ? [{
                resolution: finalizeQuote.composition.engine.resolution,
                estimateJpy: finalizeQuote.cost.estimatedJpy,
                estimateUsd: finalizeQuote.cost.usd ?? null,
                // 課金は本生成で実際に投入するエンジン (下書きのテイクのエンジン) で決める。編集中のエンジンの設定では決めない
                isBillable: finalizeQuote.capabilities.isBillable,
            }] : []}
            onFinalize={async (takeId) => {
                if (finalizeQuote === null) {
                    return;
                }
                const source = sessionTakes.find(take => take.id === takeId);
                const result = await approveGeneration<TakeView>({
                    intent: 'generate', projectID: project.id, sessionID: session.id, draftTakeID: takeId, approvedEstimateJpy: finalizeQuote.cost.estimatedJpy,
                });
                if (isSucceeded(result) === false) {
                    return;
                }
                revealRequest.value = { takeId: result.result.id, key: (revealRequest.value?.key ?? 0) + 1 };
                void showSnackbar('success', `${source !== undefined ? formatTakeName({ number: source.number }) : '下書き'} を ${finalizeQuote.composition.engine.resolution} で本生成します。${queuedMessage(result.result, finalizeQuote.cost.estimatedJpy, finalizeQuote.cost.usd)}`);
            }}
            onRestorePrompt={restoreFromTake}
            onRecoverGeneration={(takeId) => {
                recoveryTarget.value = takes.find(take => take.takeId === takeId) ?? null;
                providerJobId.value = '';
            }}
            isTakeMatchingDraft={isTakeMatchingDraft}
            // Vコンテは封印しているため、テイクを Vコンテのカットへ当て込むメニューも出さない
            // onAssignToVCon={session.kind === 'video' && hasLinkedCuts === true ? assignTakeToVCon : undefined}
            onMarkViewed={(takeIds) => {
                const unviewedIds = takeIds.filter(id =>
                    viewedSentRef.current.has(id) === false
                    && takes.some(take => take.takeId === id && take.isUnviewed === true),
                );
                if (unviewedIds.length === 0) {
                    return;
                }
                for (const id of unviewedIds) {
                    viewedSentRef.current.add(id);
                    pendingViewedIdsRef.current.add(id);
                }
                overrideTakes(unviewedIds, () => ({ isUnviewed: false }));
                onMarkTakesViewedOptimistic(unviewedIds);
                // 画面に入ったカードが続けて既読になるので、短い間にまとめてから1回で送る
                if (viewedFlushTimerRef.current !== null) {
                    window.clearTimeout(viewedFlushTimerRef.current);
                }
                viewedFlushTimerRef.current = window.setTimeout(() => {
                    viewedFlushTimerRef.current = null;
                    const batch = [...pendingViewedIdsRef.current];
                    pendingViewedIdsRef.current = new Set();
                    void runTakeOperation({ intent: 'markTakesViewed', takeIDs: batch }).then((result) => {
                        // 送れなかったテイクは、次に見たときに送り直せるよう送信済みの印を外す
                        if (isSucceeded(result) === false) {
                            for (const id of batch) {
                                viewedSentRef.current.delete(id);
                            }
                        }
                    });
                }, VIEWED_FLUSH_DELAY_MS);
            }}
            onOpenInMaterials={(takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                navigate(`${projectPath}/materials${take?.path !== undefined ? `?path=${encodeURIComponent(take.path)}` : ''}`);
            }}
            onQuickMaterial={(takeId, seconds) => {
                const take = sessionTakes.find(item => item.id === takeId);
                if (take?.path === undefined) {
                    void showSnackbar('error', 'このテイクのファイルが見つからないため、素材加工を開けません。');
                    return;
                }
                quickMaterialTarget.value = { takeId, filePath: take.path, initialSec: seconds };
            }}
            onCaptureFrame={(takeId, seconds, isChoosing) => {
                if (isChoosing === false) {
                    return captureFrame(takeId, seconds, lastUploadDestination.value);
                }
                const take = sessionTakes.find(item => item.id === takeId);
                // 置き場所の面には、保存する名前の見込みを出す (同じ名前があればサーバーが -02 から付け直す)
                const name = `${session.name}_${formatTakeName({ number: take?.number ?? 0 })}_${seconds.toFixed(2)}s.png`;
                pendingFrame.value = { takeId, seconds, file: new File([], name) };
            }}
            onApprove={async (takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                // 予約したときの見積もりで承認する (金額が変わっていればサーバーが理由付きで断る)
                const result = await approveGeneration({
                    intent: 'approveReservation', projectID: project.id, sessionID: session.id, takeID: takeId, approvedEstimateJpy: take?.cost?.estimatedJpy ?? 0,
                });
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', `${formatTakeName({ number: take?.number ?? 0 })} の投入を承認しました。待ち行列で順番が来たら投入します。`);
                }
            }}
            onCancel={async (takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                const result = await approvalOperation.run({ intent: 'cancelGeneration', takeID: takeId });
                if (isSucceeded(result) === true) {
                    void showSnackbar('success', `${formatTakeName({ number: take?.number ?? 0 })} を取り消しました。生成はされず、料金もかかりません。`);
                }
            }}
        />
    );

    // ***** スマホ *****

    const promptFirstLine = promptText.split('\n').find(line => line.trim() !== '') ?? '';
    const isSheetDragging = distancePx.value !== null;
    const travelPx = sheetTravelPx.current;
    let sheetCurrentOffset: number | null = null;
    let sheetProgress = isSheetOpen.value === true ? 1 : 0;
    // ドラッグ中はシートと背景の濃さを、全開位置と畳んだ位置の間で指に追従させる
    if (distancePx.value !== null) {
        const distance = Math.min(distancePx.value, travelPx);
        sheetCurrentOffset = isSheetOpen.value === true ? distance : travelPx - distance;
        sheetProgress = 1 - sheetCurrentOffset / travelPx;
    }

    // つまみと畳んだ状態のサマリー帯のどちらからでもドラッグ追従で開閉できるようにする
    const sheetDragHandlers = {
        ...dragHandlers,
        onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
            const sheet = sheetRef.current;
            if (sheet === null) {
                return;
            }

            // CSS で決まる下端のセーフエリアも含め、畳んだ位置から全開までの距離を求める
            const safeAreaPx = parseFloat(getComputedStyle(sheet).paddingBottom);
            sheetTravelPx.current = Math.max(1, sheet.offsetHeight - SHEET_PEEK_PX - safeAreaPx);
            dragHandlers.onPointerDown(event);
        },
        onClick: onSheetHandleClick,
    };

    const mobileContent = (
        <>
            <header className={styles['mobile-header']}>
                <Button size="sm" variant="light" isIconOnly className="-ml-1 shrink-0" aria-label={`${project.name} のセッションの一覧に戻る`} onPress={() => navigate(projectPath)}>
                    <Icon icon="solar:alt-arrow-left-linear" width="22" />
                </Button>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <ProjectSwitcherButton projectId={project.id} projectName={project.name} compact />
                    <h1 className="truncate text-xs font-bold leading-snug text-app-light">{session.name}</h1>
                </div>
                {designIntentButton}
                {qcCriteriaButton}
                {/* Vコンテは封印しているため、Vコンテ画面へ移るボタンを出さない
                <Button
                    size="sm"
                    variant="flat"
                    color={hasLinkedCuts === true ? 'primary' : 'default'}
                    className="shrink-0"
                    startContent={<Icon icon="solar:clapperboard-edit-linear" width="16" />}
                    onPress={() => navigate(hasLinkedCuts === true
                        ? `${projectPath}/vcon?cut=${encodeURIComponent(session.linkedCutIds?.[0] ?? '')}`
                        : `${projectPath}/vcon`)}
                >
                    {hasLinkedCuts === true ? `Vコンテ (${session.linkedCutIds!.length})` : 'Vコンテ'}
                </Button>
                */}
            </header>
            <div className={styles['mobile-feed']}>{takePanel}</div>
            {/* バックドロップは常にマウントし、シートの開度・ドラッグ位置に合わせて滑らかにフェードする */}
            <button
                type="button"
                className={[
                    styles['form-sheet__backdrop'],
                    isSheetOpen.value === true ? styles['form-sheet__backdrop--visible'] : '',
                    isSheetDragging === true ? styles['form-sheet__backdrop--dragging'] : '',
                ].join(' ')}
                style={isSheetDragging === true ? { opacity: sheetProgress, pointerEvents: sheetProgress > 0.05 ? 'auto' : 'none' } : undefined}
                aria-label="フォームを畳む"
                tabIndex={isSheetOpen.value === true ? 0 : -1}
                onClick={() => {
                    isSheetOpen.value = false;
                }}
            />
            <section
                ref={sheetRef}
                className={[
                    styles['form-sheet'],
                    isSheetOpen.value === true ? styles['form-sheet--open'] : '',
                    isSheetDragging === true ? styles['form-sheet--dragging'] : '',
                ].join(' ')}
                style={sheetCurrentOffset !== null ? { transform: `translateY(${sheetCurrentOffset}px)` } : undefined}
                aria-label="プロンプトと参照のフォーム"
                // 畳んだシートは下端の帯なので、スナックバーをその上に出す (引き出したときは中の生成バーの上)
                data-snackbar-anchor={isSheetOpen.value === false ? '' : undefined}
            >
                <button
                    type="button"
                    className={[handleStyles['sheet-drag-handle'], handleStyles['sheet-drag-handle--enabled'], styles['form-sheet__handle']].join(' ')}
                    aria-label={isSheetOpen.value === true ? 'フォームを畳む' : 'フォームを引き出す'}
                    aria-expanded={isSheetOpen.value}
                    {...sheetDragHandlers}
                />
                {/* 畳んだ状態: プロンプトの1行目と、モデル・見積もり・生成ボタンの1段 */}
                <div
                    className={[
                        styles['form-sheet__collapsed-bar'],
                        isSheetOpen.value === true || sheetProgress > 0.35 ? styles['form-sheet__collapsed-bar--hidden'] : '',
                    ].join(' ')}
                >
                    <button
                        type="button"
                        className={styles['form-sheet__summary']}
                        {...sheetDragHandlers}
                    >
                        <Icon icon="solar:pen-new-square-linear" width="18" className="shrink-0 text-app-light" />
                        <span className={promptFirstLine === '' ? 'truncate text-app-placeholder' : 'truncate'}>
                            {promptFirstLine === '' ? 'プロンプトを書く' : promptFirstLine}
                        </span>
                        {references.length > 0 && <span className={styles['form-sheet__count']}>参照 {references.length}</span>}
                    </button>
                    <GenerateBar {...generateBarProps} variant="compact" />
                </div>
                {/* フォームの部品は畳んでも作り直さない (ドラッグ中も滑らかに表示し、保存待ちの入力やエディタの状態を保つ) */}
                <div
                    className={[
                        styles['form-sheet__form'],
                        isSheetOpen.value === true || sheetProgress > 0.12 ? styles['form-sheet__form--visible'] : '',
                    ].join(' ')}
                    aria-hidden={isSheetOpen.value === false && isSheetDragging === false}
                >
                    {formContent}
                </div>
            </section>
        </>
    );

    return (
        <>
            <AppShell
                sessionPane={sessionPane}
                isSessionPaneCollapsed={isSessionPaneCollapsed.value}
                formPane={isDesktop === true ? <div className="flex h-full min-h-0 flex-col">{formContent}</div> : null}
                mainPane={isDesktop === true ? takePanel : null}
                mobileContent={isDesktop === true ? null : mobileContent}
                {...shellLayout}
            />
            {modals}
            {designIntentModal}
            {recoveryTarget.value !== null && (
                <AppModal isOpen onOpenChange={isOpen => { if (isOpen === false) recoveryTarget.value = null; }} size="md">
                    <ModalContent>
                        <ModalHeader>{formatTakeName(recoveryTarget.value)} の取得を再開</ModalHeader>
                        <ModalBody>
                            <p className="text-sm leading-[1.6]">
                                {recoveryTarget.value.recovery === 'attach'
                                    ? (recoveryTarget.value.engineLabel.startsWith('Runway')
                                        ? 'Runway の履歴から、このテイクの生成 ID またはアセット ID を入力してください。'
                                        : '提供元の履歴から、このテイクのジョブ ID を入力してください。')
                                    : '受付済みのジョブから結果の取得を再開します。'}
                                新たな生成料金はかかりません。
                            </p>
                            {recoveryTarget.value.recovery === 'attach' && (
                                <Input label="提供元のジョブ ID" variant="bordered" autoFocus value={providerJobId.value} onValueChange={value => { providerJobId.value = value; }} />
                            )}
                        </ModalBody>
                        <ModalFooter>
                            <Button variant="light" onPress={() => { recoveryTarget.value = null; }} startContent={<Icon icon="solar:close-circle-linear" width="18" />}>閉じる</Button>
                            <Button
                                color="primary" startContent={<Icon icon="solar:restart-linear" width="18" />}
                                isLoading={recoveryOperation.isRunning}
                                isDisabled={recoveryTarget.value.recovery === 'attach' && providerJobId.value.trim() === ''}
                                onPress={async () => {
                                    const target = recoveryTarget.peek();
                                    if (!target) return;
                                    const result = await recoveryOperation.run({
                                        intent: 'resumeGeneration', takeID: target.takeId,
                                        providerJobId: target.recovery === 'attach' ? providerJobId.peek().trim() : undefined,
                                    });
                                    if (isSucceeded(result)) {
                                        recoveryTarget.value = null;
                                        void showSnackbar('success', `${formatTakeName(target)} の取得を再開しました。結果が届くと一覧に表示します。`);
                                    }
                                }}
                            >取得を再開する</Button>
                        </ModalFooter>
                    </ModalContent>
                </AppModal>
            )}
        </>
    );
}
