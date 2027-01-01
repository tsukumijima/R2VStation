import { stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { SubmissionUnknownError, TransientPollError } from '~/.server/engines/adapter';
import { happyWanCost } from '~/.server/engines/providers/alibaba/models';
import { downloadVideo } from '~/.server/engines/providers/modelark/adapter';
import { mapReferences, prepareReferenceImage, probeVideoStreams, readDataUri, referenceCacheDirectory, transcodeReference } from '~/.server/engines/references';

import type { EngineAdapter, PreparedReference, PollResult, ReferencePreparation, StartSubmission } from '~/.server/engines/adapter';
import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Composition, Take } from '~/.server/schema';

const taskSchema = z.object({
    output: z.object({
        task_id: z.string().min(1), task_status: z.string().optional(), video_url: z.string().url().optional(),
        code: z.string().optional(), message: z.string().optional(),
    }),
    usage: z.record(z.string(), z.unknown()).optional(),
});

/** Alibaba Cloud Model Studio の非同期動画生成 API */
export class AlibabaAdapter implements EngineAdapter {
    readonly id = 'alibaba';
    readonly download = downloadVideo;

    /** @param context 接続設定と参照キャッシュの保存先 */
    constructor(private readonly context: ProviderContext) {}

    /** 参照の公開前と投入直前に設定を確認する
     * @returns ワークスペースの接続先と API キー
     */
    private settings() {
        const { baseUrl, apiKey } = this.context.config.alibaba;
        if (!baseUrl) throw new Error('設定画面の Alibaba Cloud に、Model Studio のワークスペース専用の Base URL を入力してください。');
        if (!apiKey.trim()) throw new Error('設定画面の Alibaba Cloud に API キーを入力してください。');
        return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey };
    }

    /** 動画だけを一時公開し、画像と音声は送信データに埋め込む
     * @param references 承認時の参照
     * @param context 動画の配信口と終了通知
     * @returns 入力順の参照
     */
    async prepareReferences(references: Composition['references'], { delivery, signal, engine }: ReferencePreparation): Promise<PreparedReference[]> {
        this.settings();
        const videos: string[] = [];
        const { config, dataDirectory } = this.context;
        const prepared = await mapReferences(config, dataDirectory, references, signal, async (reference, { filePath, identity }) => {
            if (reference.kind === 'image') {
                const image = await prepareReferenceImage(filePath, identity, dataDirectory, {
                    cacheTag: 'alibaba', minShortEdge: 240, maxEdge: 8000, aspectRange: [1 / 8, 8], maxBytes: 30000000 - 1,
                    shouldTrimReferenceMargins: engine?.shouldTrimReferenceMargins,
                    sizeError: 'HappyWan の参照画像は短辺240ピクセル以上、長辺が短辺の8倍以内の画像を選んでください。',
                }, signal);
                return { kind: 'image', url: await readDataUri(image.filePath, image.contentType) };
            }
            const extension = path.extname(filePath).toLowerCase();
            if (reference.kind === 'video') {
                if ((await stat(filePath)).size > 200000000) throw new Error('参照動画は200MB以下にしてください。');
                const streams = await probeVideoStreams(filePath, signal);
                const video = streams.find(stream => stream.codec_type === 'video');
                const audio = streams.find(stream => stream.codec_type === 'audio');
                const [frames, seconds] = (video?.avg_frame_rate ?? '0/1').split('/').map(Number);
                const fps = frames / seconds;
                const width = video?.width ?? 0;
                const height = video?.height ?? 0;
                if (!['.mp4', '.mov'].includes(extension) || !['h264', 'hevc'].includes(video?.codec_name ?? '') ||
                    (audio && !['aac', 'mp3'].includes(audio.codec_name ?? '') && !(extension === '.mov' && audio.codec_name?.startsWith('pcm_')))) {
                    throw new Error('参照動画は H.264 / H.265 の MP4 または MOV を選んでください。音声は AAC・MP3・MOV の PCM に対応しています。');
                }
                if (!Number.isFinite(fps) || fps < 24 || fps > 60 || Math.min(width, height) < 240 || Math.max(width, height) > 4096 || width / height < 1 / 8 || width / height > 8) {
                    throw new Error('参照動画は24〜60fps、各辺240〜4096ピクセルで、長辺が短辺の8倍以内のものを選んでください。');
                }
                videos.push(filePath);
                return { kind: 'video', url: '' };
            }
            let audioPath = filePath;
            if (!['.wav', '.mp3'].includes(extension)) {
                audioPath = path.join(referenceCacheDirectory(dataDirectory), identity.fingerprint + '-mp3-192k.mp3');
                await transcodeReference(filePath, audioPath, ['-vn', '-codec:a', 'libmp3lame', '-b:a', '192k'], signal);
            }
            if ((await stat(audioPath)).size > 15000000) throw new Error('参照音声は15MB以下にしてください。');
            return { kind: 'audio', url: await readDataUri(audioPath, extension === '.wav' ? 'audio/wav' : 'audio/mp3') };
        });
        if (videos.length) {
            const urls = await delivery.start(videos, signal);
            let index = 0;
            for (const reference of prepared) if (reference.kind === 'video') reference.url = urls[index++];
        }
        return prepared;
    }

    /** 非同期生成を依頼する
     * @param take 承認時のテイク
     * @param references 送信する参照
     * @param draftTaskID 未使用
     * @param signal 終了通知
     * @param startSubmission 課金リクエスト直前の記録
     * @returns 受付済みのタスク ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, startSubmission?: StartSubmission) {
        const engine = take.engine;
        if (!engine) throw new Error('生成テイクのエンジン設定がありません。');
        const media = references.map(({ kind, url }) => ({ type: 'reference_' + kind, url }));
        const body = JSON.stringify({
            model: engine.model,
            input: { prompt: take.sentPrompt, media: media.length ? media : undefined },
            parameters: {
                reference_task_type: media.length ? 'reference' : 'auto',
                resolution: engine.resolution.toUpperCase(), ratio: engine.ratio === 'Auto' ? 'adaptive' : engine.ratio,
                duration: engine.duration, audio: engine.generateAudio,
            },
        });
        const { output } = await this.request('/services/aigc/video-generation/video-synthesis', signal, body, startSubmission);
        return { engineJobId: output.task_id };
    }

    /** タスクの進捗と生成結果を取得する
     * @param engineJobId タスク ID
     * @param signal 終了通知
     * @param connection 未使用
     * @param take 生成時のテイク
     * @returns 状態と結果 URL、使用量
     */
    async poll(engineJobId: string, signal: AbortSignal, connection?: undefined, take?: Take): Promise<PollResult> {
        const { output, usage } = await this.request('/tasks/' + encodeURIComponent(engineJobId), signal);
        switch (output.task_status) {
            case 'PENDING': return { status: 'queued' };
            case 'RUNNING': return { status: 'running' };
            case 'FAILED':
            case 'CANCELED': return { status: 'failed', error: output.message ?? output.code ?? output.task_status };
            case 'SUCCEEDED': {
                // duration は入出力の合計。Prime では単価が異なるので内訳で計算する
                const engine = take?.engine;
                // 単価が異なるリージョンでは Global の見積もりを実績として記録しない
                const isGlobal = /\.(ap-northeast-1|eu-central-1|cn-hongkong)\.maas\.aliyuncs\.com$/.test(new URL(this.context.config.alibaba.baseUrl).hostname);
                const actualUsd = isGlobal && engine && typeof usage?.input_video_duration === 'number' && typeof usage.output_video_duration === 'number'
                    ? happyWanCost(engine.model, engine.resolution, usage.output_video_duration, usage.input_video_duration) : undefined;
                return { status: 'succeeded', videoUrl: output.video_url, usage, actualUsd };
            }
            default: return { status: 'unknown' };
        }
    }

    /** 課金リクエストの受付不明と状態確認の一時障害を区別する
     * @param endpoint API のパス
     * @param signal 終了通知
     * @param body 投入する場合の JSON
     * @param startSubmission 送信直前の記録
     * @returns タスクの応答
     */
    private async request(endpoint: string, signal: AbortSignal, body?: string, startSubmission?: StartSubmission) {
        const { baseUrl, apiKey } = this.settings();
        const headers = new Headers({ Authorization: 'Bearer ' + apiKey });
        if (body) {
            headers.set('Content-Type', 'application/json');
            headers.set('X-DashScope-Async', 'enable');
        }
        // 参照素材を含む投入では、送信中にタイムアウトして受付不明になるのを避けるため、128KiB ごとに1秒を加算する
        const timeout = body ? 30000 + Math.ceil(Buffer.byteLength(body) / (128 * 1024)) * 1000 : 30000;
        await startSubmission?.();
        let response: Response;
        let content: string;
        try {
            response = await fetch(baseUrl + '/api/v1' + endpoint, {
                method: body ? 'POST' : 'GET', headers, body, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
            });
            content = await response.text();
        } catch (cause) {
            if (body) throw new SubmissionUnknownError('Alibaba Cloud の履歴で投入結果を確認してください。自動で再投入は行いません。', { cause });
            throw new TransientPollError('Alibaba Cloud のタスクの状態を取得できませんでした。', { cause });
        }
        if (response.status >= 500 || response.status === 408 || (!body && response.status === 429)) {
            if (body) throw new SubmissionUnknownError(`Alibaba Cloud の履歴で投入結果を確認してください (${response.status})。`);
            throw new TransientPollError(`Alibaba Cloud のタスクの状態を取得できませんでした (${response.status})。`);
        }
        if (!response.ok) throw new Error(`Alibaba Cloud がリクエストを拒否しました (${response.status}): ${content}`);
        try {
            return taskSchema.parse(JSON.parse(content));
        } catch (cause) {
            if (body) throw new SubmissionUnknownError('Alibaba Cloud の受付結果を読み取れませんでした。履歴を確認してください。', { cause });
            throw cause;
        }
    }
}
