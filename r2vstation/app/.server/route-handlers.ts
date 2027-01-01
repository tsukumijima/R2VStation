import { z } from 'zod';

import { defaultAutoPolicy } from '~/.server/auto-policy';
import { autoPolicySchema, characterPatchSchema, compositionSchema, cutRatingSchema, ratingChangeSchema, vconSchema } from '~/.server/schema';
import { uiStateChangeSchema, uploadDestinationSchema } from '~/.server/ui-state';
import { workerOptionsSchema } from '~/.server/worker';
import { backgroundServicesContext } from '~/context';
import { isSubmissionUnknown } from '~/utils/takeStatus';

import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import type { qcCriteriaInputSchema, SessionView } from '~/.server/operations';
import type { Session } from '~/.server/schema';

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

/** 全画面に共通のナビゲーションと作品切替モーダルが使う、承認待ちの件数・前回開いた場所・作品一覧を返す。
 * @param args loader の引数
 * @returns 承認待ちの件数・復元先・作品一覧と未登録フォルダ候補
 */
export async function rootLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const [{ pendingApprovalCount }, lastLocation, { projects, candidates }] = await Promise.all([
        operations.navigation(),
        operations.lastLocation(),
        operations.listProjects(),
    ]);
    return { pendingApprovalCount, lastLocation, projects, candidates };
}
export type RootLoaderData = Awaited<ReturnType<typeof rootLoader>>;

/** 作品一覧を返す。
 * @param args loader の引数
 * @returns 一覧データ
 */
export async function projectsLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const [{ projects, candidates }, uiState] = await Promise.all([
        operations.listProjects(),
        operations.readUIState(),
    ]);
    return { projects, candidates, uiState };
}
export type ProjectsLoaderData = Awaited<ReturnType<typeof projectsLoader>>;

/** セッション一覧の1行。
 * 一覧は名前・種類・作成日時とテイクの件数・進行中と未確認の件数だけを出すので、それ以外の項目 (下書き・版の履歴・テイクの中身) は持たない。
 * 開いているセッションの全項目は sessionLoader の session から読む。
 */
export type SessionListEntry = Pick<SessionView, 'id' | 'name' | 'kind' | 'createdAt'> & {
    /** 削除済みを除いたテイクの件数 (画像のセッションは1回の生成の組を1件と数える) */
    takeCount: number;
    /** 承認待ち・待ち行列・投入中・生成中のタスク件数 (投入できたか分からずに止まったテイクは数えない) */
    activeTakeCount: number;
    /** 生成完了後に一度も人間が確認していないテイクの件数 (画像のセッションは1回の生成の組を1件と数える) */
    unviewedTakeCount: number;
};

/** セッションを一覧の1行にする。
 * @param session 全項目のセッション
 * @returns 一覧の1行
 */
function toSessionListEntry(session: Pick<Session, 'id' | 'name' | 'kind' | 'createdAt' | 'takes'>): SessionListEntry {
    return {
        id: session.id, name: session.name, kind: session.kind, createdAt: session.createdAt,
        takeCount: new Set(session.takes.filter((take) => take.status !== 'deleted').map((take) => take.groupID ?? take.id)).size,
        activeTakeCount: new Set(
            session.takes
                .filter((take) => ['reserved', 'queued', 'preparing', 'submitting', 'generating'].includes(take.status) && !isSubmissionUnknown(take))
                .map((take) => take.groupID ?? take.id),
        ).size,
        unviewedTakeCount: new Set(
            session.takes
                .filter((take) => take.status === 'completed' && take.isUnviewed === true)
                .map((take) => take.groupID ?? take.id),
        ).size,
    };
}

/** 作品ホーム画面 (セッション未選択) のデータを返す。
 * セッション一覧だけを軽量に読み込み、他セッションの参照照合・タイル読込・全参照カタログ走査は行わない。
 * @param args loader の引数
 * @returns 作品画面のデータ
 */
export async function projectLoader({ context, params }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const [{ project, sessions }, currentState, characterNames] = await Promise.all([
        operations.listProjectSessions(projectID),
        operations.readUIState(),
        operations.listCharacterNames(),
    ]);
    const uiState = await operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) });
    return {
        project,
        sessions: sessions.map((entry) => toSessionListEntry(entry.data)),
        estimatedDurationSeconds: {} as Record<string, number | null>,
        references: [] as Awaited<ReturnType<typeof operations.searchReferences>>,
        characterNames,
        uiState,
    };
}
export type ProjectLoaderData = Awaited<ReturnType<typeof projectLoader>>;

/** 選んだセッションとテイクを返す。
 * 開いている1セッションだけを参照照合・タイル読込し、他セッションは一覧の件数集計だけに留める。
 * 参照カタログ全体は初期表示に載せず、このセッションで参照している分だけを解決して返す。
 * @param args loader の引数
 * @returns 生成画面のデータ
 */
export async function sessionLoader({ context, params }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const sessionID = z.string().uuid().parse(params.sessionId);
    const [{ project, sessions, session }, characterNames, monthlyUsage] = await Promise.all([
        operations.openProjectSession(projectID, sessionID),
        operations.listCharacterNames(),
        operations.monthlyUsage(),
    ]);
    const capabilities = operations.generationCapabilities(session.kind);
    const take = params.takeId ? session.takes.find((entry) => entry.id === params.takeId) : undefined;
    if (params.takeId && !take) throw new Error('テイクが見つかりません。');
    const durationTakes = session.takes.filter((entry) =>
        entry.status === 'generating' || (entry.status === 'submitting' && entry.job?.submittedAt !== undefined));
    let estimate: Awaited<ReturnType<typeof operations.estimateGeneration>> | undefined;
    let estimateError: string | undefined;
    // 参照の検索は既定で尺を取得しないので、尺の上限の警告に使う、このセッションで選んでいる参照の尺だけを補う
    const availablePaths = new Map(session.referenceAvailability.map((entry) => [entry.refId, entry.path]));
    const selectedPaths = new Set(session.draft.references.map((reference) => availablePaths.get(reference.refId) ?? reference.path));
    // 編集途中の不完全な参照は画面全体の読み込みを止めず、生成欄へ理由を返す
    const [uiState, estimatedDurationSeconds, references] = await Promise.all([
        operations.saveUIState({ lastProjectID: project.id, lastSessionID: session.id }),
        operations.estimateDurationSeconds(durationTakes),
        operations.resolveReferencesForSession(project.path, session).then((resolved) => operations.withReferenceDurations(resolved, selectedPaths)),
        (async () => {
            // 画面に出すだけの見積もりなので、参照の索引は変更通知が来るまで使い回す
            try { estimate = await operations.estimateGeneration(project.id, session.id, undefined, undefined, session, { shouldReuseReferenceIndex: true }); }
            catch (error) { estimateError = error instanceof Error ? error.message : String(error); }
        })(),
    ]);
    // 一覧の行には軽い形を渡し、開いているセッションだけを session で全項目返す
    return {
        project,
        sessions: sessions.map((entry) => toSessionListEntry(entry.data)),
        estimatedDurationSeconds,
        references,
        characterNames,
        uiState,
        session,
        take,
        generation: {
            capabilities,
            estimate,
            estimateError,
            monthlyUsage,
            autoPolicy: operations.autoPolicyStatus(session),
        },
    };
}
export type SessionLoaderData = Awaited<ReturnType<typeof sessionLoader>>;

/** 素材ツールの入力候補、Worker の起動状態、一時ジョブを返す。
 * @param args loader の引数
 * @returns 素材ツール画面のデータ
 */
export async function materialsLoader({ context, params }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const { materials } = operations;
    // 素材画面では各セッションの参照照合・タイル情報・全作品のナビゲーションを省き、独立した読み出しをすべて並列化する
    const [{ project, sessions }, currentState, inputs, worker, jobs] = await Promise.all([
        operations.listProjectSessions(projectID),
        operations.readUIState(),
        materials.inputs(projectID),
        materials.health(),
        materials.list(projectID),
    ]);
    const uiState = await operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) });
    return {
        project,
        // 画面は直前に開いていたセッションが今もあるかだけを見るので、セッションは ID だけ返す
        sessions: sessions.map((session) => ({ id: session.data.id })),
        uiState,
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
    const query = new URL(request.url).searchParams.get('q') ?? '';
    const [references, characters, uiState] = await Promise.all([
        operations.searchReferences(query),
        operations.vcon.listCharacters(),
        operations.readUIState(),
    ]);
    return { references, characters, uiState };
}
export type LibraryLoaderData = Awaited<ReturnType<typeof libraryLoader>>;

/** 全作品の承認待ちと待ち行列を正本から集める。
 * @param args loader の引数
 * @returns 承認待ちと待ち行列
 */
export async function approvalsLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const [pending, monthlyUsage, uiState] = await Promise.all([
        operations.listPendingApprovalEntries(),
        operations.monthlyUsage(),
        operations.readUIState(),
    ]);
    return {
        reserved: pending.filter(({ take }) => take.status === 'reserved'),
        queued: pending.filter(({ take }) => take.status === 'queued').sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? '')),
        capabilities: operations.generationCapabilities(),
        monthlyUsage,
        uiState,
    };
}
export type ApprovalsLoaderData = Awaited<ReturnType<typeof approvalsLoader>>;

/** 画面が指すテイクの1カット (操作層の rateCuts と同じ takeId・cutId の組) */
const cutTargetSchema = z.object({ takeId: z.string().uuid(), cutId: z.string().min(1) });

/** action の入力を検証し、共有する操作関数へ渡す。
 * JSON の intent か、アップロード用 FormData の intent を受け取る。
 * @param args action の引数
 * @param approvalOnly 生成の承認操作だけを受け付けるか
 * @returns 操作結果と成功通知に使える文言
 */
export async function operationsAction({ context, params, request }: ActionFunctionArgs, approvalOnly = false) {
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const projectID = params.projectId ?? '';
        const sessionID = params.sessionId ?? '';
        if (!approvalOnly && request.headers.get('content-type')?.startsWith('multipart/form-data')) {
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
        if (approvalOnly) {
            z.enum(['generate', 'approveReservation']).parse(intent);
            z.string().uuid().parse(body.clientRequestId);
        }
        let result: unknown;
        let message: string;
        switch (intent) {
            case 'captureFrame':
                result = await operations.captureFrame(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID), z.number().nonnegative().parse(body.seconds), uploadDestinationSchema.parse(body.destination)); message = 'このフレームを画像として保存しました。'; break;
            case 'appendReferences':
                result = await operations.appendReferences(projectID, sessionID, z.array(z.string()).min(1).parse(body.paths)); message = '参照欄に素材を追加しました。'; break;
            case 'composeGrid':
                result = await operations.materials.composeGrid(projectID, z.array(z.string()).min(2).parse(body.paths)); message = '画像を並べて1枚に保存しました。'; break;
            case 'saveUIState':
                result = await operations.saveUIState(uiStateChangeSchema.parse(body.state)); message = '表示の設定を保存しました。'; break;
            case 'executeMaterial':
                result = await operations.materials.execute(z.string().uuid().parse(body.projectID ?? projectID), z.string().parse(body.path), workerOptionsSchema.parse(body.options), z.string().optional().parse(body.initialCutoutPath)); message = '素材の処理を開始しました。'; break;
            case 'cancelMaterial':
                result = await operations.materials.cancel(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID)); message = '素材の処理の取り消しを要求しました。'; break;
            case 'saveMaterial':
                result = await operations.materials.save(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID), z.string().optional().parse(body.name)); message = '処理した素材を入力の隣に保存しました。'; break;
            case 'discardMaterial':
                result = await operations.materials.discard(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.jobID)); message = '処理した素材の一時結果を破棄しました。'; break;
            case 'estimateFinalizations': {
                // 同じ下書きの本生成候補をまとめて返し、解像度を選ぶ前に料金を比較できるようにする
                const draftTakeID = z.string().uuid().parse(body.draftTakeID);
                const quote = await operations.estimateGeneration(projectID, sessionID, undefined, draftTakeID);
                const quotes = [quote];
                if (quote.capabilities.resolutions.includes('4K')) {
                    quotes.push(await operations.estimateGeneration(projectID, sessionID, undefined, draftTakeID, undefined, { finalResolution: '4K' }));
                }
                result = quotes.map(item => ({
                    resolution: item.composition.engine.resolution, estimateJpy: item.cost.estimatedJpy,
                    estimateUsd: item.cost.usd ?? null, isBillable: item.capabilities.isBillable,
                }));
                message = '本生成の料金を見積もりました。';
                break;
            }
            case 'estimateGeneration':
            case 'generate':
            case 'reserveGeneration': {
                const options = z.object({
                    composition: compositionSchema.optional(), approvedEstimateJpy: z.number().nonnegative().optional(),
                    draftTakeID: z.string().uuid().optional(), finalResolution: z.enum(['1080p', '4K']).optional(), clientRequestId: z.string().uuid().optional(),
                }).parse(body);
                const targetProjectID = z.string().uuid().parse(body.projectID ?? projectID);
                const targetSessionID = z.string().uuid().parse(body.sessionID ?? sessionID);
                if (intent === 'estimateGeneration') {
                    result = await operations.estimateGeneration(targetProjectID, targetSessionID, options.composition, options.draftTakeID, undefined, { finalResolution: options.finalResolution }); message = '現在の入力で見積もりました。';
                } else if (intent === 'generate') {
                    result = await operations.generate(targetProjectID, targetSessionID, options); message = '生成を待ち行列に追加しました。';
                } else {
                    result = await operations.reserveGeneration(targetProjectID, targetSessionID, options); message = '生成を承認待ちに予約しました。';
                }
                break;
            }
            case 'updateSessionAutoPolicy':
                result = await operations.updateSessionAutoPolicy(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), autoPolicySchema.nullable().parse(body.policy)); message = body.policy ? '自律生成の設定を保存しました。' : '自律生成の設定を外しました。'; break;
            case 'approveReservation':
                result = await operations.approveReservation(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID), z.number().nonnegative().parse(body.approvedEstimateJpy), z.string().uuid().optional().parse(body.clientRequestId)); message = '予約を承認し、待ち行列に追加しました。'; break;
            case 'resumeGeneration':
                result = await operations.resumeGeneration(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID), z.string().trim().min(1).optional().parse(body.providerJobId)); message = '生成結果の取得を再開しました。'; break;
            case 'cancelGeneration':
                result = await operations.cancelGeneration(z.string().uuid().parse(body.projectID ?? projectID), z.string().uuid().parse(body.sessionID ?? sessionID), z.string().uuid().parse(body.takeID)); message = '投入前の生成を取り消しました。'; break;
            case 'reorderQueue':
                result = await operations.reorderQueue(z.array(z.string().uuid()).parse(body.takeIDs)); message = '待ち行列を並べ替えました。'; break;
            case 'createProject':
                result = await operations.createProject(z.string().parse(body.name)); message = '作品を作成しました。'; break;
            case 'openProjectFolder':
                result = await operations.openProjectFolder(z.string().parse(body.path)); message = '作品として開きました。'; break;
            case 'updateProject':
                result = await operations.updateProject(z.string().uuid().parse(body.projectID ?? projectID), z.object({ name: z.string(), description: z.string().optional() }).parse(body)); message = '作品の情報を保存しました。'; break;
            case 'createMissingFolders':
                result = await operations.createMissingFolders(z.string().uuid().parse(body.projectID ?? projectID)); message = '足りないフォルダを作成しました。'; break;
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
            case 'recordVersion':
                result = await operations.recordVersion(projectID, sessionID, compositionSchema.parse(body.composition)); message = '版を記録しました。'; break;
            case 'rateTakes':
                result = await operations.rateTakes(projectID, sessionID, z.array(z.string().uuid()).parse(body.takeIDs), ratingChangeSchema.parse(body.ratings), { markViewed: true }); message = 'テイクの評価を変更しました。'; break;
            case 'saveTakeMemo': {
                const field = z.enum(['memo', 'agentMemo']).default('memo').parse(body.field);
                result = await operations.saveTakeMemo(projectID, sessionID, z.string().uuid().parse(body.takeID), z.string().parse(body.memo), field, { markViewed: field === 'memo' });
                message = 'テイクの感想を保存しました。';
                break;
            }
            case 'rateCuts': {
                const rating = cutRatingSchema.parse(body.rating);
                result = await operations.rateCuts(projectID, sessionID, z.array(cutTargetSchema).min(1).parse(body.targets), rating, { markViewed: true });
                message = rating === null ? 'カットの評価を外しました。' : 'カットの評価を変更しました。';
                break;
            }
            case 'saveCutMemo': {
                const target = cutTargetSchema.parse(body.target);
                result = await operations.saveCutMemo(projectID, sessionID, target.takeId, target.cutId, z.string().parse(body.memo), { markViewed: true }); message = 'カットのメモを保存しました。'; break;
            }
            case 'saveSessionQcCriteria':
                // 入力の検証は操作層が同じスキーマで行う (操作層のモジュールを値として import すると、画面の依存の走査がサーバー専用の依存まで辿るため)
                result = await operations.saveSessionQcCriteria(projectID, sessionID, body.criteria as z.input<typeof qcCriteriaInputSchema>); message = '事前検品要件を保存しました。'; break;
            case 'saveSessionDesignIntent':
                result = await operations.saveSessionDesignIntent(projectID, sessionID, { text: z.string().parse(body.text), via: 'ui' }); message = '設計意図を保存しました。'; break;
            case 'exportCuts': {
                const exported = await operations.exportCuts(projectID, sessionID, z.array(cutTargetSchema).min(1).parse(body.targets), { force: z.boolean().default(false).parse(body.force) });
                result = exported; message = `${exported.exports.length} カットを 05_Export/Cuts に書き出しました。`; break;
            }
            case 'setRejected':
                result = await operations.setRejected(projectID, sessionID, z.array(z.string().uuid()).parse(body.takeIDs), z.boolean().parse(body.isRejected), { markViewed: true }); message = body.isRejected ? 'テイクを不採用にしました。' : 'テイクを採用に戻しました。'; break;
            case 'markTakesViewed':
                result = await operations.markTakesViewed(projectID, sessionID, z.array(z.string().uuid()).min(1).parse(body.takeIDs)); message = 'テイクを確認済みにしました。'; break;
            case 'undoTakeOperation':
                result = await operations.undoTakeOperation(projectID, sessionID, z.string().uuid().optional().parse(body.operationId)); message = 'テイクの操作を元に戻しました。'; break;
            case 'saveReferenceDescription':
                result = await operations.saveReferenceDescription(z.string().parse(body.path), z.string().parse(body.description)); message = '参照の説明を保存しました。'; break;
            case 'saveCharacter':
                result = await operations.vcon.saveCharacter(z.string().parse(body.name), characterPatchSchema.parse(body.character)); message = 'キャラクターの設定を保存しました。'; break;
            case 'saveProjectCharacterOverride':
                result = await operations.vcon.setCharacterOverride(projectID, z.string().min(1).parse(body.name), characterPatchSchema.parse(body.character)); message = '作品専用のキャラクター設定を保存しました。'; break;
            case 'assignTakeToVConCuts': {
                const assigned = await operations.vcon.assignTakeToCuts(projectID, sessionID, z.string().uuid().parse(body.takeID));
                result = assigned; message = `このテイクを Vコンテの${assigned.updatedCutIds.length}カットに当て込みました。`; break;
            }
            case 'checkWorkerHealth': {
                const health = await operations.checkWorkerHealth(z.string().optional().parse(body.url));
                result = health;
                message = health.ok ? 'GPU Worker に接続できました。' : 'GPU Worker に接続できませんでした。';
                break;
            }
            case 'updateSettings': {
                const updated = await operations.updateSettings(body.patch);
                result = updated;
                message = updated.pendingRestartFields.length > 0
                    ? '設定を保存しました。作品フォルダの変更はサーバー再起動後に反映されます。'
                    : '設定を保存し、すぐに反映しました。';
                break;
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
    // 右のドロワーはセッションと、ファイルのある完了済みテイクだけを出すので、版の履歴やテイクの送信全文は送らない
    const sessionSummaries = sessions.map((session) => ({
        id: session.id, name: session.name, kind: session.kind, createdAt: session.createdAt, linkedCutIds: session.linkedCutIds ?? [],
        isAutoPolicyEnabled: (session.autoPolicy ?? defaultAutoPolicy()).enabled === true,
        takes: session.takes.flatMap((take) => take.status === 'completed' && take.path !== undefined ? [{
            id: take.id, number: take.number, path: take.path, isRejected: take.isRejected, videoRating: take.ratings.video, engineDuration: take.engine?.duration,
            isManual: take.origin === 'manual' && take.runwaySource === undefined,
            createdAt: take.runwaySource?.createdAt ?? take.job?.submittedAt ?? take.createdAt,
            submittedAt: take.job?.submittedAt ?? null,
            completedAt: take.job?.providerCompletedAt ?? take.job?.completedAt ?? null,
        }] : []),
    }));
    return { project, sessions: sessionSummaries, vcon, missingFiles, worlds, characters, assets, uiState };
}
export type VConLoaderData = Awaited<ReturnType<typeof vconLoader>>;

/** Vコンテ画面の action。Vコンテの保存・カットとセッションの紐づけ・動画のフレームの保存・範囲からのセッション作成・YMM4 への書き出しを処理し、それ以外 (フレームの切り出し・素材ツール・キャラクターの保存・アップロード) は共通の action へ渡す。
 * @param args action の引数
 * @returns 操作結果と成功通知に使える文言
 */
export async function vconAction(args: ActionFunctionArgs) {
    const { context, params, request } = args;
    // アップロードは共通の action が受け持つ
    if (!request.headers.get('content-type')?.startsWith('application/json')) return operationsAction(args);
    const body = z.record(z.string(), z.unknown()).parse(await request.clone().json());
    const vconIntents = ['saveVCon', 'linkCutSession', 'unlinkCutSession', 'captureVideoFrame', 'createSessionFromVConRange', 'exportVConYmmp'];
    // Vコンテ以外の intent は、本文を読み直せる複製を残したまま共通の action へ渡す
    if (!vconIntents.includes(String(body.intent))) return operationsAction(args);
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const projectID = z.string().uuid().parse(params.projectId);
        let result: unknown;
        let message: string;
        switch (body.intent) {
            case 'saveVCon':
                result = await operations.vcon.save(projectID, vconSchema.parse(body.vcon)); message = 'Vコンテを保存しました。'; break;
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
                message = '動画のフレームを静止画として保存しました。';
                break;
            }
            case 'createSessionFromVConRange':
                result = await operations.vcon.createSessionFromRange(projectID, z.object({ cutIds: z.array(z.string()).min(1), name: z.string().optional(), exportPath: z.string().optional() }).parse(body)); message = '選んだカットから生成セッションを作りました。'; break;
            default:
                result = await operations.vcon.exportYmmp(projectID, z.object({ previsVideoPath: z.string().optional() }).parse(body)); message = 'YMM4 のプロジェクトを 01_Project に書き出しました。'; break;
        }
        return { ok: true, message, result };
    });
}

/** 設定画面のデータを返す。
 * @param args loader の引数
 * @returns 現在の設定と設定ファイルのパス
 */
export async function settingsLoader({ context }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    return operations.readSettings();
}
export type SettingsLoaderData = Awaited<ReturnType<typeof settingsLoader>>;
