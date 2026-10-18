import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData, useNavigate } from 'react-router';

import { ApprovalList } from '~/components/ApprovalList';
import { AppShell } from '~/components/AppShell';
import { GenerateBar, findCapability } from '~/components/GenerateBar';
import { PromptEditor } from '~/components/PromptEditor';
import { ReferencePanel } from '~/components/ReferencePanel';
import { ReferencePickerModal } from '~/components/ReferencePickerModal';
import {
    APPROVAL_NOT_CONNECTED_REASON,
    ENGINE_OPTIONS,
    GENERATION_NOT_CONNECTED_REASON,
    toApprovalItem,
    toBlockItem,
    toCatalogItem,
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
import { describeUploadDestination } from '~/stores/uploadDestination';
import { expandPromptDoc, getReferenceLimitProblems } from '~/utils/PromptDoc';
import { stableStringify } from '~/utils/stableStringify';
import { createUUID } from '~/utils/uuid';

import type { ReactNode } from 'react';
import type { MobileTab } from '~/components/AppShell';
import type { BlockInline, EngineSettings, PromptDoc, RatingAxis, RatingValue, ReferenceItem, TakeItem } from '~/components/GenerateViewModels';
import type { PromptEditorHandle } from '~/components/PromptEditor';
import type { DraftReference, ReferenceView, SessionView, TakeView } from '~/components/screens/viewModels';
import type { OperationResult } from '~/hooks/useOperation';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';
import type { UploadDestination } from '~/stores/uploadDestination';


/** 作品のホーム・セッション・テイクの route が受け取る loader のデータ */
type SessionScreenData = ProjectLoaderData & { session?: SessionView; take?: TakeView };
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
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const mobileTab = useSignal<MobileTab>(data.session !== undefined ? 'editor' : 'sessions');
    const operation = useOperation();
    useRevalidateOnChanges();

    const projectId = data.project.id;
    const projectPath = `/projects/${projectId}`;
    // 新しく作ったセッションが上に来るよう、作成日時の新しい順に並べる
    const sessions = [...data.sessions].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    const pendingTakes = data.sessions.flatMap(session => session.takes
        .filter(take => take.status === 'reserved' || take.status === 'queued')
        .map(take => toApprovalItem(take, { projectName: data.project.name, sessionName: session.name })));
    const approvalCount = pendingTakes.filter(item => item.status === 'reserved').length;

    /**
     * 新しいセッションを作って開く
     */
    const createSession = async () => {
        const result = await operation.run<{ id: string; name: string }>({ intent: 'createSession', name: '' }, projectPath);
        if (reportFailure(result) === true) {
            void showSnackbar('success', `セッション「${result.result.name}」を作りました。参照を並べてプロンプトを書けます。`);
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
            projects={[{ projectId, name: data.project.name }]}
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
            approvalCount={approvalCount}
            onOpenApprovals={() => {
                // スマホはこの作品の承認待ちを下端のタブで出し、PC は全作品の承認待ちの画面へ移る
                if (isDesktop === true) {
                    navigate('/approvals');
                } else {
                    mobileTab.value = 'approvals';
                }
            }}
            onOpenMaterials={() => navigate(`${projectPath}/materials`)}
            onOpenLibrary={() => navigate('/library')}
        />
    );

    const approvalPane = (
        <ApprovalList
            items={pendingTakes}
            budget={{ limitJpy: null, usedJpy: 0 }}
            disabledReason={APPROVAL_NOT_CONNECTED_REASON}
            onApprove={() => undefined}
            onCancel={() => undefined}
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
                onPaneWidthsCommit={() => undefined}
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
    onCreateSession: () => Promise<void>;
    onCreateMissingFolders: () => Promise<void>;
}

/**
 * セッションを選んでいないときの中央の案内 (新しいセッションと、足りないフォルダの作成の提案)
 */
function ProjectHome({ missingFolders, hasSessions, onCreateSession, onCreateMissingFolders }: ProjectHomeProps) {
    const isCreatingFolders = useSignal(false);
    const isCreatingSession = useSignal(false);
    return (
        <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
            <Icon icon="solar:clapperboard-play-linear" width="48" className="text-app-light" />
            <p className="text-sm leading-[1.6] text-app-light">
                {hasSessions === true ? '左の一覧からセッションを開くか、新しいセッションを作ります。' : 'まだセッションがありません。新しいセッションを作ると、参照を並べてプロンプトを書けます。'}
            </p>
            <Button
                color="primary"
                isLoading={isCreatingSession.value}
                startContent={isCreatingSession.value === false ? <Icon icon="solar:add-circle-linear" width="20" /> : undefined}
                onPress={async () => {
                    isCreatingSession.value = true;
                    try {
                        await onCreateSession();
                    } finally {
                        isCreatingSession.value = false;
                    }
                }}
            >
                新しいセッションを作る
            </Button>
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
    mobileTab: MobileTab;
    onMobileTabChange: (tab: MobileTab) => void;
}


/**
 * 開いているセッションの編集とテイク
 *
 * 下書き (参照・プロンプト・生成の設定) は手元に持って即座に描き、少し待ってからまとめて保存する。
 * 読み直した下書きが手元の保存済みの内容と違うとき (エクスプローラーや MCP での変更) だけ、手元を置き換える。
 */
function SessionWorkspace({ data, sessionPane, approvalPane, approvalCount, mobileTab, onMobileTabChange }: SessionWorkspaceProps) {
    const { session, project } = data;
    // Session と表示用のテイクの交差型のままだと配列の操作で採否の項目が落ちるので、表示用のテイクの配列として扱う
    const sessionTakes = session.takes as TakeView[];
    const navigate = useNavigate();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const draftOperation = useOperation();
    const takeOperation = useOperation();
    const blockOperation = useOperation();
    const referenceOperation = useOperation();
    const libraryOperation = useOperation('/library');
    const editorHandleRef = useRef<PromptEditorHandle | null>(null);

    const draft = useSignal<Composition>(session.draft);
    const uploadFiles = useSignal<File[]>([]);
    const isPickerOpen = useSignal(false);
    // 評価・不採用を押した直後に見た目を先に変えるための上書き (読み直したら捨てる)
    const takeOverrides = useSignal<ReadonlyMap<string, Partial<TakeItem>>>(new Map());
    const currentTakeId = useSignal<string | null>(data.take?.id ?? null);

    const saveTimerRef = useRef<number | null>(null);
    const isSavingRef = useRef(false);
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
     */
    const flush = async () => {
        saveTimerRef.current = null;
        const sending = draft.value;
        isSavingRef.current = true;
        try {
            const result = await draftOperation.run({ intent: 'saveDraft', draft: sending });
            // 打ち切られた保存は次の保存が上書きするので、失敗として出さない
            if (result.ok === true) {
                lastSavedKeyRef.current = stableStringify(sending);
            } else if (saveTimerRef.current === null) {
                void showSnackbar('error', `編集内容を保存できませんでした。${result.error}`);
            }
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
    // 説明文は loader の参照の一覧から引くので、読み直すたびに作り直す
    const references = draft.value.references.map(reference => toReferenceItem(reference, catalog));
    const { model } = findCapability(ENGINE_OPTIONS, draft.value.engine as EngineSettings);
    const characters = [...new Set(catalog
        .map(reference => /^Library\/Characters\/([^/]+)\//.exec(reference.path)?.[1])
        .filter((name): name is string => name !== undefined))];

    /**
     * 参照を参照欄の末尾へ足す
     *
     * @param added 足す参照 (作品の置き場からのパスと身元と種類)
     */
    const addReferences = (added: Omit<DraftReference, 'refId'>[]) => {
        const existing = new Set(draft.value.references.map(reference => reference.path));
        const fresh = added.filter(reference => existing.has(reference.path) === false).map(reference => ({ ...reference, refId: createUUID() }));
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
        .map(take => ({ ...toTakeItem(take, sessionTakes), ...takeOverrides.value.get(take.id) }));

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
    const takeNames = (takeIds: string[]) => takes.filter(take => takeIds.includes(take.takeId)).map(take => takeName(take.number)).join('・');

    const limitProblems = getReferenceLimitProblems(references, model.referenceLimits);
    const promptLength = expandPromptDoc(draft.value.prompt as PromptDoc, references, blocks).length;
    // 生成の機能をつなぐときは、ここの理由を外し、見積もりと onGenerate を差し込む
    const blockedReasons = [
        ...limitProblems,
        ...(promptLength > model.promptMaxChars ? [`プロンプトが ${promptLength - model.promptMaxChars} 文字多すぎます`] : []),
        GENERATION_NOT_CONNECTED_REASON,
    ];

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
                    const reference = draft.value.references.find(item => item.refId === refId);
                    if (reference === undefined) {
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
                    void showSnackbar('success', `${removed?.path.split('/').pop() ?? '参照'} を参照から外しました。ファイルは残っています。`, {
                        timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                        action: { label: '元に戻す', icon: 'solar:undo-left-linear', onPress: () => updateDraft({ ...draft.value, references: previous.references }) },
                    });
                }}
                onOpenInMaterials={(refId) => {
                    const reference = draft.value.references.find(item => item.refId === refId);
                    navigate(`${projectPath}/materials${reference !== undefined ? `?path=${encodeURIComponent(reference.path)}` : ''}`);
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
                engines={ENGINE_OPTIONS}
                value={draft.value.engine as EngineSettings}
                onChange={engine => updateDraft({ ...draft.value, engine })}
                estimate={null}
                budget={{ limitJpy: null, usedJpy: 0 }}
                blockedReasons={blockedReasons}
                onGenerate={() => undefined}
            />
            <UploadModal
                files={uploadFiles.value}
                canUseProject={true}
                characters={characters}
                onUpload={upload}
                onClose={() => {
                    uploadFiles.value = [];
                }}
            />
            <ReferencePickerModal
                isOpen={isPickerOpen.value}
                references={catalog.map(toCatalogItem)}
                selectedPaths={new Set(draft.value.references.map(reference => reference.path))}
                onToggle={(reference: ReferenceItem) => {
                    const exists = draft.value.references.some(item => item.path === reference.path);
                    if (exists === true) {
                        updateDraft({ ...draft.value, references: draft.value.references.filter(item => item.path !== reference.path) });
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
            takes={takes}
            currentTakeId={currentTakeId.value}
            onCurrentTakeChange={(takeId) => {
                currentTakeId.value = takeId;
                // テイクを替えるたびに loader を走らせないよう、URL だけをテイクの場所へ置き換える
                window.history.replaceState(window.history.state, '', `${sessionPath}/takes/${takeId}`);
            }}
            layout={isDesktop === true ? 'desktop' : 'mobile'}
            onRate={async (takeIds: string[], axis: RatingAxis, value: RatingValue | null) => {
                overrideTakes(takeIds, take => ({ ratings: { ...take.ratings, [axis]: value } }));
                const result = await runTakeOperation({ intent: 'rateTakes', takeIDs: takeIds, ratings: { [axis]: value } });
                if (reportFailure(result) === true) {
                    const axisName = axis === 'video' ? '映像' : '音声';
                    const label = value === null ? `${axisName}の評価を外しました` : `${axisName}を「${['', '部分的に使える', '使える', '本命'][value]}」にしました`;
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
            onMemoChange={async (takeId, memo) => {
                const result = await runTakeOperation({ intent: 'saveTakeMemo', takeID: takeId, memo });
                if (result.ok === false) {
                    void showSnackbar('error', `メモを保存できませんでした。${result.error}`);
                }
            }}
            // 本生成はエンジンのサーバー側ができたら、解像度ごとの見積もりと投入をつなぐ
            finalizeOptions={[]}
            onFinalize={() => undefined}
            onRestorePrompt={(takeId) => {
                const take = sessionTakes.find(item => item.id === takeId);
                const version = session.versions.find(item => item.version === take?.version);
                if (version === undefined) {
                    void showSnackbar('error', 'このテイクを送ったときの版の記録が見つかりません。');
                    return;
                }
                const previous = draft.value;
                updateDraft(version.composition, 0);
                void showSnackbar('success', `プロンプトと参照と設定を v${version.version} に戻しました。`, {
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
            onPaneWidthsCommit={() => undefined}
            mobileTab={mobileTab}
            onMobileTabChange={onMobileTabChange}
        />
    );
}
