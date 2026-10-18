import { SessionScreen } from '~/components/screens/SessionScreen';

export { sessionLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { TakeLoaderData } from '~/.server/route-handlers';

/**
 * 生成画面 (テイクを選んだ状態)
 *
 * @returns 画面
 */
export default function TakePage() {
    return <SessionScreen />;
}
