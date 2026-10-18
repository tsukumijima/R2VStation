export { libraryLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { LibraryLoaderData } from '~/.server/route-handlers';

/** ライブラリ画面の仮表示。
 * @returns 画面の起点
 */
export default function LibraryPage() { return <main>ライブラリ</main>; }
