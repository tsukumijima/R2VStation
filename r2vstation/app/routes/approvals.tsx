export { approvalsLoader as loader } from '~/.server/route-handlers';
export type { ApprovalsLoaderData } from '~/.server/route-handlers';

/** 承認画面の仮表示。
 * @returns 画面の起点
 */
export default function ApprovalsPage() { return <main>承認待ち</main>; }
