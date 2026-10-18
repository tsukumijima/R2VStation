import { fileURLToPath } from 'node:url';

import compression from 'compression';
import express from 'express';
import morgan from 'morgan';
import { tsImport } from 'tsx/esm/api';


const BUILD_PATH = './dist/server/index.js';
const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';
// 既定は 10600 で、別の開発サーバーと並べて確かめるときだけ環境変数 PORT で変える
const PORT = Number(process.env.PORT ?? 10600);

const app = express();

// 常駐処理はここでプロセスごとに1回だけ起動し、Vite のモジュール再読み込みから切り離す
// tsx で通常の Node モジュールとして読み、Vite の再読み込みから独立させる
const { startServices } = await tsImport('./app/.server/services.ts', import.meta.url);
const backgroundServices = await startServices(fileURLToPath(new URL('.', import.meta.url)));
app.use((_request, response, next) => {
    response.locals.backgroundServices = backgroundServices;
    next();
});

app.use(compression());
app.disable('x-powered-by');
if (IS_DEVELOPMENT) {
    console.log('Starting development server');
    const viteDevServer = await import('vite').then((vite) =>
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
    app.use('/assets', express.static('dist/client/assets', { immutable: true, maxAge: '1y' }));
    app.use(morgan('tiny'));
    app.use(express.static('dist/client', { maxAge: '1h' }));
    app.use(await import(BUILD_PATH).then((module) => module.app));
}
const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on http://0.0.0.0:${PORT}`);
});

// 自分のプロセスが終了するときに監視を解放する
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
        // ブラウザを閉じる前に中断を通知し、生成中の状態を次の起動へ引き継ぐ
        const generationClosing = backgroundServices.generation.close();
        await backgroundServices.runway.close();
        await generationClosing;
        await backgroundServices.sync.close();
        server.close();
        process.exit(0);
    });
}
