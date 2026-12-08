import { route } from '@react-router/dev/routes';
import { flatRoutes } from '@react-router/fs-routes';

import type { RouteConfig } from '@react-router/dev/routes';


export default [
    ...await flatRoutes({
        ignoredRouteFiles: [
            '**/.*',
            '**/*.scss',
            '**/*.css',
            // Vコンテは当面の制作フローで使わないため、コードを残したまま画面と書き出しの口を封印する
            // 再び使うときは、この2行と下の旧 URL のリダイレクトと AppFrame.tsx の Vコンテの項目を戻す
            '**/projects.$projectId.vcon.tsx',
            '**/api.vcon.export.ts',
        ],
    }),
    // 封印した Vコンテ画面の URL をブックマークや履歴から開いたときは、汎用の 404 ではなく同じ作品のセッション一覧へ移す
    route('projects/:projectId/vcon', 'redirects/vcon.ts'),
] satisfies RouteConfig;
