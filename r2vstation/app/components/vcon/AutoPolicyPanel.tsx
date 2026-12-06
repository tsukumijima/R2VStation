import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import styles from './AutoPolicyPanel.module.scss';

/** プロバイダごとの自律生成上限 */
interface ProviderAutoPolicy {
    enabled: boolean;
    maxTakes: number | null;
    maxCredits: number | null;
    maxJpy: number | null;
}

/** セッション単位の宣言的な自律生成ポリシー */
export interface SessionAutoPolicy {
    enabled: boolean;
    providers: Record<string, ProviderAutoPolicy>;
}

const PROVIDER_META: { key: string; label: string; isCreditBased: boolean; isFree: boolean }[] = [
    { key: 'runway-unlimited', label: 'Runway Unlimited', isCreditBased: false, isFree: true },
    { key: 'runway-credits', label: 'Runway クレジット', isCreditBased: true, isFree: false },
    { key: 'modelark', label: 'ModelArk (Seedance)', isCreditBased: false, isFree: false },
    { key: 'fal', label: 'fal.ai (H3)', isCreditBased: false, isFree: false },
    { key: 'wavespeed', label: 'WaveSpeedAI (MAGI-2)', isCreditBased: false, isFree: false },
    { key: 'higgsfield', label: 'Higgsfield (MAGI-2)', isCreditBased: false, isFree: false },
    { key: 'openai', label: 'OpenAI (GPT Image)', isCreditBased: false, isFree: false },
    { key: 'google', label: 'Google (Nano Banana)', isCreditBased: false, isFree: false },
];

/**
 * 既定の自律生成ポリシーを生成する
 *
 * @returns SessionAutoPolicy
 */
export function defaultSessionAutoPolicy(): SessionAutoPolicy {
    return {
        enabled: true,
        providers: {
            'runway-unlimited': { enabled: true, maxTakes: null, maxCredits: null, maxJpy: null },
            'runway-credits': { enabled: false, maxTakes: 3, maxCredits: 500, maxJpy: 1000 },
            modelark: { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: 1000 },
            fal: { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: 500 },
            wavespeed: { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: 500 },
            higgsfield: { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: 500 },
            openai: { enabled: false, maxTakes: 6, maxCredits: null, maxJpy: 300 },
            google: { enabled: false, maxTakes: 6, maxCredits: null, maxJpy: 200 },
        },
    };
}

interface AutoPolicyPanelProps {
    policy: SessionAutoPolicy;
    onChange: (next: SessionAutoPolicy) => void;
}

/**
 * セッション単位の宣言的な自律生成ポリシー設定パネル
 *
 * 従来の1本ずつの承認待ちに代わり、プロバイダごとの上限本数・上限クレジット・上限円額を宣言的に設定する。
 * LLM エージェント (MCP) はこの枠内で生成 → タイル視覚検品 → 自動リテイクを完結できる。
 */
export function AutoPolicyPanel({ policy, onChange }: AutoPolicyPanelProps) {
    // 入力途中の空欄で意図せず無制限 (null) が保存されないよう、編集中の文字列だけローカルに保持する
    const editingDrafts = useSignal<Record<string, string>>({});

    const defaultProviders = defaultSessionAutoPolicy().providers;

    /**
     * プロバイダごとの設定を部分更新する
     *
     * @param key プロバイダキー
     * @param patch 更新項目
     */
    const patchProvider = (key: string, patch: Partial<ProviderAutoPolicy>) => {
        const current = policy.providers[key] ?? defaultProviders[key] ?? { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: null };
        onChange({
            ...policy,
            providers: {
                ...policy.providers,
                [key]: { ...current, ...patch },
            },
        });
    };

    /**
     * 入力途中のドラフトを確定し、正の数値なら保存する (空欄のまま確定しても無制限へ勝手に変えない)
     *
     * @param providerKey プロバイダキー
     * @param field 対象フィールド
     * @param minValue 最小許容値
     */
    const commitDraft = (
        providerKey: string,
        field: 'maxTakes' | 'maxCredits' | 'maxJpy',
        minValue: number,
    ) => {
        const draftKey = `${providerKey}:${field}`;
        const raw = editingDrafts.peek()[draftKey];
        if (raw === undefined) return;
        const nextDrafts = { ...editingDrafts.peek() };
        delete nextDrafts[draftKey];
        editingDrafts.value = nextDrafts;

        const trimmed = raw.trim();
        if (trimmed === '') return;
        const num = Number(trimmed);
        if (Number.isFinite(num) && num >= minValue) {
            patchProvider(providerKey, { [field]: Math.round(num) });
        }
    };

    /**
     * 上限入力欄と明示的な「無制限」切替ボタンを描画する
     *
     * @param providerKey プロバイダキー
     * @param field 対象フィールド
     * @param label 表示ラベル
     * @param currentValue 現在の確定値 (null で無制限)
     * @param isDisabled 無効か
     * @param minValue 最小値
     * @param step 刻み値
     * @param defaultNumeric 数値上限へ戻すときの既定値
     * @returns 入力要素
     */
    const renderLimitControl = (
        providerKey: string,
        field: 'maxTakes' | 'maxCredits' | 'maxJpy',
        label: string,
        currentValue: number | null,
        isDisabled: boolean,
        minValue: number,
        step: number,
        defaultNumeric: number,
    ) => {
        const draftKey = `${providerKey}:${field}`;
        const draftValue = editingDrafts.value[draftKey];
        const isUnlimited = currentValue === null;
        return (
            <label>
                <span>{label}</span>
                <input
                    type="number"
                    min={minValue}
                    step={step}
                    value={draftValue !== undefined ? draftValue : (currentValue ?? '')}
                    placeholder="無制限"
                    disabled={isDisabled}
                    onChange={(e) => {
                        editingDrafts.value = { ...editingDrafts.peek(), [draftKey]: e.target.value };
                    }}
                    onBlur={() => commitDraft(providerKey, field, minValue)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                            e.currentTarget.blur();
                        }
                    }}
                />
                <Tooltip content={isUnlimited === true ? '数値上限を設定する' : '明示的に上限なしへ切り替える'}>
                    <button
                        type="button"
                        className={[
                            styles['auto-policy__unlimited-btn'],
                            isUnlimited === true ? styles['auto-policy__unlimited-btn--on'] : '',
                        ].join(' ')}
                        disabled={isDisabled}
                        aria-label={`${label}の上限なし切替`}
                        onClick={() => {
                            const nextDrafts = { ...editingDrafts.peek() };
                            delete nextDrafts[draftKey];
                            editingDrafts.value = nextDrafts;
                            patchProvider(providerKey, { [field]: isUnlimited === true ? defaultNumeric : null });
                        }}
                    >
                        <Icon icon="material-symbols:all-inclusive" width={13} />
                    </button>
                </Tooltip>
            </label>
        );
    };

    return (
        <section className={styles['auto-policy']} aria-label="自律生成ポリシー">
            <div className={styles['auto-policy__header']}>
                <div className={styles['auto-policy__title']}>
                    <Icon icon="solar:cpu-bolt-linear" width={17} />
                    <span>LLM 自律生成・リテイク枠</span>
                </div>
                <button
                    type="button"
                    className={[styles['auto-policy__toggle'], policy.enabled === true ? styles['auto-policy__toggle--on'] : ''].join(' ')}
                    aria-pressed={policy.enabled}
                    onClick={() => onChange({ ...policy, enabled: !policy.enabled })}
                >
                    <Icon icon={policy.enabled === true ? 'material-symbols:check-circle' : 'material-symbols:pause-circle-outline'} width={15} />
                    <span>{policy.enabled === true ? '有効 (枠内は自動投入)' : '停止中'}</span>
                </button>
            </div>

            {policy.enabled === true && (
                <div className={styles['auto-policy__grid']}>
                    {PROVIDER_META.map((provider) => {
                        const row = policy.providers[provider.key] ?? defaultProviders[provider.key] ?? { enabled: false, maxTakes: 3, maxCredits: null, maxJpy: null };
                        return (
                            <div
                                key={provider.key}
                                className={[styles['auto-policy__row'], row.enabled === true ? styles['auto-policy__row--on'] : ''].join(' ')}
                            >
                                <label className={styles['auto-policy__provider']}>
                                    <input
                                        type="checkbox"
                                        checked={row.enabled}
                                        onChange={(e) => patchProvider(provider.key, { enabled: e.target.checked })}
                                    />
                                    <span>{provider.label}</span>
                                </label>
                                <div className={styles['auto-policy__limits']}>
                                    {renderLimitControl(provider.key, 'maxTakes', '最大本数', row.maxTakes, row.enabled === false, 1, 1, 3)}
                                    {provider.isCreditBased === true && renderLimitControl(provider.key, 'maxCredits', '上限 cr', row.maxCredits, row.enabled === false, 0, 50, 500)}
                                    {provider.isFree === false && renderLimitControl(provider.key, 'maxJpy', '上限 ¥', row.maxJpy, row.enabled === false, 0, 100, 500)}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
