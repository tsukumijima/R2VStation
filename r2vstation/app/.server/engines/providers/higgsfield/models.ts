import { magiCapabilities, magiPrice, magiVersions } from '~/.server/engines/providers/shared';

import type { PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition } from '~/.server/engines/providers/types';

/** Higgsfield のモデル。投入する本文をモデルごとに組み立てる */
export interface HiggsfieldModel extends ModelDefinition {
    /**
     * 投入する本文を組み立てる
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 一時アップロード済みの公開 HTTPS URL の参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown>;
}

export const higgsfieldModels: HiggsfieldModel[] = magiVersions.map((version) => ({
    id: `sand/magi-${version}/reference-to-video`, label: `MAGI-${version}`, fileLabel: `MAGI${version}`,
    // Higgsfield の R2V は参照が1件以上必須で、プロンプトは省略できる
    capabilities: magiCapabilities(version, {
        isPromptOptional: true, requiresReference: true, promptMaxChars: version === '2.5' ? 20000 : 15000,
    }),
    price: (input) => magiPrice(version, input),
    /**
     * 公式 JSON スキーマは additionalProperties: false のため、有効な項目だけを送る
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 公開 HTTPS URL の参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown> {
        const body: Record<string, unknown> = { duration: engine.duration, resolution: engine.resolution, aspect_ratio: engine.ratio, generate_audio: engine.generateAudio };
        // prompt は minLength: 1 かつ空白のみ不可のため、空文字ならキーごと省く
        if (prompt.trim().length > 0) body.prompt = prompt;
        for (const [kind, key] of [['image', 'image_urls'], ['video', 'video_urls'], ['audio', 'audio_urls']] as const) {
            const urls = references.filter((reference) => reference.kind === kind).map((reference) => reference.url);
            if (urls.length > 0) body[key] = urls;
        }
        return body;
    },
}));
