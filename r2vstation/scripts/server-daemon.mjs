import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const APP_DIRECTORY = path.resolve(SCRIPT_DIRECTORY, '..');
const ENTRY_SCRIPT = path.join(SCRIPT_DIRECTORY, 'server-daemon-entry.mjs');
const RUN_DIRECTORY = path.join(APP_DIRECTORY, 'data', 'run');
const LOG_DIRECTORY = path.join(APP_DIRECTORY, 'data', 'logs');

/**
 * 対象サーバーの既定設定を返す。
 * @param {'prod' | 'dev'} role サーバー種別
 * @param {{ port?: number; dataDir?: string; buildDir?: string; runDir?: string; logDir?: string }} overrides 上書き設定
 * @returns {{ role: 'prod' | 'dev'; mode: 'production' | 'development'; port: number; pidPath: string; logPath: string; dataDir?: string; buildDir?: string }} 解決済み設定
 */
function resolveTarget(role, overrides) {
    const mode = role === 'dev' ? 'development' : 'production';
    const port = overrides.port ?? (role === 'dev' ? 10600 : 10601);
    const runDir = overrides.runDir ?? RUN_DIRECTORY;
    const logDir = overrides.logDir ?? LOG_DIRECTORY;
    return {
        role,
        mode,
        port,
        pidPath: path.join(runDir, `server-${role}.json`),
        logPath: path.join(logDir, `server-${role}.log`),
        dataDir: overrides.dataDir,
        buildDir: overrides.buildDir,
    };
}

/**
 * 指定された PID のプロセスが生存しているかを確認する。
 * @param {number} pid 確認するプロセス ID
 * @returns {boolean} 生存していれば true
 */
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM は別権限セッション等で生存中のプロセスを指すため生存扱いにする
        return error?.code === 'EPERM';
    }
}

/**
 * 指定ポートで待ち受け中の TCP サーバーへ接続できるかを確認する。
 * @param {number} port 確認するポート番号
 * @returns {Promise<boolean>} 接続できれば true
 */
function isPortOpen(port) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        const finish = (isOpen) => {
            socket.destroy();
            resolve(isOpen);
        };
        socket.setTimeout(500);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
    });
}

/**
 * PID ファイルから前回起動したサーバーの記録を読む。
 * @param {string} pidPath PID ファイルのパス
 * @returns {{ pid: number; mode: string; port: number; startedAt?: string } | null} 記録または null
 */
function readPidRecord(pidPath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
        if (typeof parsed?.pid === 'number') return parsed;
    } catch {
        // ファイルが存在しない・壊れている場合は未起動として扱う
    }
    return null;
}

/**
 * Windows で指定ポートを待ち受けているプロセス ID 一覧を取得する。
 * @param {number} port 対象ポート番号
 * @returns {number[]} 待ち受け中の PID 一覧
 */
function findListeningPidsWindows(port) {
    const command = `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) -join ','`;
    try {
        const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
            encoding: 'utf8',
            windowsHide: true,
        }).trim();
        if (!output) return [];
        return output.split(',').map((value) => Number(value.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
    } catch {
        return [];
    }
}

/**
 * 対象サーバーのプロセスを安全に停止し、ポートが解放されるまで待つ。
 * @param {ReturnType<typeof resolveTarget>} target 対象サーバー設定
 */
async function stopServer(target) {
    const pids = new Set();
    const record = readPidRecord(target.pidPath);
    if (record && isProcessAlive(record.pid)) pids.add(record.pid);
    if (process.platform === 'win32') {
        for (const pid of findListeningPidsWindows(target.port)) pids.add(pid);
    }

    for (const pid of pids) {
        if (pid === process.pid) continue;
        try {
            process.kill(pid, 'SIGTERM');
        } catch {
            // すでに終了している場合は無視する
        }
    }

    // 正常終了を短時間待ち、残っている場合のみ強制終了する
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const remaining = [...pids].filter((pid) => isProcessAlive(pid));
        if (remaining.length === 0 && !await isPortOpen(target.port)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }

    for (const pid of pids) {
        if (!isProcessAlive(pid) || pid === process.pid) continue;
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // Windows で SIGKILL が通らない場合も後続の Stop-Process で確実に終了する
            if (process.platform === 'win32') {
                try {
                    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`], {
                        windowsHide: true,
                    });
                } catch {
                    // すでに終了済みなら無視する
                }
            }
        }
    }

    // 強制終了後もポートまたはプロセスが残っている場合は、嘘の成功を返さず明示的に失敗させる
    const forceDeadline = Date.now() + 3000;
    while (Date.now() < forceDeadline) {
        const remaining = [...pids].filter((pid) => isProcessAlive(pid));
        if (remaining.length === 0 && !await isPortOpen(target.port)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }

    const stillAlive = [...pids].filter((pid) => isProcessAlive(pid));
    if (stillAlive.length > 0 || await isPortOpen(target.port)) {
        const detail = stillAlive.length > 0 ? `PID ${stillAlive.join(', ')}` : `port ${target.port}`;
        throw new Error(`Failed to stop ${target.role} server (${detail} is still running; it may have been started in a different session or with elevated privileges).`);
    }

    if (fs.existsSync(target.pidPath)) {
        fs.rmSync(target.pidPath, { force: true });
    }
}

/**
 * Windows のコマンドライン用に 1 引数を安全にクォートする。
 * @param {string} value 引数文字列
 * @returns {string} クォート済み文字列
 */
function quoteWindowsArg(value) {
    if (/^[A-Za-z0-9_./:\\=-]+$/.test(value)) return value;
    return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Windows でコンソールウィンドウや Windows Terminal を一切開かず、親シェル終了後も独立生存する Node プロセスを起動する。
 * @param {string[]} nodeArgs node.exe へ渡す引数一覧
 */
function spawnHiddenWindows(nodeArgs) {
    // cmd.exe を経由すると Windows 11 の既定ターミナル設定で空の Windows Terminal ウィンドウが開くため、
    // OS 標準の conhost.exe --headless 経由で node.exe を WMI (Win32_Process.Create) から直接起動する
    const conhostPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
    const commandLine = [conhostPath, '--headless', process.execPath, ...nodeArgs].map(quoteWindowsArg).join(' ');
    const encoded = Buffer.from(
        `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${JSON.stringify(commandLine)} }; if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed with code $($res.ReturnValue)" }`,
        'utf16le',
    ).toString('base64');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: 'pipe',
    });
}

/**
 * 対象サーバーをバックグラウンドで起動し、ポートが待ち受け状態になるまで待つ。
 * @param {ReturnType<typeof resolveTarget>} target 対象サーバー設定
 */
async function startServer(target) {
    if (await isPortOpen(target.port)) {
        const record = readPidRecord(target.pidPath);
        console.log(`${target.role} server is already running on port ${target.port}${record ? ` (PID ${record.pid})` : ''}`);
        return;
    }

    fs.mkdirSync(path.dirname(target.pidPath), { recursive: true });
    fs.mkdirSync(path.dirname(target.logPath), { recursive: true });
    // 新規起動のたびにログを読みやすく初期化し、直近の起動ログだけを確認できるようにする
    fs.writeFileSync(target.logPath, '', 'utf8');

    const nodeArgs = [
        ...(target.mode === 'development' ? ['--conditions', 'development'] : []),
        ENTRY_SCRIPT,
        `--mode=${target.mode}`,
        `--port=${target.port}`,
        `--cwd=${APP_DIRECTORY}`,
        `--log=${target.logPath}`,
        `--pid=${target.pidPath}`,
        ...(target.dataDir ? [`--dataDir=${target.dataDir}`] : []),
        ...(target.buildDir ? [`--buildDir=${target.buildDir}`] : []),
    ];

    if (process.platform === 'win32') {
        spawnHiddenWindows(nodeArgs);
    } else {
        const logFd = fs.openSync(target.logPath, 'a');
        const child = spawn(process.execPath, nodeArgs, {
            cwd: APP_DIRECTORY,
            detached: true,
            windowsHide: true,
            shell: false,
            stdio: ['ignore', logFd, logFd],
        });
        fs.closeSync(logFd);
        child.unref();
    }

    // ポートが待ち受け状態になるまで最大 25 秒待つ
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
        if (await isPortOpen(target.port)) {
            const record = readPidRecord(target.pidPath);
            console.log(`Started ${target.role} server on http://127.0.0.1:${target.port}${record ? ` (PID ${record.pid})` : ''}`);
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }

    const tail = fs.existsSync(target.logPath) ? fs.readFileSync(target.logPath, 'utf8').slice(-2000) : '';
    throw new Error(`Failed to start ${target.role} server on port ${target.port}.\n${tail}`);
}

/**
 * 対象サーバーの稼働状況を表示する。
 * @param {ReturnType<typeof resolveTarget>} target 対象サーバー設定
 */
async function printStatus(target) {
    const isOpen = await isPortOpen(target.port);
    const record = readPidRecord(target.pidPath);
    const pid = record && isProcessAlive(record.pid) ? record.pid : (process.platform === 'win32' ? findListeningPidsWindows(target.port)[0] : undefined);
    console.log(`${target.role}: ${isOpen ? 'running' : 'stopped'} (port ${target.port}${pid ? `, PID ${pid}` : ''})`);
}

/**
 * コマンドライン引数を解釈して起動・停止・再起動・状態確認を実行する。
 */
async function main() {
    const args = process.argv.slice(2);
    const positional = args.filter((arg) => !arg.startsWith('--'));
    const flags = {};
    for (const arg of args) {
        if (!arg.startsWith('--')) continue;
        const separatorIndex = arg.indexOf('=');
        if (separatorIndex === -1) continue;
        flags[arg.slice(2, separatorIndex)] = arg.slice(separatorIndex + 1);
    }

    const action = positional[0] || 'status';
    const scope = positional[1] || (action === 'status' ? 'all' : 'prod');
    // 同時起動時は常に本番サーバー (10601) を先に起動し、開発サーバー (10600) を後から起動する
    const roles = scope === 'all' ? ['prod', 'dev'] : [scope === 'dev' ? 'dev' : 'prod'];
    const overrides = {
        port: flags.port ? Number(flags.port) : undefined,
        dataDir: flags.dataDir,
        buildDir: flags.buildDir,
        runDir: flags.runDir,
        logDir: flags.logDir,
    };

    if (action === 'stop') {
        for (const role of [...roles].reverse()) {
            await stopServer(resolveTarget(role, overrides));
            console.log(`Stopped ${role} server`);
        }
        return;
    }
    if (action === 'start') {
        for (const role of roles) {
            await startServer(resolveTarget(role, overrides));
        }
        return;
    }
    if (action === 'restart') {
        for (const role of [...roles].reverse()) {
            await stopServer(resolveTarget(role, overrides));
        }
        for (const role of roles) {
            await startServer(resolveTarget(role, overrides));
        }
        return;
    }
    if (action === 'status') {
        for (const role of roles) {
            await printStatus(resolveTarget(role, overrides));
        }
        return;
    }

    throw new Error(`Unknown action: ${action}`);
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
