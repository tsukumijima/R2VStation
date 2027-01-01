import { videoCapabilities, videoRatios } from '~/.server/engines/providers/shared';

import type { PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition } from '~/.server/engines/providers/types';

/** 3社の HappyWan R2V を、各社のエンドポイントと SDR 単価で定義する。
 * @param provider 提供元
 * @returns 通常モデルと Prime の定義
 */
export function happyWanModels(provider: 'fal' | 'wavespeed' | 'higgsfield') {
    const isFal = provider === 'fal';
    const isWaveSpeed = provider === 'wavespeed';
    const keys = {
        fal: ['reference_image_urls', 'reference_video_urls', 'reference_audio_urls'],
        wavespeed: ['reference_images', 'reference_videos', 'reference_audios'],
        higgsfield: ['image_urls', 'video_urls', 'audio_urls'],
    }[provider];

    return [false, true].map((isPrime) => {
        const name = isWaveSpeed ? 'happywan' : 'happy-wan';
        const suffix = isPrime ? (isFal ? '/prime' : '-prime') : '';
        // Prime は参照動画が別単価。WaveSpeedAI は 1080p 以下で出力単価の60%
        const output: Record<string, number> = isPrime
            ? { '480p': isWaveSpeed ? 0.07 : 0.068, '720p': 0.14, '1080p': 0.28, '4K': provider === 'higgsfield' ? 0.459 : 0.51 }
            : { '480p': 0.05, '720p': 0.1, '1080p': 0.2 };
        const input: Record<string, number> = isPrime
            ? { '480p': isWaveSpeed ? 0.042 : 0.0408, '720p': 0.084, '1080p': 0.168, '4K': provider === 'higgsfield' ? 0.279 : 0.31 }
            : output;
        const model: ModelDefinition = {
            id: 'alibaba/' + name + suffix + '/reference-to-video',
            label: isPrime ? 'HappyWan Prime' : 'HappyWan', fileLabel: isPrime ? 'HappyWanPrime' : 'HappyWan',
            capabilities: videoCapabilities({
                resolutions: Object.keys(output), ratios: isWaveSpeed ? videoRatios : ['Auto', ...videoRatios],
                durations: { min: 2, max: 45 }, requiresReference: true, requiresPrompt: true, promptMaxChars: 25000,
                referenceLimits: { image: 50, video: 10, audio: 10, total: 70, videoTotalSec: 45, audioTotalSec: 45 },
                allowsAudioOnlyReferences: true,
            }),
            formatReference: (kind, number) => kind[0].toUpperCase() + kind.slice(1) + ' ' + number,
            /** Higgsfield の Prime は 4K のときだけ文字数の上限が下がる。
             * @param prompt 展開したプロンプト
             * @param engine 出力設定
             */
            validatePrompt(prompt, engine) {
                if (provider === 'higgsfield' && engine.resolution === '4K' && Array.from(prompt).length > 20000) {
                    throw new Error('Higgsfield の HappyWan Prime で 4K を選ぶ場合はプロンプトを20,000文字以内にしてください。');
                }
            },
            /** fal.ai の動画は 24〜60 fps、音声は WAV と MP3 だけを受け付ける。
             * @param references 参照素材の情報
             * @returns 参照動画は秒数で課金されるためトークンは使わない
             */
            async inspectReferences(references) {
                if (isFal) {
                    for (const reference of references) {
                        if (reference.kind === 'video' && (!reference.frameRate || reference.frameRate < 24 || reference.frameRate > 60)) {
                            throw new Error('fal.ai の HappyWan では参照動画を 24〜60 fps にしてください。');
                        }
                        if (reference.kind === 'audio' && !/\.(wav|mp3)$/i.test(reference.filePath)) {
                            throw new Error('fal.ai の HappyWan では参照音声を WAV または MP3 にしてください。');
                        }
                    }
                }
                return { referenceTokens: 0 };
            },
            specialPrices: isFal ? [{
                kind: 'multiplier', multiplier: 0.5, endsAt: '2027-01-14T00:00:00Z',
                note: '2027年1月14日 9:00 (日本時間) まで fal.ai の HappyWan 系は定価の半額です。',
            }] : isWaveSpeed ? [{
                kind: 'multiplier', multiplier: 0.95, note: 'WaveSpeedAI の表示価格に合わせて定価から5%引きで見積もっています。',
            }] : [],
            price: ({ engine, referenceVideoSeconds }) => ({
                // WaveSpeedAI は全クリップの合計を整数秒へ切り上げ、見積もりには素材の実尺を残す
                usd: engine.duration * output[engine.resolution] + (isWaveSpeed ? Math.ceil(referenceVideoSeconds) : referenceVideoSeconds) * input[engine.resolution],
                notes: ['参照動画は出力解像度に応じた秒単価で別途課金されます。'],
            }),
        };
        return {
            ...model,
            /** 空の配列を受け付けない提供元があるため、指定した種類だけを送る。
             * @param engine 出力設定
             * @param prompt 展開済みのプロンプト
             * @param references 送信用の参照
             * @returns 提供元のリクエスト本文
             */
            buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]) {
                const body: Record<string, unknown> = {
                    prompt, duration: engine.duration, resolution: engine.resolution.toLowerCase(),
                    aspect_ratio: engine.ratio === 'Auto' && isFal ? 'adaptive' : engine.ratio.toLowerCase(),
                    [isFal ? 'audio' : 'generate_audio']: engine.generateAudio,
                };
                for (const [index, kind] of ['image', 'video', 'audio'].entries()) {
                    const urls = references.filter(reference => reference.kind === kind).map(reference => reference.url);
                    if (urls.length) body[keys[index]] = urls;
                }
                return body;
            },
        };
    });
}
