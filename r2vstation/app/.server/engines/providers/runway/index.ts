import { runwayCreditsModels, runwayUnlimitedModels } from '~/.server/engines/providers/runway/models';

import type { RunwayModel } from '~/.server/engines/providers/runway/models';
import type { EngineSettings, ProviderDefinition } from '~/.server/engines/providers/types';

// Runway の投入は、サーバーが所有する1つのブラウザを共有するため、起動処理 (services.ts) でアダプタを作る
// ブラウザから元ファイルをアップロードするため、同じファイル ID の最新の内容を参照に使う

/** Runway Unlimited (追加の料金なし・同時2件まで) */
export const runwayUnlimitedProvider: ProviderDefinition<RunwayModel> = {
    id: 'runway-unlimited',
    label: 'Runway Unlimited',
    isBillable: false,
    models: runwayUnlimitedModels,
    unavailableReason: 'Runway の自動操作はまだつながっていないため、投入できません。',
    usesLatestReferenceContent: true,
};

/** Runway のクレジット消費の生成 */
export const runwayCreditsProvider: ProviderDefinition<RunwayModel> = {
    id: 'runway-credits',
    label: 'Runway クレジット',
    isBillable: true,
    models: runwayCreditsModels,
    unavailableReason: 'Runway の自動操作はまだつながっていないため、投入できません。',
    usesLatestReferenceContent: true,
};

/**
 * Runway の画面のモデル一覧で選ぶ名前を返す
 * @param engine 出力設定
 * @returns モデルの名前
 */
export function runwayModelLabel(engine: Pick<EngineSettings, 'engineId' | 'model'>): string {
    const provider = [runwayUnlimitedProvider, runwayCreditsProvider].find((item) => item.id === engine.engineId);
    const model = provider?.models.find((item) => item.id === engine.model);
    if (!model) throw new Error('Runway ではこのモデルを使えません。');
    return model.uiLabel;
}
