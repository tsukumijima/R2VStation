import type { Config } from '@react-router/dev/config';


export default {
    ssr: true,
    // 検証用のビルドは環境変数 R2VSTATION_BUILD_DIRECTORY で、稼働中の本番サーバーが配信する dist から分離する
    buildDirectory: process.env.R2VSTATION_BUILD_DIRECTORY ?? 'dist',
    future: {
        v8_middleware: true,
    },
} satisfies Config;
