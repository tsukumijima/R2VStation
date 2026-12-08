import { z } from 'zod';

import { pathNote, readOnly, sessionInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { previsStudioFor } from '~/.server/previs';
import { characterPatchSchema } from '~/.server/schema';

/** 頻度が低く画面の操作で足りるツールを登録する。
 * Antigravity の ACP は MCP のツール定義の合計が 20,000 トークンを超えると大きいツールから無効化するため (google-antigravity/antigravity-cli#1530)、制作・検品・生成・素材加工・3D プリビズで使うツールの枠を確保するよう、server.ts の呼び出しをコメントアウトして封印している。
 * 操作関数は画面と共有しているので残し、ここも型検査の対象に保つ。
 * @param context MCP リクエストの文脈
 */
export function registerSealedTools({ server, operations }: McpToolContext): void {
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

    server.registerTool('list_characters', {
        description: '共有ライブラリのキャラクターと、その Character.json (身長 cm・頭身・識別色・基本説明) を一覧します。isSaved が false のキャラクターは既定値です。3D プリビズのワールドだけの上書きは get_previs_world の characterOverrides にあります。',
        inputSchema: {}, annotations: readOnly,
    }, async () => textResult(await previsStudioFor(operations).listCharacters()));

    server.registerTool('save_character', {
        description: '共有ライブラリのキャラクターの Character.json のうち、指定した項目だけを変更します (フォルダがなければ作ります)。3D プリビズのワールドだけで身長や頭身を変えるときは、save_previs_world の characterOverrides を使ってください。',
        inputSchema: { name: z.string().min(1), character: characterPatchSchema },
    }, async ({ name, character }) => textResult({ message: 'キャラクターを保存しました。', character: await previsStudioFor(operations).saveCharacter(name, character) }));

    server.registerTool('resume_generation', {
        description: '保存済みのジョブ ID で生成結果の取得を再開します。受付不明の ModelArk・fal.ai・Runway では、提供元の履歴で確認したジョブ ID (Runway は生成 ID またはアセット ID) を指定してください。新規の生成は行いません。',
        inputSchema: { ...sessionInput, takeID: uuidString, providerJobId: z.string().trim().min(1).optional() },
    }, async ({ projectID, sessionID, takeID, providerJobId }) => {
        await operations.resumeGeneration(projectID, sessionID, takeID, providerJobId);
        return textResult({ message: '生成結果の取得を再開しました。', takeID });
    });
}
