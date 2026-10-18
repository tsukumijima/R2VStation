import { MaterialsScreen } from '~/components/screens/MaterialsScreen';

export { materialsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { MaterialsLoaderData } from '~/.server/route-handlers';

/**
 * 素材ツール (作品と Library の素材の背景除去・切り抜き)
 *
 * @returns 画面
 */
export default function MaterialsPage() {
    return <MaterialsScreen />;
}
