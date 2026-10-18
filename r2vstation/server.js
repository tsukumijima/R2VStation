import compression from 'compression';
import express from 'express';
import morgan from 'morgan';


const BUILD_PATH = './dist/server/index.js';
const IS_DEVELOPMENT = process.env.NODE_ENV === 'development';
const PORT = 10600;

const app = express();

// 常駐処理はここでプロセスごとに1回だけ起動し、Vite のモジュール再読み込みから切り離す
// 監視や生成の完了待ちを追加するときは、このオブジェクトに起動済みのインスタンスを格納する
const backgroundServices = {};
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
    app.use(viteDevServer.middlewares);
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
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on http://0.0.0.0:${PORT}`);
});
