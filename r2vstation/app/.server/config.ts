import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { serialize, writeJSON } from '~/.server/fs';

export const configSchema = z.object({
    projectsRoot: z.string().trim().min(1, '作品の置き場を入力してください。').default('~/Documents/R2VStation Projects'),
    modelark: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('ModelArk の Base URL が正しくありません。').default('https://ark.ap-southeast.bytepluses.com/api/v3'),
    }).prefault({}),
    fal: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('fal.ai の Base URL が正しくありません。').default('https://queue.fal.run'),
    }).prefault({}),
    higgsfield: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('Higgsfield の Base URL が正しくありません。').default('https://api.higgsfield.ai'),
    }).prefault({}),
    wavespeed: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('WaveSpeedAI の Base URL が正しくありません。').default('https://api.wavespeed.ai/api/v3'),
    }).prefault({}),
    openai: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('OpenAI の Base URL が正しくありません。').default('https://api.openai.com/v1'),
    }).prefault({}),
    google: z.object({
        apiKey: z.string().default(''), baseUrl: z.string().url('Google の Base URL が正しくありません。').default('https://generativelanguage.googleapis.com'),
    }).prefault({}),
    runway: z.object({ userDataDir: z.string().trim().min(1, 'Runway プロファイルのフォルダを入力してください。').default('data/runway-profile') }).prefault({}),
    worker: z.object({ url: z.string().url('GPU Worker の URL が正しくありません。').default('http://127.0.0.1:10601') }).prefault({}),
    budget: z.object({
        monthlyLimitJpy: z.number().nonnegative('今月の予算上限は0円以上にしてください。').nullable().default(null),
        defaultUsdJpy: z.number().positive('既定の為替レートは正の数にしてください。').default(150),
    }).prefault({}),
    cloudflaredPath: z.string().trim().min(1, 'cloudflared のパスを入力してください。').default('cloudflared'),
});
export type Config = z.infer<typeof configSchema>;

/** 再起動が必要な設定項目の識別子 */
export type RestartRequiredField = 'projectsRoot' | 'runwayUserDataDir' | 'workerUrl';

const providerPatchSchema = z.object({
    apiKey: z.string().optional(),
    baseUrl: z.string().url('Base URL が正しくありません。').optional(),
}).strict();

/** 設定画面から受け取る部分更新パッチ */
export const configPatchSchema = z.object({
    projectsRoot: z.string().trim().min(1, '作品の置き場を入力してください。').optional(),
    modelark: providerPatchSchema.optional(),
    fal: providerPatchSchema.optional(),
    higgsfield: providerPatchSchema.optional(),
    wavespeed: providerPatchSchema.optional(),
    openai: providerPatchSchema.optional(),
    google: providerPatchSchema.optional(),
    runway: z.object({
        userDataDir: z.string().trim().min(1, 'Runway プロファイルのフォルダを入力してください。').optional(),
    }).strict().optional(),
    worker: z.object({
        url: z.string().url('GPU Worker の URL が正しくありません。').optional(),
    }).strict().optional(),
    budget: z.object({
        monthlyLimitJpy: z.number().nonnegative('今月の予算上限は0円以上にしてください。').nullable().optional(),
        defaultUsdJpy: z.number().positive('既定の為替レートは正の数にしてください。').optional(),
    }).strict().optional(),
    cloudflaredPath: z.string().trim().min(1, 'cloudflared のパスを入力してください。').optional(),
}).strict();
export type ConfigPatch = z.infer<typeof configPatchSchema>;

/** 展開前の設定を検証して読み出す (設定画面の編集フォーム用)。
 * @param dataDirectory 設定とキャッシュの保存先
 * @returns 展開前の設定と設定ファイルのパス
 */
export async function readRawConfig(dataDirectory: string): Promise<{ config: Config; filePath: string }> {
    const filePath = path.join(dataDirectory, 'config.json');
    let source: unknown = {};
    // 初回起動は既定値で扱い、構文エラーや権限エラーは利用者へ返す
    try {
        source = JSON.parse(await readFile(filePath, 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { config: configSchema.parse(source), filePath };
}

/** 展開前の設定から実行時パスを解決した設定を作る。
 * @param appRoot アプリのルート
 * @param raw 展開前の設定
 * @returns パス解決済みの設定
 */
export function resolveConfigPaths(appRoot: string, raw: Config): Config {
    return {
        ...raw,
        projectsRoot: path.resolve(appRoot, raw.projectsRoot.replace(/^~(?=[/\\]|$)/, homedir())),
        runway: { ...raw.runway, userDataDir: path.resolve(appRoot, raw.runway.userDataDir) },
    };
}

/** 設定を検証し、ホームディレクトリと相対パスを展開する。
 * @param appRoot アプリのルート
 * @param dataDirectory 設定とキャッシュの保存先
 * @returns 検証済みの設定
 */
export async function readConfig(appRoot: string, dataDirectory = path.join(appRoot, 'data')): Promise<Config> {
    const { config } = await readRawConfig(dataDirectory);
    return resolveConfigPaths(appRoot, config);
}

/** 設定画面から受け取った部分変更を既存 config.json へマージして直列書き込みする。
 * @param appRoot アプリのルート
 * @param dataDirectory 設定とキャッシュの保存先
 * @param patchInput 変更された項目だけのパッチ
 * @returns 保存した展開前の設定とパス解決済みの設定
 */
export async function saveConfigPatch(appRoot: string, dataDirectory: string, patchInput: unknown): Promise<{ raw: Config; resolved: Config }> {
    const patch = configPatchSchema.parse(patchInput);
    const filePath = path.join(dataDirectory, 'config.json');
    let saved: Config | undefined;
    await serialize(filePath, async () => {
        const { config: existing } = await readRawConfig(dataDirectory);
        const merged: Config = configSchema.parse({
            ...existing,
            projectsRoot: patch.projectsRoot ?? existing.projectsRoot,
            modelark: {
                apiKey: patch.modelark?.apiKey !== undefined ? patch.modelark.apiKey : existing.modelark.apiKey,
                baseUrl: patch.modelark?.baseUrl ?? existing.modelark.baseUrl,
            },
            fal: {
                apiKey: patch.fal?.apiKey !== undefined ? patch.fal.apiKey : existing.fal.apiKey,
                baseUrl: patch.fal?.baseUrl ?? existing.fal.baseUrl,
            },
            higgsfield: {
                apiKey: patch.higgsfield?.apiKey !== undefined ? patch.higgsfield.apiKey : existing.higgsfield.apiKey,
                baseUrl: patch.higgsfield?.baseUrl ?? existing.higgsfield.baseUrl,
            },
            wavespeed: {
                apiKey: patch.wavespeed?.apiKey !== undefined ? patch.wavespeed.apiKey : existing.wavespeed.apiKey,
                baseUrl: patch.wavespeed?.baseUrl ?? existing.wavespeed.baseUrl,
            },
            openai: {
                apiKey: patch.openai?.apiKey !== undefined ? patch.openai.apiKey : existing.openai.apiKey,
                baseUrl: patch.openai?.baseUrl ?? existing.openai.baseUrl,
            },
            google: {
                apiKey: patch.google?.apiKey !== undefined ? patch.google.apiKey : existing.google.apiKey,
                baseUrl: patch.google?.baseUrl ?? existing.google.baseUrl,
            },
            runway: {
                userDataDir: patch.runway?.userDataDir ?? existing.runway.userDataDir,
            },
            worker: {
                url: patch.worker?.url ?? existing.worker.url,
            },
            budget: {
                monthlyLimitJpy: patch.budget?.monthlyLimitJpy !== undefined ? patch.budget.monthlyLimitJpy : existing.budget.monthlyLimitJpy,
                defaultUsdJpy: patch.budget?.defaultUsdJpy ?? existing.budget.defaultUsdJpy,
            },
            cloudflaredPath: patch.cloudflaredPath ?? existing.cloudflaredPath,
        });
        await mkdir(dataDirectory, { recursive: true });
        await writeJSON(filePath, configSchema, merged);
        saved = merged;
    });
    return { raw: saved!, resolved: resolveConfigPaths(appRoot, saved!) };
}

/** 稼働中の設定と保存済みの設定を比較し、再起動が必要な未反映項目を返す。
 * @param live 現在プロセスが保持している展開済み設定
 * @param savedResolved 保存済みの展開済み設定
 * @returns 再起動で切り替わる項目の一覧
 */
export function listPendingRestartFields(live: Config, savedResolved: Config): RestartRequiredField[] {
    const pending: RestartRequiredField[] = [];
    if (live.projectsRoot !== savedResolved.projectsRoot) pending.push('projectsRoot');
    if (live.runway.userDataDir !== savedResolved.runway.userDataDir) pending.push('runwayUserDataDir');
    if (live.worker.url !== savedResolved.worker.url) pending.push('workerUrl');
    return pending;
}

/** 実行中の設定オブジェクトのうち、再起動不要な項目だけをインプレース更新する。
 * 起動時に固定される監視パス・Runway プロファイル・GPU Worker URL は稼働中クライアントとの整合のため保持する。
 * @param current 現在プロセスが保持している設定
 * @param next 新しい展開済み設定
 * @returns 再起動が必要な項目の一覧
 */
export function applyConfigInPlace(current: Config, next: Config): { pendingRestartFields: RestartRequiredField[] } {
    Object.assign(current.modelark, next.modelark);
    Object.assign(current.fal, next.fal);
    Object.assign(current.higgsfield, next.higgsfield);
    Object.assign(current.wavespeed, next.wavespeed);
    Object.assign(current.openai, next.openai);
    Object.assign(current.google, next.google);
    Object.assign(current.budget, next.budget);
    current.cloudflaredPath = next.cloudflaredPath;
    return { pendingRestartFields: listPendingRestartFields(current, next) };
}
