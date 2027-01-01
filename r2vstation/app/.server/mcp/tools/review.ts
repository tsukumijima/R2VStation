import path from 'node:path';

import { z } from 'zod';

import { analyzeTakeOnDemand, exportTakeCut } from '~/.server/cuts';
import { imageExtensions, resolveInside, videoExtensions } from '~/.server/fs';
import { inspectMedia, inspectionViewSchema, type InspectionItem, type InspectionSource, type InspectionView } from '~/.server/inspection';
import { cutSignatureOf, integerInput, parseInput, readOnly, sessionInput, takeIDsInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { takeReviewInputSchema, type SessionView } from '~/.server/operations';
import { uploadDestinationSchema } from '~/.server/ui-state';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** inspect_media の1件の対象の厳密な形。views を除いた部分が、予算に収まらなかった続きの remaining にそのまま返る */
const inspectTargetSchema = z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('take'), sessionID: uuidString, takeID: uuidString, views: z.array(inspectionViewSchema).min(1).max(8).optional() }),
    z.object({ kind: z.literal('file'), path: z.string().min(1), views: z.array(inspectionViewSchema).min(1).max(8).optional() }),
    z.object({ kind: z.literal('material-job'), jobID: uuidString, file: z.string().optional(), views: z.array(inspectionViewSchema).min(1).max(8).optional() }),
])).min(1).max(8);
type InspectTarget = z.infer<typeof inspectTargetSchema>[number];

/** inspect_media の見せ方の書式。MCP の入力スキーマを軽くするため、views はこの説明だけで示してツールの中で検証する */
const viewsNote = 'type: cutFrames{cutNumbers?,position?} motionStrip{cutNumbers?,fps?,dedupe?,minCellShortSide?} frameRange{startFrame,endFrame,step?} frames{frames?|seconds?} crop{crop:{x,y,width,height},frame?|seconds?,background?} image{maxLongSide?,format?} video{scope?,cutNumbers?}';

/** 検品・評価の記録・採否・取り消し・フレームの切り出し・カットの書き出しのツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerReviewTools({ server, operations, clientName, canViewVideo, pathsOf }: McpToolContext): void {
    server.registerTool('inspect_media', {
        description: 'テイク・画像・動画・素材の結果を縮小せずに画像で返します。動画テイクは reviewTargets に review_take の照合値を返します。',
        inputSchema: {
            projectID: uuidString,
            items: z.array(z.object({
                kind: z.enum(['take', 'file', 'material-job']), sessionID: z.string().optional(), takeID: z.string().optional(),
                path: z.string().optional(), jobID: z.string().optional(), file: z.string().optional(),
                views: z.array(z.record(z.string(), z.unknown())).optional().describe(viewsNote),
            })),
            includeVideoResource: z.boolean().optional().describe('動画も添える'),
        },
        annotations: readOnly,
    }, async ({ projectID, items, includeVideoResource }, extra) => {
        const targets = parseInput(inspectTargetSchema, items, 'items');
        let sessions: SessionView[] | undefined;
        const reviewTargets: Record<string, unknown>[] = [];

        /** 1件の対象を、検品する実体のファイルとカットに解決する。
         * @param target 対象
         * @returns 画像の直前のテキストに付ける名前と、検品する実体
         */
        const resolveTarget = async (target: InspectTarget): Promise<{ label: string; source: InspectionSource }> => {
            /** 拡張子から、検品できる画像か動画かを決める。
             * @param filePath ファイルの絶対パス
             * @param label 失敗の理由に添える名前
             * @returns 画像か動画か
             */
            const mediaTypeOf = (filePath: string, label: string): 'image' | 'video' => {
                const extension = path.extname(filePath).toLowerCase();
                if (imageExtensions.has(extension)) return 'image';
                if (videoExtensions.has(extension)) return 'video';
                throw new Error(`${label} は画像でも動画でもないため検品できません。`);
            };
            if (target.kind === 'file') {
                const { rootPath, projectPath } = await operations.resolveProjectPath(projectID, target.path);
                const filePath = await resolveInside(operations.config.projectsRoot, rootPath);
                const label = projectPath ?? rootPath;
                return { label, source: { type: mediaTypeOf(filePath, label), filePath } };
            }
            if (target.kind === 'material-job') {
                const result = await operations.materials.resultFile(projectID, target.jobID, target.file);
                const label = `material-job ${result.name}`;
                return { label, source: { type: mediaTypeOf(result.filePath, label), filePath: result.filePath } };
            }
            sessions ??= (await operations.openProject(projectID, { includeTileMetadata: false })).sessions;
            const session = sessions.find((entry) => entry.id === target.sessionID);
            if (!session) throw new Error('セッションが見つかりません。');
            const take = session.takes.find((entry) => entry.id === target.takeID);
            if (!take || take.status === 'deleted') throw new Error('テイクが見つかりません。get_session で一覧を読み直してください。');
            if (!take.file || !take.path) throw new Error(`テイク ${take.number} にはまだファイルがありません。生成の完了を待ってください。`);
            const label = `${session.name} Take${String(take.number).padStart(2, '0')}`;
            const filePath = await resolveInside(operations.config.projectsRoot, take.path);
            if (mediaTypeOf(filePath, label) === 'image') return { label, source: { type: 'image', filePath } };
            // カットの代表フレームとストリップを正しい境界で返し、そのまま review_take で記録できるよう、解析が古ければその場で解析する
            const { cuts, cutsAnalysis } = await analyzeTakeOnDemand(operations, { projectID, sessionID: session.id, takeID: take.id, signal: extra.signal });
            reviewTargets.push({
                label, sessionID: session.id, takeID: take.id, takeNumber: take.number,
                contentFingerprint: cutsAnalysis.contentFingerprint, cutSignature: cutSignatureOf(cuts),
                cuts: cuts.map((cut, index) => ({ number: index + 1, id: cut.id, startFrame: cut.startFrame, endFrame: cut.endFrame, startSec: cut.startSec, endSec: cut.endSec })),
                qcCriteriaVersion: session.qcCriteria?.currentVersion ?? null,
            });
            // 独立採点で他者評価や人間評価がマニフェストへ漏れないよう、inspection にはカット境界だけを渡す
            return { label, source: { type: 'video', filePath, cuts: cuts.map(({ startFrame, endFrame }) => ({ startFrame, endFrame })) } };
        };

        const inspectionItems: InspectionItem<Omit<InspectTarget, 'views'>>[] = [];
        // 動画のカット解析は重いので、対象を1件ずつ順に解決する
        for (const target of targets) {
            const { views, ...reference } = target;
            let resolved: { label: string; source: InspectionSource };
            try { resolved = await resolveTarget(target); }
            catch (error) {
                // 解決できなかった対象は、ほかの対象を止めずにマニフェストの errors へ理由を載せる
                resolved = { label: target.kind === 'take' ? `take ${target.takeID}` : target.kind === 'file' ? target.path : `material-job ${target.jobID}`, source: { type: 'error', message: error instanceof Error ? error.message : String(error) } };
            }
            let resolvedViews: InspectionView[] | undefined = views;
            // 動画そのものを添える指定は、既定の見せ方を残したまま video の見せ方を足す
            if (includeVideoResource && resolved.source.type === 'video' && !(views ?? []).some((view) => view.type === 'video')) {
                resolvedViews = [...(views ?? [inspectionViewSchema.parse({ type: 'cutFrames' })]), inspectionViewSchema.parse({ type: 'video' })];
            }
            inspectionItems.push({ reference, label: resolved.label, source: resolved.source, views: resolvedViews });
        }
        return inspectMedia(inspectionItems, {
            cacheDirectory: path.join(operations.dataDirectory, 'cache/inspection'), clientName, canViewVideo,
            manifestExtras: reviewTargets.length > 0 ? { reviewTargets } : undefined,
        });
    });

    server.registerTool('get_human_calibration_examples', {
        description: '採点の前に目線を合わせるため、人間が付けた評価とメモの事例を返します。',
        inputSchema: { projectID: uuidString, sessionID: uuidString.optional(), excludeTakeIds: z.array(uuidString).optional(), limit: integerInput.min(1).max(50).optional() },
        annotations: readOnly,
    }, async ({ projectID, sessionID, excludeTakeIds, limit }) => {
        const examples = await operations.getHumanCalibrationExamples(projectID, { sessionID, excludeTakeIds, limit });
        return textResult({ count: examples.length, examples });
    });

    server.registerTool('review_take', {
        description: 'カットの要件検査・採点 (1〜4) を記録します。model/brand 例: gpt-6.2-sol/GPT、claude-opus-5.5/Claude、gemini-4-neon/Gemini。audio は視聴時のみ。',
        inputSchema: {
            ...sessionInput, takeID: uuidString, contentFingerprint: z.string(), cutSignature: z.array(z.string()), qcCriteriaVersion: z.number().optional(),
            model: z.string().min(1), brand: z.string().min(1), effort: z.string().optional(),
            cuts: z.array(z.object({
                cutId: z.string(), rating: z.number().nullable().optional(), gate: z.enum(['pass', 'fatal']).optional(), memo: z.string().optional(), expectedCutNumber: z.number().nullable().optional(),
                violations: z.array(z.record(z.string(), z.unknown())).optional().describe('{criterion,frames?,note?}'),
            })),
            takeMemo: z.string().optional(), audio: z.number().nullable().optional(),
        },
    }, async ({ projectID, sessionID, takeID, ...input }) => {
        // MCP の入力スキーマは軽くしてあるので、評価の段階やメモの長さは操作層と同じ厳密なスキーマで検証する
        const review = parseInput(takeReviewInputSchema, input, 'review_take');
        // 動画の音声をモデルへ渡せないクライアントは音声を聞いていないので、inspect_media と同じ判定で音声の評価を断る
        if (review.audio !== undefined && !canViewVideo) throw new Error(`このクライアント (${clientName ?? '不明'}) は動画の音声をモデルへ渡せないため、音声の評価 (audio) を記録できません。audio を外してください。`);
        const session = await operations.reviewTake(projectID, sessionID, takeID, review);
        const take = session.takes.find((entry) => entry.id === takeID)!;
        return textResult({
            message: `テイク ${take.number} の ${review.model} の検品結果を記録しました。`, takeID, agentRatings: take.agentRatings,
            cuts: (take.cuts ?? []).map((cut, index) => ({ number: index + 1, id: cut.id, agentRating: cut.agentRating, hasAgentSplit: cut.hasAgentSplit, models: cut.agentReviews.map((entry) => entry.model) })),
        });
    });

    server.registerTool('set_rejected', {
        description: 'テイクを不採用にするか採用に戻します。operationId で取り消せます。',
        inputSchema: { ...sessionInput, takeIDs: takeIDsInput, isRejected: z.boolean() },
    }, async ({ projectID, sessionID, takeIDs, isRejected }) => {
        // AI の操作として取り消し履歴に記録し、AI が取り消せるのを AI 自身の操作に限る
        const session = await operations.setRejected(projectID, sessionID, takeIDs, isRejected, { actor: 'agent' });
        return textResult({ message: isRejected ? 'テイクを不採用にしました。' : 'テイクを採用に戻しました。', count: new Set(takeIDs).size, operationId: session.operationId });
    });

    server.registerTool('undo_take_operation', {
        description: 'set_rejected の操作を取り消します。人間の操作は取り消せません。',
        inputSchema: { ...sessionInput, operationId: uuidString },
    }, async ({ projectID, sessionID, operationId }) => {
        await operations.undoTakeOperation(projectID, sessionID, operationId, { allowedActor: 'agent' });
        return textResult({ message: 'テイクの操作を元に戻しました。' });
    });

    server.registerTool('extract_frame', {
        description: 'テイクか動画 (path) の指定秒のフレームを原寸 PNG で参照フォルダへ保存します。',
        inputSchema: {
            projectID: uuidString, sessionID: uuidString.optional(), takeID: uuidString.optional(), path: z.string().optional(), seconds: z.number().nonnegative(),
            kind: z.string().describe('Location|Look|Motion|Other、character 指定時は Capture|Face|Outfit|Sheet|Look'),
            character: z.string().optional(),
        },
    }, async ({ projectID, sessionID, takeID, path: videoPath, seconds, kind, character }) => {
        // 保存先の種類の組み合わせは、画面のアップロード先と同じ厳密なスキーマで検証する
        const destination = parseInput(uploadDestinationSchema, character === undefined ? { projectID, kind } : { character, kind }, 'kind');
        let rootPath: string;
        // 生成テイクは身元を照合して切り出し、作品内の動画は作品の参照フォルダへ保存する
        if (takeID !== undefined) {
            if (sessionID === undefined) throw new Error('テイクのフレームを切り出すときは sessionID も指定してください。');
            rootPath = (await operations.captureFrame(projectID, sessionID, takeID, seconds, destination)).path;
        } else {
            if (videoPath === undefined) throw new Error('切り出す動画を、テイク (sessionID・takeID) か作品内の動画のパス (path) で指定してください。');
            if (!('projectID' in destination)) throw new Error('作品内の動画のフレームは、作品の 02_Reference にだけ保存できます。character を外してください。');
            const { projectPath } = await operations.resolveProjectPath(projectID, videoPath);
            if (!projectPath) throw new Error('作品フォルダ内の動画を指定してください。');
            rootPath = (await operations.vcon.captureVideoFrame(projectID, projectPath, seconds, destination.kind)).path;
        }
        return textResult({ message: 'このフレームを画像として保存しました。', ...await pathsOf(projectID, rootPath), name: rootPath.split('/').at(-1) });
    });

    server.registerTool('export_cuts', {
        description: 'カットを 05_Export/Cuts/ へ単体の MP4 で書き出します。cutIds を省くと全カットです。',
        inputSchema: {
            projectID: uuidString,
            targets: z.array(z.object({ sessionID: uuidString, takeID: uuidString, cutIds: z.array(z.string()).optional() })).min(1).max(20),
            force: z.boolean().optional(),
        },
    }, async ({ projectID, targets, force }, extra): Promise<CallToolResult> => {
        const results: Record<string, unknown>[] = [];
        const errors: { sessionID: string; takeID: string; cutId?: string; message: string }[] = [];
        // 書き出しは ffmpeg を使って重いので、カットを1件ずつ順に書き出す
        for (const target of targets) {
            let cuts: { id: string }[];
            try { ({ cuts } = await analyzeTakeOnDemand(operations, { projectID, sessionID: target.sessionID, takeID: target.takeID, signal: extra.signal })); }
            catch (error) {
                errors.push({ sessionID: target.sessionID, takeID: target.takeID, message: error instanceof Error ? error.message : String(error) });
                continue;
            }
            for (const cutId of target.cutIds ?? cuts.map((cut) => cut.id)) {
                const cutNumber = cuts.findIndex((cut) => cut.id === cutId) + 1;
                try {
                    if (cutNumber === 0) throw new Error(`カット ${cutId} が見つかりません。get_session でカットを読み直してください。`);
                    const exported = await exportTakeCut(operations, { projectID, sessionID: target.sessionID, takeID: target.takeID, cutId, force, signal: extra.signal });
                    results.push({ sessionID: target.sessionID, takeID: target.takeID, cutId, cutNumber, ...await pathsOf(projectID, exported.path), method: exported.method, frameCount: exported.frameCount, isExisting: exported.isExisting });
                } catch (error) {
                    errors.push({ sessionID: target.sessionID, takeID: target.takeID, cutId, message: error instanceof Error ? error.message : String(error) });
                }
            }
        }
        const message = results.length > 0 ? `${results.length}カットを 05_Export/Cuts に書き出しました。` : 'カットを書き出せませんでした。errors の理由を確認してください。';
        return { ...textResult({ message, results, ...(errors.length > 0 ? { errors } : {}) }), ...(results.length === 0 ? { isError: true } : {}) };
    });
}
