import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import compression from 'compression';
import express from 'express';
import morgan from 'morgan';
import { tsImport } from 'tsx/esm/api';


// 検証用の本番サーバーは環境変数 R2VSTATION_BUILD_DIRECTORY で、稼働中の本番サーバーが配信する dist から分離する
const BUILD_DIRECTORY = path.resolve(fileURLToPath(new URL('.', import.meta.url)), process.env.R2VSTATION_BUILD_DIRECTORY ?? 'dist');
const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';
// 検証用のサーバーは環境変数 PORT で既定のポートから分離する
const PORT = Number(process.env.PORT ?? (IS_DEVELOPMENT ? 10600 : 10601));

const app = express();

// 常駐処理はここでプロセスごとに1回だけ起動し、Vite のモジュール再読み込みから切り離す
// tsx で通常の Node モジュールとして読み、Vite の再読み込みから独立させる
const { startServices } = await tsImport('./app/.server/services.ts', import.meta.url);
let viteDevServer;
app.use((_request, response, next) => {
    response.locals.backgroundServices = backgroundServices;
    next();
});

app.use(compression());
app.disable('x-powered-by');
if (IS_DEVELOPMENT) {
    console.log('Starting development server');
    viteDevServer = await import('vite').then((vite) =>
        vite.createServer({
            server: { middlewareMode: true },
        }),
    );
    // ファイル配信 API の検証は route が受け持ち、Vite の静的配信を通さずに渡す
    app.use((request, response, next) => {
        if (request.path.startsWith('/api/') || request.path === '/mcp') return next();
        return viteDevServer.middlewares(request, response, next);
    });
    app.use(async (request, response, next) => {
        try {
            const source = await viteDevServer.ssrLoadModule('./server/app.ts');
            return await source.app(request, response, next);
        } catch (error) {
            // 開発時のスタックトレースを元のソース位置に補正する
            if (error instanceof Error) {
                viteDevServer.ssrFixStacktrace(error);
            }
            next(error);
        }
    });
} else {
    console.log('Starting production server');
    app.use('/assets', express.static(path.join(BUILD_DIRECTORY, 'client/assets'), { immutable: true, maxAge: '1y' }));
    app.use(morgan('tiny'));
    app.use(express.static(path.join(BUILD_DIRECTORY, 'client'), { maxAge: '1h' }));
    app.use(await import(pathToFileURL(path.join(BUILD_DIRECTORY, 'server/index.js')).href).then((module) => module.app));
}
// 画面の読み込みに失敗した状態で、生成の再開だけが先に始まるのを防ぐ
// リーダーの常駐処理 (自動操作の Chrome から自分の画面を開く処理など) が使えるよう、待ち受けるポートも渡す
const backgroundServices = await startServices(fileURLToPath(new URL('.', import.meta.url)), IS_DEVELOPMENT, PORT);
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on http://0.0.0.0:${server.address().port}`);
});

// 自分のプロセスが終了するときに監視を解放する
let isClosing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        if (isClosing) return;
        isClosing = true;
        // SSE 接続を閉じ、進行中の action が正本への書き込みを終えてから常駐処理を閉じる
        const httpClosed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        backgroundServices.shutdown.abort();
        void httpClosed.then(() => backgroundServices.close()).then(() => viteDevServer?.close()).then(() => {
            if (process.connected) process.disconnect();
        }).catch((error) => {
            console.error('Server shutdown failed', error);
            process.exitCode = 1;
        });
    });
}
