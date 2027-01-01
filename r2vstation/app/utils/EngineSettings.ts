import type { EngineSettings, ModelCapability } from '~/components/GenerateViewModels';


/** 480p の選択が下書きの指定を兼ねるモデル */
export const klingDraftModels = ['kling/v4.5-preview/reference-to-video', 'kling-video/v4.5-preview/image-to-video'];

/**
 * 下書きの設定をそろえ、モデルを選び直すときだけ選択肢の範囲に収める。
 * @param settings 下書きや過去の版に記録された設定
 * @param target 選択先のモデル。省略時は入力値をサーバーで検証するため、Kling の下書き指定だけを補う
 * @returns 編集に使う生成設定
 */
export function normalizeDraftSettings(settings: EngineSettings, target?: {
    engineId: string;
    model: Omit<ModelCapability, 'label' | 'isPromptOptional' | 'requiresReference'>;
}): EngineSettings {
    // Kling では 480p と下書き指定のどちらからでも同じ設定を復元できる
    const isKling = klingDraftModels.includes(target?.model.model ?? settings.model);
    const isDraft = settings.draft || (isKling && settings.resolution === '480p');
    if (!target) return isKling && isDraft ? { ...settings, draft: true, resolution: '480p' } : settings;

    const { engineId, model } = target;
    const resolution = model.resolutions.includes(settings.resolution) ? settings.resolution : model.resolutions[0];
    return {
        engineId,
        model: model.model,
        resolution: isKling ? (isDraft ? '480p' : '1080p') : resolution,
        ratio: model.ratios.includes(settings.ratio) ? settings.ratio : model.ratios[0],
        duration: Math.min(model.durations.max, Math.max(model.durations.min, Math.round(settings.duration))),
        // 音声を切る設定がないモデルは、音声つきに固定する
        generateAudio: model.isAudioAlwaysOn || (model.supportsAudio && settings.generateAudio),
        draft: model.supportsDraft && isDraft,
        shouldTrimReferenceMargins: settings.shouldTrimReferenceMargins,
        // 画像の枚数と品質は、選べるモデルだけが持つ
        imageCount: model.imageCounts.length === 0
            ? undefined
            : (model.imageCounts.includes(settings.imageCount ?? 1) ? settings.imageCount ?? 1 : model.imageCounts[0]) as EngineSettings['imageCount'],
        quality: model.qualities.length === 0
            ? undefined
            : (model.qualities.includes(settings.quality ?? 'medium') ? settings.quality ?? 'medium' : model.qualities[0]) as EngineSettings['quality'],
    };
}
