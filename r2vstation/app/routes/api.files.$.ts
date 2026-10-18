
import { serveFile } from '~/.server/media';
import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/** 作品ルート内のファイルを配信する。
 * @param args loader の引数
 * @returns Range 対応の応答
 */
export async function loader({ context, params, request }: LoaderFunctionArgs) {
    const { config, operations } = context.get(backgroundServicesContext);
    const query = new URL(request.url).searchParams;
    return respond(() => query.has('materialJobID')
        ? operations.materials.result(query.get('materialJobID') ?? '', query.get('file') ?? '', request)
        : serveFile(config.projectsRoot, params['*'] ?? '', request, operations.media));
}
