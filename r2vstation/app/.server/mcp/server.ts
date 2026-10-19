import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import { compositionSchema, ratingChangeSchema, takeSchema } from '~/.server/schema';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Operations } from '~/.server/operations';

const sessionInput = { projectID: z.string().uuid(), sessionID: z.string().uuid() };
const takeIDsInput = z.array(z.string().uuid()).min(1);
const pageInput = {
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(20),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };

/** 一覧を指定範囲で切り出し、総件数と続きの取得位置を返す。
 * @param items 絞り込み済みの一覧
 * @param offset 取得開始位置
 * @param limit 最大件数
 * @returns 総件数、次の取得位置、指定範囲の要素
 */
function page<T>(items: T[], offset: number, limit: number) {
    const nextOffset = offset + limit < items.length ? offset + limit : null;
    return { total: items.length, returned: items.slice(offset, offset + limit).length, nextOffset, items: items.slice(offset, offset + limit) };
}

/** 操作結果を JSON 形式の MCP テキスト応答に変換する。
 * @param value 操作結果
 * @returns MCP のテキスト応答
 */
function textResult(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/** 画面と共有する操作だけを、作業単位のツールとして登録する。
 * @param operations サーバーが所有する操作層
 * @returns リクエスト専用の MCP サーバー
 */
export function createMcpServer(operations: Operations): McpServer {
    const server = new McpServer({ name: 'R2VStation', version: '1.0.0' }, {
        instructions: '作品とセッションを選び、参照の並びを確認してプロンプトを保存してください。生成は有料・無料とも承認待ちの予約までです。人が画面で内容と見積もりを確認して投入します。映像は get_take_tiles の画像で確認できます。',
    });

    server.registerTool('list_projects', {
        description: '作品を一覧します。名前の部分一致とページ指定が使えます。total と nextOffset で続きを確認してください。',
        inputSchema: { query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ query, offset, limit }) => {
        const { projects } = await operations.listProjects();
        return textResult(page(projects.filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
            .map(({ id, name, path }) => ({ id, name, path })), offset, limit));
    });

    server.registerTool('list_sessions', {
        description: '作品内のセッション名とテイク数、承認待ちの件数を一覧します。中身は get_session で取得してください。',
        inputSchema: { projectID: sessionInput.projectID, query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, query, offset, limit }) => {
        const { sessions } = await operations.openProject(projectID);
        return textResult(page(sessions.filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map((session) => ({
            id: session.id, name: session.name, kind: session.kind, takeCount: session.takes.length,
            reservedCount: session.takes.filter((take) => take.status === 'reserved').length,
        })), offset, limit));
    });

    server.registerTool('create_session', {
        description: '作品に新しいセッションを作ります。kind は video (動画) か image (画像) です。composition を渡すと、エンジンと参照とプロンプトを最初の下書きとして保存します。生成や課金は行いません。',
        inputSchema: { projectID: sessionInput.projectID, name: z.string().default(''), kind: z.enum(['video', 'image']).default('video'), composition: compositionSchema.optional() },
    }, async ({ projectID, name, kind, composition }) => {
        const session = await operations.createSession(projectID, name, composition, kind);
        return textResult({ message: 'セッションを作りました。', sessionID: session.id, name: session.name, kind: session.kind });
    });

    server.registerTool('get_session', {
        description: '設定、PromptDoc、参照の並びと種類ごとの番号、展開した全文、テイクの状態と評価を返します。takeID で絞ると、そのテイクの送信全文と参照も返します。全文の @Image 1 / @Video 1 / @Audio 1 は種類ごとの番号です。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid().optional(), status: takeSchema.in.shape.status.optional(), isRejected: z.boolean().optional(), ...pageInput },
        annotations: readOnly,
    }, async ({ projectID, sessionID, takeID, status, isRejected, offset, limit }) => {
        const { session, expandedPrompt, promptError } = await operations.readSession(projectID, sessionID);
        const numbers = { image: 0, video: 0, audio: 0 };
        const takes = session.takes.filter((take) => (!takeID || take.id === takeID) && (!status || take.status === status) && (isRejected === undefined || take.isRejected === isRejected));
        return textResult({
            takeCount: session.takes.length, takes: page(takes.map((take) => ({
                id: take.id, number: take.number, version: take.version, status: take.status, isRejected: take.isRejected,
                groupID: take.groupID, groupIndex: take.groupIndex, groupSize: take.groupSize,
                ratings: take.ratings, memo: take.memo, hasTile: !!take.tile, engine: take.engine, cost: take.cost,
                error: take.job?.error?.message,
                ...(takeID ? { sentPrompt: take.sentPrompt, sentReferences: take.sentReferences } : {}),
            })), offset, limit),
            id: session.id, name: session.name, kind: session.kind, engine: session.draft.engine, prompt: session.draft.prompt,
            references: session.draft.references.map((reference) => ({
                ...reference, number: ++numbers[reference.kind], ...session.referenceAvailability.find((item) => item.refId === reference.refId),
            })), expandedPrompt, promptError,
        });
    });

    server.registerTool('search_references', {
        description: '名前と説明文で参照を検索します。projectID を指定すると作品の参照と共有ライブラリ、省略すると共有ライブラリを検索します。',
        inputSchema: { projectID: sessionInput.projectID.optional(), query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, query, offset, limit }) => textResult(page(await operations.searchReferences(query, projectID), offset, limit)));

    server.registerTool('save_prompt_draft', {
        description: 'セッションへプロンプトの下書きを保存します。prompt は PromptDoc (segments) または @Image 1 / @Video 1 / @Audio 1 を含む全文です。番号を参照の種類ごとの並びから refId に変換します。references を省略すると現在の並びを、engine (エンジン・モデル・解像度・縦横比・尺など) を省略すると現在の設定を使います。保存した下書きは人が開いている画面にそのまま反映されるので、予約の前に設定もここで揃えてください。生成や課金は行いません。',
        inputSchema: { ...sessionInput, prompt: z.union([z.string(), compositionSchema.shape.prompt]), references: compositionSchema.shape.references.optional(), engine: compositionSchema.shape.engine.optional() },
    }, async ({ projectID, sessionID, prompt, references, engine }) => {
        const session = await operations.savePromptDraft(projectID, sessionID, prompt, references, engine);
        return textResult({ message: 'プロンプトの下書きを保存しました。', sessionID: session.id });
    });

    server.registerTool('reserve_generation', {
        description: '生成を承認待ちに予約します。有料・無料とも投入されず、人が画面で内容と日本円の見積もりを確認して投入します。composition 省略時は保存済みの下書き、draftTakeID 指定時はその下書きテイクの本生成を予約します。',
        inputSchema: { ...sessionInput, composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional() },
    }, async ({ projectID, sessionID, composition, draftTakeID }) => {
        const take = await operations.reserveGeneration(projectID, sessionID, { composition, draftTakeID });
        return textResult({ message: '承認待ちに予約しました。人が画面で確認して投入してください。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost });
    });

    server.registerTool('rate_takes', {
        description: '複数テイクの映像・音声を1〜3で評価します。null は評価の解除です。全件を1回の undo_take_operation で取り消せます。返る operationId はその操作だけの取り消しに使います。',
        inputSchema: { ...sessionInput, takeIDs: takeIDsInput, ratings: ratingChangeSchema },
    }, async ({ projectID, sessionID, takeIDs, ratings }) => {
        const session = await operations.rateTakes(projectID, sessionID, takeIDs, ratings);
        return textResult({ message: 'テイクの評価を変更しました。', count: new Set(takeIDs).size, operationId: session.operationId });
    });

    server.registerTool('set_rejected', {
        description: '複数テイクをまとめて不採用 (isRejected: true)、または採用に戻します (false)。ファイルとタイルを一緒に移し、1回の undo_take_operation で全件を取り消せます。',
        inputSchema: { ...sessionInput, takeIDs: takeIDsInput, isRejected: z.boolean() },
    }, async ({ projectID, sessionID, takeIDs, isRejected }) => {
        const session = await operations.setRejected(projectID, sessionID, takeIDs, isRejected);
        return textResult({ message: isRejected ? 'テイクを不採用にしました。' : 'テイクを採用に戻しました。', count: new Set(takeIDs).size, operationId: session.operationId });
    });

    server.registerTool('undo_take_operation', {
        description: 'セッションで行った直前の評価・採否の変更を取り消します。operationId を指定すると直近10操作からその操作だけを取り消します。複数件への一括操作も1回で戻ります。',
        inputSchema: { ...sessionInput, operationId: z.string().uuid().optional() },
    }, async ({ projectID, sessionID, operationId }) => {
        await operations.undoTakeOperation(projectID, sessionID, operationId);
        return textResult({ message: 'テイクの操作を元に戻しました。' });
    });

    server.registerTool('get_take_tiles', {
        description: 'テイクの構成を確認するタイルを MCP の画像として返します。1回4枚まで、各画像は縦横1600ピクセル以内の JPEG に縮小します。先に get_session の hasTile を確認してください。',
        inputSchema: { ...sessionInput, takeIDs: z.array(z.string().uuid()).min(1).max(4) }, annotations: readOnly,
    }, async ({ projectID, sessionID, takeIDs }) => {
        const images = await operations.readTakeTiles(projectID, sessionID, takeIDs);
        return { content: images.flatMap<CallToolResult['content'][number]>(({ takeID, data }) => [
            { type: 'text', text: JSON.stringify({ takeID }) }, { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') },
        ]) };
    });
    return server;
}

/** ステートレスな MCP リクエストを処理し、応答後に接続を解放する。
 * @param request Streamable HTTP のリクエスト
 * @param operations サーバーが所有する操作層
 * @returns JSON 形式の MCP 応答
 */
export async function handleMcpRequest(request: Request, operations: Operations): Promise<Response> {
    // 通知用の常設 SSE 接続は持たず、各 POST の応答で結果を返す
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const server = createMcpServer(operations);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
        await server.connect(transport);
        return await transport.handleRequest(request);
    } finally { await server.close(); }
}
