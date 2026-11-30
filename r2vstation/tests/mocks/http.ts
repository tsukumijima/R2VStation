import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { Socket } from 'node:net';


/** テストのプロセス内で動かす HTTP モックの共通部分 */
export type MockServer = {
    /** `http://127.0.0.1:<port>` の形の接続先 */
    url: string;
    port: number;
    /** 接続を切ってから待ち受けを閉じる */
    close(): Promise<void>;
};

/** リクエストの本文をすべて読み取る。
 * @param request 受け取ったリクエスト
 * @returns 本文のバイト列
 */
export async function readBody(request: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

/** JSON の応答を返す。
 * @param response 応答
 * @param status HTTP ステータス
 * @param value 本文
 */
export function sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(value));
}

/** ループバックの空いているポートで HTTP サーバーを起動する。
 * 他のセッションのサーバーや同時に動くテストとポートが衝突しないよう、ポートは OS に選ばせる。
 * @param handler リクエストの処理。例外は 500 の応答にする
 * @param onClose 待ち受けを閉じる前に行う後始末
 * @returns 起動したモック
 */
export async function startMockServer(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>, onClose?: () => Promise<void>): Promise<MockServer> {
    const sockets = new Set<Socket>();
    const server: Server = createServer((request, response) => {
        void handler(request, response).catch((error: unknown) => {
            // 応答の途中で失敗した場合は接続を切り、呼び出し元の再試行や時間切れの経路へ進める
            if (response.headersSent) response.destroy();
            else sendJson(response, 500, { error: String(error) });
        });
    });
    server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Mock server did not bind a TCP port');
    let closing: Promise<void> | undefined;
    return {
        url: `http://127.0.0.1:${address.port}`,
        port: address.port,
        close: () => {
            closing ??= (async () => {
                await onClose?.();
                for (const socket of sockets) socket.destroy();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            })();
            return closing;
        },
    };
}
