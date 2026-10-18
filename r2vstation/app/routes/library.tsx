import { LibraryScreen } from '~/components/screens/LibraryScreen';

export { libraryLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { LibraryLoaderData } from '~/.server/route-handlers';

/**
 * ライブラリ (定型文ブロックとキャラクターの参照)
 *
 * @returns 画面
 */
export default function LibraryPage() {
    return <LibraryScreen />;
}
