import { z } from 'zod';

import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/**
 * 作品と共有ライブラリから参照カタログを返すリソースルート。
 * セッション画面の初期表示では全件を走査せず、参照ピッカーを開いたときにここから取得する。
 *
 * @param args loader の引数
 * @returns 参照一覧の JSON 応答
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const url = new URL(request.url);
        const rawProjectId = url.searchParams.get('projectId');
        const projectID = rawProjectId !== null && rawProjectId !== '' ? z.string().uuid().parse(rawProjectId) : undefined;
        const query = url.searchParams.get('q') ?? '';
        const references = await operations.searchReferences(query, projectID);
        return { references };
    });
}
