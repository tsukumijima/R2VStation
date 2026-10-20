import { z } from 'zod';

import { locateReference } from '~/.server/engines/references';
import { blockContentSchema, compositionSchema, ratingChangeSchema } from '~/.server/schema';
import { uiStateChangeSchema, uploadDestinationSchema } from '~/.server/ui-state';
import { workerOptionsSchema } from '~/.server/worker';
import { backgroundServicesContext } from '~/context';

import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import type { ReferenceSearch } from '~/.server/engines/references';
import type { Composition } from '~/.server/schema';

/** loader・action の失敗を画面から読める応答へ変える。
 * @param operation リクエストの処理
 * @returns 結果か理由を含む応答
 */
export async function respond<T>(operation: () => Promise<T>): Promise<T | Response> {
    try { return await operation(); }
    catch (error) {
        console.error('Request failed', error);
        const message = error instanceof Error ? error.message : '処理に失敗しました。もう一度お試しください。';
        const code = (error as NodeJS.ErrnoException).code;
        const status = code === 'ENOENT' ? 404 : code === 'EACCES' ? 403 : 400;
        // 見積もりが変わった予約は、新しい額を画面で確認してから承認できるようにする
        const estimate = z.object({ estimatedJpy: z.number() }).safeParse(error);
        return Response.json({ ok: false, error: message, ...(estimate.success ? estimate.data : {}) }, { status });
    }
}

/** 全画面に共通のナビゲーションが使う、承認待ちの件数と前回開いた場所を返す。
 * @param args loader の引数
 * @returns 承認待ちの件数と復元先
 */
export async function rootLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const { pendingApprovalCount } = await operations.navigation();
    return { pendingApprovalCount, lastLocation: await operations.lastLocation() };
}
export type RootLoaderData = Awaited<ReturnType<typeof rootLoader>>;

/** 作品一覧を返す。
 * @param args loader の引数
 * @returns 一覧データ
 */
export async function projectsLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    return { ...await operations.listProjects(), ...await operations.navigation(), uiState: await operations.readUIState() };
}
export type ProjectsLoaderData = Awaited<ReturnType<typeof projectsLoader>>;

/** 作品・セッション一覧と参照・ブロックを返す。
 * @param args loader の引数
 * @returns 作品画面のデータ
 */
export async function projectLoader({ context, params, request }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const data = await operations.openProject(projectID);
    const references = await operations.searchReferences(new URL(request.url).searchParams.get('q') ?? '', projectID);
    const currentState = await operations.readUIState();
    const uiState = await operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) });
    const durationTakes = data.sessions.flatMap((session) => session.takes.filter((take) =>
        take.status === 'generating' || (take.status === 'submitting' && take.job?.submittedAt !== undefined)));
    return { ...data, ...await operations.navigation(durationTakes), references, blocks: await operations.listBlocks(), uiState };
}
export type ProjectLoaderData = Awaited<ReturnType<typeof projectLoader>>;

/** 選んだセッションとテイクを返す。
 * @param args loader の引数
 * @returns 生成画面のデータ
 */
export async function sessionLoader(args: LoaderFunctionArgs) {
    const data = await projectLoader(args);
    const session = data.sessions.find((entry) => entry.id === args.params.sessionId);
    if (!session) throw new Error('セッションが見つかりません。');
    const take = args.params.takeId ? session.takes.find((entry) => entry.id === args.params.takeId) : undefined;
    if (args.params.takeId && !take) throw new Error('テイクが見つかりません。');
    const { operations } = args.context.get(backgroundServicesContext);
    const uiState = await operations.saveUIState({ lastProjectID: data.project.id, lastSessionID: session.id });
    let estimate: Awaited<ReturnType<typeof operations.estimateGeneration>> | undefined;
    let estimateError: string | undefined;
    // 編集途中の不完全な参照は画面全体の読み込みを止めず、生成欄へ理由を返す
    try { estimate = await operations.estimateGeneration(data.project.id, session.id); }
    catch (error) { estimateError = error instanceof Error ? error.message : String(error); }
    return { ...data, uiState, session, take, generation: { capabilities: operations.generationCapabilities(session.kind), estimate, estimateError, monthlyUsage: await operations.monthlyUsage() } };
}
export type SessionLoaderData = Awaited<ReturnType<typeof sessionLoader>>;
export type TakeLoaderData = SessionLoaderData;

/** 素材ツールの入力候補、Worker の起動状態、一時ジョブを返す。
 * @param args loader の引数
 * @returns 素材ツール画面のデータ
 */
export async function materialsLoader(args: LoaderFunctionArgs) {
    const data = await projectLoader(args);
    const { materials } = args.context.get(backgroundServicesContext).operations;
    return { ...data, materials: await materials.inputs(data.project.id), worker: await materials.health(), jobs: await materials.list(data.project.id) };
}
export type MaterialsLoaderData = Awaited<ReturnType<typeof materialsLoader>>;

/** 共有ライブラリの参照と定型文ブロックを返す。
 * @param args loader の引数
 * @returns ライブラリのデータ
 */
export async function libraryLoader({ context, request }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    return { references: await operations.searchReferences(new URL(request.url).searchParams.get('q') ?? ''), blocks: await operations.listBlocks(), ...await operations.navigation(), uiState: await operations.readUIState() };
}
export type LibraryLoaderData = Awaited<ReturnType<typeof libraryLoader>>;

/** 全作品の承認待ちと待ち行列を正本から集める。
 * @param args loader の引数
 * @returns 承認待ちと待ち行列
 */
export async function approvalsLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const entries = [];
    for (const project of (await operations.listProjects()).projects) {
        const { sessions } = await operations.openProject(project.id);
        for (const session of sessions) {
            for (const take of session.takes) entries.push({ projectID: project.id, projectName: project.name, sessionID: session.id, sessionName: session.name, sessionKind: session.kind, take });
        }
    }
    // 承認する人が見る参照の画像は、投入のときと同じ身元の判定で今の場所から出す (記録したパスに別のファイルが置かれても取り違えない)
    const referenceSearch: ReferenceSearch = { paths: new Map() };
    const withReferencePaths = async <T extends { take: { sentReferences?: Composition['references']; engine?: { engineId: string } } }>(entry: T) => {
        const referencePaths: (string | null)[] = [];
        for (const reference of entry.take.sentReferences ?? []) {
            try {
                const located = await locateReference(operations.config.projectsRoot, reference, { ...referenceSearch, canRefreshContent: entry.take.engine?.engineId.startsWith('runway-') ?? false });
                referencePaths.push(located.reference.path);
            } catch {
                referencePaths.push(null);
            }
        }
        return { ...entry, referencePaths };
    };
    const pending = entries.filter(({ take }) => (take.status === 'reserved' || take.status === 'queued') && (!take.groupIndex || take.groupIndex === 1));
    const resolved = await Promise.all(pending.map(withReferencePaths));
    return {
        reserved: resolved.filter(({ take }) => take.status === 'reserved'),
        queued: resolved.filter(({ take }) => take.status === 'queued').sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? '')),
        capabilities: operations.generationCapabilities(),
        monthlyUsage: await operations.monthlyUsage(),
        ...await operations.navigation(), uiState: await operations.readUIState(),
    };
}
export type ApprovalsLoaderData = Awaited<ReturnType<typeof approvalsLoader>>;

/** action の入力を検証し、共有する操作関数へ渡す。
 * JSON の intent か、アップロード用 FormData の intent を受け取る。
 * @param args action の引数
 * @returns 操作結果と成功通知に使える文言
 */
export async function operationsAction({ context, params, request }: ActionFunctionArgs) {
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const projectID = params.projectId ?? '';
        const sessionID = params.sessionId ?? '';
        if (request.headers.get('content-type')?.startsWith('multipart/form-data')) {
            const form = await request.formData();
            z.literal('uploadReference').parse(form.get('intent'));
            const file = form.get('file');
            if (!(file instanceof File)) throw new Error('アップロードするファイルを選んでください。');
            const kind = z.string().parse(form.get('kind'));
            const isLibrary = form.get('scope') === 'library';
            const destination = projectID && !isLibrary ? { projectID, kind } : { character: z.string().parse(form.get('character')), kind };
            return { ok: true, message: '参照を追加しました。', result: await operations.uploadReference(destination, file.name, new Uint8Array(await file.arrayBuffer())) };
        }
        const body = z.record(z.string(), z.unknown()).parse(await request.json());
        const intent = z.string().parse(body.intent);
        let result: unknown;
        let message: string;
        switch (intent) {
            case 'captureFrame':
                result = await operations.captureFrame(projectID, sessionID, z.string().uuid().parse(body.takeID), z.number().nonnegative().parse(body.seconds), uploadDestinationSchema.parse(body.destination)); message = 'このコマを画像として保存しました。'; break;
            case 'appendReferences':
                result = await operations.appendReferences(projectID, sessionID, z.array(z.string()).min(1).parse(body.paths)); message = '参照欄に素材を追加しました。'; break;
            case 'composeGrid':
                result = await operations.materials.composeGrid(projectID, z.array(z.string()).min(2).parse(body.paths)); message = '画像を並べて1枚に保存しました。'; break;
            case 'saveUIState':
                result = await operations.saveUIState(uiStateChangeSchema.parse(body.state)); message = '表示の設定を保存しました。'; break;
            case 'readUIState':
                result = await operations.readUIState(); message = '表示の設定を読み込みました。'; break;
            case 'executeMaterial':
                result = await operations.materials.execute(z.string().uuid().parse(body.projectID ?? projectID), z.string().parse(body.path), workerOptionsSchema.parse(body.options), z.string().optional().parse(body.initialCutoutPath)); message = '素材の処理を開始しました。'; break;
            case 'cancelMaterial':
                result = await operations.materials.cancel(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID)); message = '素材の処理の取り消しを要求しました。'; break;
            case 'saveMaterial':
                result = await operations.materials.save(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID), z.string().optional().parse(body.name)); message = '処理した素材を入力の隣に保存しました。'; break;
            case 'discardMaterial':
                result = await operations.materials.discard(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID)); message = '処理した素材の一時結果を破棄しました。'; break;
            case 'estimateGeneration':
            case 'generate':
            case 'reserveGeneration': {
                const options = z.object({ composition: compositionSchema.optional(), approvedEstimateJpy: z.number().nonnegative().optional(), draftTakeID: z.string().uuid().optional() }).parse(body);
                const targetProjectID = z.string().uuid().parse(body.projectID ?? projectID);
                const targetSessionID = z.string().uuid().parse(body.sessionID ?? sessionID);
                if (intent === 'estimateGeneration') {
                    result = await operations.estimateGeneration(targetProjectID, targetSessionID, options.composition, options.draftTakeID); message = '現在の入力で見積もりました。';
                } else if (intent === 'generate') {
                    result = await operations.generate(targetProjectID, targetSessionID, options); message = '生成を待ち行列に追加しました。';
                } else {
                    result = await operations.reserveGeneration(targetProjectID, targetSessionID, options); message = '生成を承認待ちに予約しました。';
                }
                break;
            }
            case 'approveReservation':
                result = await operations.approveReservation(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID), z.number().nonnegative().parse(body.approvedEstimateJpy)); message = '予約を承認し、待ち行列に追加しました。'; break;
            case 'cancelGeneration':
                result = await operations.cancelGeneration(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID)); message = '投入前の生成を取り消しました。'; break;
            case 'reorderQueue':
                result = await operations.reorderQueue(z.array(z.string().uuid()).parse(body.takeIDs)); message = '待ち行列を並べ替えました。'; break;
            case 'createProject':
                result = await operations.createProject(z.string().parse(body.name)); message = '作品を作成しました。'; break;
            case 'openProjectFolder':
                result = await operations.openProjectFolder(z.string().parse(body.path)); message = '作品として開きました。'; break;
            case 'createMissingFolders':
                result = await operations.createMissingFolders(projectID); message = '足りないフォルダを作成しました。'; break;
            case 'createSession':
                result = await operations.createSession(projectID, z.string().parse(body.name ?? ''), body.draft === undefined ? undefined : compositionSchema.parse(body.draft), z.enum(['video', 'image']).default('video').parse(body.kind)); message = 'セッションを作成しました。'; break;
            case 'renameSession':
                result = await operations.renameSession(projectID, sessionID, z.string().parse(body.name)); message = 'セッションの名前を変更しました。'; break;
            case 'duplicateSession':
                result = await operations.duplicateSession(projectID, sessionID, z.string().parse(body.name)); message = 'セッションを複製しました。'; break;
            case 'deleteSession':
                result = await operations.deleteSession(projectID, sessionID); message = 'セッションをごみ箱に移しました。'; break;
            case 'saveDraft':
                result = await operations.saveDraft(projectID, sessionID, compositionSchema.parse(body.draft)); message = '編集内容を保存しました。'; break;
            case 'savePromptDraft':
                result = await operations.savePromptDraft(projectID, sessionID, z.union([z.string(), compositionSchema.shape.prompt]).parse(body.prompt), compositionSchema.shape.references.optional().parse(body.references)); message = 'プロンプトの下書きを保存しました。'; break;
            case 'recordVersion':
                result = await operations.recordVersion(projectID, sessionID, compositionSchema.parse(body.composition)); message = '版を記録しました。'; break;
            case 'rateTakes':
                result = await operations.rateTakes(projectID, sessionID, z.array(z.string().uuid()).parse(body.takeIDs), ratingChangeSchema.parse(body.ratings)); message = 'テイクの評価を変更しました。'; break;
            case 'saveTakeMemo':
                result = await operations.saveTakeMemo(projectID, sessionID, z.string().uuid().parse(body.takeID), z.string().parse(body.memo)); message = 'テイクのメモを保存しました。'; break;
            case 'setRejected':
                result = await operations.setRejected(projectID, sessionID, z.array(z.string().uuid()).parse(body.takeIDs), z.boolean().parse(body.isRejected)); message = body.isRejected ? 'テイクを不採用にしました。' : 'テイクを採用に戻しました。'; break;
            case 'undoTakeOperation':
                result = await operations.undoTakeOperation(projectID, sessionID, z.string().uuid().optional().parse(body.operationId)); message = 'テイクの操作を元に戻しました。'; break;
            case 'saveReferenceDescription':
                result = await operations.saveReferenceDescription(z.string().parse(body.path), z.string().parse(body.description)); message = '参照の説明を保存しました。'; break;
            case 'createBlock':
                result = await operations.createBlock(z.string().parse(body.name), blockContentSchema.parse(body.content)); message = '定型文ブロックを作成しました。'; break;
            case 'editBlock':
                result = await operations.editBlock(z.string().uuid().parse(body.blockID), z.string().parse(body.name), blockContentSchema.parse(body.content)); message = '定型文ブロックを更新しました。'; break;
            case 'deleteBlock':
                result = await operations.deleteBlock(z.string().uuid().parse(body.blockID)); message = '定型文ブロックをごみ箱に移しました。'; break;
            default: throw new Error('指定した操作が見つかりません。');
        }
        return { ok: true, message, result };
    });
}
