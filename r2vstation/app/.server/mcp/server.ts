import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import { canClientViewVideo } from '~/.server/inspection';
import { pathNote, type McpToolContext } from '~/.server/mcp/shared';
import { registerGenerationTools } from '~/.server/mcp/tools/generation';
import { registerMaterialTools } from '~/.server/mcp/tools/materials';
import { registerPrevisTools } from '~/.server/mcp/tools/previs';
import { registerProjectTools } from '~/.server/mcp/tools/projects';
import { registerReferenceTools } from '~/.server/mcp/tools/references';
import { registerReviewTools } from '~/.server/mcp/tools/review';
// import { registerSealedTools } from '~/.server/mcp/tools/sealed';
// import { registerVconTools } from '~/.server/mcp/tools/vcon';

import type { Operations } from '~/.server/operations';

const instructions = [
    '作品制作を始める前に、get_current_context や list_projects が返す作品置き場ルートと作品フォルダの AGENTS.md (rootAgentsMdPath・projectAgentsMdPath) があれば必ず読んで従ってください。',
    pathNote,
    '参照画像の広い単色・透明の余白は既定で自動的に切り取られます。残す場合は save_prompt_draft の engine.shouldTrimReferenceMargins に false を指定してください。見積もり・予約・投入の shouldTrimReferenceMargins はその呼び出しだけに適用されます。下書きの本生成では draftTakeID に元のテイク ID を指定し、解像度は既定で 1080p です。予約・投入を再送する場合は同じ clientRequestId を指定してください。',
    '作品とセッションを選び (get_current_context で人が直前に開いていた場所を確認できます)、edit_session_references で参照を並べ、save_prompt_draft でプロンプトと、プロンプトに書かない設計意図 (感情の背景・所作や参照を選んだ理由・あえて省いた要素) を designIntent に保存し、検品の期待要件を save_session_qc_criteria で保存してください。',
    '生成の見積もり・予約・投入は保存済みの下書きに対して行います。生成の前に estimate_generation で見積もりと自律生成ポリシーの判定を確認できます。生成は、人がセッション画面で設定した自律生成ポリシーの枠内なら submit_generation で即座に投入できます。自律生成ポリシー自体は安全のため画面から人だけが変更でき、MCP からは変更できません。枠がない・超えるときは人にセッション画面で枠を開けてもらうか、reserve_generation で予約して対象セッション画面から確認・投入してもらってください。',
    '検品はテイク内のカット単位で行います。get_session でプロンプト・設計意図・検品の期待要件を読み、get_human_calibration_examples で人間が付けた評価とメモを読んで目線を合わせてから、inspect_media でカットの原寸フレーム・モーションストリップ・等倍の切り出しを確認し、review_take に AI レビュアーの採点を記録してください。人間の評価とメモは MCP から変更できません。',
    '使えるカットは export_cuts で 05_Export/Cuts へ単体の MP4 として書き出せます。室内の配置やパースを固める参照画像は、3D プリビズ (save_previs_world → upsert_previs_shot → render_previs_shot) でカラー画像と深度画像を書き出して作れます。',
].join('');

/**
 * クライアント名と動画を渡せるかの判定を埋め込んだ MCP のセッション ID の形 (r2v.<v か n>.<クライアント名の base64url>.<UUID>)。
 * 判定は initialize で受け取った名前全体から行い、名前は表示用に先頭48文字だけを残す (48文字の UTF-8 は最大144バイトで、base64url は192文字に収まる)。
 */
const sessionIdPattern = /^r2v\.([vn])\.([A-Za-z0-9_-]{0,192})\.[0-9a-f-]{36}$/;

/** 画面と共有する操作だけを、作業単位のツールとして登録する。
 * @param operations サーバーが所有する操作層
 * @param options clientName は MCP の initialize で受け取ったクライアント名、canViewVideo はそのクライアントが動画をモデルへ渡せるか (省略時は clientName から判定する)
 * @returns リクエスト専用の MCP サーバー
 */
export function createMcpServer(operations: Operations, options: { clientName?: string; canViewVideo?: boolean } = {}): McpServer {
    const server = new McpServer({ name: 'R2VStation', version: '1.0.0' }, { instructions });
    const context: McpToolContext = {
        server, operations, clientName: options.clientName, canViewVideo: options.canViewVideo ?? canClientViewVideo(options.clientName),
        pathsOf: async (projectID, rootPath) => {
            const { projectPath } = await operations.resolveProjectPath(projectID, rootPath);
            return { path: projectPath ?? rootPath, rootPath };
        },
    };
    registerProjectTools(context);
    registerReferenceTools(context);
    registerGenerationTools(context);
    registerReviewTools(context);
    registerMaterialTools(context);
    registerPrevisTools(context);
    // 頻度が低く画面の操作で足りるツールは、Antigravity の ACP がツール定義の合計 20,000 トークンを超えた分を無効化するため封印している (google-antigravity/antigravity-cli#1530)
    // registerSealedTools(context);
    // Vコンテは当面の制作フローで使わないため、MCP のツール登録を封印している (docs/20261208_cut_review_and_mcp_redesign.md の第1節)
    // 再開するときは、この行と上の import のコメントを外す
    // registerVconTools(context);
    return server;
}

/** ステートレスな MCP リクエストを処理し、応答後に接続を解放する。
 * サーバーは接続ごとの状態を持たないため、initialize で受け取ったクライアント名と動画を渡せるかの判定を MCP のセッション ID に埋め込んで返し、以降のリクエストのセッション ID から読み戻す。
 * @param request Streamable HTTP のリクエスト
 * @param operations サーバーが所有する操作層
 * @returns JSON 形式の MCP 応答
 */
export async function handleMcpRequest(request: Request, operations: Operations): Promise<Response> {
    // 通知用の常設 SSE 接続は持たず、各 POST の応答で結果を返す
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    let body: unknown;
    // 不正な JSON の応答は SDK に任せるため、読めなかった本文はそのまま渡す
    try { body = await request.clone().json(); }
    catch { body = undefined; }
    const messages = Array.isArray(body) ? body as unknown[] : [body];
    const initialize = messages.find((message): message is { params?: { clientInfo?: { name?: unknown } } } => (message as { method?: unknown } | null)?.method === 'initialize');
    let client: { clientName?: string; canViewVideo?: boolean } = {};
    let sessionIdGenerator: (() => string) | undefined;
    if (initialize !== undefined) {
        // initialize の応答にだけ、クライアント名と動画を渡せるかの判定を埋め込んだセッション ID を付ける
        const name = typeof initialize.params?.clientInfo?.name === 'string' ? initialize.params.clientInfo.name : '';
        const canViewVideo = canClientViewVideo(name);
        client = { clientName: name || undefined, canViewVideo };
        sessionIdGenerator = () => `r2v.${canViewVideo ? 'v' : 'n'}.${Buffer.from(name.slice(0, 48), 'utf8').toString('base64url')}.${randomUUID()}`;
    } else {
        const match = sessionIdPattern.exec(request.headers.get('mcp-session-id') ?? '');
        if (match) client = { clientName: Buffer.from(match[2], 'base64url').toString('utf8') || undefined, canViewVideo: match[1] === 'v' };
    }
    const server = createMcpServer(operations, client);
    // initialize 以外はセッション ID を検証しない (サーバーの再起動後も同じセッション ID で続けられる)
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator, enableJsonResponse: true });
    try {
        await server.connect(transport);
        return await transport.handleRequest(request, body === undefined ? undefined : { parsedBody: body });
    } finally { await server.close(); }
}
