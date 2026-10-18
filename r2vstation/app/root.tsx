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
    useRouteError,
    type MetaFunction,
} from 'react-router';

import Snackbar from '~/components/Snackbar';
import { SnackbarProvider } from '~/contexts/snackbar';
import styles from '~/styles/global.scss?url';


export const meta: MetaFunction = () => {
    return [
        { title: 'R2VStation' },
        { name: 'viewport', content: 'width=device-width, initial-scale=1.0' },
        { name: 'color-scheme', content: 'dark' },
    ];
};

export function links() {
    return [
        { rel: 'stylesheet', href: styles },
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
                                <p className="mt-3 font-mono text-xs text-app-light/70">HTTP {errorStatus}</p>
                            )}
                        </div>
                        <Button color="primary" startContent={<Icon icon="solar:restart-linear" width="18" />} onPress={() => window.location.reload()}>
                            再読み込み
                        </Button>
                    </div>
                </HeroUIProvider>
                <Scripts />
            </body>
        </html>
    );
}

export default function App() {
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
                        <Outlet />
                        <Snackbar />
                    </SnackbarProvider>
                    <ScrollRestoration />
                    <Scripts />
                </HeroUIProvider>
            </body>
        </html>
    );
}
