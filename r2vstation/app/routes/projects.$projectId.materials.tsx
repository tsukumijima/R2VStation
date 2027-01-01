import { MaterialsScreen } from '~/components/screens/MaterialsScreen';

import type { ShouldRevalidateFunctionArgs } from 'react-router';

export { materialsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { MaterialsLoaderData } from '~/.server/route-handlers';

/**
 * フォルダを移ったり拡大表示を開閉したりしただけ (URL のクエリだけが変わった遷移) では loader を読み直さない。
 * フォルダの中身と拡大表示する素材は loader のデータから画面で引けるため。操作の後とファイルの変化の通知では読み直す。
 *
 * @param args 遷移の前後の URL と既定の判定
 * @returns loader を読み直すか
 */
export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
    if (formMethod === undefined && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) return false;
    return defaultShouldRevalidate;
}

/**
 * 素材ツール (作品と Library の素材の背景除去・切り抜き)
 *
 * @returns 画面
 */
export default function MaterialsPage() {
    return <MaterialsScreen />;
}
