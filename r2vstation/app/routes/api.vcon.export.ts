import { z } from 'zod';

import { respond } from '~/.server/route-handlers';
import { snapshotDestinationSchema } from '~/.server/vcon';
import { backgroundServicesContext } from '~/context';

import type { ActionFunctionArgs } from 'react-router';
import type { RenderedCutPiece } from '~/.server/vcon-export';

const renderedMetaSchema = z.array(z.object({
    cutId: z.string().min(1),
    durationSec: z.number().positive(),
}));

/** Vコンテの書き出しを multipart で受け付ける。
 * - exportRange: カット範囲と画面で描画した 3D カット画像 (renderedMeta + renderedFrames) を合わせて MP4 にする
 * - saveSnapshot: 3D / 2D ステージの構図スナップ (file に PNG) を保存する
 * @param args action の引数
 * @returns 保存先と尺、または理由
 */
export async function action({ context, request }: ActionFunctionArgs) {
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const form = await request.formData();
        const intent = z.enum(['exportRange', 'saveSnapshot']).parse(form.get('intent'));
        const projectID = z.string().uuid().parse(form.get('projectID'));
        const name = z.string().optional().parse(form.get('name') ?? undefined);
        if (intent === 'saveSnapshot') {
            const file = form.get('file');
            if (!(file instanceof File)) throw new Error('保存する画像を送ってください。');
            const destination = snapshotDestinationSchema.parse(JSON.parse(z.string().parse(form.get('destination') ?? '{"type":"exports"}')));
            const result = await operations.vcon.saveSnapshot(projectID, new Uint8Array(await file.arrayBuffer()), destination, name);
            return { ok: true, message: `構図を ${result.name} として保存しました。`, result };
        }
        // ここから下は exportRange
        const cutIdsRaw = form.get('cutIds');
        const cutIds = cutIdsRaw === null ? undefined : z.array(z.string().min(1)).min(1).parse(JSON.parse(z.string().parse(cutIdsRaw)));
        const includeAudioRaw = form.get('includeAudio');
        const includeAudio = includeAudioRaw === null ? undefined : includeAudioRaw === 'true';
        const renderedCutPieces = new Map<string, RenderedCutPiece[]>();
        const metaRaw = form.get('renderedMeta');
        const renderedFiles = form.getAll('renderedFrames');
        if (metaRaw !== null) {
            const meta = renderedMetaSchema.parse(JSON.parse(z.string().parse(metaRaw)));
            if (meta.length !== renderedFiles.length || renderedFiles.some((file) => !(file instanceof File))) {
                throw new Error('描画済みフレームの情報と画像の枚数が一致しません。');
            }
            const buffers = await Promise.all((renderedFiles as File[]).map(async (file) => Buffer.from(await file.arrayBuffer())));
            meta.forEach((entry, index) => {
                const list = renderedCutPieces.get(entry.cutId) ?? [];
                list.push({ image: buffers[index], durationSec: entry.durationSec });
                renderedCutPieces.set(entry.cutId, list);
            });
        }
        const result = await operations.vcon.exportRange(projectID, { cutIds, name, includeAudio, renderedCutPieces });
        return { ok: true, message: `プリビズ動画を ${result.path} に書き出しました。`, result };
    });
}
