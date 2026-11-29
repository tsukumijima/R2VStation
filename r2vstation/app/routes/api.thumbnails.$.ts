import { z } from 'zod';

import { serveThumbnail } from '~/.server/media';
import { respond } from '~/.server/route-handlers';
import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';

/** 画像と動画のプレビューを返す。
 * @param args loader の引数
 * @returns JPEG の応答
 */
export async function loader({ context, params, request }: LoaderFunctionArgs) {
    const services = context.get(backgroundServicesContext);
    return respond(() => {
        const size = z.enum(['1600']).nullable().parse(new URL(request.url).searchParams.get('size'));
        return serveThumbnail(services.config.projectsRoot, services.cacheDirectory, params['*'] ?? '', services.operations.media, size === '1600' ? 1600 : undefined, request);
    });
}

