import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

import { characterPatchSchema, compositionSchema, ratingChangeSchema, takeSchema, vconSchema, worldSchema } from '~/.server/schema';
import { uploadDestinationSchema } from '~/.server/ui-state';
import { vconCutInputSchema } from '~/.server/vcon';
import { cutTimings } from '~/.server/vcon-export';
import { workerOptionsSchema } from '~/.server/worker';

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
        instructions: '作品とセッションを選び、参照の並びを確認してプロンプトを保存してください。生成は、人がセッション画面で設定した自律生成ポリシーの枠内なら submit_generation で即座に投入できます。自律生成ポリシー自体は安全のため画面から人だけが変更でき、MCP からは変更できません。枠がない・超えるときは人にセッション画面で枠を開けてもらうか、reserve_generation で予約して対象セッション画面から確認・投入してもらってください。映像は get_take_tiles の画像で確認できます。Vコンテ (get_vcon・upsert_vcon_cut など) は作品の主画面で、カットの範囲から生成セッションを作れます (create_session_from_vcon_range)。',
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

    server.registerTool('get_session_auto_policy', {
        description: 'セッションの自律生成ポリシーと、提供元 (エンジン ID) ごとの消費量 (未完了分を含む本数・クレジット・円) と残りの枠、今月の利用額を返します。ポリシーの変更は安全のため人がセッション画面から行います。',
        inputSchema: sessionInput, annotations: readOnly,
    }, async ({ projectID, sessionID }) => textResult(await operations.readSessionAutoPolicy(projectID, sessionID)));

    server.registerTool('submit_generation', {
        description: 'セッションの自律生成ポリシーの枠内で、承認待ちに止めずに生成を待ち行列へ入れます。ポリシーが無効・提供元が許可されていない・本数やクレジットや金額の上限か今月の上限を超えるときは、理由と残りの枠を返して投入しません。composition 省略時は保存済みの下書き、draftTakeID 指定時はその下書きテイクの本生成です。完了は get_session の status で確認し、get_take_tiles で検品してください。',
        inputSchema: { ...sessionInput, composition: compositionSchema.optional(), draftTakeID: z.string().uuid().optional() },
    }, async ({ projectID, sessionID, composition, draftTakeID }) => {
        const take = await operations.submitAutonomousGeneration(projectID, sessionID, { composition, draftTakeID, via: 'mcp' });
        return textResult({ message: '自律生成ポリシーの枠内で、生成を待ち行列に追加しました。', takeID: take.id, groupID: take.groupID, groupSize: take.groupSize, status: take.status, cost: take.cost });
    });

    server.registerTool('get_vcon', {
        description: 'Vコンテ (03_Previs/VCon.json) を返します。BGM などの音声トラック、カット列 (尺・字コンテ・仮セリフ・モード・キーフレーム・動画ソース・紐づくセッション・採用テイク)、キャラクターの上書きを含みます。cutTimings は各カットの Vコンテ上の開始・終了秒、missingFiles は見つからない素材の作品内パスです。',
        inputSchema: { projectID: sessionInput.projectID }, annotations: readOnly,
    }, async ({ projectID }) => {
        const view = await operations.vcon.read(projectID);
        const timings = view.vcon.cuts.length ? cutTimings(view.vcon).map(({ cut, startSec, endSec }) => ({ cutId: cut.id, title: cut.title, startSec, endSec })) : [];
        return textResult({ ...view, cutTimings: timings, totalDurationSec: timings.at(-1)?.endSec ?? 0 });
    });

    server.registerTool('save_vcon', {
        description: 'Vコンテ全体を保存します。get_vcon で取得した vcon を編集して渡してください。素材のパス (filePath) は作品フォルダからの相対パスです。カット1つの編集は upsert_vcon_cut の方が安全です。',
        inputSchema: { projectID: sessionInput.projectID, vcon: vconSchema },
    }, async ({ projectID, vcon }) => {
        const saved = await operations.vcon.save(projectID, vcon);
        return textResult({ message: 'Vコンテを保存しました。', cutCount: saved.cuts.length });
    });

    server.registerTool('upsert_vcon_cut', {
        description: 'カットを追加するか、同じ id のカットへ指定した項目だけを上書きします。id を省略すると新しいカットを作ります (durationSec が必須)。index で挿入・移動の位置を指定できます。mode は blank・text (字コンテ)・2d・3d (worldId でワールドを指定)・video (videoSource で作品内の動画の inSec〜outSec を当てる) です。',
        inputSchema: { projectID: sessionInput.projectID, cut: vconCutInputSchema, index: z.number().int().nonnegative().optional() },
    }, async ({ projectID, cut, index }) => {
        const result = await operations.vcon.upsertCut(projectID, cut, index);
        return textResult({ message: 'カットを保存しました。', cut: result.cut, index: result.vcon.cuts.findIndex((item) => item.id === result.cut.id) });
    });

    server.registerTool('delete_vcon_cut', {
        description: 'Vコンテからカットを削除します。紐づいたセッションとテイクのファイルは削除しません。',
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

    server.registerTool('export_vcon_video', {
        description: '連続するカットの範囲 (cutIds 省略時は全カット) をサーバーで1本のプリビズ MP4 (Vコンテの fps と解像度) にして 03_Previs/Exports へ書き出します。動画のカットは素材、採用テイクのあるカットはそのテイク、それ以外は字コンテの文字・2D の構成の静止画になり、3D のカットは画面からの書き出しでだけ描画されます。端数は黒で埋めて整数秒にします。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1).optional(), name: z.string().optional(), includeAudio: z.boolean().default(true) },
    }, async ({ projectID, cutIds, name, includeAudio }) => {
        const exported = await operations.vcon.exportRange(projectID, { cutIds, name, includeAudio });
        return textResult({ message: 'プリビズ動画を書き出しました。', ...exported });
    });

    server.registerTool('create_session_from_vcon_range', {
        description: '連続するカットの範囲 (合計15秒まで) を参照動画にした動画の生成セッションを作り、カットと紐づけます。exportPath (作品内の書き出し済み MP4) を省略すると、サーバーで範囲を書き出します。下書きには、参照動画 (音声は渡さない設定) と、各カットの切り替わり秒数・字コンテ・仮セリフのメモが入ります。生成や課金は行いません。',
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
        description: '作品内の動画・音声・画像の素材を一覧します (02_Reference・03_Previs/Exports・04_Media の生成テイク・Camera・Music・Voice・SoundEffect)。path は VCon.json に書く作品内パスです。',
        inputSchema: { projectID: sessionInput.projectID, kind: z.enum(['image', 'video', 'audio']).optional(), query: z.string().default(''), ...pageInput }, annotations: readOnly,
    }, async ({ projectID, kind, query, offset, limit }) => {
        const assets = await operations.vcon.listAssets(projectID);
        return textResult(page(assets.filter((asset) => (!kind || asset.kind === kind) && asset.path.toLocaleLowerCase().includes(query.toLocaleLowerCase())), offset, limit));
    });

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
        description: '共有ライブラリのキャラクターと、その Character.json (身長 cm・頭身・識別色・基本説明) を一覧します。isSaved が false のキャラクターは既定値です。',
        inputSchema: {}, annotations: readOnly,
    }, async () => textResult(await operations.vcon.listCharacters()));

    server.registerTool('save_character', {
        description: 'キャラクターの Character.json を保存します。指定した項目だけを変更し、フォルダがなければ作ります。作品だけの上書きは Vコンテの characterOverrides で行ってください。',
        inputSchema: { name: z.string().min(1), character: characterPatchSchema },
    }, async ({ name, character }) => textResult({ message: 'キャラクターを保存しました。', character: await operations.vcon.saveCharacter(name, character) }));

    server.registerTool('extract_take_frame', {
        description: 'テイクの指定時刻のコマを元の解像度の PNG で切り出し、参照の置き場 (作品の 02_Reference/<種類> か、ライブラリのキャラクターの種類) へ保存します。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid(), seconds: z.number().nonnegative(), destination: uploadDestinationSchema },
    }, async ({ projectID, sessionID, takeID, seconds, destination }) => textResult({ message: 'このコマを画像として保存しました。', ...await operations.captureFrame(projectID, sessionID, takeID, seconds, destination) }));

    server.registerTool('run_material_tool', {
        description: '素材ツールを実行します。tool が grid のときは paths (2枚以上の画像、作品ルートからの相対パス) を並べて1枚にしてすぐ保存します。それ以外 (image-rmbg・video-rmbg・matanyone2・sam3・sam3-preview) は path の素材を Worker で処理する一時ジョブを作り、list_material_jobs で完了を確認して save_material_result で保存します。options にはツールごとの設定を渡せます (省略時は既定値)。',
        inputSchema: { projectID: sessionInput.projectID, tool: z.enum(['grid', 'image-rmbg', 'video-rmbg', 'matanyone2', 'sam3', 'sam3-preview']), path: z.string().optional(), paths: z.array(z.string()).optional(), options: z.record(z.string(), z.unknown()).optional(), initialCutoutPath: z.string().optional() },
    }, async ({ projectID, tool, path, paths, options, initialCutoutPath }) => {
        // 並べて1枚は Worker を使わずにその場で保存し、ほかのツールは一時ジョブを作る
        if (tool === 'grid') {
            if (!paths || paths.length < 2) throw new Error('並べて1枚にする画像を2枚以上 paths に指定してください。');
            return textResult({ message: '画像を並べて1枚に保存しました。', result: await operations.materials.composeGrid(projectID, paths) });
        }
        if (!path) throw new Error('処理する素材を path に指定してください。');
        const job = await operations.materials.execute(projectID, path, workerOptionsSchema.parse({ ...options, tool }), initialCutoutPath);
        return textResult({ message: '素材の処理を開始しました。list_material_jobs で完了を確認してください。', jobID: job.id, status: job.worker.status });
    });

    server.registerTool('list_material_jobs', {
        description: '作品の素材ツールの一時ジョブ (処理中・完了・失敗) を一覧します。完了したジョブは save_material_result で入力の隣に保存できます。',
        inputSchema: { projectID: sessionInput.projectID }, annotations: readOnly,
    }, async ({ projectID }) => textResult((await operations.materials.list(projectID)).map((job) => ({ id: job.id, input: job.input.path, tool: job.options.tool, status: job.worker.status, files: job.files.map((file) => file.name) }))));

    server.registerTool('save_material_result', {
        description: '完了した素材ツールの結果を、入力の隣に suffix 付き (_rmbg・_matte・_cutout) で保存し、来歴を記録します。',
        inputSchema: { projectID: sessionInput.projectID, jobID: z.string().uuid(), name: z.string().optional() },
    }, async ({ projectID, jobID, name }) => textResult({ message: '処理した素材を入力の隣に保存しました。', result: await operations.materials.save(projectID, jobID, name) }));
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
