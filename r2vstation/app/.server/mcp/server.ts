import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import { evaluateAutoPolicy } from '~/.server/auto-policy';
import { expandPrompt, promptToText } from '~/.server/engines/prompt';
import { characterPatchSchema, compositionSchema, ratingChangeSchema, takeSchema, vconSchema, worldSchema, type Composition } from '~/.server/schema';
import { uploadDestinationSchema } from '~/.server/ui-state';
import { vconCutInputSchema, vconSettingsInputSchema } from '~/.server/vcon';
import { cutTimings } from '~/.server/vcon-export';
import { workerOptionsSchema } from '~/.server/worker';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Operations, SessionView } from '~/.server/operations';

const sessionInput = { projectID: z.string().uuid(), sessionID: z.string().uuid() };
const takeIDsInput = z.array(z.string().uuid()).min(1);
const pageInput = {
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(20),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };
const pathNote = 'パスは作品フォルダからのパス (02_Reference/... ) と、作品ルートからのパス (作品フォルダ名/... や Library/...) のどちらでも指定できます。';

/** Zod の既定値や任意ラップを外して素のスキーマを取り出す。
 * @param schema 対象のスキーマ
 * @returns ラップを外したスキーマ
 */
function unwrapOptionSchema(schema: z.ZodType): z.ZodType {
    let current = schema;
    while (current instanceof z.ZodDefault || current instanceof z.ZodOptional) {
        current = current.unwrap() as z.ZodType;
    }
    return current;
}

/** 異なるツールで同じ名前の列挙キーを使うとき、MCP 入力スキーマ上で選択肢を統合する。
 * @param existing 先に登録されたスキーマ
 * @param incoming 後から見つかったスキーマ
 * @returns 統合後のスキーマ
 */
function mergeOptionSchema(existing: z.ZodType, incoming: z.ZodType): z.ZodType {
    if (existing instanceof z.ZodEnum && incoming instanceof z.ZodEnum) {
        const merged = [...new Set([...existing.options, ...incoming.options].map(String))];
        if (merged.length > 0) return z.enum(merged as [string, ...string[]]);
    }
    return existing;
}

/** 素材ツールの設定キーごとに、値の形と使えるツールをまとめた入力スキーマ。
 * Worker のスキーマ (workerOptionsSchema) から作り、LLM がキー名を推測せずに済むようにする。
 */
const materialOptionKeys = new Map<string, { schema: z.ZodType; tools: string[] }>();
for (const member of workerOptionsSchema.options) {
    for (const [key, schema] of Object.entries(member.shape)) {
        if (key === 'tool') continue;
        const unwrapped = unwrapOptionSchema(schema);
        const entry = materialOptionKeys.get(key) ?? { schema: unwrapped, tools: [] as string[] };
        entry.schema = mergeOptionSchema(entry.schema, unwrapped);
        entry.tools.push(member.shape.tool.value);
        materialOptionKeys.set(key, entry);
    }
}
// 設定キーの書き間違い (strenght など) を黙って捨てて既定値で処理しないよう、未知のキーは入力の誤りとして断る
const materialOptionsInput = z.strictObject(Object.fromEntries([...materialOptionKeys].map(([key, { schema, tools }]) => [key, schema.optional().describe(`使うツール: ${tools.join('・')}`)])));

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

/** 参照の並びに、種類ごとの番号 (@Image 1 など) と現在の場所・見つからない理由を添える。
 * @param session セッション
 * @returns 番号付きの参照の並び
 */
function numberedReferences(session: SessionView) {
    const numbers = { image: 0, video: 0, audio: 0 };
    return session.draft.references.map((reference) => {
        const number = ++numbers[reference.kind];
        const label = `@${{ image: 'Image', video: 'Video', audio: 'Audio' }[reference.kind]} ${number}`;
        return { ...reference, number, label, ...session.referenceAvailability.find((item) => item.refId === reference.refId) };
    });
}

/** 画面と共有する操作だけを、作業単位のツールとして登録する。
 * @param operations サーバーが所有する操作層
 * @returns リクエスト専用の MCP サーバー
 */
export function createMcpServer(operations: Operations): McpServer {
    const server = new McpServer({ name: 'R2VStation', version: '1.0.0' }, {
        instructions: '作品制作を始める前に、get_current_context や list_projects が返す作品置き場ルートと作品フォルダの AGENTS.md (rootAgentsMdPath・projectAgentsMdPath) があれば必ず読んで従ってください。作品とセッションを選び (get_current_context で人が直前に開いていた場所を確認できます)、参照の並びを確認してプロンプトを保存してください。生成の前に estimate_generation で見積もりと自律生成ポリシーの判定を確認できます。生成は、人がセッション画面で設定した自律生成ポリシーの枠内なら submit_generation で即座に投入できます。自律生成ポリシー自体は安全のため画面から人だけが変更でき、MCP からは変更できません。枠がない・超えるときは人にセッション画面で枠を開けてもらうか、reserve_generation で予約して対象セッション画面から確認・投入してもらってください。テイク・参照画像・素材ツールの結果は view_media の画像で確認できます。Vコンテではカットの編集 (get_vcon・upsert_vcon_cut など) と、カットの範囲を指定した生成セッションの作成 (create_session_from_vcon_range) ができます。',
    });

    /** 作品ルートからのパスに、作品フォルダからのパスを添える。
     * @param projectID 作品 ID
     * @param rootPath 作品ルートからの相対パス
     * @returns path (作品フォルダ内なら作品フォルダからのパス、外なら作品ルートからのパス) と rootPath
     */
    const pathsOf = async (projectID: string, rootPath: string) => {
        const { projectPath } = await operations.resolveProjectPath(projectID, rootPath);
        return { path: projectPath ?? rootPath, rootPath };
    };

    // ---- 作品とセッション ----

    server.registerTool('list_projects', {
        description: '作品を一覧します。名前の部分一致とページ指定が使えます。total と nextOffset で続きを確認してください。',
        inputSchema: { query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ query, offset, limit }) => {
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
        description: '人が画面で直前に開いていた作品とセッション (lastLocation)、作品置き場と作品の AGENTS.md のパス、全作品の承認待ちの件数を返します。作業対象が指定されていないときの手掛かりにしてください。',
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
        description: '作品内のセッション名とテイク数 (削除済みを除き、画像の同時生成は1件と数える)、承認待ちの件数を一覧します。中身は get_session で取得してください。',
        inputSchema: { projectID: sessionInput.projectID, query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, query, offset, limit }) => {
        const { sessions } = await operations.openProject(projectID, { includeTileMetadata: false });
        return textResult(page(sessions.filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map((session) => ({
            id: session.id, name: session.name, kind: session.kind, createdAt: session.createdAt,
            takeCount: new Set(session.takes.filter((take) => take.status !== 'deleted').map((take) => take.groupID ?? take.id)).size,
            reservedCount: new Set(session.takes.filter((take) => take.status === 'reserved').map((take) => take.groupID ?? take.id)).size,
        })), offset, limit));
    });

    server.registerTool('create_session', {
        description: '作品に新しいセッションを作ります。kind は video (動画) か image (画像) です。composition を渡すと、エンジンと参照とプロンプトを最初の下書きとして保存します。生成や課金は行いません。',
        inputSchema: { projectID: sessionInput.projectID, name: z.string().default(''), kind: z.enum(['video', 'image']).default('video'), composition: compositionSchema.optional() },
    }, async ({ projectID, name, kind, composition }) => {
        const session = await operations.createSession(projectID, name, composition, kind);
        return textResult({ message: 'セッションを作りました。', sessionID: session.id, name: session.name, kind: session.kind });
    });

    server.registerTool('rename_session', {
        description: 'セッションの表示名とフォルダ名を変更します。',
        inputSchema: { ...sessionInput, name: z.string().min(1) },
    }, async ({ projectID, sessionID, name }) => {
        const session = await operations.renameSession(projectID, sessionID, name);
        return textResult({ message: 'セッションの名前を変更しました。', sessionID: session.id, name: session.name, path: session.path });
    });

    server.registerTool('duplicate_session', {
        description: 'セッションのフォルダ (下書き・版・テイクのファイル) を複製します。複製先は新しい ID になり、生成待ちのテイクは承認待ちに戻り、自律生成ポリシーは引き継ぎません (枠を増やさないため)。',
        inputSchema: { ...sessionInput, name: z.string().min(1) },
    }, async ({ projectID, sessionID, name }) => {
        const session = await operations.duplicateSession(projectID, sessionID, name);
        return textResult({ message: 'セッションを複製しました。', sessionID: session.id, name: session.name, path: session.path, hasAutoPolicy: session.autoPolicy !== undefined });
    });

    server.registerTool('get_session', {
        description: 'セッションの設定、PromptDoc (prompt)、定型文ブロックを {{block:名前}} の行で残した全文 (promptText)、参照の並びと種類ごとの番号、展開した全文 (expandedPrompt)、紐づく Vコンテのカット (linkedCutIds・cutTimings)、版の一覧、テイクを返します。テイクは既定で削除済みを除き古い順です。version を指定するとその版の composition・blocks・展開した全文を返します。takeID で絞ると、そのテイクの送信全文と参照も返します。全文の @Image 1 / @Video 1 / @Audio 1 は種類ごとの番号です。',
        inputSchema: {
            ...sessionInput, takeID: z.string().uuid().optional(), status: takeSchema.in.shape.status.optional(), isRejected: z.boolean().optional(),
            includeDeleted: z.boolean().default(false), order: z.enum(['oldest', 'newest']).default('oldest'), version: z.number().int().positive().optional(), ...pageInput,
        },
        annotations: readOnly,
    }, async ({ projectID, sessionID, takeID, status, isRejected, includeDeleted, order, version, offset, limit }) => {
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
        if (version !== undefined && !selected) throw new Error(`版 ${version} はありません。versions で版の番号を確認してください。`);
        // 取得するテイクを絞り込み、指定した順に並べる (takeID を指定したときは削除済みでも返す)
        const takes = session.takes.filter((take) => (takeID ? take.id === takeID : includeDeleted || take.status !== 'deleted')
            && (!status || take.status === status) && (isRejected === undefined || take.isRejected === isRejected))
            .sort((left, right) => (left.number - right.number || (left.groupIndex ?? 0) - (right.groupIndex ?? 0)) * (order === 'newest' ? -1 : 1));
        return textResult({
            id: session.id, name: session.name, kind: session.kind, path: session.path, createdAt: session.createdAt,
            engine: session.draft.engine, prompt: session.draft.prompt, promptText: promptToText(session.draft, blocks),
            references: numberedReferences(session), expandedPrompt, promptError,
            linkedCutIds: session.linkedCutIds ?? [], cutTimings: session.cutTimings ?? [],
            versions: session.versions.map((item) => {
                const expanded = expandVersion(item.composition, item.blocks ?? blocks);
                return {
                    version: item.version, createdAt: item.createdAt, engineId: item.composition.engine.engineId, model: item.composition.engine.model,
                    resolution: item.composition.engine.resolution, ratio: item.composition.engine.ratio, duration: item.composition.engine.duration,
                    referenceCount: item.composition.references.length, preview: expanded.expandedPrompt?.slice(0, 80),
                };
            }),
            ...(selected ? { selectedVersion: { version: selected.version, createdAt: selected.createdAt, composition: selected.composition, blocks: selected.blocks ?? [], promptText: promptToText(selected.composition, selected.blocks ?? blocks), ...expandVersion(selected.composition, selected.blocks ?? blocks) } } : {}),
            takes: page(takes.map((take) => ({
                id: take.id, number: take.number, version: take.version, status: take.status, isRejected: take.isRejected, origin: take.origin, createdAt: take.createdAt,
                groupID: take.groupID, groupIndex: take.groupIndex, groupSize: take.groupSize, path: take.path, hasTile: !!take.tile,
                durationSec: take.engine && take.engine.duration > 0 ? take.engine.duration : take.runwaySource?.duration,
                ratings: take.ratings, memo: take.memo, agentMemo: take.agentMemo, engine: take.engine, runwaySource: take.runwaySource, cost: take.cost, draftOf: take.draftOf,
                approval: take.approval ? { via: take.approval.via, isAutoPolicy: take.approval.isAutoPolicy === true, approvedAt: take.approval.approvedAt } : undefined,
                job: take.job ? { progress: take.job.progress, queuePosition: take.job.queuePosition, engineStatus: take.job.engineStatus, error: take.job.error?.message, submittedAt: take.job.submittedAt, completedAt: take.job.completedAt } : undefined,
                ...(takeID ? { sentPrompt: take.sentPrompt, sentReferences: take.sentReferences } : {}),
            })), offset, limit),
        });
    });

    // ---- 参照とプロンプト ----

    server.registerTool('search_references', {
        description: '名前と説明文で参照を検索します。projectID を指定すると作品の参照と共有ライブラリ、省略すると共有ライブラリを検索します。path は作品ルートからのパスです。',
        inputSchema: { projectID: sessionInput.projectID.optional(), query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, query, offset, limit }) => textResult(page(await operations.searchReferences(query, projectID), offset, limit)));

    server.registerTool('save_reference_description', {
        description: `参照ファイルに説明文を付けます (search_references の検索対象になります)。projectID を省略したときは作品ルートからのパスで指定してください。${pathNote}`,
        inputSchema: { projectID: sessionInput.projectID.optional(), path: z.string().min(1), description: z.string() },
    }, async ({ projectID, path, description }) => {
        const rootPath = projectID ? (await operations.resolveProjectPath(projectID, path)).rootPath : path;
        await operations.saveReferenceDescription(rootPath, description);
        return textResult({ message: '参照の説明を保存しました。', rootPath });
    });

    server.registerTool('list_prompt_blocks', {
        description: '共有ライブラリの定型文ブロックを一覧します。save_prompt_draft の全文に {{block:名前}} の行を書くと、そのブロックをプロンプトに配置できます。',
        inputSchema: {}, annotations: readOnly,
    }, async () => textResult((await operations.listBlocks()).map((block) => ({
        id: block.id, name: block.name, usageCount: block.usageCount, updatedAt: block.updatedAt,
        // ブロックの中の参照はファイルの身元で指すので、読めるようにファイル名で示す
        text: block.content.paragraphs.map((paragraph) => paragraph.map((inline) => inline.type === 'text' ? inline.text : `@(${'path' in inline ? inline.path.split('/').at(-1) : '参照'})`).join('')).join('\n'),
    }))));

    server.registerTool('save_prompt_draft', {
        description: 'セッションの下書きに、プロンプト・参照の並び・生成の設定のうち指定したものだけを保存します。prompt は PromptDoc (segments) か全文で、全文の @Image 1 / @Video 1 / @Audio 1 は参照の種類ごとの番号として refId に変換し、{{block:名前}} の行は定型文ブロックとして配置します (get_session の promptText をそのまま編集して戻すと、人が配置したブロックとその書き換えを保てます)。prompt・references・engine (エンジン・モデル・解像度・縦横比・尺など) は省略すると現在の値を使い、engine は能力表で選べる組み合わせか検証します。保存した下書きは人が開いている画面にそのまま反映されます。生成や課金は行いません。',
        inputSchema: { ...sessionInput, prompt: z.union([z.string(), compositionSchema.shape.prompt]).optional(), references: compositionSchema.shape.references.optional(), engine: compositionSchema.shape.engine.optional() },
    }, async ({ projectID, sessionID, prompt, references, engine }) => {
        const session = await operations.savePromptDraft(projectID, sessionID, prompt, references, engine);
        return textResult({ message: 'プロンプトの下書きを保存しました。', sessionID: session.id, engine: session.draft.engine });
    });

    server.registerTool('edit_session_references', {
        description: `下書きの参照の並びを、ファイルの身元や refId を組み立てずに編集します。removeRefIds で外す → order (外した後に残るすべての refId) で並べ替える → appendPaths のファイルを末尾へ追加する、の順に1回で適用します。includeAudio は refId か参照のパスをキーにして、参照動画の音声をエンジンへ渡すか (false で映像だけ) を設定します。プロンプトで使っている参照は外せません。${pathNote} 返す references の label がプロンプトで使う番号です。`,
        inputSchema: { ...sessionInput, appendPaths: z.array(z.string().min(1)).optional(), removeRefIds: z.array(z.string().uuid()).optional(), order: z.array(z.string().uuid()).optional(), includeAudio: z.record(z.string(), z.boolean()).optional() },
    }, async ({ projectID, sessionID, appendPaths, removeRefIds, order, includeAudio }) => {
        const session = await operations.editReferences(projectID, sessionID, { appendPaths, removeRefIds, order, includeAudio });
        return textResult({ message: '参照の並びを更新しました。', references: numberedReferences(session) });
    });

    // ---- 生成 ----

    server.registerTool('estimate_generation', {
        description: '生成を投入せずに、日本円の見積もり (estimatedJpy)・クレジット・課金の有無・接続状態、送信する全文と文字数、固定される入力 (composition)、自律生成ポリシーの判定 (autoPolicy: 投入できるか・理由・残りの枠)、今月の利用額、このセッションの種類で選べる全モデルの能力表 (capabilities) を返します。composition 省略時は保存済みの下書き、draftTakeID 指定時はその下書きテイクの本生成を見積もります。入力が能力表や参照の上限に合わないときは理由を返します。',
        inputSchema: { ...sessionInput, composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional() }, annotations: readOnly,
    }, async ({ projectID, sessionID, composition, draftTakeID }) => {
        const session = (await operations.openProject(projectID, { includeTileMetadata: false })).sessions.find((item) => item.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。');
        const quote = await operations.estimateGeneration(projectID, sessionID, composition, draftTakeID, session);
        const size = session.kind === 'image' ? quote.composition.engine.imageCount ?? 1 : 1;
        const decision = evaluateAutoPolicy(session, quote.composition.engine.engineId, { takes: size, credits: quote.cost.credits ?? 0, jpy: quote.cost.estimatedJpy }, quote.capabilities.engineLabel);
        return textResult({
            estimatedJpy: quote.cost.estimatedJpy, credits: quote.cost.credits, usd: quote.cost.usd, isBillable: quote.capabilities.isBillable,
            isConnected: quote.capabilities.isConnected, unavailableReason: quote.capabilities.unavailableReason,
            sentPrompt: quote.sentPrompt, characterCount: quote.characterCount, promptMaxChars: quote.capabilities.promptMaxChars, composition: quote.composition,
            autoPolicy: { isAllowed: decision.isAllowed, reason: decision.isAllowed ? undefined : decision.reason, remaining: decision.remaining },
            monthlyUsage: await operations.monthlyUsage(), capabilities: operations.generationCapabilities(session.kind),
        });
    });

    server.registerTool('reserve_generation', {
        description: '生成を承認待ちに予約します。有料・無料とも投入されず、人が画面で内容と日本円の見積もりを確認して投入します。composition 省略時は保存済みの下書き、draftTakeID 指定時はその下書きテイクの本生成を予約します。',
        inputSchema: { ...sessionInput, composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional(), clientRequestId: z.string().uuid().optional().describe('同じ予約を再送するときに使う同一の ID') },
    }, async ({ projectID, sessionID, composition, draftTakeID, clientRequestId }) => {
        const take = await operations.reserveGeneration(projectID, sessionID, { composition, draftTakeID, clientRequestId });
        return textResult({ message: '承認待ちに予約しました。人が画面で確認して投入してください。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost });
    });

    server.registerTool('submit_generation', {
        description: 'セッションの自律生成ポリシーの枠内で、承認待ちに止めずに生成を待ち行列へ入れます。ポリシーが無効・提供元が許可されていない・本数やクレジットや金額の上限か今月の上限を超えるときは、理由 (error) と残りの枠 (remaining) を返して投入しません。先に estimate_generation で判定を確認できます。composition 省略時は保存済みの下書き、draftTakeID 指定時はその下書きテイクの本生成です。完了は get_session の status で確認し、view_media で検品してください。',
        inputSchema: { ...sessionInput, composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional(), clientRequestId: z.string().uuid().optional().describe('同じ投入を再送するときに使う同一の ID') },
    }, async ({ projectID, sessionID, composition, draftTakeID, clientRequestId }) => {
        try {
            const take = await operations.submitAutonomousGeneration(projectID, sessionID, { composition, draftTakeID, clientRequestId, via: 'mcp' });
            return textResult({ message: '自律生成ポリシーの枠内で、生成を待ち行列に追加しました。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost });
        } catch (error) {
            // ポリシーの枠を超えたときは、残りの枠を読める形で返す
            const remaining = (error as { remaining?: unknown }).remaining;
            if (remaining === undefined) throw error;
            return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Error ? error.message : String(error), remaining }) }] };
        }
    });

    server.registerTool('resume_generation', {
        description: '保存済みのジョブ ID で生成結果の取得を再開します。受付不明の ModelArk・fal.ai・Runway では、提供元の履歴で確認したジョブ ID (Runway は生成 ID またはアセット ID) を指定してください。新規の生成は行いません。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid(), providerJobId: z.string().trim().min(1).optional() },
    }, async ({ projectID, sessionID, takeID, providerJobId }) => {
        await operations.resumeGeneration(projectID, sessionID, takeID, providerJobId);
        return textResult({ message: '生成結果の取得を再開しました。', takeID });
    });

    server.registerTool('cancel_generation', {
        description: 'まだ投入していない生成を取り消します。取り消せるのは承認待ちの予約と、自律生成ポリシーで待ち行列に入れたテイクだけで、人が承認した投入は取り消せません。画像の同時生成は組ごと取り消します。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid() },
    }, async ({ projectID, sessionID, takeID }) => {
        await operations.cancelGeneration(projectID, sessionID, takeID, (take) => {
            // 人が画面で承認した投入は、人の判断を MCP が覆さないよう取り消さない
            if (take.status === 'reserved' || (take.status === 'queued' && take.approval?.isAutoPolicy === true)) return;
            throw new Error('人が承認した投入は MCP から取り消せません。取り消すときは承認待ちの画面から人に操作してもらってください。');
        });
        return textResult({ message: '投入前の生成を取り消しました。' });
    });

    server.registerTool('get_session_auto_policy', {
        description: 'セッションの自律生成ポリシーと、提供元 (エンジン ID) ごとの消費量 (未完了分を含む本数・クレジット・円) と残りの枠、今月の利用額を返します。ポリシーの変更は安全のため人がセッション画面から行います。',
        inputSchema: sessionInput, annotations: readOnly,
    }, async ({ projectID, sessionID }) => textResult(await operations.readSessionAutoPolicy(projectID, sessionID)));

    // ---- テイクの選別と確認 ----

    server.registerTool('rate_takes', {
        description: '複数テイクの映像を1〜5、音声を1〜3で評価します。null は評価の解除です。返る operationId を undo_take_operation に渡すと、この操作 (全件) だけを取り消せます。',
        inputSchema: { ...sessionInput, takeIDs: takeIDsInput, ratings: ratingChangeSchema },
    }, async ({ projectID, sessionID, takeIDs, ratings }) => {
        const session = await operations.rateTakes(projectID, sessionID, takeIDs, ratings);
        return textResult({ message: 'テイクの評価を変更しました。', count: new Set(takeIDs).size, operationId: session.operationId });
    });

    server.registerTool('set_rejected', {
        description: '複数テイクをまとめて不採用 (isRejected: true)、または採用に戻します (false)。ファイルとタイルを一緒に移します。返る operationId を undo_take_operation に渡すと全件を取り消せます。',
        inputSchema: { ...sessionInput, takeIDs: takeIDsInput, isRejected: z.boolean() },
    }, async ({ projectID, sessionID, takeIDs, isRejected }) => {
        const session = await operations.setRejected(projectID, sessionID, takeIDs, isRejected);
        return textResult({ message: isRejected ? 'テイクを不採用にしました。' : 'テイクを採用に戻しました。', count: new Set(takeIDs).size, operationId: session.operationId });
    });

    server.registerTool('save_take_memo', {
        description: 'テイクのエージェントの感想 (agentMemo) を保存します (空文字で消去)。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid(), memo: z.string().describe('エージェントの感想') },
    }, async ({ projectID, sessionID, takeID, memo }) => {
        await operations.saveTakeMemo(projectID, sessionID, takeID, memo, 'agentMemo');
        return textResult({ message: 'エージェントの感想を保存しました。' });
    });

    server.registerTool('undo_take_operation', {
        description: 'rate_takes・set_rejected が返した operationId の操作だけを取り消します (直近10操作まで)。人が並行して行った操作を戻さないよう、operationId は必須です。',
        inputSchema: { ...sessionInput, operationId: z.string().uuid() },
    }, async ({ projectID, sessionID, operationId }) => {
        await operations.undoTakeOperation(projectID, sessionID, operationId);
        return textResult({ message: 'テイクの操作を元に戻しました。' });
    });

    server.registerTool('view_media', {
        description: `画像を MCP の画像として返します (1回4件まで、縦横1600ピクセル以内の JPEG)。take は動画テイクならタイル画像 (フレームを左上から右へ、行ごとに並べたもの) と各フレームの動画内の秒 (frameTimes)、画像テイクなら画像そのもの。file は作品か Library の画像 (${pathNote})。material-job は素材ツールの保存前の結果画像 (file 省略時は確認用の画像か主な結果)。透過部分は灰色で表示します。1件の失敗は error として返し、ほかの件は表示します。`,
        inputSchema: {
            projectID: sessionInput.projectID,
            items: z.array(z.discriminatedUnion('kind', [
                z.object({ kind: z.literal('take'), sessionID: z.string().uuid(), takeID: z.string().uuid() }),
                z.object({ kind: z.literal('file'), path: z.string().min(1) }),
                z.object({ kind: z.literal('material-job'), jobID: z.string().uuid(), file: z.string().optional() }),
            ])).min(1).max(4),
        },
        annotations: readOnly,
    }, async ({ projectID, items }) => {
        let sessions: SessionView[] | undefined;
        const content: CallToolResult['content'] = [];
        let failureCount = 0;
        // 画像を1件ずつ縮小し、同時に展開する画像を1枚にする
        for (const item of items) {
            try {
                if (item.kind === 'take') {
                    sessions ??= (await operations.openProject(projectID)).sessions;
                    const session = sessions.find((entry) => entry.id === item.sessionID);
                    if (!session) throw new Error('セッションが見つかりません。');
                    const preview = await operations.readTakePreview(session, item.takeID);
                    const take = session.takes.find((entry) => entry.id === item.takeID)!;
                    content.push({ type: 'text', text: JSON.stringify({ ...item, number: take.number, source: preview.source, frameTimes: preview.frameTimes }) }, { type: 'image', mimeType: 'image/jpeg', data: preview.data.toString('base64') });
                } else if (item.kind === 'file') {
                    const { rootPath, projectPath } = await operations.resolveProjectPath(projectID, item.path);
                    const data = await operations.readImagePreview(rootPath);
                    content.push({ type: 'text', text: JSON.stringify({ kind: item.kind, path: projectPath ?? rootPath, rootPath }) }, { type: 'image', mimeType: 'image/jpeg', data: data.toString('base64') });
                } else {
                    const preview = await operations.materials.resultPreview(projectID, item.jobID, item.file);
                    content.push({ type: 'text', text: JSON.stringify({ ...item, file: preview.name }) }, { type: 'image', mimeType: 'image/jpeg', data: preview.data.toString('base64') });
                }
            } catch (error) {
                failureCount++;
                content.push({ type: 'text', text: JSON.stringify({ ...item, error: error instanceof Error ? error.message : String(error) }) });
            }
        }
        return { content, ...(failureCount === items.length ? { isError: true } : {}) };
    });

    server.registerTool('extract_frame', {
        description: `動画の指定時刻のフレームを元の解像度の PNG で切り出して保存します。source は生成テイク (kind: take) か作品内の動画ファイル (kind: video、${pathNote})。destination は作品の 02_Reference/<種類> ({ projectID, kind: Location・Look・Motion・Other }) か、ライブラリのキャラクター ({ character, kind: Capture・Face・Outfit・Sheet・Look }、テイクのときだけ) です。`,
        inputSchema: {
            projectID: sessionInput.projectID,
            source: z.discriminatedUnion('kind', [
                z.object({ kind: z.literal('take'), sessionID: z.string().uuid(), takeID: z.string().uuid() }),
                z.object({ kind: z.literal('video'), path: z.string().min(1) }),
            ]),
            seconds: z.number().nonnegative(), destination: uploadDestinationSchema,
        },
    }, async ({ projectID, source, seconds, destination }) => {
        let rootPath: string;
        // 生成テイクは身元を照合して切り出し、作品内の動画は Vコンテと同じ切り出しで作品の参照フォルダへ保存する
        if (source.kind === 'take') rootPath = (await operations.captureFrame(projectID, source.sessionID, source.takeID, seconds, destination)).path;
        else {
            if (!('projectID' in destination) || destination.projectID !== projectID) throw new Error('作品内の動画のフレームは、同じ作品の 02_Reference にだけ保存できます。destination に { projectID, kind } を指定してください。');
            const { projectPath } = await operations.resolveProjectPath(projectID, source.path);
            if (!projectPath) throw new Error('作品フォルダ内の動画を指定してください。');
            rootPath = (await operations.vcon.captureVideoFrame(projectID, projectPath, seconds, destination.kind)).path;
        }
        return textResult({ message: 'このフレームを画像として保存しました。', ...await pathsOf(projectID, rootPath), name: rootPath.split('/').at(-1) });
    });

    // ---- Vコンテ ----

    server.registerTool('get_vcon', {
        description: 'Vコンテ (03_Previs/VCon.json) を返します。BGM などの音声トラック、カット列 (尺・字コンテ・仮セリフ・モード・紐づくセッション・採用テイク)、カットへ紐づく完成動画アイテム (videoItems: cutId・offsetInCutSec・filePath・inSec・outSec)、キャラクターの上書きを含みます。cutIds でカットと所属動画アイテムを絞れます。キーフレーム (frames) は includeFrames: true のとき (cutIds 指定時の既定) だけ返し、それ以外は frameCount だけ返します。cutTimings は各カットの Vコンテ上の開始・終了秒、missingFiles は見つからない素材の作品内パスです。save_vcon に渡す vcon は、cutIds なし・includeFrames: true で取得してください。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1).optional(), includeFrames: z.boolean().optional() }, annotations: readOnly,
    }, async ({ projectID, cutIds, includeFrames }) => {
        const view = await operations.vcon.read(projectID);
        const unknown = (cutIds ?? []).filter((id) => !view.vcon.cuts.some((cut) => cut.id === id));
        if (unknown.length) throw new Error(`カット ${unknown.join('・')} が見つかりません。get_vcon で全カットを確認してください。`);
        const timings = view.vcon.cuts.length ? cutTimings(view.vcon).map(({ cut, startSec, endSec }) => ({ cutId: cut.id, title: cut.title, startSec, endSec })) : [];
        const shouldIncludeFrames = includeFrames ?? cutIds !== undefined;
        const cuts = view.vcon.cuts.filter((cut) => !cutIds || cutIds.includes(cut.id));
        const videoItems = view.vcon.videoItems.filter((item) => !cutIds || cutIds.includes(item.cutId));
        return textResult({
            ...view, vcon: { ...view.vcon, cuts: shouldIncludeFrames ? cuts : cuts.map(({ frames, ...cut }) => ({ ...cut, frameCount: frames.length })), videoItems },
            cutTimings: timings.filter((timing) => !cutIds || cutIds.includes(timing.cutId)), totalDurationSec: timings.at(-1)?.endSec ?? 0,
        });
    });

    server.registerTool('save_vcon', {
        description: 'Vコンテ全体を保存します。get_vcon (cutIds なし・includeFrames: true) で取得した vcon を編集して渡してください。素材のパス (filePath) は作品フォルダからの相対パスです。カット1つの編集は upsert_vcon_cut、fps・解像度・BPM・音声トラック・キャラクターの上書きは update_vcon_settings の方が安全です。',
        inputSchema: { projectID: sessionInput.projectID, vcon: vconSchema },
    }, async ({ projectID, vcon }) => {
        const saved = await operations.vcon.save(projectID, vcon);
        return textResult({ message: 'Vコンテを保存しました。', cutCount: saved.cuts.length });
    });

    server.registerTool('update_vcon_settings', {
        description: 'カット列を上書きせずに Vコンテの設定を更新します。fps・resolution・bpm (null で解除)・bpmOffsetSec は指定したものだけ変えます。audioTracks.upsert は id が一致するトラックの指定項目だけを上書きし、id がないか見つからなければ追加します (新規は filePath が必須、outSec 省略時は素材の尺)。audioTracks.remove は id で削除します。characterOverrides はキャラクター名ごとに、この作品だけの身長・頭身・識別色・説明を上書きします。素材のパスは作品フォルダからのパスです。',
        inputSchema: { projectID: sessionInput.projectID, ...vconSettingsInputSchema.shape, characterOverrides: z.record(z.string().min(1), characterPatchSchema).optional() },
    }, async ({ projectID, characterOverrides, ...settings }) => {
        const hasSettings = Object.values(settings).some((value) => value !== undefined);
        let vcon = hasSettings ? await operations.vcon.updateSettings(projectID, settings) : undefined;
        for (const [name, patch] of Object.entries(characterOverrides ?? {})) vcon = await operations.vcon.setCharacterOverride(projectID, name, patch);
        if (!vcon) throw new Error('変更する設定を指定してください。');
        return textResult({ message: 'Vコンテの設定を保存しました。', fps: vcon.fps, resolution: vcon.resolution, bpm: vcon.bpm, bpmOffsetSec: vcon.bpmOffsetSec, audioTracks: vcon.audioTracks, characterOverrides: vcon.characterOverrides });
    });

    server.registerTool('upsert_vcon_cut', {
        description: 'カットを追加するか、同じ id のカットへ指定した項目だけを上書きします。id を省略すると新しいカットを作ります (durationSec が必須)。index で挿入・移動の位置を指定できます。mode は blank・text (字コンテ)・2d・3d (worldId でワールドを指定)・video (videoSource で作品内の動画の inSec〜outSec を当てる) です。linkedSessionIds を変えると、セッション側の紐づけも揃えます。',
        inputSchema: { projectID: sessionInput.projectID, cut: vconCutInputSchema, index: z.number().int().nonnegative().optional() },
    }, async ({ projectID, cut, index }) => {
        const result = await operations.vcon.upsertCut(projectID, cut, index);
        return textResult({ message: 'カットを保存しました。', cut: result.cut, index: result.vcon.cuts.findIndex((item) => item.id === result.cut.id) });
    });

    server.registerTool('delete_vcon_cut', {
        description: 'Vコンテからカットを削除し、紐づいていたセッションの紐づけからも外します。セッションとテイクのファイルは削除しません。',
        inputSchema: { projectID: sessionInput.projectID, cutId: z.string().min(1) },
    }, async ({ projectID, cutId }) => {
        const vcon = await operations.vcon.deleteCut(projectID, cutId);
        return textResult({ message: 'カットを削除しました。', cutCount: vcon.cuts.length });
    });

    server.registerTool('reorder_vcon_cuts', {
        description: 'カットを並べ替えます。cutIds には全カットの id を新しい順に並べてください。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)) },
    }, async ({ projectID, cutIds }) => {
        await operations.vcon.reorderCuts(projectID, cutIds);
        return textResult({ message: 'カットを並べ替えました。' });
    });

    server.registerTool('link_cut_session', {
        description: 'カットとセッションを紐づけ (isLinked: true)、または解除します (false)。VCon.json と Session.json の両方を揃えます。紐づけたセッションのテイクは assign_take_to_cuts でカットへ当て込めます。',
        inputSchema: { projectID: sessionInput.projectID, cutId: z.string().min(1), sessionID: z.string().uuid(), isLinked: z.boolean() },
    }, async ({ projectID, cutId, sessionID, isLinked }) => {
        await operations.vcon.setCutSessionLink(projectID, cutId, sessionID, isLinked);
        return textResult({ message: isLinked ? 'セッションをカットへ紐づけました。' : 'セッションの紐づけを解除しました。' });
    });

    server.registerTool('assign_take_to_cuts', {
        description: '完了した動画テイクを、そのセッションに紐づくカットへ完成動画アイテム (videoItems) として当て込みます。カットの範囲から作ったセッションは作成時の区間でテイクを切り分けて各カットへ、それ以外は各カットへテイク全体を当て込み、アイテムがカットより長い場合は所属カットの後ろを自動で引き伸ばします。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid() },
    }, async ({ projectID, sessionID, takeID }) => {
        const result = await operations.vcon.assignTakeToCuts(projectID, sessionID, takeID);
        return textResult({ message: `このテイクを Vコンテの${result.updatedCutIds.length}カットに当て込みました。`, ...result });
    });

    server.registerTool('export_vcon_video', {
        description: '連続するカットの範囲 (cutIds 省略時は全カット) をサーバーで1本のプリビズ MP4 (Vコンテの fps と解像度) にして 03_Previs/Exports へ書き出します。動画のカットは素材、採用テイクのあるカットはそのテイク、それ以外は字コンテの文字・2D の構成の静止画になり、3D のカットは画面からの書き出しでだけ描画されます (サーバーではタイトルと説明の文字カード)。端数は黒で埋めて整数秒にします。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1).optional(), name: z.string().optional(), includeAudio: z.boolean().default(true) },
    }, async ({ projectID, cutIds, name, includeAudio }) => {
        const exported = await operations.vcon.exportRange(projectID, { cutIds, name, includeAudio });
        return textResult({ message: 'プリビズ動画を書き出しました。', ...exported });
    });

    server.registerTool('create_session_from_vcon_range', {
        description: '連続するカットの範囲 (合計2〜15秒の範囲) を参照動画にした動画の生成セッションを作り、カットと紐づけます。exportPath (作品内の書き出し済み MP4) を省略するとサーバーで範囲を書き出しますが、サーバーの書き出しでは 3D のカットはタイトルと説明の文字カードになります。3D の構図を参照にしたいときは、画面で書き出した MP4 を exportPath に渡してください。下書きには、参照動画 (音声は渡さない設定) と、各カットの切り替わり秒数・字コンテ・仮セリフのメモが入ります。生成や課金は行いません。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1), name: z.string().optional(), exportPath: z.string().optional() },
    }, async ({ projectID, cutIds, name, exportPath }) => {
        const result = await operations.vcon.createSessionFromRange(projectID, { cutIds, name, exportPath });
        return textResult({ message: 'カットの範囲から生成セッションを作りました。', sessionID: result.session.id, name: result.session.name, exportPath: result.exportPath, cutTimings: result.cutTimings, engine: result.session.draft.engine });
    });

    server.registerTool('export_vcon_ymmp', {
        description: 'Vコンテを YMM4 のプロジェクト (.ymmp) の土台として 01_Project/<作品名>_VCon.ymmp へ書き出します (同名があれば連番を付け、既存のファイルは上書きしません)。上の段に音声トラック、下の段に各カットの採用動画を並べます。previsVideoPath (作品内の全体のプリビズ MP4) を渡すと、採用動画のないカットにその区間を当てます。渡さなければ仮のテキストを置きます。',
        inputSchema: { projectID: sessionInput.projectID, previsVideoPath: z.string().optional() },
    }, async ({ projectID, previsVideoPath }) => {
        const result = await operations.vcon.exportYmmp(projectID, { previsVideoPath });
        return textResult({ message: 'YMM4 のプロジェクトを書き出しました。', ...result });
    });

    server.registerTool('list_project_assets', {
        description: '作品内の動画・音声・画像の素材を一覧します (02_Reference・03_Previs/Exports・04_Media の生成テイク・Camera・Music・Voice・SoundEffect)。path は VCon.json に書く作品フォルダからのパス、rootPath は作品ルートからのパスで、素材ツール・参照の追加・view_media にはどちらも渡せます。',
        inputSchema: { projectID: sessionInput.projectID, kind: z.enum(['image', 'video', 'audio']).optional(), query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, kind, query, offset, limit }) => {
        const assets = await operations.vcon.listAssets(projectID);
        return textResult(page(assets.filter((asset) => (!kind || asset.kind === kind) && asset.path.toLocaleLowerCase().includes(query.toLocaleLowerCase())), offset, limit));
    });

    // ---- 3D ワールドとキャラクター ----

    server.registerTool('list_worlds', {
        description: '作品の 3D ワールド (03_Previs/Worlds/<ワールド>/World.json) を一覧します。',
        inputSchema: { projectID: sessionInput.projectID }, annotations: readOnly,
    }, async ({ projectID }) => textResult((await operations.vcon.listWorlds(projectID)).map((world) => ({ id: world.id, name: world.name, folder: world.folder, description: world.description, objectCount: world.objects.length, characterCount: world.characters.length }))));

    server.registerTool('get_world', {
        description: 'ワールドの World.json (光源・淡色の設定・オブジェクトの配置・登場キャラクター) を返します。.glb のパスはワールドのフォルダからの相対パス (Assets/xxx.glb) です。',
        inputSchema: { projectID: sessionInput.projectID, worldId: z.string().min(1) }, annotations: readOnly,
    }, async ({ projectID, worldId }) => textResult(await operations.vcon.readWorld(projectID, worldId)));

    server.registerTool('save_world', {
        description: 'ワールドを保存します。id を省略するか見つからなければ、name のフォルダを作って新しいワールドにします。.glb は 03_Previs/Worlds/<フォルダ>/Assets/ に置き、objects の assetPath に Assets/xxx.glb で指定してください。',
        inputSchema: { projectID: sessionInput.projectID, world: worldSchema.omit({ schemaVersion: true, id: true }).extend({ id: z.string().optional() }) },
    }, async ({ projectID, world }) => {
        const saved = await operations.vcon.saveWorld(projectID, world);
        return textResult({ message: 'ワールドを保存しました。', id: saved.id, folder: saved.folder });
    });

    server.registerTool('list_characters', {
        description: '共有ライブラリのキャラクターと、その Character.json (身長 cm・頭身・識別色・基本説明) を一覧します。isSaved が false のキャラクターは既定値です。作品だけの上書きは get_vcon の characterOverrides にあります。',
        inputSchema: {}, annotations: readOnly,
    }, async () => textResult(await operations.vcon.listCharacters()));

    server.registerTool('save_character', {
        description: 'キャラクターの設定のうち指定した項目だけを変更します。projectID を省略すると共有ライブラリの Character.json (フォルダがなければ作る) を、指定するとその作品だけの上書き (Vコンテの characterOverrides) を保存します。',
        inputSchema: { name: z.string().min(1), character: characterPatchSchema, projectID: sessionInput.projectID.optional() },
    }, async ({ name, character, projectID }) => {
        if (projectID) return textResult({ message: '作品専用のキャラクター設定を保存しました。', characterOverride: (await operations.vcon.setCharacterOverride(projectID, name, character)).characterOverrides[name] });
        return textResult({ message: 'キャラクターを保存しました。', character: await operations.vcon.saveCharacter(name, character) });
    });

    // ---- 素材ツール ----

    server.registerTool('run_material_tool', {
        description: `素材ツールを実行します。tool が grid のときは paths (2枚以上の画像) を並べて1枚にし、1枚目の隣へすぐ保存します。image-ben3 / image-rmbg は画像、video-ben3 / video-rmbg は動画の背景を除去します。各ツール名の ben3 は BEN3、rmbg は RMBG 2.0 を使います。image-anime-matte はアニメ調の画像で、細い主線や毛先を残しつつ髪の輪の内側のような背景も抜いた透過 PNG を作ります (白背景素材向けに is_white_background を true にすると、キャラ内部の白を不透明のまま保ちつつ境界帯の白フチを輝度から透過して細い主線を残します)。image-color-deburn は生成画像で塗りに出る色ムラと横縞を均し、主線・瞳の描き込み・頬の赤みと透明度はそのまま残します。アルファが 240 を超えるほぼ不透明な画素だけを補正し、半透明と透明の画素は色も入力のまま返すので、背景を除去した画像に使うとキャラクターの塗りだけを整えられます (preset は standard か、陰影を残す弱めの gentle 、strength は 0〜1 の適用量)。image-anime-dehalo / video-anime-dehalo はアニメ調の画像・動画に対し、瞳や実写背景を壊さずに主線外側の白い縁 (ハロー) を抑え、暗沈みを持ち上げる逆ガンマと彩度復元・任意の主線茶灰化を行います (preset は day・night・reference、mask_mode は foreground で人物内のみ・full で全体、dehalo_strength 0〜1・edge_softness 0〜0.5・gamma 0.7〜1.2・saturation 0.8〜1.4・line_warmth 0〜0.5 を個別指定可能、動画は should_keep_audio で元音声を保持)。matanyone2・sam3・sam3-preview も動画用で、matanyone2 の use_anime_line_refinement を true にすると、アニメ調の動画で主線と髪の隙間を原寸のまま追いかけます (GPU メモリを多く使い、処理も遅くなります)。grid 以外は path の素材を Worker で処理する一時ジョブを作ります。list_material_jobs で完了を確認し、view_media で結果を見て、manage_material_job で保存か破棄をしてください。options は各キーの説明にある使えるツールのものだけを指定でき、省略したキーは既定値です。initialCutoutPath は matanyone2 の初期マスク画像です。${pathNote}`,
        inputSchema: {
            projectID: sessionInput.projectID, tool: z.enum(['grid', ...workerOptionsSchema.options.map((member) => member.shape.tool.value)] as [string, ...string[]]),
            path: z.string().optional(), paths: z.array(z.string()).optional(), options: materialOptionsInput.optional(), initialCutoutPath: z.string().optional(),
        },
    }, async ({ projectID, tool, path, paths, options, initialCutoutPath }) => {
        // 並べて1枚は Worker を使わずにその場で保存し、ほかのツールは一時ジョブを作る
        if (tool === 'grid') {
            if (!paths || paths.length < 2) throw new Error('並べて1枚にする画像を2枚以上 paths に指定してください。');
            const result = await operations.materials.composeGrid(projectID, paths);
            return textResult({ message: '画像を並べて1枚に保存しました。', ...await pathsOf(projectID, result.path), name: result.name });
        }
        if (!path) throw new Error('処理する素材を path に指定してください。');
        // ほかのツールの設定キーは、Worker の厳密な検証より先に分かる理由で断る
        const invalidKeys = Object.entries(options ?? {}).filter(([key, value]) => value !== undefined && !materialOptionKeys.get(key)?.tools.includes(tool)).map(([key]) => key);
        if (invalidKeys.length) throw new Error(`${tool} では ${invalidKeys.join('・')} を指定できません。使えるキーは ${[...materialOptionKeys].filter(([, entry]) => entry.tools.includes(tool)).map(([key]) => key).join('・') || 'ありません'} です。`);
        const job = await operations.materials.execute(projectID, path, workerOptionsSchema.parse({ ...options, tool }), initialCutoutPath);
        return textResult({ message: '素材の処理を開始しました。list_material_jobs で完了を確認してください。', jobID: job.id, status: job.worker.status, input: await pathsOf(projectID, job.input.path), options: job.options });
    });

    server.registerTool('list_material_jobs', {
        description: 'Worker の稼働状態 (worker) と、作品の素材ツールの一時ジョブ (処理中・完了・失敗) を新しい順に一覧します。各ジョブは進捗 (progress 0〜1)・Worker のメッセージ・失敗の理由・結果ファイル名を含みます。完了したジョブは view_media で結果を確認し、manage_material_job で保存してください。',
        inputSchema: { projectID: sessionInput.projectID }, annotations: readOnly,
    }, async ({ projectID }) => {
        const [worker, jobs] = await Promise.all([operations.materials.health(), operations.materials.list(projectID)]);
        return textResult({
            worker,
            jobs: await Promise.all(jobs.map(async (job) => ({
                id: job.id, tool: job.options.tool, status: job.worker.status, progress: job.worker.progress, message: job.worker.message, error: job.worker.error,
                input: await pathsOf(projectID, job.input.path), files: job.files.map((file) => file.name), options: job.options, createdAt: job.createdAt, updatedAt: job.updatedAt,
            }))),
        });
    });

    server.registerTool('manage_material_job', {
        description: '素材ツールの一時ジョブを操作します。save は完了した結果を入力の隣に接尾辞付き (_ben3・_rmbg・_anime・_deburn・_dehalo・_matte・_cutout) で保存して来歴を記録し (結果が複数あるときは name でファイル名を指定)、cancel は処理中のジョブを取り消し、discard は完了・失敗・取消済みの一時結果を破棄します。',
        inputSchema: { projectID: sessionInput.projectID, jobID: z.string().uuid(), action: z.enum(['save', 'cancel', 'discard']), name: z.string().optional() },
    }, async ({ projectID, jobID, action, name }) => {
        // 保存・取り消し・破棄を、画面の素材ツールと同じ操作関数で行う
        if (action === 'save') {
            const result = await operations.materials.save(projectID, jobID, name);
            return textResult({ message: '処理した素材を入力の隣に保存しました。', ...await pathsOf(projectID, result.path) });
        }
        if (action === 'cancel') {
            const job = await operations.materials.cancel(projectID, jobID);
            return textResult({ message: '素材の処理の取り消しを要求しました。', status: job.worker.status });
        }
        await operations.materials.discard(projectID, jobID);
        return textResult({ message: '処理した素材の一時結果を破棄しました。' });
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
