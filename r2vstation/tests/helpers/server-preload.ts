// テストが起動する server.js の子プロセスへ --import で読み込ませる準備処理
// 本番コードに検証用の分岐を入れずに、子プロセスの外への通信と常駐する外部コマンドだけを差し替える
// Node が型注釈を取り除いて直接実行するため、node: の組み込みモジュールだけを使う
import childProcess, { type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';


// 親プロセスからの停止の依頼を、server.js の正常終了の処理 (SIGTERM) へつなぐ
process.on('message', (message) => {
    if (message === 'stop') process.emit('SIGTERM');
});

// Vite の HMR の既定ポートは開発サーバーごとに固定なので、同時に動く別のサーバーと衝突しないよう空きポートへ変える
const listen = Server.prototype.listen;
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    if (args[0] === 24678) args[0] = 0;
    return (listen as (...values: unknown[]) => Server).apply(this, args);
} as typeof Server.prototype.listen;

// 参照の配信口を公開する cloudflared は起動せず、配信口のローカル URL をファイルへ書いて偽の quick tunnel の URL を返す
const tunnelFile = process.env.R2V_TEST_TUNNEL_FILE;
const tunnelHost = 'r2v-mock.trycloudflare.com';
if (tunnelFile) {
    const spawn = childProcess.spawn;
    childProcess.spawn = function (file: string, args: readonly string[], options: SpawnOptions): ChildProcess {
        if (file !== 'cloudflared') return spawn(file, args, options);
        writeFileSync(tunnelFile, args[2]);
        return spawn(process.execPath, ['-e', `console.log('Registered tunnel connection https://${tunnelHost}'); setInterval(() => {}, 1000)`], options);
    } as typeof childProcess.spawn;
    syncBuiltinESMExports();
}

// 課金のある外部 API へ届かないよう、ループバックと data URI 以外への fetch を拒否する
const fetch = globalThis.fetch;
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (tunnelFile && url.hostname === tunnelHost) return fetch(readFileSync(tunnelFile, 'utf8') + url.pathname, init);
    if (url.protocol !== 'data:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error(`Unexpected outbound HTTP in test server: ${url.origin}`);
    return fetch(input, init);
};
