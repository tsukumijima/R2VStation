import { reactRouter } from '@react-router/dev/vite';
import { defineConfig } from 'vite';
import babel from 'vite-plugin-babel';
import tsconfigPaths from 'vite-tsconfig-paths';


export default defineConfig(({ isSsrBuild }) => ({
    // サーバー専用のネイティブモジュール (.node) がクライアントの依存スキャンへ混入するのを防ぐ
    optimizeDeps: {
        exclude: ['@napi-rs/canvas', '@napi-rs/canvas-win32-x64-msvc'],
    },
    ssr: {
        external: ['@napi-rs/canvas'],
    },
    // custom server の Express アプリをサーバービルドの起点にする
    build: {
        rollupOptions: isSsrBuild ? {
            input: './server/app.ts',
        } : undefined,
    },
    plugins: [
        reactRouter(),
        tsconfigPaths(),

        // signals を参照する TSX を自動変換し、コンポーネントの購読を管理する
        babel({
            include: /\.[jt]sx?$/,
            babelConfig: {
                presets: [
                    ['@babel/preset-typescript', { isTSX: true, allExtensions: true }],
                    ['@babel/preset-react', { runtime: 'automatic' }],
                ],
                plugins: [['module:@preact/signals-react-transform']],
            },
            exclude: [/entry\.server\.tsx$/, /node_modules/],
        }),
    ],
    css: {
        modules: {
            localsConvention: 'camelCase',
        },
    },
}));
