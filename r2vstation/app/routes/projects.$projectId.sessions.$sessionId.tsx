import { SessionScreen } from '~/components/screens/SessionScreen';

export { sessionLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { SessionLoaderData } from '~/.server/route-handlers';

/**
 * 生成画面 (セッション)
 *
 * @returns 画面
 */
export default function SessionPage() {
    return <SessionScreen />;
}
