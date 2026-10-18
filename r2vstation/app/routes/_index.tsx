import { ProjectsScreen } from '~/components/screens/ProjectsScreen';

export { projectsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { ProjectsLoaderData } from '~/.server/route-handlers';

/**
 * 作品の一覧
 *
 * @returns 画面
 */
export default function Index() {
    return <ProjectsScreen />;
}
