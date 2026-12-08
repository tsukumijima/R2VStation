import { redirect } from 'react-router';

import type { LoaderFunctionArgs } from 'react-router';


/**
 * 封印した Vコンテ画面の URL を、同じ作品のセッション一覧へ移す
 *
 * @param args loader の引数
 * @returns セッション一覧へのリダイレクト
 */
export function loader({ params }: LoaderFunctionArgs) {
    return redirect(`/projects/${encodeURIComponent(params.projectId ?? '')}`);
}
