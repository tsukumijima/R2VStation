import { SettingsScreen } from '~/components/screens/SettingsScreen';

export { settingsLoader as loader, operationsAction as action } from '~/.server/route-handlers';
export type { SettingsLoaderData } from '~/.server/route-handlers';

/**
 * アプリ全体の設定 (API キー・接続先・予算・フォルダ・外部ツール)
 *
 * @returns 画面
 */
export default function SettingsPage() {
    return <SettingsScreen />;
}
