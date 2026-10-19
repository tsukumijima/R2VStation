import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

export const configSchema = z.object({
    projectsRoot: z.string().default('~/Documents/R2VStation Projects'),
    modelark: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url().default('https://ark.ap-southeast.bytepluses.com/api/v3'),
    }).prefault({}),
    fal: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url().default('https://queue.fal.run'),
    }).prefault({}),
    openai: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url().default('https://api.openai.com/v1'),
    }).prefault({}),
    google: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url().default('https://generativelanguage.googleapis.com'),
    }).prefault({}),
    runway: z.object({ userDataDir: z.string().default('data/runway-profile'), unlimitedEnabled: z.boolean().default(false) }).prefault({}),
    worker: z.object({ url: z.string().url().default('http://127.0.0.1:10601') }).prefault({}),
    budget: z.object({
        monthlyLimitJpy: z.number().nonnegative().nullable().default(null), defaultUsdJpy: z.number().positive().default(150),
    }).prefault({}),
    cloudflaredPath: z.string().default('cloudflared'),
});
export type Config = z.infer<typeof configSchema>;

/** 設定を検証し、ホームディレクトリと相対パスを展開する。
 * @param appRoot アプリのルート
 * @param dataDirectory 設定とキャッシュの保存先
 * @returns 検証済みの設定
 */
export async function readConfig(appRoot: string, dataDirectory = path.join(appRoot, 'data')): Promise<Config> {
    let source: unknown = {};
    // 初回起動は既定値で扱い、構文エラーや権限エラーは利用者へ返す
    try {
        source = JSON.parse(await readFile(path.join(dataDirectory, 'config.json'), 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const config = configSchema.parse(source);
    config.projectsRoot = path.resolve(appRoot, config.projectsRoot.replace(/^~(?=[/\\]|$)/, homedir()));
    config.runway.userDataDir = path.resolve(appRoot, config.runway.userDataDir);
    return config;
}
