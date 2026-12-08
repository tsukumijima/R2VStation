import { z } from 'zod';

import { assertKnownKeys, parseInput, readOnly, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { previsShotInputSchema, previsStudioFor, previsWorldInputSchema } from '~/.server/previs';

/** 単独の 3D プリビズ (ワールドとショットの正本・静止画と深度画像の描画) のツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerPrevisTools({ server, operations, pathsOf }: McpToolContext): void {
    const previs = previsStudioFor(operations);
    const worldInput = { projectID: uuidString, worldId: z.string().min(1) };

    server.registerTool('list_previs_worlds', {
        description: '3D プリビズのワールドとショット・書き出しを一覧します。',
        inputSchema: { projectID: uuidString }, annotations: readOnly,
    }, async ({ projectID }) => textResult((await previs.listWorlds(projectID)).map((world) => ({
        id: world.id, name: world.name, folder: world.folder, description: world.description, objectCount: world.objects.length, characterCount: world.characters.length,
        shots: world.shots.map((shot) => ({ id: shot.id, name: shot.name, outputs: shot.outputs })), duplicateIdFolders: world.duplicateIdFolders,
    }))));

    server.registerTool('get_previs_world', {
        description: 'World.json と解決したキャラクターの外観を返します。',
        inputSchema: worldInput, annotations: readOnly,
    }, async ({ projectID, worldId }) => {
        const world = await previs.readWorld(projectID, worldId);
        return textResult({ ...world, resolvedCharacters: await previs.resolveCharacters(world) });
    });

    server.registerTool('save_previs_world', {
        description: 'ワールドの指定した項目だけを保存します。id がなければ新しく作ります。',
        inputSchema: {
            projectID: uuidString,
            world: z.record(z.string(), z.unknown()).describe('id・name・description・ambientLight・sunDirection・defaultOverrideColor・useFlatPrevisShading・objects (assetPath は Assets/xxx.glb、床は isFloor)・characters・characterOverrides'),
        },
    }, async ({ projectID, world }) => {
        // 書き間違えたキーを黙って捨てて保存済みの値のまま残さないよう、知らないキーは使えるキーを添えて断る
        assertKnownKeys(previsWorldInputSchema, world, 'world');
        const saved = await previs.saveWorld(projectID, parseInput(previsWorldInputSchema, world, 'world'));
        return textResult({ message: 'ワールドを保存しました。', id: saved.id, name: saved.name, folder: saved.folder, shotCount: saved.shots.length });
    });

    server.registerTool('upsert_previs_shot', {
        description: 'ショットを追加するか、同じ id のショットの指定した項目だけを更新します。',
        inputSchema: {
            ...worldInput,
            shot: z.record(z.string(), z.unknown()).describe('id・name・camera{position,target,fovMm,fStop,focusDistance,bokehStrength,exposureEv,panFocus,roll,aspect,verticalCorrection,clipNear}・objects・output{width,height}・depth{nearMeters,farMeters,excludeFloor}'),
        },
    }, async ({ projectID, worldId, shot }) => {
        // camera.focalLength のような書き間違いを既定値のまま保存しないよう、知らないキーは使えるキーを添えて断る
        assertKnownKeys(previsShotInputSchema, shot, 'shot');
        const saved = await previs.upsertShot(projectID, worldId, parseInput(previsShotInputSchema, shot, 'shot'));
        return textResult({ message: 'ショットを保存しました。', shot: saved });
    });

    server.registerTool('render_previs_shot', {
        description: 'ショットのカラーと深度 (手前が白) の PNG を 03_Previs/Exports へ書き出します。',
        inputSchema: { ...worldInput, shotId: z.string().min(1), force: z.boolean().optional() },
    }, async ({ projectID, worldId, shotId, force }, extra) => {
        const result = await previs.renderShot(projectID, worldId, shotId, { force, signal: extra.signal });
        const [color, depth] = await Promise.all([pathsOf(projectID, result.colorRootPath), pathsOf(projectID, result.depthRootPath)]);
        return textResult({
            message: result.isReused ? '同じ設定で描画済みの画像を返しました。' : 'ショットを描画して書き出しました。',
            color, depth, revision: result.revision, isReused: result.isReused, isShotUpdated: result.isShotUpdated,
        });
    });
}
