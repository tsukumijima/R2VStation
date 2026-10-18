export { sessionLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { TakeLoaderData } from '~/.server/route-handlers';

/** テイク画面の仮表示。
 * @returns 画面の起点
 */
export default function TakePage() { return <main>テイク</main>; }
