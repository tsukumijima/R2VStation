import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';


export default defineConfig({
    plugins: [tsconfigPaths()],
    test: {
        environment: 'node',
        testTimeout: 120000,
        hookTimeout: 60000,
        // 子プロセスやモックの後始末に時間がかかっても、終了処理を途中で打ち切らない
        teardownTimeout: 60000,
        projects: [
            {
                // 操作層・アダプタ・料金計算をテストのプロセス内で呼ぶテスト
                // ファイルごとに別のプロセスで動くので、ファイル単位で並列に実行する
                extends: true,
                test: {
                    name: 'in-process',
                    include: ['tests/cuts/**/*.test.ts', 'tests/engines/**/*.test.ts', 'tests/operations/**/*.test.ts', 'tests/inspection/**/*.test.ts', 'tests/mcp/**/*.test.ts', 'tests/previs/**/*.test.ts'],
                },
            },
            {
                // server.js を子プロセスで起動し、画面と同じ HTTP の経路で検証するテスト
                // 開発サーバーの Vite と Chrome を同時に何本も起動すると待ち時間が不安定になるため、ファイルを1本ずつ実行する
                extends: true,
                test: {
                    name: 'server',
                    include: ['tests/server/**/*.test.ts'],
                    fileParallelism: false,
                    // 初回の起動では Vite が依存を事前にバンドルするため、サーバーの起動を待つフックに長めの期限を取る
                    hookTimeout: 240000,
                },
            },
        ],
    },
});
