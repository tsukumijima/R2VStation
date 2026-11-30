import { formatReference } from '~/.server/engines/prompt';
import { falProvider } from '~/.server/engines/providers/fal';
import { googleProvider } from '~/.server/engines/providers/google';
import { higgsfieldProvider } from '~/.server/engines/providers/higgsfield';
import { modelArkProvider } from '~/.server/engines/providers/modelark';
import { openAIProvider } from '~/.server/engines/providers/openai';
import { runwayCreditsProvider, runwayUnlimitedProvider } from '~/.server/engines/providers/runway';
import { waveSpeedProvider } from '~/.server/engines/providers/wavespeed';

import type { EngineAdapter } from '~/.server/engines/adapter';
import type { EngineSettings, ModelDefinition, ProviderContext, ProviderDefinition, ReferenceKind } from '~/.server/engines/providers/types';

/**
 * 登録済みの提供元。新しい提供元やモデルは、ProviderDefinition を実装したモジュールをここへ足すだけで画面・見積もり・投入に現れる。
 * 並び順は画面の選択肢の順になる。Runway の2つを先に置き、API の提供元は動画の ModelArk・fal.ai・WaveSpeedAI・Higgsfield、画像の OpenAI・Google の順にする
 */
export const providers: readonly ProviderDefinition[] = [
    runwayUnlimitedProvider,
    runwayCreditsProvider,
    modelArkProvider,
    falProvider,
    waveSpeedProvider,
    higgsfieldProvider,
    openAIProvider,
    googleProvider,
];

/**
 * 識別子から提供元を探す
 * @param engineId エンジンの識別子
 * @returns 提供元 (未登録の識別子は undefined)
 */
export function findProvider(engineId: string): ProviderDefinition | undefined {
    return providers.find((provider) => provider.id === engineId);
}

/**
 * エンジンとモデルの組に対応するモデル定義を返す
 * @param engine 選択した設定
 * @returns 提供元とモデル定義
 */
export function resolveModel(engine: Pick<EngineSettings, 'engineId' | 'model'>): { provider: ProviderDefinition; model: ModelDefinition } {
    const provider = findProvider(engine.engineId);
    const model = provider?.models.find((item) => item.id === engine.model);
    if (!provider || !model) {
        // 提供を終えたモデルは、過去のテイクで選ばれていても新しく投入できない
        if (provider?.retiredModels?.includes(engine.model)) throw new Error(`${provider.label} の ${engine.model} は提供を終えました。別のモデルを選んでください。`);
        throw new Error('このエンジンでは選択したモデルを使えません。');
    }
    return { provider, model };
}

/**
 * 提供元ごとのプロンプト中の参照表記を返す
 * @param engineId エンジンの識別子
 * @returns 参照表記を作る関数
 */
export function referenceFormatter(engineId: string): (kind: ReferenceKind, number: number) => string {
    return findProvider(engineId)?.formatReference ?? formatReference;
}

/**
 * 起動処理で作る提供元 (Runway) を除き、登録済みの提供元のアダプタを作る
 * @param context 設定とデータの保存先
 * @returns アダプタの一覧
 */
export function createAdapters(context: ProviderContext): EngineAdapter[] {
    return providers.flatMap((provider) => provider.createAdapter ? [provider.createAdapter(context)] : []);
}
