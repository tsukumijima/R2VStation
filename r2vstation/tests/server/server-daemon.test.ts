import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';


const APP_DIRECTORY = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DAEMON_SCRIPT = path.join(APP_DIRECTORY, 'scripts', 'server-daemon.mjs');

/**
 * テスト用に未使用の一時 TCP ポートを確保する。
 * @returns 未使用ポート番号
 */
function findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

describe('server-daemon', () => {
    const cleanups: (() => void)[] = [];

    afterEach(() => {
        while (cleanups.length > 0) cleanups.pop()?.();
    });

    it('ウィンドウを出さずに一時ポートで本番サーバーを起動・状態確認・停止できる', async () => {
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r2vstation-daemon-test-'));
        const dataDir = path.join(tempRoot, 'data');
        const runDir = path.join(tempRoot, 'run');
        const logDir = path.join(tempRoot, 'logs');
        const port = await findFreePort();
        const commonArgs = [
            DAEMON_SCRIPT,
            'start',
            'prod',
            `--port=${port}`,
            `--dataDir=${dataDir}`,
            `--runDir=${runDir}`,
            `--logDir=${logDir}`,
        ];
        const stopArgs = [
            DAEMON_SCRIPT,
            'stop',
            'prod',
            `--port=${port}`,
            `--runDir=${runDir}`,
            `--logDir=${logDir}`,
        ];
        cleanups.push(() => {
            try {
                execFileSync(process.execPath, stopArgs, { cwd: APP_DIRECTORY, windowsHide: true });
            } catch {
                // テスト内で停止済みなら無視する
            }
            fs.rmSync(tempRoot, { recursive: true, force: true });
        });

        const startOutput = execFileSync(process.execPath, commonArgs, {
            cwd: APP_DIRECTORY,
            encoding: 'utf8',
            windowsHide: true,
        });
        expect(startOutput).toContain(`Started prod server on http://127.0.0.1:${port}`);

        // 起動したサーバーが HTTP 応答を返すことを確認する
        const response = await fetch(`http://127.0.0.1:${port}/`);
        expect(response.status).toBeLessThan(500);

        // PID ファイルが生成され、Windows 環境では可視ウィンドウを持たないことを確認する
        const pidRecord = JSON.parse(fs.readFileSync(path.join(runDir, 'server-prod.json'), 'utf8')) as { pid: number; port: number };
        expect(pidRecord.port).toBe(port);
        if (process.platform === 'win32') {
            const handle = execFileSync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pidRecord.pid} -ErrorAction Stop).MainWindowHandle`],
                { encoding: 'utf8', windowsHide: true },
            ).trim();
            expect(handle).toBe('0');
        }

        const statusOutput = execFileSync(process.execPath, [
            DAEMON_SCRIPT,
            'status',
            'prod',
            `--port=${port}`,
            `--runDir=${runDir}`,
            `--logDir=${logDir}`,
        ], {
            cwd: APP_DIRECTORY,
            encoding: 'utf8',
            windowsHide: true,
        });
        expect(statusOutput).toContain(`prod: running (port ${port}`);

        const stopOutput = execFileSync(process.execPath, stopArgs, {
            cwd: APP_DIRECTORY,
            encoding: 'utf8',
            windowsHide: true,
        });
        expect(stopOutput).toContain('Stopped prod server');
    }, 45000);
});
