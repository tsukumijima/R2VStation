import { happyWanModels } from '~/.server/engines/providers/happywan';
import { klingPreview, magiCapabilities, magiPrice, magiVersions } from '~/.server/engines/providers/shared';

import type { PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition } from '~/.server/engines/providers/types';

/** WaveSpeedAI のモデル。投入する本文をモデルごとに組み立てる */
export interface WaveSpeedModel extends ModelDefinition {
    /**
     * 投入する本文を組み立てる
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references アップロード済みの公開 URL の参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown>;
}

const magiModels: WaveSpeedModel[] = magiVersions.map((version) => ({
    id: `sand-ai/magi-${version}/reference-to-video`, label: `MAGI-${version}`, fileLabel: `MAGI${version}`,
    // WaveSpeedAI では参照なしのテキストだけでも生成でき、prompt は必須
    // https://wavespeed.ai/docs/docs-api/sand-ai/magi-2/reference-to-video
    capabilities: magiCapabilities(version, { requiresPrompt: true }),
    price: (input) => magiPrice(version, input),
    /**
     * 公式の入力項目 (解像度は 1080p 固定のため送らない) を組み立てる
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 公開 URL の参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown> {
        const body: Record<string, unknown> = { prompt, aspect_ratio: engine.ratio, duration: engine.duration, generate_audio: engine.generateAudio };
        for (const [kind, key] of [['image', 'reference_images'], ['video', 'reference_videos'], ['audio', 'reference_audios']] as const) {
            const urls = references.filter((reference) => reference.kind === kind).map((reference) => reference.url);
            if (urls.length > 0) body[key] = urls;
        }
        return body;
    },
}));

export const waveSpeedModels: WaveSpeedModel[] = [
    ...magiModels,
    {
        ...klingPreview,
        id: 'kwaivgi/kling-v4.5-preview/reference-to-video',
        // https://wavespeed.ai/docs/docs-api/kwaivgi/kling-v4.5-preview/reference-to-video
        price: ({ engine }) => ({
            usd: engine.duration * (engine.resolution === '480p' ? 0.0627 : 0.2337),
            notes: engine.resolution === '480p' ? ['1080p の動画が必要な場合は、新しく生成してください。'] : [],
        }),
        buildRequest: (engine, prompt, references) => ({
            prompt, reference_images: references.map((reference) => reference.url),
            duration: engine.duration, resolution: engine.resolution, aspect_ratio: engine.ratio.toLowerCase(),
        }),
    },
    ...happyWanModels('wavespeed'),
];
