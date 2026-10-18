
import { serveThumbnail } from '~/.server/media';
import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/** 画像と動画のプレビューを返す。
 * @param args loader の引数
 * @returns JPEG の応答
 */
export async function loader({ context, params }: LoaderFunctionArgs) {
    const services = context.get(backgroundServicesContext);
    return respond(() => serveThumbnail(services.config.projectsRoot, services.cacheDirectory, params['*'] ?? '', services.operations.media));
}
