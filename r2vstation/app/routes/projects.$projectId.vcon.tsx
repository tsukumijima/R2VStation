import { VConScreen } from '~/components/screens/VConScreen';

export { vconLoader as loader, vconAction as action } from '~/.server/route-handlers';
export type { VConLoaderData } from '~/.server/route-handlers';

/**
 * Vコンテ (作品の主画面: 字コンテ・絵コンテ・Vコンテ・3D プリビズ統合スタジオ)
 *
 * @returns 画面
 */
export default function VConPage() {
    return <VConScreen />;
}
