export { materialsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { MaterialsLoaderData } from '~/.server/route-handlers';

/** 素材ツール画面の仮表示。
 * @returns 画面の起点
 */
export default function MaterialsPage() { return <main>素材ツール</main>; }
