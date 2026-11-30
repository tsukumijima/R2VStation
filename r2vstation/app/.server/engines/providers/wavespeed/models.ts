import { magi2Capabilities, magi2Price } from '~/.server/engines/providers/shared';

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

export const waveSpeedModels: WaveSpeedModel[] = [
    {
        id: 'sand-ai/magi-2/reference-to-video', label: 'MAGI-2 R2V', fileLabel: 'MAGI2',
        // WaveSpeedAI では参照なしのテキストだけでも生成でき、prompt は必須
        // https://wavespeed.ai/docs/docs-api/sand-ai/magi-2/reference-to-video
        capabilities: magi2Capabilities({ requiresPrompt: true }),
        price: magi2Price,
        /**
         * 公式の入力項目 (解像度は 1080p 固定のため送らない) を組み立てる
         * @param engine 出力設定
         * @param prompt 送信するプロンプトの全文
         * @param references 公開 URL の参照
         * @returns API の本文
         */
        buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown> {
            const body: Record<string, unknown> = { prompt, aspect_ratio: engine.ratio, duration: engine.duration, generate_audio: engine.generateAudio };
            for (const [kind, key] of [['image', 'images'], ['video', 'videos'], ['audio', 'audios']] as const) {
                const urls = references.filter((reference) => reference.kind === kind).map((reference) => reference.url);
                if (urls.length > 0) body[key] = urls;
            }
            return body;
        },
    },
];
