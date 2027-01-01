import { findProvider, providers, resolveModel } from '~/.server/engines/providers';
import { normalizeDraftSettings } from '~/utils/EngineSettings';

import type { EngineSettings, ModelCapabilities } from '~/.server/engines/providers/types';

export type { EngineSettings } from '~/.server/engines/providers/types';

/** 画面と MCP に返す、エンジンとモデルの組ごとの能力 */
export type EngineCapability = ModelCapabilities & { engineId: EngineSettings['engineId']; engineLabel: string; isBillable: boolean; model: EngineSettings['model']; modelLabel: string };

/** 登録済みの提供元から集めた、エンジンとモデルの組ごとの能力の表 */
export const engineCapabilities: EngineCapability[] = providers.flatMap((provider) => provider.models.map((model) => ({
    engineId: provider.id, engineLabel: provider.label, isBillable: provider.isBillable,
    model: model.id, modelLabel: model.label, ...model.capabilities,
})));

/**
 * 廃止した提供元の下書きは、同じ種類の現行モデルから同じ ID を優先して選び直す。
 * @param kind セッションの種類
 * @param engine 保存済みの生成設定
 * @returns 下書きの編集と見積もりに使う設定
 */
export function normalizeDraftEngine(kind: ModelCapabilities['kind'], engine: EngineSettings): EngineSettings {
    // 現行の提供元で選べないモデルは、投入前の検証で理由を返す
    if (findProvider(engine.engineId)) return normalizeDraftSettings(engine);
    const models = engineCapabilities.filter((item) => item.kind === kind);
    const model = models.find((item) => item.model === engine.model) ?? models[0];
    return normalizeDraftSettings(engine, { engineId: model.engineId, model });
}

/** 画像モデルかどうかを判定する。
 * @param engine 選択したモデル
 * @returns 画像を出力する設定か
 */
export function isImageEngine(engine: Pick<EngineSettings, 'model'>): boolean {
    return engineCapabilities.some((item) => item.model === engine.model && item.kind === 'image');
}

/** エンジンとモデルの組に対応する能力を返す。
 * @param engine 選択した設定
 * @returns 対応する能力
 */
export function capabilities(engine: Pick<EngineSettings, 'engineId' | 'model'>): EngineCapability {
    const { provider, model } = resolveModel(engine);
    return engineCapabilities.find((item) => item.engineId === provider.id && item.model === model.id)!;
}
