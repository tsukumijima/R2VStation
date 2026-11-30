import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import mime from 'mime-types';
import { z } from 'zod';

import { SubmissionUnknownError } from '~/.server/engines/adapter';
import { locateReference } from '~/.server/engines/references';
import { readJSON, writeJSON } from '~/.server/fs';

import type { EngineAdapter, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ProviderContext } from '~/.server/engines/providers/types';
import type { Take } from '~/.server/schema';

const resultSchema = z.object({
    imageUrls: z.array(z.string()), actualUsd: z.number().optional(), usage: z.record(z.string(), z.unknown()).optional(),
});

/** 画像 API に送る参照画像 */
export type ImageReference = { bytes: Buffer; mime: string; name: string };
/** 画像 API の生成結果 */
export type ImageResult = { images: { data: string; mime: string }[]; actualUsd?: number; usage?: Record<string, unknown> };
/** 提供元の API に要求を送る関数 (受付が不明な通信断は SubmissionUnknownError にする) */
export type ImageRequest = (suffix: string, body: BodyInit) => Promise<unknown>;

/** 同期型の画像 API の応答を保存し、既存の完了待ちと取り込みへ渡す。提供元ごとの要求の形はサブクラスが持つ。 */
export abstract class ImageAPIAdapter implements EngineAdapter {
    abstract readonly id: string;
    readonly isSynchronous = true;
    private readonly directory: string;

    /**
     * @param context 設定とデータの保存先
     * @param directoryName 応答と画像を保存するフォルダ名
     */
    constructor(protected readonly context: ProviderContext, directoryName: string) {
        this.directory = path.join(context.dataDirectory, 'image-api', directoryName);
    }

    /** 接続先と API キー */
    protected abstract get connection(): { apiKey: string; baseUrl: string };

    /**
     * 提供元の認証ヘッダーを返す
     * @param body 送信内容 (multipart では Content-Type を fetch に任せる)
     * @returns ヘッダー
     */
    protected abstract headers(body: BodyInit): Record<string, string>;

    /**
     * 提供元の形式で画像を要求し、応答から画像と使用量を取り出す
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 参照画像
     * @param count 要求する枚数
     * @param request 要求を送る関数
     * @param saveResponse 受信した応答をディスクに残す関数
     * @returns 画像と使用量
     */
    protected abstract generate(engine: EngineSettings, prompt: string, references: ImageReference[], count: number, request: ImageRequest, saveResponse: (name: string, raw: unknown) => Promise<void>): Promise<ImageResult>;

    /** 固定入力を送り、応答をディスクに残してから受付を確定する。
     * @param take 承認済みの組の先頭テイク
     * @param _references 共通アダプタの参照引数
     * @param _draftTaskID 動画の下書き引数
     * @param signal 終了通知
     * @returns 保存した応答を指すジョブ ID
     */
    async submit(take: Take, _references: PreparedReference[], _draftTaskID: string | undefined, signal: AbortSignal): Promise<{ engineJobId: string }> {
        const engine = take.engine!;
        const directory = path.join(this.directory, take.id);
        const saved = await this.recoverSubmission(take.id, signal);
        if (saved) return saved;
        await mkdir(directory, { recursive: true });
        // 要求の送信前に試行を記録し、通信断の後は保存した応答との照合に進む
        try { await writeFile(path.join(directory, 'attempted'), '', { flag: 'wx' }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SubmissionUnknownError('画像の投入を既に試みています。提供元の履歴を確認してください。');
            throw error;
        }
        const references = await Promise.all((take.sentReferences ?? []).map(async (reference) => {
            const { filePath } = await locateReference(this.context.config.projectsRoot, reference);
            return { bytes: await readFile(filePath), mime: mime.lookup(filePath) || 'image/png', name: path.basename(filePath) };
        }));
        const count = engine.imageCount ?? 1;
        const connection = this.connection;
        if (!connection.apiKey) throw new Error('画像生成の API キーを設定してください。');
        let hasAcceptedResponse = false;
        /** 要求を送り、受付結果が不明な通信断は履歴の確認を求める。
         * @param suffix API のパス
         * @param body 送信内容
         * @returns 応答の JSON
         */
        const request = async (suffix: string, body: BodyInit) => {
            let response;
            try {
                response = await fetch(connection.baseUrl.replace(/\/$/, '') + suffix, { method: 'POST', body, signal, headers: this.headers(body) });
            } catch (error) { throw new SubmissionUnknownError('画像の受付を確認できません。提供元の履歴を確認してください。', { cause: error }); }
            if (response.status >= 500) throw new SubmissionUnknownError(`画像の受付を確認できません (${response.status})。提供元の履歴を確認してください。`);
            if (!response.ok) throw new Error(`Image API rejected request (${response.status}): ${await response.text()}`);
            hasAcceptedResponse = true;
            try { return await response.json() as unknown; }
            catch (error) { throw new SubmissionUnknownError('画像の応答を受信できません。提供元の履歴を確認してください。', { cause: error }); }
        };
        try {
            const { images, actualUsd, usage } = await this.generate(engine, take.sentPrompt ?? '', references, count, request, async (name, raw) => {
                await writeJSON(path.join(directory, name), z.unknown(), raw);
            });
            if (images.length !== count) throw new SubmissionUnknownError('返された画像の枚数が要求と一致しません。保存した応答と提供元の履歴を確認してください。');
            const imageUrls: string[] = [];
            for (const [index, image] of images.entries()) {
                const destination = path.join(directory, `${index + 1}.${image.mime === 'image/jpeg' ? 'jpg' : 'png'}`);
                await writeFile(destination, Buffer.from(image.data, 'base64'));
                imageUrls.push(destination);
            }
            await writeJSON(path.join(directory, 'result.json'), resultSchema, { imageUrls, actualUsd, usage });
            return { engineJobId: take.id };
        } catch (error) {
            // 受付後に解析や保存が失敗した場合も、課金の可能性がある組として予算と履歴を保持する
            if (hasAcceptedResponse && !(error instanceof SubmissionUnknownError)) throw new SubmissionUnknownError('画像の応答を保存できませんでした。保存した応答と提供元の履歴を確認してください。', { cause: error });
            throw error;
        }
    }

    /** 保存済みの応答から、完成画像と使用量を読み出す。
     * @param engineJobId 組の先頭テイク ID
     * @param signal 終了通知
     * @returns 完了画像と使用量
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        signal.throwIfAborted();
        return { status: 'succeeded', ...await readJSON(path.join(this.directory, engineJobId, 'result.json'), resultSchema) };
    }

    /** 保存済みの画像を取り込み用の一時ファイルへコピーする。
     * @param url 保存した画像のパス
     * @param destination 取り込み用のパス
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();
        await copyFile(url, destination);
    }

    /** 保存済みの応答があれば、要求を再送せず既存のジョブ ID を返す。
     * @param takeID 組の先頭テイク ID
     * @param signal 終了通知
     * @returns 保存済みのジョブ ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal): Promise<{ engineJobId: string } | undefined> {
        signal.throwIfAborted();
        try { await readJSON(path.join(this.directory, takeID, 'result.json'), resultSchema); return { engineJobId: takeID }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
}
