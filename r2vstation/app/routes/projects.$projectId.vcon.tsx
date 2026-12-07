import { VConScreen } from '~/components/screens/VConScreen';

export { vconLoader as loader, vconAction as action } from '~/.server/route-handlers';
export type { VConLoaderData } from '~/.server/route-handlers';

/**
 * 字コンテ・絵コンテ・Vコンテ・3D プリビズをまとめて編集する画面。
 *
 * @returns 画面
 */
export default function VConPage() {
    return <VConScreen />;
}
