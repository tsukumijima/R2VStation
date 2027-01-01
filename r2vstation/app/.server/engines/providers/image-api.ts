import { copyFile, readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { locateReference, prepareReferenceImage, type ReferenceImageRules } from '~/.server/engines/references';
import { readJSON, writeJSON } from '~/.server/fs';

import type { EngineAdapter, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Take } from '~/.server/schema';

export const imageResultSchema = z.object({
    imageUrls: z.array(z.string()), actualUsd: z.number().optional(), usage: z.record(z.string(), z.unknown()).optional(),
    providerCompletedAt: z.string().optional(), isChargeUncertain: z.boolean().optional(),
});

/** 画像 API に送る参照画像 */
export type ImageReference = { bytes: Buffer; mime: string; name: string };

/** 作成済みの JSON だけを読み出す。
 * @param filePath 保存先
 * @param schema 保存データのスキーマ
 * @returns 記録がなければ undefined
 */
export async function readOptionalJson<T>(filePath: string, schema: z.ZodType<T>): Promise<T | undefined> {
    try { return await readJSON(filePath, schema); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

/** 同期型・準同期型の画像 API に共通する参照読込・受付要求・生応答保存・ファイル取得を提供する基底クラス。 */
export abstract class ImageAPIAdapter implements EngineAdapter {
    abstract readonly id: string;
    readonly isSynchronous = true;
    protected readonly directory: string;

    /**
     * @param context 設定とデータの保存先
     * @param directoryName 応答と画像を保存するフォルダ名
     */
    constructor(protected readonly context: ProviderContext, directoryName: string) {
        this.directory = path.join(context.dataDirectory, 'image-api', directoryName);
    }

    abstract submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission): Promise<{ engineJobId: string }>;
    abstract poll(engineJobId: string, signal: AbortSignal, connection?: unknown, take?: Take): Promise<PollResult>;
    abstract recoverSubmission(takeID: string, signal: AbortSignal, take?: Take): Promise<{ engineJobId: string } | undefined>;

    /** 保存済みの画像を取り込み用の一時ファイルへコピーする。
     * @param url 保存した画像のパス
     * @param destination 取り込み用のパス
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        await copyFile(url, destination);
    }

    /** 固定した参照画像をメモリへ読み込む。
     * @param take 承認済みの組の先頭テイク
     * @param rules 提供元の画像形式・容量の制約
     * @param signal 終了通知
     * @returns 画像 API へ渡すバイト列と MIME の配列
     */
    protected async loadImageReferences(take: Take, rules: ReferenceImageRules, signal: AbortSignal): Promise<ImageReference[]> {
        return Promise.all((take.sentReferences ?? []).map(async (reference) => {
            const { filePath, reference: locatedReference } = await locateReference(this.context.config.projectsRoot, reference);
            const image = await prepareReferenceImage(filePath, locatedReference.identity, this.context.dataDirectory, {
                ...rules, shouldTrimReferenceMargins: take.engine?.shouldTrimReferenceMargins,
            }, signal);
            return { bytes: await readFile(image.filePath, { signal }), mime: image.contentType, name: path.basename(image.filePath) };
        }));
    }

    /** 受付が不明な HTTP 障害を、提供元の明示的な拒否から区別する。
     * @param url 生成エンドポイント
     * @param init リクエストの本文とヘッダー
     * @returns HTTP レスポンス
     */
    protected async submitRequest(url: string, init: RequestInit): Promise<Response> {
        try {
            const response = await fetch(url, { ...init, method: 'POST' });
            if (response.status < 500 && ![401, 403, 408].includes(response.status)) return response;
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
        } catch (error) {
            throw new SubmissionUnknownError('画像の受付を確認できません。提供元の履歴を確認してください。', { cause: error });
        }
    }

    /** レスポンスを変換前に保存する。ID を持つ場合はレスポンスより先に ID を確定する。
     * @param filePath 生レスポンスの保存先
     * @param response HTTP レスポンス
     * @param recordId ID を取り出して保存する処理
     */
    protected async saveResponse(filePath: string, response: Response, recordId?: (raw: unknown) => Promise<void>): Promise<void> {
        try {
            const raw: unknown = await response.json();
            await recordId?.(raw);
            await writeJSON(filePath, z.unknown(), raw);
        } catch (error) {
            throw new SubmissionUnknownError('画像生成のレスポンスを保存できませんでした。提供元の履歴を確認してください。', { cause: error });
        }
    }
}
