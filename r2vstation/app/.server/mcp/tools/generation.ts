import { z } from 'zod';

import { evaluateAutoPolicy } from '~/.server/auto-policy';
import { readOnly, sessionInput, strictInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';

// MCP からの生成は、save_prompt_draft と edit_session_references で保存した下書き (draftTakeID 指定時はその下書きテイクの本生成) を対象にする
// composition を直接受け取ると PromptDoc と参照の身元のスキーマがツール定義を大きくするため、受け取らない
// 古い手順の composition を黙って捨てると、意図と違う保存済みの下書きで課金のある投入へ進むため、知らない引数は断る
const draftHint = 'composition は廃止しました。save_prompt_draft と edit_session_references で下書きを保存してから呼び出してください。';
const generationShape = {
    ...sessionInput, draftTakeID: uuidString.optional(),
    finalResolution: z.enum(['1080p', '4K']).optional(),
    shouldTrimReferenceMargins: z.boolean().optional(),
};
const submissionInput = strictInput({ ...generationShape, clientRequestId: uuidString.optional() }, draftHint);

/** 生成の見積もり・予約・投入・取り消しと、自律生成ポリシーのツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerGenerationTools({ server, operations }: McpToolContext): void {
    server.registerTool('estimate_generation', {
        description: '下書きの見積額・送信全文・自律生成枠・能力表。',
        inputSchema: strictInput(generationShape, draftHint), annotations: readOnly,
    }, async ({ projectID, sessionID, draftTakeID, ...options }) => {
        const session = (await operations.openProject(projectID, { includeTileMetadata: false })).sessions.find((item) => item.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。');
        const quote = await operations.estimateGeneration(projectID, sessionID, undefined, draftTakeID, session, options);
        const size = session.kind === 'image' ? quote.composition.engine.imageCount ?? 1 : 1;
        const decision = evaluateAutoPolicy(session, quote.composition.engine.engineId, { takes: size, credits: quote.cost.credits ?? 0, jpy: quote.cost.estimatedJpy }, quote.capabilities.engineLabel);
        return textResult({
            estimatedJpy: quote.cost.estimatedJpy, credits: quote.cost.credits, usd: quote.cost.usd, note: quote.cost.note, isBillable: quote.capabilities.isBillable,
            isConnected: quote.capabilities.isConnected, unavailableReason: quote.capabilities.unavailableReason,
            sentPrompt: quote.sentPrompt, characterCount: quote.characterCount, promptMaxChars: quote.capabilities.promptMaxChars, composition: quote.composition,
            autoPolicy: { isAllowed: decision.isAllowed, reason: decision.isAllowed ? undefined : decision.reason, remaining: decision.remaining },
            monthlyUsage: await operations.monthlyUsage(), capabilities: operations.generationCapabilities(session.kind),
        });
    });

    server.registerTool('reserve_generation', {
        description: '下書きを人の承認待ちにします。',
        inputSchema: submissionInput,
    }, async ({ projectID, sessionID, ...options }) => {
        const take = await operations.reserveGeneration(projectID, sessionID, options);
        return textResult({ message: '承認待ちに予約しました。人が画面で確認して投入してください。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost, shouldTrimReferenceMargins: take.engine?.shouldTrimReferenceMargins ?? true });
    });

    server.registerTool('submit_generation', {
        description: '自律生成枠内で下書きを投入し、枠外なら理由と残量を返します。',
        inputSchema: submissionInput,
    }, async ({ projectID, sessionID, ...options }) => {
        try {
            const take = await operations.submitAutonomousGeneration(projectID, sessionID, { ...options, via: 'mcp' });
            return textResult({ message: '自律生成ポリシーの枠内で、生成を待ち行列に追加しました。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost, shouldTrimReferenceMargins: take.engine?.shouldTrimReferenceMargins ?? true });
        } catch (error) {
            // ポリシーの枠を超えたときは、残りの枠を読める形で返す
            const remaining = (error as { remaining?: unknown }).remaining;
            if (remaining === undefined) throw error;
            return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Error ? error.message : String(error), remaining }) }] };
        }
    });

    server.registerTool('cancel_generation', {
        description: '投入前の予約・自律生成を取り消します。人の承認分は対象外です。',
        inputSchema: { ...sessionInput, takeID: uuidString },
    }, async ({ projectID, sessionID, takeID }) => {
        await operations.cancelGeneration(projectID, sessionID, takeID, (take) => {
            // 人が画面で承認した投入は、人の判断を MCP が覆さないよう取り消さない
            if (take.status === 'reserved' || (take.status === 'queued' && take.approval?.isAutoPolicy === true)) return;
            throw new Error('人が承認した投入は MCP から取り消せません。取り消すときは承認待ちの画面から人に操作してもらってください。');
        });
        return textResult({ message: '投入前の生成を取り消しました。' });
    });

    server.registerTool('get_session_auto_policy', {
        description: '自律生成ポリシーと消費量・残量を返します。変更は画面限定です。',
        inputSchema: sessionInput, annotations: readOnly,
    }, async ({ projectID, sessionID }) => textResult(await operations.readSessionAutoPolicy(projectID, sessionID)));
}
