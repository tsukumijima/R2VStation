import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';


/**
 * 引数から `--key=value` 形式のオプションを読み取る。
 * @param {string[]} argv 実行引数
 * @returns {Record<string, string>} 解析済みのオプション
 */
function parseArgs(argv) {
    const options = {};
    for (const arg of argv) {
        if (!arg.startsWith('--')) continue;
        const separatorIndex = arg.indexOf('=');
        if (separatorIndex === -1) continue;
        options[arg.slice(2, separatorIndex)] = arg.slice(separatorIndex + 1);
    }
    return options;
}

const options = parseArgs(process.argv.slice(2));
const mode = options.mode === 'development' ? 'development' : 'production';
const port = Number(options.port || (mode === 'development' ? 10600 : 10601));
const logPath = options.log;
const pidPath = options.pid;
const workingDirectory = options.cwd || process.cwd();

process.chdir(workingDirectory);
process.env.NODE_ENV = mode;
process.env.PORT = String(port);
if (options.dataDir) process.env.R2VSTATION_DATA_DIRECTORY = options.dataDir;
if (options.buildDir) process.env.R2VSTATION_BUILD_DIRECTORY = options.buildDir;

// cmd.exe のリダイレクトを使わずに標準出力と標準エラーをログファイルへ記録する
if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    const writeLog = (chunk, encoding, callback) => {
        logStream.write(chunk, encoding, callback);
        return true;
    };
    process.stdout.write = writeLog;
    process.stderr.write = writeLog;
}

// 起動したサーバーの PID と種別を記録し、正常終了時に片付ける
if (pidPath) {
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    const record = {
        pid: process.pid,
        mode,
        port,
        startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(pidPath, JSON.stringify(record, null, 4) + '\n', 'utf8');
    const cleanupPidFile = () => {
        try {
            const current = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
            if (current.pid === process.pid) fs.rmSync(pidPath, { force: true });
        } catch {
            // すでに別プロセスで上書きまたは削除されている場合は無視する
        }
    };
    process.once('exit', cleanupPidFile);
}

const serverEntry = path.resolve(workingDirectory, 'server.js');
await import(pathToFileURL(serverEntry).href);
