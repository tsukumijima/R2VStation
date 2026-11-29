import { z } from 'zod';

import { locateReference } from '~/.server/engines/references';
import { autoPolicySchema, blockContentSchema, characterPatchSchema, compositionSchema, ratingChangeSchema, vconSchema, worldSchema } from '~/.server/schema';
import { uiStateChangeSchema, uploadDestinationSchema } from '~/.server/ui-state';
import { vconCutInputSchema } from '~/.server/vcon';
import { workerOptionsSchema } from '~/.server/worker';
import { backgroundServicesContext } from '~/context';

import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import type { ReferenceSearch } from '~/.server/engines/references';
import type { SessionView } from '~/.server/operations';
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

/** セッション一覧の1行。
 * 取り消しの記録・Runway の連携情報・身元の修復記録は型からも外す。
 * versions と referenceAvailability は画面の型との互換のために空配列で残し、テイクの任意項目 (送信全文・参照の記録・費用・承認・ファイルの身元・タイルのコマ情報) は値を持たない。
 * これらの項目は一覧の行から読まず、開いているセッション (sessionLoader の session) から読む。
 */
export type SessionListEntry = Omit<SessionView, 'undo' | 'runway' | 'identityRepair'>;

/** セッション一覧の1行に要らない重い項目 (版の履歴・取り消しの記録・テイクの送信全文と参照の記録・費用・タイルのコマ情報など) を外す。
 * 一覧の行は名前・種類・作成日時とテイクの件数・状態だけを使う。開いているセッションは loader の session で全項目を返す。
 * @param session 全項目のセッション
 * @returns 一覧の行に使う項目だけを残したセッション
 */
function toSessionListEntry(session: SessionView): SessionListEntry {
    const { undo: _undo, runway: _runway, identityRepair: _identityRepair, takes, ...rest } = session;
    return {
        ...rest, versions: [], referenceAvailability: [],
        takes: takes.map(({ sentPrompt: _sentPrompt, sentReferences: _sentReferences, runwaySource: _runwaySource, cost: _cost, approval: _approval, file: _file, tile: _tile, tileMetadata: _tileMetadata, sentReferencePaths: _sentReferencePaths, ...take }) => take),
    };
}

/** 作品・セッション一覧と参照・ブロックを返す。
 * @param args loader の引数
 * @returns 作品画面のデータ
 */
export async function projectLoader(args: LoaderFunctionArgs) {
    const data = await loadProject(args);
    return { ...data, sessions: data.sessions.map(toSessionListEntry) };
}
export type ProjectLoaderData = Awaited<ReturnType<typeof projectLoader>>;

/** 作品画面とセッション画面が共有する、全項目のセッションを含む作品のデータを読む。
 * @param args loader の引数
 * @returns 作品・全セッション・参照・ブロック・ナビゲーション
 */
async function loadProject({ context, params, request }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const query = new URL(request.url).searchParams.get('q') ?? '';
    const [data, references, currentState, blocks] = await Promise.all([
        operations.openProject(projectID),
        operations.searchReferences(query, projectID),
        operations.readUIState(),
        operations.listBlocks(),
    ]);
    const durationTakes = data.sessions.flatMap((session) => session.takes.filter((take) =>
        take.status === 'generating' || (take.status === 'submitting' && take.job?.submittedAt !== undefined)));
    const [uiState, nav] = await Promise.all([
        operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) }),
        operations.navigation(durationTakes),
    ]);
    return { ...data, ...nav, references, blocks, uiState };
}

/** 選んだセッションとテイクを返す。
 * @param args loader の引数
 * @returns 生成画面のデータ
 */
export async function sessionLoader(args: LoaderFunctionArgs) {
    const data = await loadProject(args);
    const session = data.sessions.find((entry) => entry.id === args.params.sessionId);
    if (!session) throw new Error('セッションが見つかりません。');
    const take = args.params.takeId ? session.takes.find((entry) => entry.id === args.params.takeId) : undefined;
    if (args.params.takeId && !take) throw new Error('テイクが見つかりません。');
    const { operations } = args.context.get(backgroundServicesContext);
    let estimate: Awaited<ReturnType<typeof operations.estimateGeneration>> | undefined;
    let estimateError: string | undefined;
    // 編集途中の不完全な参照は画面全体の読み込みを止めず、生成欄へ理由を返す
    const [uiState, monthlyUsage] = await Promise.all([
        operations.saveUIState({ lastProjectID: data.project.id, lastSessionID: session.id }),
        operations.monthlyUsage(),
        (async () => {
            // 画面に出すだけの見積もりなので、参照の索引は変更通知が来るまで使い回す
            try { estimate = await operations.estimateGeneration(data.project.id, session.id, undefined, undefined, session, { shouldReuseReferenceIndex: true }); }
            catch (error) { estimateError = error instanceof Error ? error.message : String(error); }
        })(),
    ]);
    // 一覧の行には軽い形を渡し、開いているセッションだけを session で全項目返す
    return { ...data, sessions: data.sessions.map(toSessionListEntry), uiState, session, take, generation: { capabilities: operations.generationCapabilities(session.kind), estimate, estimateError, monthlyUsage, autoPolicy: operations.autoPolicyStatus(session) } };
}
export type SessionLoaderData = Awaited<ReturnType<typeof sessionLoader>>;
export type TakeLoaderData = SessionLoaderData;

/** 素材ツールの入力候補、Worker の起動状態、一時ジョブを返す。
 * @param args loader の引数
 * @returns 素材ツール画面のデータ
 */
export async function materialsLoader({ context, params }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const { materials } = operations;
    // 素材画面ではタイルコマ情報・ブロック一覧・参照検索・全作品のナビゲーションを省き、独立した読み出しをすべて並列化する
    const [{ project, sessions }, currentState, inputs, worker, jobs] = await Promise.all([
        operations.openProject(projectID, { includeTileMetadata: false }),
        operations.readUIState(),
        materials.inputs(projectID),
        materials.health(),
        materials.list(projectID),
    ]);
    const uiState = await operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) });
    return {
        project,
        // 画面は直前に開いていたセッションが今もあるかだけを見るので、セッションは ID と名前だけ返す
        sessions: sessions.map((session) => ({ id: session.id, name: session.name })),
        references: [] as Awaited<ReturnType<typeof operations.searchReferences>>, blocks: [] as Awaited<ReturnType<typeof operations.listBlocks>>, uiState,
        // 素材の身元は保存や実行のときにサーバーで照合し直すので、画面には送らない
        materials: inputs.map(({ identity: _identity, ...material }) => material),
        worker, jobs,
    };
}
export type MaterialsLoaderData = Awaited<ReturnType<typeof materialsLoader>>;

/** 共有ライブラリの参照と定型文ブロックを返す。
 * @param args loader の引数
 * @returns ライブラリのデータ
 */
export async function libraryLoader({ context, request }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    return {
        references: await operations.searchReferences(new URL(request.url).searchParams.get('q') ?? ''),
        blocks: await operations.listBlocks(),
        characters: await operations.vcon.listCharacters(),
        ...await operations.navigation(),
        uiState: await operations.readUIState(),
    };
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
                result = await operations.captureFrame(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID), z.number().nonnegative().parse(body.seconds), uploadDestinationSchema.parse(body.destination)); message = 'このコマを画像として保存しました。'; break;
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
            case 'submitAutonomousGeneration': {
                const options = z.object({ composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional() }).parse(body);
                result = await operations.submitAutonomousGeneration(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), { ...options, via: 'ui' }); message = '自律生成の枠内で、生成を待ち行列に追加しました。'; break;
            }
            case 'updateSessionAutoPolicy':
                result = await operations.updateSessionAutoPolicy(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), autoPolicySchema.nullable().parse(body.policy)); message = body.policy ? '自律生成の設定を保存しました。' : '自律生成の設定を外しました。'; break;
            case 'readSessionAutoPolicy':
                result = await operations.readSessionAutoPolicy(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID)); message = '自律生成の設定を読み込みました。'; break;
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
            case 'saveCharacter':
                result = await operations.vcon.saveCharacter(z.string().parse(body.name), characterPatchSchema.parse(body.character)); message = 'キャラクターの設定を保存しました。'; break;
            case 'saveProjectCharacterOverride':
                result = await operations.vcon.setCharacterOverride(projectID, z.string().min(1).parse(body.name), characterPatchSchema.parse(body.character)); message = '作品専用のキャラクター設定を保存しました。'; break;
            case 'createBlock':
                result = await operations.createBlock(z.string().parse(body.name), blockContentSchema.parse(body.content)); message = '定型文ブロックを作成しました。'; break;
            case 'editBlock':
                result = await operations.editBlock(z.string().uuid().parse(body.blockID), z.string().parse(body.name), blockContentSchema.parse(body.content)); message = '定型文ブロックを更新しました。'; break;
            case 'deleteBlock':
                result = await operations.deleteBlock(z.string().uuid().parse(body.blockID)); message = '定型文ブロックをごみ箱に移しました。'; break;
            case 'assignTakeToVConCuts': {
                const assigned = await operations.vcon.assignTakeToCuts(projectID, sessionID, z.string().uuid().parse(body.takeID));
                result = assigned; message = `このテイクを Vコンテの${assigned.updatedCutIds.length}カットに当て込みました。`; break;
            }
            default: throw new Error('指定した操作が見つかりません。');
        }
        return { ok: true, message, result };
    });
}

/** Vコンテ画面のデータ (作品・Vコンテ・ワールド・キャラクター・作品内の素材・全セッションとテイク) を返す。
 * @param args loader の引数
 * @returns Vコンテ画面のデータ
 */
export async function vconLoader({ context, params }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    // 独立した正本読み込みを並列実行して画面初期表示・再取得の待ち時間を短縮する
    const [{ project, sessions }, { vcon, missingFiles }, uiState, worlds, characters] = await Promise.all([
        operations.openProject(projectID, { includeTileMetadata: false }),
        operations.vcon.read(projectID),
        operations.saveUIState({ lastProjectID: projectID }),
        operations.vcon.listWorlds(projectID),
        operations.vcon.listCharacters(),
    ]);
    const assets = await operations.vcon.listAssets(projectID, sessions);
    // 右のドロワーはセッションとテイクの一覧だけを出すので、版の履歴やテイクの送信全文は送らない
    const sessionSummaries = sessions.map((session) => ({
        id: session.id, name: session.name, kind: session.kind, createdAt: session.createdAt, linkedCutIds: session.linkedCutIds, autoPolicy: session.autoPolicy,
        takes: session.takes.map((take) => ({
            id: take.id, number: take.number, status: take.status, path: take.path, isRejected: take.isRejected, ratings: take.ratings,
            engine: take.engine ? { duration: take.engine.duration } : undefined,
        })),
    }));
    return { project, sessions: sessionSummaries, vcon, missingFiles, worlds, characters, assets, uiState };
}
export type VConLoaderData = Awaited<ReturnType<typeof vconLoader>>;

/** Vコンテ画面の action。Vコンテ・ワールド・キャラクター・書き出しの intent を処理し、それ以外 (コマの切り出し・素材ツール・セッションの操作) は共通の action へ渡す。
 * @param args action の引数
 * @returns 操作結果と成功通知に使える文言
 */
export async function vconAction(args: ActionFunctionArgs) {
    const { context, params, request } = args;
    // アップロードは共通の action が受け持つ
    if (!request.headers.get('content-type')?.startsWith('application/json')) return operationsAction(args);
    const body = z.record(z.string(), z.unknown()).parse(await request.clone().json());
    const vconIntents = [
        'readVCon', 'saveVCon', 'upsertVConCut', 'deleteVConCut', 'reorderVConCuts',
        'linkCutSession', 'unlinkCutSession', 'captureVideoFrame', 'saveProjectCharacterOverride',
        'saveWorld', 'deleteWorld', 'saveCharacter', 'createSessionFromVConRange', 'exportVConVideo', 'exportVConYmmp',
    ];
    // Vコンテ以外の intent は、本文を読み直せる複製を残したまま共通の action へ渡す
    if (!vconIntents.includes(String(body.intent))) return operationsAction(args);
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const projectID = z.string().uuid().parse(params.projectId);
        let result: unknown;
        let message: string;
        switch (body.intent) {
            case 'readVCon':
                result = await operations.vcon.read(projectID); message = 'Vコンテを読み込みました。'; break;
            case 'saveVCon':
                result = await operations.vcon.save(projectID, vconSchema.parse(body.vcon)); message = 'Vコンテを保存しました。'; break;
            case 'upsertVConCut':
                result = await operations.vcon.upsertCut(projectID, vconCutInputSchema.parse(body.cut), z.number().int().nonnegative().optional().parse(body.index)); message = 'カットを保存しました。'; break;
            case 'deleteVConCut':
                result = await operations.vcon.deleteCut(projectID, z.string().parse(body.cutId)); message = 'カットを削除しました。'; break;
            case 'reorderVConCuts':
                result = await operations.vcon.reorderCuts(projectID, z.array(z.string()).parse(body.cutIds)); message = 'カットを並べ替えました。'; break;
            case 'linkCutSession':
                await operations.vcon.setCutSessionLink(projectID, z.string().min(1).parse(body.cutId), z.string().uuid().parse(body.sessionId), true);
                result = { linked: true }; message = 'セッションをカットへ紐づけました。'; break;
            case 'unlinkCutSession':
                await operations.vcon.setCutSessionLink(projectID, z.string().min(1).parse(body.cutId), z.string().uuid().parse(body.sessionId), false);
                result = { linked: false }; message = 'セッションの紐づけを解除しました。'; break;
            case 'captureVideoFrame': {
                const parsed = z.object({
                    filePath: z.string().min(1),
                    seconds: z.number().nonnegative(),
                    kind: z.enum(['Location', 'Look', 'Motion', 'Other']),
                }).parse(body);
                result = await operations.vcon.captureVideoFrame(projectID, parsed.filePath, parsed.seconds, parsed.kind);
                message = '動画のコマを静止画として保存しました。';
                break;
            }
            case 'saveWorld':
                result = await operations.vcon.saveWorld(projectID, worldSchema.omit({ schemaVersion: true, id: true }).extend({ id: z.string().optional() }).parse(body.world)); message = 'ワールドを保存しました。'; break;
            case 'deleteWorld':
                result = await operations.vcon.deleteWorld(projectID, z.string().parse(body.worldId)); message = 'ワールドをごみ箱に移しました。'; break;
            case 'saveCharacter':
                result = await operations.vcon.saveCharacter(z.string().parse(body.name), characterPatchSchema.parse(body.character)); message = 'キャラクターの設定を保存しました。'; break;
            case 'saveProjectCharacterOverride':
                result = await operations.vcon.setCharacterOverride(projectID, z.string().min(1).parse(body.name), characterPatchSchema.parse(body.character)); message = '作品専用のキャラクター設定を保存しました。'; break;
            case 'createSessionFromVConRange':
                result = await operations.vcon.createSessionFromRange(projectID, z.object({ cutIds: z.array(z.string()).min(1), name: z.string().optional(), exportPath: z.string().optional() }).parse(body)); message = '選んだカットから生成セッションを作りました。'; break;
            case 'exportVConVideo':
                result = await operations.vcon.exportRange(projectID, z.object({ cutIds: z.array(z.string()).min(1).optional(), name: z.string().optional(), includeAudio: z.boolean().optional() }).parse(body)); message = 'プリビズ動画を書き出しました。'; break;
            default:
                result = await operations.vcon.exportYmmp(projectID, z.object({ previsVideoPath: z.string().optional() }).parse(body)); message = 'YMM4 のプロジェクトを 01_Project に書き出しました。'; break;
        }
        return { ok: true, message, result };
    });
}
