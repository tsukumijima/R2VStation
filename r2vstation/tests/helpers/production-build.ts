import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { appRoot } from './server';


const execute = promisify(execFile);

/** 本番サーバーのテストが配信するビルドの置き場。
 * 稼働中の本番サーバーが配信する dist を作り直さないよう、テスト専用のフォルダへビルドする。
 * サーバーのビルドが依存パッケージを解決できるよう、アプリのフォルダの node_modules の下に置く。
 */
const buildDirectory = path.join(appRoot, 'node_modules/.cache/r2vstation-test-build');

/** ビルドの入力になるファイル */
const sourceFiles = ['package.json', 'yarn.lock', 'vite.config.ts', 'react-router.config.ts', 'tsconfig.json', 'tailwind.config.ts', 'postcss.config.js'];
const sourceDirectories = ['app', 'server', 'public'];

/** フォルダの中のファイルを再帰的に列挙する。
 * @param directory 対象のフォルダ
 * @returns ファイルの絶対パス
 */
async function listFiles(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = await Promise.all(entries.map((entry) => {
        const target = path.join(directory, entry.name);
        return entry.isDirectory() ? listFiles(target) : [target];
    }));
    return files.flat();
}

/** ビルドの入力のパス・大きさ・更新日時から、ビルドを作り直す必要があるかを判定する値を作る。
 * @returns 入力の内容を表すハッシュ
 */
async function sourceStamp(): Promise<string> {
    const files = [...sourceFiles.map((file) => path.join(appRoot, file)), ...(await Promise.all(sourceDirectories.map((directory) => listFiles(path.join(appRoot, directory))))).flat()].sort();
    const hash = createHash('sha256');
    for (const file of files) {
        const info = await stat(file);
        hash.update(`${path.relative(appRoot, file)}\0${info.size}\0${info.mtimeMs}\n`);
    }
    return hash.digest('hex');
}

/** 本番サーバーのテストに使うビルドを用意する。入力が前回のビルドから変わっていなければ使い回す。
 * @returns R2VSTATION_BUILD_DIRECTORY に渡すビルドのフォルダ
 */
export async function ensureProductionBuild(): Promise<string> {
    const stamp = await sourceStamp();
    const stampPath = path.join(buildDirectory, 'source-stamp.txt');
    const previous = await readFile(stampPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
        // まだビルドしていない場合だけ、作り直す扱いにする
        if (error.code === 'ENOENT') return '';
        throw error;
    });
    if (previous === stamp) return buildDirectory;
    // Vitest の実行中を示す環境変数は、ビルドの Vite と React Router の動作を変えないよう渡さない
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
    await execute(process.execPath, [path.join(appRoot, 'node_modules/@react-router/dev/bin.js'), 'build'], {
        cwd: appRoot, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        env: { ...env, NODE_ENV: 'production', R2VSTATION_BUILD_DIRECTORY: buildDirectory },
    });
    await writeFile(stampPath, stamp);
    return buildDirectory;
}
