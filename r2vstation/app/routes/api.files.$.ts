
import { serveFile } from '~/.server/media';
import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/** 作品ルート内のファイルを配信する。
 * @param args loader の引数
 * @returns Range 対応の応答
 */
export async function loader({ context, params, request }: LoaderFunctionArgs) {
    return respond(() => serveFile(context.get(backgroundServicesContext).config.projectsRoot, params['*'] ?? '', request));
}
