import { z } from 'zod';

import { numberedReferences, page, pageInput, parseInput, readOnly, sessionInput, strictInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { compositionSchema } from '~/.server/schema';

/** 参照の検索・プロンプトと設計意図と参照の下書き・事前検品ルーブリックのツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerReferenceTools({ server, operations }: McpToolContext): void {
    server.registerTool('search_references', {
        description: '作品と共有ライブラリの素材を名前と説明文で検索します。',
        inputSchema: {
            projectID: uuidString.optional(), query: z.string().optional(), kind: z.enum(['image', 'video', 'audio']).optional(),
            includeMediaDetails: z.boolean().optional().describe('尺と所属テイク'), includeRejected: z.boolean().optional(), ...pageInput,
        },
        annotations: readOnly,
    }, async ({ projectID, query, kind, includeMediaDetails, includeRejected, offset, limit }) => {
        const results = await operations.searchReferences(query, projectID, { kind, includeMediaDetails, includeRejected });
        const projectPath = projectID ? (await operations.listProjects()).projects.find((item) => item.id === projectID)?.path : undefined;
        // ファイルの身元は MCP の利用者には不要なので返さず、作品フォルダからのパスを添える
        return textResult(page(results.map(({ identity: _identity, path: rootPath, ...rest }) => ({
            path: projectPath !== undefined && rootPath.startsWith(`${projectPath}/`) ? rootPath.slice(projectPath.length + 1) : rootPath, rootPath, ...rest,
        })), offset, limit));
    });

    server.registerTool('save_prompt_draft', {
        description: 'プロンプト全文・生成設定・設計意図 (本文に書かない意図の全文) を保存します。@Image 1 などは参照の番号です。',
        // 廃止した references を黙って捨てて参照が変わらないまま生成へ進まないよう、知らない引数は断る
        // 設計意図は専用のツールにするとツール定義の合計の予算を超えるため、プロンプトと対で書く引数として受け取り、操作層の別の関数で版付きに保存する
        inputSchema: strictInput({
            ...sessionInput, prompt: z.string().optional(),
            engine: z.object({
                engineId: z.string(), model: z.string(), resolution: z.string(), ratio: z.string(), duration: z.number().optional(),
                generateAudio: z.boolean().optional(), draft: z.boolean().optional(), imageCount: z.number().optional(), quality: z.string().optional(),
                shouldTrimReferenceMargins: z.boolean().optional(),
            }).optional().describe('capabilities で選べる組み合わせ'),
            designIntent: z.string().optional(),
        }, '参照は edit_session_references で編集してください。'),
    }, async ({ projectID, sessionID, prompt, engine, designIntent }) => {
        // MCP の入力スキーマは軽くしてあるので、枚数や品質の値は下書きと同じ厳密なスキーマで検証する
        const parsedEngine = engine === undefined ? undefined : parseInput(compositionSchema.shape.engine, engine, 'engine');
        if (designIntent === undefined) {
            const session = await operations.savePromptDraft(projectID, sessionID, prompt, undefined, parsedEngine);
            return textResult({ message: 'プロンプトの下書きを保存しました。', sessionID: session.id, engine: session.draft.engine });
        }
        // 設計意図だけを書き直すときは、下書きには触れずに設計意図だけを保存する
        if (prompt !== undefined || parsedEngine !== undefined) await operations.savePromptDraft(projectID, sessionID, prompt, undefined, parsedEngine);
        const session = await operations.saveSessionDesignIntent(projectID, sessionID, { text: designIntent, via: 'mcp' });
        const intent = session.designIntent?.versions.find((item) => item.version === session.designIntent?.currentVersion);
        return textResult({
            message: intent === undefined ? 'プロンプトの下書きを保存しました。設計意図は空のため記録していません。' : 'プロンプトの下書きと設計意図を保存しました。',
            sessionID: session.id, engine: session.draft.engine,
            designIntent: intent === undefined ? null : { version: intent.version, isFrozen: intent.isFrozen, versionCount: session.designIntent!.versions.length },
        });
    });

    server.registerTool('edit_session_references', {
        description: '下書きの参照を removeRefIds・order・appendPaths の順に外す・並べ替える・追加します。',
        inputSchema: { ...sessionInput, appendPaths: z.array(z.string().min(1)).optional(), removeRefIds: z.array(uuidString).optional(), order: z.array(uuidString).optional(), includeAudio: z.record(z.string(), z.boolean()).optional() },
    }, async ({ projectID, sessionID, appendPaths, removeRefIds, order, includeAudio }) => {
        const session = await operations.editReferences(projectID, sessionID, { appendPaths, removeRefIds, order, includeAudio });
        return textResult({ message: '参照の並びを更新しました。', references: numberedReferences(session) });
    });

    server.registerTool('save_session_qc_criteria', {
        description: '検品の期待要件を保存します。検品に使った版は凍結し、変更は新しい版にします。',
        inputSchema: {
            ...sessionInput,
            mustHavePositive: z.array(z.string()).optional(), mustAvoidNegative: z.array(z.string()).optional(),
            niceToHavePositive: z.array(z.string()).optional(), niceToHaveNegative: z.array(z.string()).optional(),
            cutExpectations: z.array(z.object({ cutNumber: z.number(), summary: z.string(), references: z.array(z.string()).optional() })).optional(),
        },
    }, async ({ projectID, sessionID, ...criteria }) => {
        // 空の要件や整数でないカット番号は、操作層の厳密なスキーマで断る
        const session = await operations.saveSessionQcCriteria(projectID, sessionID, criteria);
        const current = session.qcCriteria!.versions.find((item) => item.version === session.qcCriteria!.currentVersion)!;
        return textResult({ message: '事前検品ルーブリックを保存しました。', version: current.version, isFrozen: current.isFrozen, versionCount: session.qcCriteria!.versions.length });
    });
}
