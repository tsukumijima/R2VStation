import dayjs from 'dayjs';

import { happyWanModels } from '~/.server/engines/providers/happywan';
import { prepareKlingSheet } from '~/.server/engines/providers/higgsfield/kling';
import { klingPreview, magiCapabilities, magiPrice, magiVersions, videoRatios } from '~/.server/engines/providers/shared';

import type { PreparedReference } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition } from '~/.server/engines/providers/types';

/** Higgsfield のモデル。投入する本文をモデルごとに組み立てる */
export interface HiggsfieldModel extends ModelDefinition {
    readonly draftEndpoint?: string;
    /**
     * 投入する本文を組み立てる
     * @param engine 出力設定
     * @param prompt 送信するプロンプトの全文
     * @param references 一時アップロード済みの公開 HTTPS URL の参照
     * @returns API の本文
     */
    buildRequest(engine: EngineSettings, prompt: string, references: readonly PreparedReference[]): Record<string, unknown>;
}

const KLING_PROMPT_MAX_CHARS = 52000;
const magiModels: HiggsfieldModel[] = magiVersions.map((version) => ({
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

export const higgsfieldModels: HiggsfieldModel[] = [
    ...magiModels,
    {
        ...klingPreview,
        id: 'kling-video/v4.5-preview/image-to-video',
        draftEndpoint: 'kling-video/v4.5-preview/finalize-draft',
        capabilities: { ...klingPreview.capabilities, ratios: videoRatios, supportsDraft: true, promptMaxChars: KLING_PROMPT_MAX_CHARS },
        // https://docs.higgsfield.ai/docs/enterprise/data-retention
        draftExpiresAt: completedAt => dayjs(completedAt).add(7, 'day').valueOf(),
        async validatePrompt(prompt, engine, references, context) {
            // 最大9枚なので行・列番号は1桁。最長の位置表記でも収まれば、見積もり時の画像合成を省ける
            const longest = references.map(() => 'row 9 of 9-column 9 of 9');
            if (Array.from(klingPrompt(prompt, longest)).length <= KLING_PROMPT_MAX_CHARS) return;

            // 上限付近では余白設定を反映した実際の配置で本文中の参照も展開して判定する
            const sheet = await prepareKlingSheet(context, references, engine, new AbortController().signal);
            if (Array.from(klingPrompt(prompt, sheet.panels)).length > KLING_PROMPT_MAX_CHARS) {
                throw new Error('参照シートの説明を含めて52,000文字以内になるようにプロンプトを短くしてください。');
            }
        },
        price: ({ engine }) => ({
            usd: engine.duration * (engine.resolution === '480p' ? 49 : 197) / 1000,
            notes: ['参照画像を1枚にまとめて先頭フレームに指定するため、冒頭に参照画像が映る場合があります。',
                ...(engine.draft ? ['下書きの期限内に別料金で 1080p に本生成できます。'] : [])],
        }),
        buildRequest: (engine, prompt, references) => {
            const panels = references[0].panels;
            if (!panels || references.length !== 1) throw new Error('Kling の参照シートを作成できませんでした。');
            const sentPrompt = klingPrompt(prompt, panels);
            if (Array.from(sentPrompt).length > KLING_PROMPT_MAX_CHARS) throw new Error('参照シートの説明を含めて52,000文字以内になるようにプロンプトを短くしてください。');
            return {
                image_url: references[0].url, prompt: sentPrompt, duration: engine.duration,
                resolution: engine.resolution, draft: engine.draft,
            };
        },
    },
    ...happyWanModels('higgsfield'),
];

/** 参照シートの説明と本文中の位置表記を含む送信文を組み立てる。
 * @param prompt 参照チップを展開した本文
 * @param panels 画像番号順の位置表記
 * @returns Higgsfield に送る全文
 */
function klingPrompt(prompt: string, panels: string[]): string {
    // 画像内には文字を描かず、本文中の参照と配置の対応をプロンプトにだけ記録する
    const map = panels.map((position, index) => 'Image ' + (index + 1) + ' = ' + position).join(', ');
    const text = prompt.replace(/@Image\s*(\d+)/gi, (token, number) => {
        const position = panels[Number(number) - 1];
        return position ? 'Image ' + number + ' (' + position + ')' : token;
    });
    const instructions = 'REFERENCE SHEET. The first frame is a silent design reference only. Never show the sheet, grid or panels. Hard cut immediately to shot 1, full frame. All timings start at the cut.';
    return instructions + '\nPanel Map: ' + map + '.\n\n' + text;
}
