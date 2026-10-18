import { SessionScreen } from '~/components/screens/SessionScreen';

export { projectLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { ProjectLoaderData } from '~/.server/route-handlers';

/**
 * 作品のホーム (セッションの一覧と、セッションを開く案内)
 *
 * @returns 画面
 */
export default function ProjectPage() {
    return <SessionScreen />;
}
