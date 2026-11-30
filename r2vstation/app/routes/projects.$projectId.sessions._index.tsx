import { redirect } from 'react-router';

import type { LoaderFunctionArgs } from 'react-router';

/**
 * `/projects/:projectId/sessions` への直接アクセスを作品ホーム (`/projects/:projectId`) へリダイレクトする
 *
 * @param args loader の引数
 * @returns 作品ホームへのリダイレクト応答
 */
export function loader({ params }: LoaderFunctionArgs) {
    const projectId = params.projectId;
    if (projectId === undefined || projectId === '') {
        return redirect('/');
    }
    return redirect(`/projects/${encodeURIComponent(projectId)}`);
}
