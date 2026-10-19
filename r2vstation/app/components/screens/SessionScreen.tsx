import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData, useNavigate } from 'react-router';

import { ApprovalList } from '~/components/ApprovalList';
import { AppShell } from '~/components/AppShell';
import { GenerateBar, findCapability } from '~/components/GenerateBar';
import { formatTakeName } from '~/components/GenerateViewModels';
import { PromptEditor } from '~/components/PromptEditor';
import { ReferencePanel } from '~/components/ReferencePanel';
import { ReferencePickerModal } from '~/components/ReferencePickerModal';
import {
    findCapabilityEntry,
    toApprovalItem,
    toBlockItem,
    toCatalogItem,
    toCostEstimate,
    restoreVersionComposition,
    toEngineOptions,
    toMonthlyBudget,
    toReferenceItem,
    toSessionItem,
    toTakeItem,
} from '~/components/screens/viewModels';
import { SessionList } from '~/components/SessionList';
import { TakePanel } from '~/components/TakePanel';
import { UploadModal } from '~/components/UploadModal';
import { UNDO_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import { expandPromptDoc, formatJpy, getReferenceLimitProblems, isSameIdentity } from '~/utils/PromptDoc';
import { stableStringify } from '~/utils/stableStringify';
import { createUUID } from '~/utils/uuid';

import type { ReactNode } from 'react';
import type { MobileTab } from '~/components/AppShell';
import type { BlockInline, EngineSettings, PromptDoc, RatingAxis, RatingValue, ReferenceItem, SessionKind, TakeItem } from '~/components/GenerateViewModels';
import type { PromptEditorHandle } from '~/components/PromptEditor';
import type { DraftReference, GenerationData, GenerationEstimate, ReferenceView, SessionView, TakeView } from '~/components/screens/viewModels';
import type { OperationResult } from '~/hooks/useOperation';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


/** 作品のホーム・セッション・テイクの route が受け取る loader のデータ */
type SessionScreenData = ProjectLoaderData & { session?: SessionView; take?: TakeView; generation?: GenerationData };
type Composition = SessionView['draft'];

/** プロンプトを打っている間、下書きの保存を待つ時間 (ミリ秒) */
const PROMPT_SAVE_DEBOUNCE_MS = 800;

/** 参照や設定を変えたときに、下書きの保存を待つ時間 (ミリ秒)。続けて操作したときにまとめる */
const DRAFT_SAVE_DEBOUNCE_MS = 150;


/**
 * 失敗した操作の理由をスナックバーで出す
 *
 * @param result action の結果
 * @returns 成功していれば true
 */
function reportFailure(result: OperationResult): result is Extract<OperationResult, { ok: true }> {
    if (result.ok === false) {
        void showSnackbar('error', result.error);
        return false;
    }
    return true;
}

/**
 * テイク番号を「Take03」の形にする
 *
 * @param number テイク番号
 * @returns 表示名
 */
function takeName(number: number): string {
    return `Take${String(number).padStart(2, '0')}`;
}


/**
 * 生成画面 (作品のホーム・セッション・テイクの route で使う)
 *
 * 左にセッションの一覧、中央に参照とプロンプトと生成バー、右にテイクを並べる。
 * セッションを選んでいない作品のホームでは、中央と右にセッションを選ぶ案内を出す。
 * サーバーからの変化の通知を受けて loader を読み直し、エクスプローラーでの操作をすぐ映す。
 */
export function SessionScreen() {
    const data = useLoaderData() as SessionScreenData;
    const navigate = useNavigate();
    // スマホはテイクの URL ならテイクの面で、セッションの URL なら編集の面で開く
    const mobileTab = useSignal<MobileTab>(data.take !== undefined ? 'takes' : data.session !== undefined ? 'editor' : 'sessions');
    const operation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    // 列の幅も UI ステートに残し、次回の起動でも同じ幅で開く
    const shellLayout = {
        sessionPaneWidthPx: data.uiState.columnWidths.session,
        editorPaneWidthPx: data.uiState.columnWidths.editor,
        onPaneWidthsCommit: (widths: { sessionPaneWidthPx: number; editorPaneWidthPx: number }) => {
            saveUIState({ columnWidths: { session: widths.sessionPaneWidthPx, editor: widths.editorPaneWidthPx } });
        },
    };

    const projectId = data.project.id;
    const projectPath = `/projects/${projectId}`;
    // 新しく作ったセッションが上に来るよう、作成日時の新しい順に並べる
    const sessions = [...data.sessions].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    // 表示名と、つながっていないエンジンの予約を承認できない理由は、サーバーの能力の表から引く
    const capabilities = data.generation?.capabilities ?? [];
    // この作品の承認待ちと待ち行列 (待ち行列は投入の順に並べる)
    const pendingEntries = data.sessions
        .flatMap(session => session.takes
            // 画像の組は見積もりと承認を組の先頭のテイクに持つので、2枚目以降は並べない
            .filter(take => (take.status === 'reserved' || take.status === 'queued') && (take.groupIndex ?? 1) === 1)
            .map(take => ({ sessionId: session.id, take, item: toApprovalItem(take, { projectName: data.project.name, sessionName: session.name }, capabilities) })))
        .sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? ''));
    const pendingTakes = pendingEntries.map(entry => entry.item);
    const approvalCount = pendingTakes.filter(item => item.status === 'reserved').length;
    const approvalOperation = useOperation();

    /**
     * 承認待ちの予約を、予約したときの見積もりで投入する
     *
     * @param takeId 予約のテイク
     */
    const approveReservation = async (takeId: string) => {
        const entry = pendingEntries.find(item => item.take.id === takeId);
        if (entry === undefined) {
            return;
        }
        const result = await approvalOperation.run({
            intent: 'approveReservation', projectID: projectId, sessionID: entry.sessionId, takeID: takeId, approvedEstimateJpy: entry.item.estimateJpy,
        });
        if (reportFailure(result) === true) {
            void showSnackbar('success', `${takeName(entry.take.number)} の投入を承認しました。待ち行列で順番が来たら投入します。`);
        }
    };

    /**
     * 投入前の予約か待ち行列の1件を取り消す
     *
     * @param takeId 取り消すテイク
     */
    const cancelGeneration = async (takeId: string) => {
        const entry = pendingEntries.find(item => item.take.id === takeId);
        if (entry === undefined) {
            return;
        }
        const result = await approvalOperation.run({ intent: 'cancelGeneration', projectID: projectId, sessionID: entry.sessionId, takeID: takeId });
        if (reportFailure(result) === true) {
            void showSnackbar('success', `${takeName(entry.take.number)} を取り消しました。生成はされず、料金もかかりません。`);
        }
    };

    /**
     * 新しいセッションを作って開く
     *
     * @param kind 作るセッションの種類
     */
    const createSession = async (kind: SessionKind) => {
        const result = await operation.run<{ id: string; name: string }>({ intent: 'createSession', name: '', kind }, projectPath);
        if (reportFailure(result) === true) {
            void showSnackbar('success', `${kind === 'image' ? '画像の' : ''}セッション「${result.result.name}」を作りました。参照を並べてプロンプトを書けます。`);
            mobileTab.value = 'editor';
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
        if (reportFailure(result) === true) {
            void showSnackbar('success', `セッションの名前を「${name}」に変えました。フォルダの名前も変わっています。`);
            return true;
        }
        return false;
    };

    const sessionPane = (
        <SessionList
            projects={data.projects.map(project => ({ projectId: project.id, name: project.name }))}
            currentProjectId={projectId}
            onProjectChange={nextProjectId => navigate(`/projects/${nextProjectId}`)}
            onOpenProjects={() => navigate('/')}
            sessions={sessions.map(toSessionItem)}
            currentSessionId={data.session?.id ?? null}
            onSelectSession={(sessionId) => {
                mobileTab.value = 'editor';
                navigate(`${projectPath}/sessions/${sessionId}`);
            }}
            onCreateSession={createSession}
            onRenameSession={renameSession}
            // 一覧の件数は全作品の承認待ちで、押すと全作品の承認待ちの画面を開く (スマホの「承認」タブはこの作品の分)
            approvalCount={data.pendingApprovalCount}
            onOpenApprovals={() => navigate('/approvals')}
            onOpenMaterials={() => navigate(`${projectPath}/materials`)}
            onOpenLibrary={() => navigate('/library')}
        />
    );

    const approvalPane = (
        <ApprovalList
            items={pendingTakes}
            budget={data.generation !== undefined ? toMonthlyBudget(data.generation.monthlyUsage) : null}
            // 待ち行列は全作品で1本なので、この作品の分だけが見えるここでは並べ替えない
            reorderDisabledReason="待ち行列の並べ替えは、全作品の待ち行列が見える承認待ちの画面で行えます。"
            onApprove={approveReservation}
            onCancel={cancelGeneration}
            onReorderQueue={() => undefined}
        />
    );

    // セッションを選んでいない作品のホーム
    if (data.session === undefined) {
        const emptyPane = (
            <ProjectHome
                missingFolders={data.project.missingFolders}
                hasSessions={sessions.length > 0}
                onCreateSession={createSession}
                onCreateMissingFolders={async () => {
                    const result = await operation.run({ intent: 'createMissingFolders' }, projectPath);
                    if (reportFailure(result) === true) {
                        void showSnackbar('success', `足りないフォルダ (${data.project.missingFolders.join('・')}) を作りました。`);
                    }
                }}
            />
        );
        return (
            <AppShell
                sessionPane={sessionPane}
                editorPane={emptyPane}
                takePane={<div className="flex h-full items-center justify-center p-6 text-sm text-app-placeholder">セッションを開くと、ここにテイクが並びます。</div>}
                approvalPane={approvalPane}
                approvalCount={approvalCount}
                {...shellLayout}
                mobileTab={mobileTab.value}
                onMobileTabChange={(tab) => {
                    mobileTab.value = tab;
                }}
            />
        );
    }

    return (
        <SessionWorkspace
            key={data.session.id}
            data={data as SessionScreenData & { session: SessionView }}
            sessionPane={sessionPane}
            approvalPane={approvalPane}
            approvalCount={approvalCount}
            shellLayout={shellLayout}
            onRememberUpload={(destination) => {
                saveUIState({ lastUploadDestination: rememberUploadDestination(destination, projectId) });
            }}
            mobileTab={mobileTab.value}
            onMobileTabChange={(tab) => {
                mobileTab.value = tab;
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
 * セッションを選んでいないときの中央の案内 (新しいセッションと、足りないフォルダの作成の提案)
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
                {hasSessions === true ? '左の一覧からセッションを開くか、新しいセッションを作ります。' : 'まだセッションがありません。新しいセッションを作ると、参照を並べてプロンプトを書けます。'}
            </p>
            <div className="flex flex-wrap justify-center gap-2">
                <Button
                    color="primary"
                    isLoading={creatingKind.value === 'video'}
                    isDisabled={creatingKind.value === 'image'}
                    startContent={creatingKind.value !== 'video' ? <Icon icon="solar:add-circle-linear" width="20" /> : undefined}
                    onPress={() => void create('video')}
                >
                    新しいセッションを作る
                </Button>
                <Button
                    variant="flat"
                    isLoading={creatingKind.value === 'image'}
                    isDisabled={creatingKind.value === 'video'}
                    startContent={creatingKind.value !== 'image' ? <Icon icon="solar:gallery-add-linear" width="20" /> : undefined}
                    onPress={() => void create('image')}
                >
                    画像のセッションを作る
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
    data: SessionScreenData & { session: SessionView };
    sessionPane: ReactNode;
    approvalPane: ReactNode;
    approvalCount: number;
    /** 列の幅 (UI ステートの値と、変えたときの保存) */
    shellLayout: { sessionPaneWidthPx?: number; editorPaneWidthPx?: number; onPaneWidthsCommit: (widths: { sessionPaneWidthPx: number; editorPaneWidthPx: number }) => void };
    /** アップロードで選んだ保存先を UI ステートに覚える */
    onRememberUpload: (destination: UploadDestination) => void;
    mobileTab: MobileTab;
    onMobileTabChange: (tab: MobileTab) => void;
}


/**
 * 開いているセッションの編集とテイク
 *
 * 下書き (参照・プロンプト・生成の設定) は手元に持って即座に描き、少し待ってからまとめて保存する。
 * 読み直した下書きが手元の保存済みの内容と違うとき (エクスプローラーや MCP での変更) だけ、手元を置き換える。
 */
function SessionWorkspace({ data, sessionPane, approvalPane, approvalCount, shellLayout, onRememberUpload, mobileTab, onMobileTabChange }: SessionWorkspaceProps) {
    const { session, project } = data;
    // Session と表示用のテイクの交差型のままだと配列の操作で採否の項目が落ちるので、表示用のテイクの配列として扱う
    const sessionTakes = session.takes as TakeView[];
    const navigate = useNavigate();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    // このセッションへの操作は、送り先をこのセッションの route に固定する
    // 送り先を省くと、別のセッションへ移った直後の保存 (画面を離れるときの下書き・メモ) が移動先へ届き、移動先を上書きするため
    const editingSessionPath = `/projects/${project.id}/sessions/${session.id}`;
    const draftOperation = useOperation(editingSessionPath);
    const takeOperation = useOperation(editingSessionPath);
    const blockOperation = useOperation(editingSessionPath);
    const generationOperation = useOperation(editingSessionPath);
    const finalizeEstimateOperation = useOperation(editingSessionPath);
    const referenceOperation = useOperation(editingSessionPath);
    const libraryOperation = useOperation('/library');
    const editorHandleRef = useRef<PromptEditorHandle | null>(null);

    const draft = useSignal<Composition>(session.draft);
    const uploadFiles = useSignal<File[]>([]);
    const isPickerOpen = useSignal(false);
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

    // テイクを指定していなければ、最後に届いたテイクを大きく見る
    useEffect(() => {
        if (currentTakeId.peek() === null) {
            const completed = sessionTakes.filter(take => take.status === 'completed');
            currentTakeId.value = completed.at(-1)?.id ?? null;
        }
    }, [sessionTakes, currentTakeId]);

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
     * 直前の評価・メモ・不採用の操作を元に戻す
     */
    const undoTakeOperation = async () => {
        const result = await runTakeOperation({ intent: 'undoTakeOperation' });
        if (reportFailure(result) === true) {
            void showSnackbar('success', '直前のテイクの操作を元に戻しました。');
        }
    };

    // ***** 参照 *****

    const catalog = data.references as ReferenceView[];
    // 説明文と現在地は loader から引くので、読み直すたびに作り直す (現在地は記録したパスではなく身元で求める)
    const references = draft.value.references.map(reference => toReferenceItem(reference, catalog, session.referenceAvailability));
    const generation = data.generation;
    // 生成バーには、このセッションの種類 (動画か画像か) で使えるエンジンだけを出す
    const engines = generation !== undefined ? toEngineOptions(generation.capabilities.filter(entry => entry.kind === session.kind)) : [];
    const { model } = findCapability(engines, draft.value.engine as EngineSettings);
    const characters = [...new Set(catalog
        .map(reference => /^Library\/Characters\/([^/]+)\//.exec(reference.path)?.[1])
        .filter((name): name is string => name !== undefined))];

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
        // 参照を1件だけ使う作り方 (I2V) では、足した参照で置き換える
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
            addReferences(added);
            void showSnackbar('success', `${added.length} 件を ${describeUploadDestination(destination)} に保存して、参照に追加しました。`);
        }
    };

    // ***** プロンプト *****

    const blocks = data.blocks.map(toBlockItem);

    // ***** テイク *****

    const takes = sessionTakes
        .filter(take => take.status !== 'deleted')
        .map(take => ({ ...toTakeItem(take, sessionTakes, generation?.capabilities ?? []), ...takeOverrides.value.get(take.id) }));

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

    const limitProblems = getReferenceLimitProblems(references, model.referenceLimits);
    const promptLength = expandPromptDoc(draft.value.prompt as PromptDoc, references, blocks).length;
    const isOverPromptLimit = model.promptMaxChars !== null && promptLength > model.promptMaxChars;
    // 見積もりは保存済みの下書きで loader が作るので、手元の変更が保存されて読み直されるまでは「計算中」にする
    const isDraftSaved = stableStringify(draft.value) === stableStringify(session.draft);
    const quote = isDraftSaved === true ? generation?.estimate ?? null : null;
    // 空のプロンプトでは生成しても意味のある結果にならず、課金だけが起きるので押せなくする
    const isPromptEmpty = expandPromptDoc(draft.value.prompt as PromptDoc, references, blocks).trim() === '';
    const selectedEngine = engines.find(engine => engine.engineId === (draft.value.engine as EngineSettings).engineId);
    const localProblems = [
        ...(isPromptEmpty === true ? ['プロンプトを書くと生成できます'] : []),
        ...limitProblems,
        // 1枚の画像を動かす作り方 (I2V) は、画像がないと生成できない
        ...(model.mode?.id === 'image-to-video' && references.every(reference => reference.kind !== 'image') ? ['動かす画像を参照に1枚追加すると生成できます'] : []),
        ...(isOverPromptLimit === true ? [`プロンプトが ${promptLength - (model.promptMaxChars ?? 0)} 文字多すぎます`] : []),
    ];
    const blockedReasons = [
        // 投入の処理がないエンジンが下書きに保存されていたときも、押せない理由を先に出す
        ...(selectedEngine?.unavailableReason !== null && selectedEngine?.unavailableReason !== undefined ? [selectedEngine.unavailableReason] : []),
        ...localProblems,
        // 手元で分かる問題がないときだけ、サーバーが見積もれなかった理由 (参照のファイルが見つからないなど) を出す
        ...(localProblems.length === 0 && isDraftSaved === true && generation?.estimateError !== undefined ? [generation.estimateError] : []),
    ];

    /**
     * いまの下書きを、画面に出している見積もりの金額で投入する
     */
    const generate = async () => {
        if (quote === null) {
            return;
        }
        const result = await generationOperation.run<TakeView>({ intent: 'generate', composition: draft.value, approvedEstimateJpy: quote.cost.estimatedJpy });
        if (reportFailure(result) === false) {
            return;
        }
        const take = result.result;
        selectTake(take.id);
        void showSnackbar('success', queuedMessage(take, quote.cost.estimatedJpy));
    };

    /**
     * 待ち行列に積んだテイクについて、次に何が起きるかを伝える文を作る
     *
     * @param take 積んだテイク
     * @param estimateJpy 承認した見積もり
     * @returns スナックバーの文
     */
    const queuedMessage = (take: TakeView, estimateJpy: number): string => {
        const takeEngine = take.engine as TakeView['engine'] | undefined;
        // 課金のないエンジン (Runway Unlimited) では金額を出さない
        const isBillable = takeEngine !== undefined && findCapabilityEntry(generation?.capabilities ?? [], takeEngine)?.isBillable !== false;
        const price = isBillable === true ? ` (約 ¥${formatJpy(estimateJpy)})` : '';
        // 画像の組は、何枚を同時に作るかも添える
        const count = (take.groupSize ?? 1) > 1 ? ` (${take.groupSize}枚)` : '';
        return `${takeName(take.number)}${count} を待ち行列に積みました${price}。順番が来たら投入し、届いたらテイクの一覧に並びます。`;
    };

    /**
     * テイクを大きく見る (URL もテイクの場所へ置き換える)
     *
     * @param takeId 見るテイク
     */
    const selectTake = (takeId: string) => {
        currentTakeId.value = takeId;
        // テイクを替えるたびに loader を走らせないよう、URL だけをテイクの場所へ置き換える
        window.history.replaceState(window.history.state, '', `${sessionPath}/takes/${takeId}`);
    };

    // 完了した下書きのテイクを選んだら、本生成の見積もりを1回だけ問い合わせる
    const currentTake = sessionTakes.find(take => take.id === currentTakeId.value);
    const currentTakeEngine = currentTake?.engine as TakeView['engine'] | undefined;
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
                void showSnackbar('warning', `${takeName(currentTake.number)} は本生成できません。${result.error}`);
                return;
            }
            finalizeQuotes.value = new Map(finalizeQuotes.peek()).set(takeId, result.result);
        });
    }, [canFinalize, currentTake, finalizeQuotes, finalizeEstimateOperation]);
    const finalizeQuote = currentTake !== undefined ? finalizeQuotes.value.get(currentTake.id) ?? null : null;

    const editorPane = (
        <div className="flex h-full min-h-0 flex-col">
            <ReferencePanel
                references={references}
                limits={model.referenceLimits}
                layout={isDesktop === true ? 'grid' : 'row'}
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
                    onMobileTabChange('editor');
                }}
                onEditDescription={async (refId, description) => {
                    // 説明文は身元で引き当てた現在のファイルに付ける (旧パスに置かれた別のファイルに付けない)
                    const reference = references.find(item => item.refId === refId);
                    if (reference === undefined || reference.isMissing === true) {
                        void showSnackbar('error', 'この参照のファイルが見つからないため、説明文を保存できません。参照を選び直してください。');
                        return;
                    }
                    const result = await referenceOperation.run({ intent: 'saveReferenceDescription', path: reference.path, description }, sessionPath);
                    if (reportFailure(result) === true) {
                        void showSnackbar('success', '参照の説明文を保存しました。');
                    }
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
            />
            <PromptEditor
                value={draft.value.prompt as PromptDoc}
                onChange={prompt => updateDraft({ ...draft.value, prompt: prompt as Composition['prompt'] }, PROMPT_SAVE_DEBOUNCE_MS)}
                references={references}
                blocks={blocks}
                maxChars={model.promptMaxChars}
                editorHandleRef={editorHandleRef}
                onCreateBlock={async (block) => {
                    const result = await blockOperation.run<{ id: string }>({ intent: 'createBlock', name: block.name, content: block.content }, sessionPath);
                    if (reportFailure(result) === false) {
                        return null;
                    }
                    void showSnackbar('success', `定型文ブロック「${block.name}」を作りました。ほかのセッションでも使えます。`);
                    return result.result.id;
                }}
                onUpdateBlock={async (blockId, block: { name: string; content: { paragraphs: BlockInline[][] } }) => {
                    const result = await blockOperation.run({ intent: 'editBlock', blockID: blockId, name: block.name, content: block.content }, sessionPath);
                    reportFailure(result);
                }}
                onNotify={(level, text) => void showSnackbar(level, text)}
            />
            <GenerateBar
                engines={engines}
                value={draft.value.engine as EngineSettings}
                onChange={engine => updateDraft({ ...draft.value, engine })}
                estimate={quote !== null ? toCostEstimate(quote.cost) : null}
                budget={generation !== undefined ? toMonthlyBudget(generation.monthlyUsage) : { limitJpy: null, usedJpy: 0, committedJpy: 0 }}
                blockedReasons={blockedReasons}
                isEstimatePending={isDraftSaved === false || (generation?.estimate === undefined && generation?.estimateError === undefined)}
                onGenerate={generate}
            />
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
            <ReferencePickerModal
                isOpen={isPickerOpen.value}
                // いまの作り方で使えない種類 (I2V の動画・音声など) は選ぶ面に出さない
                references={catalog.map(toCatalogItem).filter(reference => model.referenceLimits[reference.kind] > 0)}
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
        </div>
    );

    const takePane = (
        <TakePanel
            sessionId={session.id}
            kind={session.kind}
            takes={takes}
            currentTakeId={currentTakeId.value}
            onCurrentTakeChange={selectTake}
            layout={isDesktop === true ? 'desktop' : 'mobile'}
            onRate={async (takeIds: string[], axis: RatingAxis, value: RatingValue | null) => {
                overrideTakes(takeIds, take => ({ ratings: { ...take.ratings, [axis]: value } }));
                const result = await runTakeOperation({ intent: 'rateTakes', takeIDs: takeIds, ratings: { [axis]: value } });
                if (reportFailure(result) === true) {
                    // 画像は評価が1つだけなので、映像と音声を言い分けない
                    const axisName = session.kind === 'image' ? '' : axis === 'video' ? '映像' : '音声';
                    const label = value === null ? `${axisName}の評価を外しました` : `${axisName === '' ? '評価' : axisName}を「${['', '部分的に使える', '使える', '本命'][value]}」にしました`;
                    void showSnackbar('success', `${takeNames(takeIds)} の${label}。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: undoTakeOperation },
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            onSetRejected={async (takeIds, isRejected) => {
                overrideTakes(takeIds, () => ({ isRejected }));
                const result = await runTakeOperation({ intent: 'setRejected', takeIDs: takeIds, isRejected });
                if (reportFailure(result) === true) {
                    void showSnackbar('success', isRejected === true
                        ? `${takeNames(takeIds)} を不採用にしました (Rejected フォルダへ移しました)。`
                        : `${takeNames(takeIds)} を不採用から戻しました。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: undoTakeOperation },
                    });
                } else {
                    takeOverrides.value = new Map();
                }
            }}
            onUndo={() => void undoTakeOperation()}
            onMemoChange={async (takeId, memo) => {
                const result = await runTakeOperation({ intent: 'saveTakeMemo', takeID: takeId, memo });
                if (result.ok === false) {
                    void showSnackbar('error', `メモを保存できませんでした。${result.error}`);
                }
            }}
            // 本生成の解像度はサーバーが決める (いまは 1080p) ので、見積もった1件だけを出す
            finalizeOptions={canFinalize === true && finalizeQuote !== null ? [{
                resolution: finalizeQuote.composition.engine.resolution,
                estimateJpy: finalizeQuote.cost.estimatedJpy,
                // 課金は本生成で実際に投入するエンジン (下書きのテイクのエンジン) で決める。編集中のエンジンの設定では決めない
                isBillable: finalizeQuote.capabilities.isBillable,
            }] : []}
            onFinalize={async (takeId) => {
                if (finalizeQuote === null) {
                    return;
                }
                const source = sessionTakes.find(take => take.id === takeId);
                const result = await generationOperation.run<TakeView>({ intent: 'generate', draftTakeID: takeId, approvedEstimateJpy: finalizeQuote.cost.estimatedJpy });
                if (reportFailure(result) === false) {
                    return;
                }
                selectTake(result.result.id);
                void showSnackbar('success', `${source !== undefined ? takeName(source.number) : '下書き'} を ${finalizeQuote.composition.engine.resolution} で本生成します。${queuedMessage(result.result, finalizeQuote.cost.estimatedJpy)}`);
            }}
            onRestorePrompt={(takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                const version = session.versions.find(item => item.version === take?.version);
                if (version === undefined) {
                    void showSnackbar('error', 'このテイクを送ったときの版の記録が見つかりません。');
                    return;
                }
                const previous = draft.value;
                const restored = restoreVersionComposition(version, data.blocks);
                updateDraft(restored.composition, 0);
                // 定型文ブロックが当時と同じ中身で戻ったかどうかを、そのまま伝える
                const blockNote = restored.inlinedNames.length > 0
                    ? `定型文 (${restored.inlinedNames.join('・')}) は元が変わっているので、当時の中身を普通の文として入れました。`
                    : restored.usesBlocks === true && restored.hasSnapshots === false
                        ? '定型文ブロックは当時の中身の記録がないため、いまの中身で戻っています。'
                        : '';
                void showSnackbar('success', `プロンプトと参照と設定を v${version.version} に戻しました。${blockNote}`, {
                    timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                    action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => updateDraft(previous, 0) },
                });
            }}
            onOpenInMaterials={(takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                navigate(`${projectPath}/materials${take?.path !== undefined ? `?path=${encodeURIComponent(take.path)}` : ''}`);
            }}
        />
    );

    return (
        <AppShell
            sessionPane={sessionPane}
            editorPane={editorPane}
            takePane={takePane}
            approvalPane={approvalPane}
            approvalCount={approvalCount}
            {...shellLayout}
            mobileTab={mobileTab}
            onMobileTabChange={onMobileTabChange}
        />
    );
}
