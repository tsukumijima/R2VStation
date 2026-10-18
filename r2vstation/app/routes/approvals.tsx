import { ApprovalsScreen } from '~/components/screens/ApprovalsScreen';

export { approvalsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { ApprovalsLoaderData } from '~/.server/route-handlers';

/**
 * 承認待ちと待ち行列
 *
 * @returns 画面
 */
export default function ApprovalsPage() {
    return <ApprovalsScreen />;
}
