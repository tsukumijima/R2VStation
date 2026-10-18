export { sessionLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { SessionLoaderData } from '~/.server/route-handlers';

/** 生成画面の仮表示。
 * @returns 画面の起点
 */
export default function SessionPage() { return <main>セッション</main>; }
