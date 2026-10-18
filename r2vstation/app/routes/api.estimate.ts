import { z } from 'zod';

import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/** 保存された入力か下書きテイクの本生成を、画面の再取得なしで見積もる。
 * @param args loader の引数
 * @returns 通常の action と同じ見積もり結果
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
    return respond(async () => {
        const query = new URL(request.url).searchParams;
        const projectID = z.string().uuid().parse(query.get('projectID'));
        const sessionID = z.string().uuid().parse(query.get('sessionID'));
        const draftTakeID = z.string().uuid().optional().parse(query.get('draftTakeID') ?? undefined);
        const { operations } = context.get(backgroundServicesContext);
        const result = await operations.estimateGeneration(projectID, sessionID, undefined, draftTakeID);
        return Response.json({ ok: true, result }, { headers: { 'Cache-Control': 'no-store' } });
    });
}
