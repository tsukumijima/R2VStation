import type { Composition, Take } from '~/.server/schema';

export type EngineSettings = Composition['engine'];
export const referenceLimits = { image: 9, video: 3, audio: 3, total: 15, videoTotalSec: 15, audioTotalSec: 15 };
const ratios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const seedance = { ratios, durations: { min: 4, max: 15 }, supportsAudio: true, isAudioAlwaysOn: false, referenceLimits };
// fal の公開 OpenAPI に合わせ、アプリ共通の上限より厳しい制限を使う
// https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=minimax/h3-max/reference-to-video
const fal = { engineLabel: 'fal.ai', isBillable: true, ratios, durations: { min: 1, max: 15 }, resolutions: ['480p', '768p', '1080p'], supportsAudio: true, isAudioAlwaysOn: true, supportsDraft: false, promptMaxChars: 50000 };
const falReferences = { ...referenceLimits, total: 12 };
// Higgsfield 上の MAGI-2 の公式スキーマに合わせる
// https://dash.higgsfield.ai/models/sand/magi-2/reference-to-video/llms.txt
const magi2 = { engineId: 'higgsfield' as const, engineLabel: 'Higgsfield', isBillable: true, ratios, durations: { min: 4, max: 30 }, resolutions: ['1080p'], supportsAudio: true, isAudioAlwaysOn: false, supportsDraft: false, promptMaxChars: 15000 };
const magi2References = { image: 10, video: 5, audio: 5, total: 20, videoTotalSec: 30, audioTotalSec: 30 };
const noReferences = { image: 0, video: 0, audio: 0, total: 0, videoTotalSec: 0, audioTotalSec: 0 };
const videoCapabilities = [
    // ModelArk の固定の文字数上限は未確認のため、null で表す
    { ...seedance, engineId: 'modelark', engineLabel: 'ModelArk', isBillable: true, model: 'seedance-2.5', modelLabel: 'Seedance 2.5', resolutions: ['480p', '720p', '1080p'], supportsDraft: true, promptMaxChars: null },
    { ...seedance, engineId: 'modelark', engineLabel: 'ModelArk', isBillable: true, model: 'seedance-2.5-flash', modelLabel: 'Seedance 2.5 Flash', resolutions: ['480p', '720p'], supportsDraft: false, promptMaxChars: null },
    { ...seedance, engineId: 'modelark', engineLabel: 'ModelArk', isBillable: true, model: 'seedance-2.0', modelLabel: 'Seedance 2.0', resolutions: ['480p', '720p', '1080p'], supportsDraft: false, promptMaxChars: null },
    // Runway の実画面で選べる解像度に合わせ、尺と参照数は全エンジンで 2.0 互換に保つ
    { ...seedance, engineId: 'runway-unlimited', engineLabel: 'Runway Unlimited', isBillable: false, model: 'seedance-2.5', modelLabel: 'Seedance 2.5', resolutions: ['480p', '720p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-unlimited', engineLabel: 'Runway Unlimited', isBillable: false, model: 'seedance-2.5-flash', modelLabel: 'Seedance 2.5 Flash', resolutions: ['480p', '720p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-unlimited', engineLabel: 'Runway Unlimited', isBillable: false, model: 'seedance-2.0', modelLabel: 'Seedance 2.0', resolutions: ['480p', '720p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', engineLabel: 'Runway クレジット', isBillable: true, model: 'seedance-2.5', modelLabel: 'Seedance 2.5', resolutions: ['480p', '720p', '1080p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', engineLabel: 'Runway クレジット', isBillable: true, model: 'seedance-2.5-flash', modelLabel: 'Seedance 2.5 Flash', resolutions: ['480p', '720p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', engineLabel: 'Runway クレジット', isBillable: true, model: 'seedance-2.0', modelLabel: 'Seedance 2.0', resolutions: ['480p', '720p', '1080p', '4K'], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', engineLabel: 'Runway クレジット', isBillable: true, model: 'h3', modelLabel: 'H3', resolutions: ['768p', '2K'], durations: { min: 5, max: 15 }, supportsAudio: false, supportsDraft: false, promptMaxChars: 3500 },
    { ...fal, engineId: 'fal', model: 'minimax/h3/reference-to-video', modelLabel: 'H3 R2V', resolutions: ['480p', '768p', '2K', '4K'], ratios: ['Auto', ...ratios], durations: { min: 5, max: 15 }, referenceLimits: falReferences },
    { ...fal, engineId: 'fal', model: 'minimax/h3-max/reference-to-video', modelLabel: 'H3 Max R2V', ratios: ['Auto', ...ratios], referenceLimits: falReferences },
    { ...fal, engineId: 'fal', model: 'minimax/h3-max/text-to-video', modelLabel: 'H3 Max T2V', referenceLimits: noReferences },
    { ...fal, engineId: 'fal', model: 'minimax/h3-max-turbo/text-to-video', modelLabel: 'H3 Max Turbo T2V', referenceLimits: noReferences },
    // I2V では入力画像に合わせた縦横比で出力する
    { ...fal, engineId: 'fal', model: 'minimax/h3-max-turbo/image-to-video', modelLabel: 'H3 Max Turbo I2V', ratios: ['Auto'], referenceLimits: { ...noReferences, image: 1, total: 1 } },
    // Higgsfield は MAGI-2 の3モード (R2V・I2V・T2V) に対応する
    { ...magi2, model: 'sand/magi-2/reference-to-video', modelLabel: 'MAGI-2 R2V', referenceLimits: magi2References },
    // I2V は開始フレーム1枚が必須、2枚目は任意の終了フレームとして送信する
    { ...magi2, model: 'sand/magi-2/image-to-video', modelLabel: 'MAGI-2 I2V', referenceLimits: { ...noReferences, image: 2, total: 2 } },
    { ...magi2, model: 'sand/magi-2/text-to-video', modelLabel: 'MAGI-2 T2V', referenceLimits: noReferences },
] satisfies { engineId: EngineSettings['engineId']; engineLabel: string; isBillable: boolean; model: EngineSettings['model']; modelLabel: string; resolutions: string[]; ratios: string[]; durations: { min: number; max: number }; supportsAudio: boolean; isAudioAlwaysOn: boolean; supportsDraft: boolean; promptMaxChars: number | null; referenceLimits: typeof referenceLimits }[];

export const imageModels = {
    'gpt-image-2.5-flare': 'GPT Image 2.5 Flare',
    'gpt-image-2.5-sunburst': 'GPT Image 2.5 Sunburst',
    'gemini-nano-banana-2.1': 'Nano Banana 2.1',
    'gemini-3.1-flash-lite-image': 'Nano Banana 2 Lite',
} as const;
const imageRatios = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'];
export const imageCapabilities = Object.entries(imageModels).flatMap(([model, modelLabel]) => {
    const isGPT = model.startsWith('gpt-');
    const isLite = model === 'gemini-3.1-flash-lite-image';
    return ([isGPT ? 'openai' : 'google', 'runway-unlimited', 'runway-credits'] as const).map((engineId) => {
        const isRunway = engineId.startsWith('runway-');
        const limit = isGPT ? 16 : isRunway ? 14 : isLite ? 18 : 15;
        return {
            kind: 'image' as const, engineId, model: model as keyof typeof imageModels, modelLabel,
            engineLabel: { openai: 'OpenAI', google: 'Google', 'runway-unlimited': 'Runway Unlimited', 'runway-credits': 'Runway クレジット' }[engineId],
            isBillable: engineId !== 'runway-unlimited', resolutions: isLite ? ['1K'] : ['1K', '2K', '4K'],
            ratios: !isGPT && !isLite ? [...(isRunway ? ['Auto', '9:21'] : []), '8:1', '4:1', ...imageRatios, '1:4', '1:8'] : [...(!isGPT && isRunway ? ['Auto'] : []), ...imageRatios],
            imageCounts: isRunway ? [1, 4] : [1, 2, 4], qualities: isGPT ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
            durations: { min: 0, max: 0 }, supportsAudio: false, isAudioAlwaysOn: false, supportsDraft: false, promptMaxChars: isRunway ? (isGPT ? 32000 : isLite ? 50000 : 55000) : null,
            referenceLimits: { ...noReferences, image: limit, total: limit },
        };
    });
});
export const engineCapabilities = [
    ...videoCapabilities.map((ability) => ({ ...ability, kind: 'video' as const, imageCounts: [] as number[], qualities: [] as string[] })),
    ...imageCapabilities,
];

/** 画像モデルかどうかを判定する。
 * @param engine 選択したモデル
 * @returns 画像を出力する設定か
 */
export function isImageEngine(engine: Pick<EngineSettings, 'model'>): boolean { return engine.model in imageModels; }

/** エンジンとモデルの組に対応する能力を返す。
 * @param engine 選択した設定
 * @returns 対応する能力
 */
export function capabilities(engine: Pick<EngineSettings, 'engineId' | 'model'>) {
    const entry = engineCapabilities.find((item) => item.engineId === engine.engineId && item.model === engine.model);
    if (!entry) throw new Error('このエンジンでは選択したモデルを使えません。');
    return entry;
}

/** 待ち行列から投入可能なテイクを選ぶ。クレジットには枠の制約を掛けない。
 * @param queued queueKey 順の待ち行列
 * @param running 投入中または生成中のテイク
 * @returns この時点で投入できるテイク
 */
export function selectNextTakes<T extends Pick<Take, 'engine'>>(queued: readonly T[], running: readonly T[]): T[] {
    const selected = queued.filter((take) => take.engine && take.engine.engineId !== 'runway-unlimited');
    const unlimited = queued.filter((take) => take.engine?.engineId === 'runway-unlimited');
    const active = running.filter((take) => take.engine?.engineId === 'runway-unlimited');
    // 画像の組は同時に1件とし、動画と合わせて Unlimited の2枠に収める
    if (active.length < 2 && !active.some((take) => take.engine && isImageEngine(take.engine))) {
        const image = unlimited.find((take) => take.engine && isImageEngine(take.engine));
        if (image) { selected.push(image); active.push(image); }
    }
    const waiting = unlimited.filter((take) => take.engine && !isImageEngine(take.engine));
    // 動画が生成中でなければ、待ち行列の先頭が 2.0 でも 2.5 から開始する
    const draftModel = waiting.find((take) => take.engine?.model === 'seedance-2.5');
    if (active.length < 2 && !active.some((take) => take.engine && !isImageEngine(take.engine)) && draftModel) { selected.push(draftModel); active.push(draftModel); }
    // 2.5 が待っている間に 2.0 や 2.5 Flash を単独で追加すると、2.5 がいつまでも開始できない
    if (draftModel && !active.some((take) => take.engine?.model === 'seedance-2.5')) return selected;
    for (const take of waiting) {
        if (active.length >= 2) break;
        if (take.engine?.model !== 'seedance-2.0' && take.engine?.model !== 'seedance-2.5-flash') continue;
        selected.push(take); active.push(take);
    }
    return selected;
}
