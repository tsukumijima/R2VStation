import { Button, HeroUIProvider } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useEffect, useSyncExternalStore } from 'react';
import {
    Links,
    Meta,
    Outlet,
    Scripts,
    ScrollRestoration,
    isRouteErrorResponse,
    useLoaderData,
    useRouteError,
    type MetaFunction,
    type ShouldRevalidateFunctionArgs,
} from 'react-router';

import { AppFrame } from '~/components/AppFrame';
import Snackbar from '~/components/Snackbar';
import { SnackbarProvider } from '~/contexts/snackbar';
import { shouldRevalidateRoot } from '~/stores/navigation';
import styles from '~/styles/global.scss?url';

export { rootLoader as loader } from '~/.server/route-handlers';

/**
 * 通常の画面遷移では全作品を走査する rootLoader を毎回再実行しない。
 * action の後・ルート (/) への移動・SSE 変更通知を受けた再検証・同じ URL での明示的な再検証では再実行する。
 * @param args 遷移前後の URL・フォーム送信の有無・既定の判定
 * @returns rootLoader を再実行するか
 */
export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
    // 1回の遷移で shouldRevalidate は複数回評価されるため、ここでは消費せず rootLoader 完了後にリセットする
    if (shouldRevalidateRoot.peek() === true) {
        return true;
    }
    if (formMethod === undefined && currentUrl.href !== nextUrl.href && nextUrl.pathname !== '/') {
        return false;
    }
    return defaultShouldRevalidate;
}

/**
 * ブラウザの再読み込みで稼働中のビルドの HTML を取得する。
 * @returns HTML のキャッシュを再検証するヘッダー
 */
export function headers() {
    return { 'Cache-Control': 'no-cache' };
}


export const meta: MetaFunction = () => {
    return [
        { title: 'R2VStation' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
        { name: 'color-scheme', content: 'dark' },
        { name: 'theme-color', content: '#171413' },
        // ホーム画面に追加したときに、ブラウザの枠のない単独のアプリとして開く
        { name: 'mobile-web-app-capable', content: 'yes' },
        { name: 'apple-mobile-web-app-capable', content: 'yes' },
        { name: 'apple-mobile-web-app-title', content: 'R2VStation' },
        { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
    ];
};

export function links() {
    return [
        { rel: 'stylesheet', href: styles },
        { rel: 'manifest', href: '/manifest.webmanifest' },
        { rel: 'icon', href: '/icon.svg', type: 'image/svg+xml' },
        { rel: 'apple-touch-icon', href: '/icons/apple-touch-icon.png' },
    ];
}

export function HydrateFallback() {
    return (
        <html lang="ja" className="dark">
            <head>
                <Meta />
                <Links />
            </head>
            <body>
                <div className="flex min-h-screen items-center justify-center text-app-light">
                    Loading...
                </div>
                <Scripts />
            </body>
        </html>
    );
}

export function ErrorBoundary() {
    const error = useRouteError();
    const errorStatus = isRouteErrorResponse(error) ? error.status : null;

    useEffect(() => {
        // 画面には要約を出し、スタックトレース等の詳細はコンソールに残す
        console.error(error);
    }, [error]);

    return (
        <html lang="ja" className="dark">
            <head>
                <Meta />
                <Links />
            </head>
            <body>
                <HeroUIProvider>
                    <div className="flex min-h-screen flex-col items-center justify-center gap-5 px-6 text-center">
                        <Icon icon="solar:danger-triangle-bold-duotone" width="56" className="text-warning" />
                        <div>
                            <p className="text-lg font-bold text-app-normal">問題が発生したため、画面を表示できませんでした</p>
                            <p className="mt-2 text-sm text-app-light">再読み込みしても直らない場合は、R2VStation サーバーのログを確認してください。</p>
                            {errorStatus !== null && (
                                <p className="mt-3 inline-block rounded-md bg-app-light/10 px-2.5 py-1 font-mono text-xs font-bold text-app-normal">HTTP {errorStatus}</p>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-3">
                            <Button
                                variant="flat"
                                startContent={<Icon icon="solar:folder-with-files-linear" width="18" />}
                                onPress={() => {
                                    window.location.href = '/';
                                }}
                            >
                                作品一覧へ戻る
                            </Button>
                            <Button color="primary" startContent={<Icon icon="solar:restart-linear" width="18" />} onPress={() => window.location.reload()}>
                                再読み込み
                            </Button>
                        </div>
                    </div>
                </HeroUIProvider>
                <Scripts />
            </body>
        </html>
    );
}

export default function App() {
    const rootData = useLoaderData();
    useEffect(() => {
        shouldRevalidateRoot.value = false;
    }, [rootData]);

    // サーバー描画と hydration の初回描画を揃え、ブラウザ API を使う UI は hydration 後に表示する
    const isHydrated = useSyncExternalStore(() => () => {}, () => true, () => false);
    if (isHydrated === false) {
        return <HydrateFallback />;
    }

    return (
        <html lang="ja" className="dark">
            <head>
                <Meta />
                <Links />
            </head>
            <body>
                <HeroUIProvider>
                    <SnackbarProvider>
                        <AppFrame>
                            <Outlet />
                        </AppFrame>
                        <Snackbar />
                    </SnackbarProvider>
                    <ScrollRestoration />
                    <Scripts />
                </HeroUIProvider>
            </body>
        </html>
    );
}
