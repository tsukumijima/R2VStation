import path from 'node:path';

import { z } from 'zod';

import { expandPrompt, promptToText } from '~/.server/engines/prompt';
import { videoExtensions } from '~/.server/fs';
import { cutSignatureOf, integerInput, numberedReferences, page, pageInput, parseInput, readOnly, sessionInput, strictInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { takeSchema, type AgentCutReviewEntry, type Composition, type SessionDesignIntentVersion, type SessionQcCriteriaVersion } from '~/.server/schema';

import type { SessionView } from '~/.server/operations';

/** 事前検品ルーブリックの1版を、MCP で読む形にする。
 * @param version ルーブリックの版
 * @returns 版番号・凍結の有無・要件・カット別の期待内容 (参照は作品ルートからのパス)
 */
function qcCriteriaView(version: SessionQcCriteriaVersion) {
    return {
        version: version.version, updatedAt: version.updatedAt, isFrozen: version.isFrozen,
        mustHavePositive: version.mustHavePositive, mustAvoidNegative: version.mustAvoidNegative,
        niceToHavePositive: version.niceToHavePositive, niceToHaveNegative: version.niceToHaveNegative,
        cutExpectations: version.cutExpectations.map((expectation) => ({ cutNumber: expectation.cutNumber, summary: expectation.summary, references: expectation.references.map((reference) => reference.path) })),
    };
}

/** 設計意図の1版を、MCP で読む形にする。
 * @param version 設計意図の版
 * @returns 版番号・凍結の有無・最後に書き込んだ経路・本文
 */
function designIntentView(version: SessionDesignIntentVersion) {
    return { version: version.version, updatedAt: version.updatedAt, isFrozen: version.isFrozen, updatedVia: version.updatedVia ?? null, text: version.text };
}

/** AI レビュアーの記録を、メモと違反の根拠を含めるかに応じて MCP で読む形にする。
 * @param entry AI レビュアーの記録
 * @param includeDetails メモと違反の根拠を含めるか
 * @returns AI レビュアーの記録
 */
function agentReviewView(entry: AgentCutReviewEntry, includeDetails: boolean) {
    const { memo, violations, ...summary } = entry;
    return includeDetails ? { ...summary, memo, ...(violations !== undefined ? { violations } : {}) } : summary;
}

/** テイクを、検品と選別に必要な項目へ絞って MCP で読む形にする。
 * @param take テイク
 * @param options includeReviewDetails は AI レビュアーのメモと違反の根拠、includeGenerationDetails は課金と送信内容を含めるか
 * @returns テイク
 */
function takeView(take: SessionView['takes'][number], options: { includeReviewDetails: boolean; includeGenerationDetails: boolean }) {
    const isVideo = take.file !== undefined && videoExtensions.has(path.extname(take.file.name).toLowerCase());
    // カット解析が今のファイルに対して終わっているかを示し、終わっていないテイクは inspect_media か export_cuts の解析を待つよう促す
    const isCutsReady = isVideo && (take.cuts?.length ?? 0) > 0 && take.cutsAnalysis?.contentFingerprint === take.file?.identity.fingerprint;
    const cuts = isCutsReady ? take.cuts! : undefined;
    return {
        id: take.id, number: take.number, version: take.version, status: take.status, isRejected: take.isRejected, origin: take.origin, createdAt: take.createdAt,
        groupID: take.groupID, groupIndex: take.groupIndex, groupSize: take.groupSize, path: take.path, hasTile: !!take.tile,
        durationSec: take.engine && take.engine.duration > 0 ? take.engine.duration : take.runwaySource?.duration,
        engine: take.engine, runwaySource: take.runwaySource, draftOf: take.draftOf,
        // 人間の評価とメモ。isLegacyRating は人間と AI が同じ欄へ書き込んでいた改修前の評価で、人間の教師データにしない
        ratings: take.ratings, isVideoRatingManual: take.isVideoRatingManual, isLegacyRating: take.isLegacyRating, memo: take.memo,
        // AI の合議評価とメモ (人間の評価とは別に記録する。総評の agentMemo は includeReviewDetails が有効なときだけ返す)
        agentRatings: take.agentRatings, ...(options.includeReviewDetails ? { agentMemo: take.agentMemo } : {}), qcCriteriaVersion: take.qcCriteriaVersion,
        designIntentVersion: take.designIntentVersion,
        // review_take に渡すファイルの指紋とカット境界
        contentFingerprint: take.file?.identity.fingerprint,
        ...(isVideo && take.status === 'completed' ? { cutsStatus: isCutsReady ? 'ready' : 'pending' } : {}),
        ...(cuts ? {
            cutSignature: cutSignatureOf(cuts),
            cuts: cuts.map((cut, index) => ({
                id: cut.id, number: index + 1, startFrame: cut.startFrame, endFrame: cut.endFrame, startSec: cut.startSec, endSec: cut.endSec,
                rating: cut.rating, memo: cut.memo, agentRating: cut.agentRating, hasAgentSplit: cut.hasAgentSplit,
                agentReviews: cut.agentReviews.map((entry) => agentReviewView(entry, options.includeReviewDetails)),
            })),
        } : {}),
        approval: take.approval ? { via: take.approval.via, isAutoPolicy: take.approval.isAutoPolicy === true, approvedAt: take.approval.approvedAt } : undefined,
        job: take.job ? { progress: take.job.progress, queuePosition: take.job.queuePosition, engineStatus: take.job.engineStatus, error: take.job.error?.message, submittedAt: take.job.submittedAt, completedAt: take.job.completedAt } : undefined,
        ...(options.includeGenerationDetails ? { cost: take.cost, sentPrompt: take.sentPrompt, sentReferences: take.sentReferences } : {}),
    };
}

/** 作品とセッションの一覧・作成・取得のツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerProjectTools({ server, operations }: McpToolContext): void {
    server.registerTool('list_projects', {
        description: '作品を名前の部分一致で一覧します。作品の AGENTS.md のパスも返します。',
        inputSchema: { query: z.string().optional(), ...pageInput }, annotations: readOnly,
    }, async ({ query = '', offset, limit }) => {
        const { projects } = await operations.listProjects();
        const filtered = projects.filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
        const paged = page(filtered, offset, limit);
        const items = await Promise.all(paged.items.map(async ({ id, name, path: projectPath }) => {
            const guidance = await operations.agentsGuidancePaths(id);
            return { id, name, path: projectPath, projectAgentsMdPath: guidance.projectAgentsMdPath };
        }));
        return textResult({ ...paged, items });
    });

    server.registerTool('get_current_context', {
        description: '人が直前に開いていた作品とセッション、AGENTS.md のパス、承認待ちの件数を返します。',
        inputSchema: {}, annotations: readOnly,
    }, async () => {
        const [location, navigation] = await Promise.all([operations.lastLocation(), operations.navigation()]);
        const project = location ? navigation.projects.find((item) => item.id === location.projectID) : undefined;
        const guidance = await operations.agentsGuidancePaths(location?.projectID);
        return textResult({
            projectsRoot: guidance.projectsRoot,
            rootAgentsMdPath: guidance.rootAgentsMdPath,
            lastLocation: location ? { ...location, projectName: project?.name, projectDirectory: guidance.projectDirectory, projectAgentsMdPath: guidance.projectAgentsMdPath } : null,
            pendingApprovalCount: navigation.pendingApprovalCount,
        });
    });

    server.registerTool('list_sessions', {
        description: '作品内のセッションとテイク数を一覧します。',
        inputSchema: { projectID: sessionInput.projectID, query: z.string().optional(), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, query = '', offset, limit }) => {
        const { sessions } = await operations.openProject(projectID, { includeTileMetadata: false });
        return textResult(page(sessions.filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map((session) => ({
            id: session.id, name: session.name, kind: session.kind, createdAt: session.createdAt,
            takeCount: new Set(session.takes.filter((take) => take.status !== 'deleted').map((take) => take.groupID ?? take.id)).size,
            reservedCount: new Set(session.takes.filter((take) => take.status === 'reserved').map((take) => take.groupID ?? take.id)).size,
        })), offset, limit));
    });

    server.registerTool('create_session', {
        description: 'セッションを作り、prompt があれば下書きに保存します。課金はしません。',
        // 廃止した composition を黙って捨てて空の下書きで作らないよう、知らない引数は断る
        inputSchema: strictInput({ projectID: sessionInput.projectID, name: z.string().optional(), kind: z.enum(['video', 'image']).optional(), prompt: z.string().optional() }, 'composition は廃止しました。参照と設定は作成後に edit_session_references と save_prompt_draft で保存してください。'),
    }, async ({ projectID, name, kind, prompt }) => {
        const session = await operations.createSession(projectID, name, undefined, kind, prompt);
        return textResult({ message: 'セッションを作りました。', sessionID: session.id, name: session.name, kind: session.kind });
    });

    server.registerTool('get_session', {
        description: '下書き・設計意図・検品の期待要件・テイクの評価とカット・review_take の照合値を返します。limit: 0 でテイクを省けます。',
        inputSchema: {
            ...sessionInput, takeID: uuidString.optional(), status: z.string().optional().describe('completed など'), isRejected: z.boolean().optional(),
            order: z.enum(['oldest', 'newest']).optional(), version: integerInput.min(1).optional(),
            includeReviewDetails: z.boolean().optional().describe('AI のメモと根拠'),
            includeVersionDetails: z.boolean().optional().describe('版の一覧'),
            includePromptAst: z.boolean().optional(),
            ...pageInput, limit: integerInput.min(0).max(50).optional(),
        },
        annotations: readOnly,
    }, async ({ projectID, sessionID, takeID, status: statusInput, isRejected, order, version, includeReviewDetails, includeVersionDetails, includePromptAst, offset, limit }) => {
        // テイクの状態の列挙は JSON Schema に展開せず、ここでテイクのスキーマと同じ値か検証する
        const status = statusInput === undefined ? undefined : parseInput(takeSchema.in.shape.status, statusInput, 'status');
        const { session, blocks, expandedPrompt, promptError } = await operations.readSession(projectID, sessionID);
        /** 版の内容を展開する。記録された定型文がなければ現在の定型文で展開し、展開できなければ理由を返す。
         * @param composition 版の入力
         * @param versionBlocks 版に記録された定型文
         * @returns 展開した全文か理由
         */
        const expandVersion = (composition: Composition, versionBlocks = blocks) => {
            try { return { expandedPrompt: expandPrompt(composition, versionBlocks) }; }
            catch (error) { return { promptError: error instanceof Error ? error.message : String(error) }; }
        };
        const selected = version === undefined ? undefined : session.versions.find((item) => item.version === version);
        if (version !== undefined && !selected) throw new Error(`版 ${version} はありません。includeVersionDetails: true で版の番号を確認してください。`);
        // 取得するテイクを絞り込み、指定した順に並べる (削除済みは takeID か status: deleted を指定したときだけ返す)
        const takes = session.takes.filter((take) => (takeID ? take.id === takeID : status === 'deleted' || take.status !== 'deleted')
            && (!status || take.status === status) && (isRejected === undefined || take.isRejected === isRejected))
            .sort((left, right) => (left.number - right.number || (left.groupIndex ?? 0) - (right.groupIndex ?? 0)) * (order === 'newest' ? -1 : 1));
        const currentCriteria = session.qcCriteria?.versions.find((item) => item.version === session.qcCriteria?.currentVersion);
        const currentIntent = session.designIntent?.versions.find((item) => item.version === session.designIntent?.currentVersion);
        // テイクを指定したときは、そのテイクを生成した時点の設計意図が現行版と違えば、送ったプロンプトと照らし合わせられるよう当時の版も返す
        const takeIntentVersion = takeID !== undefined ? takes[0]?.designIntentVersion : undefined;
        const takeIntent = takeIntentVersion !== undefined && takeIntentVersion !== currentIntent?.version ? session.designIntent?.versions.find((item) => item.version === takeIntentVersion) : undefined;
        const takeOptions = { includeReviewDetails: includeReviewDetails ?? takeID !== undefined, includeGenerationDetails: takeID !== undefined };
        return textResult({
            id: session.id, name: session.name, kind: session.kind, path: session.path, createdAt: session.createdAt,
            engine: session.draft.engine, promptText: promptToText(session.draft, blocks), expandedPrompt, promptError,
            ...(includePromptAst === true ? { prompt: session.draft.prompt } : {}),
            references: numberedReferences(session),
            qcCriteria: currentCriteria ? qcCriteriaView(currentCriteria) : null,
            ...(includeVersionDetails && session.qcCriteria ? { qcCriteriaVersions: session.qcCriteria.versions.map(qcCriteriaView) } : {}),
            designIntent: currentIntent ? designIntentView(currentIntent) : null,
            ...(takeIntent ? { takeDesignIntent: designIntentView(takeIntent) } : {}),
            ...(includeVersionDetails && session.designIntent ? { designIntentVersions: session.designIntent.versions.map(designIntentView) } : {}),
            versionCount: session.versions.length, latestVersion: session.versions.at(-1)?.version ?? null,
            // 版ごとの全文の展開は版が多いと重いため、指定したときだけ行う
            ...(includeVersionDetails ? {
                versions: session.versions.map((item) => {
                    const expanded = expandVersion(item.composition, item.blocks ?? blocks);
                    return {
                        version: item.version, createdAt: item.createdAt, engineId: item.composition.engine.engineId, model: item.composition.engine.model,
                        resolution: item.composition.engine.resolution, ratio: item.composition.engine.ratio, duration: item.composition.engine.duration,
                        referenceCount: item.composition.references.length, preview: expanded.expandedPrompt?.slice(0, 80),
                    };
                }),
            } : {}),
            ...(selected ? { selectedVersion: { version: selected.version, createdAt: selected.createdAt, composition: selected.composition, blocks: selected.blocks ?? [], promptText: promptToText(selected.composition, selected.blocks ?? blocks), ...expandVersion(selected.composition, selected.blocks ?? blocks) } } : {}),
            takes: page(takes.map((take) => takeView(take, takeOptions)), offset, limit),
        });
    });
}
