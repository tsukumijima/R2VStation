import { z } from 'zod';

import { parseInput, readOnly, sessionInput, textResult, uuidString, type McpToolContext } from '~/.server/mcp/shared';
import { workerOptionsSchema } from '~/.server/worker';

/** 素材ツールの設定キーごとの、そのキーを使えるツール。Worker のスキーマ (workerOptionsSchema) から作る */
const materialOptionTools = new Map<string, string[]>();
for (const member of workerOptionsSchema.options) {
    for (const key of Object.keys(member.shape)) {
        if (key === 'tool') continue;
        materialOptionTools.set(key, [...materialOptionTools.get(key) ?? [], member.shape.tool.value]);
    }
}

/** 素材ツール (Worker の加工と画像の並べ替え) のツールを登録する。
 * @param context MCP リクエストの文脈
 */
export function registerMaterialTools({ server, operations, pathsOf }: McpToolContext): void {
    server.registerTool('run_material_tool', {
        description: 'grid は paths の画像を並べて保存し、ほかは path の素材を Worker で加工するジョブを作ります。',
        inputSchema: {
            projectID: sessionInput.projectID, tool: z.enum(['grid', ...workerOptionsSchema.options.map((member) => member.shape.tool.value)] as [string, ...string[]]),
            path: z.string().optional(), paths: z.array(z.string()).optional(),
            options: z.record(z.string(), z.unknown()).optional().describe('誤ったキーには使えるキーを返します'),
            initialCutoutPath: z.string().optional().describe('matanyone2 の初期マスク'),
        },
    }, async ({ projectID, tool, path, paths, options, initialCutoutPath }) => {
        // 並べて1枚は Worker を使わずにその場で保存し、ほかのツールは一時ジョブを作る
        if (tool === 'grid') {
            // grid に設定はないので、ほかのツールのつもりで渡した設定を黙って捨てずに断る
            if (Object.keys(options ?? {}).length > 0) throw new Error('grid には指定できる設定 (options) がありません。options を外してください。');
            if (!paths || paths.length < 2) throw new Error('並べて1枚にする画像を2枚以上 paths に指定してください。');
            const result = await operations.materials.composeGrid(projectID, paths);
            return textResult({ message: '画像を並べて1枚に保存しました。', ...await pathsOf(projectID, result.path), name: result.name });
        }
        if (!path) throw new Error('処理する素材を path に指定してください。');
        // 設定キーの書き間違い (strenght など) を黙って捨てて既定値で処理しないよう、そのツールで使えないキーは使えるキーを添えて断る
        const invalidKeys = Object.entries(options ?? {}).filter(([key, value]) => value !== undefined && !materialOptionTools.get(key)?.includes(tool)).map(([key]) => key);
        if (invalidKeys.length) throw new Error(`${tool} では ${invalidKeys.join('・')} を指定できません。使えるキーは ${[...materialOptionTools].filter(([, tools]) => tools.includes(tool)).map(([key]) => key).join('・') || 'ありません'} です。`);
        const job = await operations.materials.execute(projectID, path, parseInput(workerOptionsSchema, { ...options, tool }, 'options'), initialCutoutPath);
        return textResult({ message: '素材の処理を開始しました。list_material_jobs で完了を確認してください。', jobID: job.id, status: job.worker.status, input: await pathsOf(projectID, job.input.path), options: job.options });
    });

    server.registerTool('list_material_jobs', {
        description: 'Worker の状態と素材ツールのジョブの進捗・結果を新しい順に一覧します。',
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
        description: '素材ツールの結果を入力の隣に保存 (save)・取り消し (cancel)・破棄 (discard) します。',
        inputSchema: { projectID: sessionInput.projectID, jobID: uuidString, action: z.enum(['save', 'cancel', 'discard']), name: z.string().optional().describe('結果が複数のときのファイル名') },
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
}
