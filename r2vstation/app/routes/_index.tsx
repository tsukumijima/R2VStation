export { projectsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { ProjectsLoaderData } from '~/.server/route-handlers';

/** 作品一覧の画面を差し込むための起点。
 * @returns 仮の画面
 */
export default function Index() {
    return (
        <main className="min-h-dvh p-6">
            <h1 className="text-xl font-bold">R2VStation</h1>
        </main>
    );
}
