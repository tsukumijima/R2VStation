import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import dayjs from 'dayjs';

import { TwoStepButton } from '~/components/TwoStepButton';
import { formatJpy } from '~/utils/PromptDoc';

import styles from './GenerateBar.module.scss';

import type { CostEstimate, EngineOption, EngineSettings, ModelCapability, MonthlyBudget } from '~/components/GenerateViewModels';


interface GenerateBarProps {
    engines: EngineOption[];
    value: EngineSettings;
    /** 設定を変えたときに、能力に合わせて直した設定を通知する */
    onChange: (value: EngineSettings) => void;
    /** いまの入力での見積もり (計算中は null) */
    estimate: CostEstimate | null;
    budget: MonthlyBudget;
    /** 生成を押せない理由 (参照の上限超過・文字数の超過など)。空なら押せる */
    blockedReasons: string[];
    /** 見積もりを待っているか (false で見積もりが null なら、見積もれないことを出す) */
    isEstimatePending: boolean;
    /** 投入する。結果のスナックバーは呼び出し側が出す */
    onGenerate: () => void | Promise<void>;
}


/**
 * エンジンとモデルの能力を探す
 *
 * @param engines エンジンの一覧
 * @param settings いまの設定
 * @returns エンジンとモデルの能力 (見つからなければ先頭)
 */
export function findCapability(engines: readonly EngineOption[], settings: EngineSettings): { engine: EngineOption; model: ModelCapability } {
    const engine = engines.find(item => item.engineId === settings.engineId) ?? engines[0];
    const model = engine.models.find(item => item.model === settings.model) ?? engine.models[0];
    return { engine, model };
}

/**
 * 設定を、エンジンとモデルの能力で選べる値に直す
 *
 * エンジンやモデルを替えたときに、選べなくなった解像度や尺を残さないために使う。
 *
 * @param engines エンジンの一覧
 * @param settings 直す前の設定
 * @returns 能力の範囲に収めた設定
 */
export function normalizeEngineSettings(engines: readonly EngineOption[], settings: EngineSettings): EngineSettings {
    const { engine, model } = findCapability(engines, settings);
    return {
        engineId: engine.engineId,
        model: model.model,
        resolution: model.resolutions.includes(settings.resolution) ? settings.resolution : model.resolutions[0],
        ratio: model.ratios.includes(settings.ratio) ? settings.ratio : model.ratios[0],
        duration: Math.min(model.durations.max, Math.max(model.durations.min, settings.duration)),
        generateAudio: model.supportsAudio === true ? settings.generateAudio : false,
        draft: model.supportsDraft === true ? settings.draft : false,
    };
}


/**
 * 生成バー: エンジン・モデル・解像度・縦横比・尺・音・Draft の選択、見積もり、生成ボタン
 *
 * 選べるものはエンジンとモデルの能力から決める。課金のあるエンジンは生成ボタンが2段階になる。
 */
export function GenerateBar({ engines, value, onChange, estimate, budget, blockedReasons, isEstimatePending, onGenerate }: GenerateBarProps) {
    const { engine, model } = findCapability(engines, value);

    /**
     * 設定の一部を変えて、能力に合わせて直してから通知する
     *
     * @param patch 変える項目
     */
    const update = (patch: Partial<EngineSettings>) => onChange(normalizeEngineSettings(engines, { ...value, ...patch }));

    // 月の上限を超える投入は押せなくする (サーバーの action も拒否する)
    const reasons = [...blockedReasons];
    // 上限の判定には、実績に加えて投入済みでまだ完了していない分の見積もりも含める
    const spentJpy = budget.usedJpy + budget.committedJpy;
    if (engine.isBillable === true && budget.limitJpy !== null && estimate !== null && spentJpy + estimate.jpy > budget.limitJpy) {
        reasons.push(`今月の上限 ¥${formatJpy(budget.limitJpy)} を超えるため生成できません (実績 ¥${formatJpy(budget.usedJpy)}・投入済み ¥${formatJpy(budget.committedJpy)})`);
    }
    const durations = Array.from({ length: model.durations.max - model.durations.min + 1 }, (_, index) => model.durations.min + index);
    const estimateText = estimate === null
        ? (isEstimatePending === true ? '計算中' : '見積もれません')
        : engine.isBillable === false
            ? '追加の料金なし'
            : estimate.credits !== null ? `${estimate.credits.toLocaleString('ja-JP')} クレジット / 約 ¥${formatJpy(estimate.jpy)}` : `約 ¥${formatJpy(estimate.jpy)}`;
    const estimateTooltip = [
        estimate === null
            ? (isEstimatePending === true ? '見積もりを計算しています' : '入力を直すと見積もりを出します')
            : engine.isBillable === false
                ? 'Unlimited の枠で生成するので、追加の料金はかかりません'
                : estimate.fxSource === 'default' || estimate.fxDate === null || estimate.fxDate === ''
                    ? `相場を取得できないため、設定の既定値 1 USD = ${estimate.fxRate?.toFixed(2) ?? '-'} 円で換算しています`
                    : `1 USD = ${estimate.fxRate?.toFixed(2) ?? '-'} 円 (${dayjs(estimate.fxDate).format('YYYY/M/D')} の相場${estimate.fxFetchedOn !== null ? `、${dayjs(estimate.fxFetchedOn).format('YYYY/M/D')} に取得` : ''})`,
        ...(estimate?.note !== null && estimate?.note !== undefined && estimate.note !== '' && engine.isBillable === true ? [estimate.note] : []),
        budget.limitJpy !== null
            ? `今月の実績 ¥${formatJpy(budget.usedJpy)}・投入済み ¥${formatJpy(budget.committedJpy)} / 上限 ¥${formatJpy(budget.limitJpy)}`
            : `今月の実績 ¥${formatJpy(budget.usedJpy)}・投入済み ¥${formatJpy(budget.committedJpy)} (上限なし)`,
    ];

    return (
        <div className={styles['generate-bar']}>
            {/* 押せない理由があるときだけ、何を直せば押せるかを出す */}
            {reasons.length > 0 && (
                <div className={styles['generate-bar__blocked']} role="status">
                    <Icon icon="solar:danger-triangle-linear" width="16" className="mt-0.5 shrink-0" />
                    {/* サーバーの理由は句点で終わるので、そろえてからつなぐ */}
                    <span>{reasons.map(reason => reason.replace(/。$/, '')).join('。')}。</span>
                </div>
            )}
            <div className={styles['generate-bar__settings']}>
                {/* Draft のときは選んだ解像度ではなく 480p の下書きを作るので、そのことを解像度の欄に出す */}
                {value.draft === true ? (
                    <Tooltip content="Draft のときは 480p の下書きを作ります。良いテイクは、テイクの「本生成」で 1080p にします。" placement="top">
                        <span className={styles['generate-bar__draft-resolution']} tabIndex={0}>
                            <Icon icon="solar:high-quality-linear" width="18" />
                            480p 下書き
                            <Icon icon="solar:arrow-right-linear" width="14" className="text-app-placeholder" />
                            本生成 1080p
                        </span>
                    </Tooltip>
                ) : (
                    <SettingDropdown
                        ariaLabel="解像度"
                        icon="solar:high-quality-linear"
                        value={value.resolution}
                        options={model.resolutions.map(resolution => ({ key: resolution, label: resolution }))}
                        onSelect={resolution => update({ resolution })}
                    />
                )}
                <SettingDropdown
                    ariaLabel="縦横比"
                    icon="solar:crop-linear"
                    value={value.ratio}
                    options={model.ratios.map(ratio => ({ key: ratio, label: ratio }))}
                    onSelect={ratio => update({ ratio })}
                />
                <SettingDropdown
                    ariaLabel="尺"
                    icon="solar:stopwatch-linear"
                    value={String(value.duration)}
                    valueLabel={`${value.duration}s`}
                    options={durations.map(duration => ({ key: String(duration), label: `${duration} 秒` }))}
                    onSelect={duration => update({ duration: Number(duration) })}
                />
                {model.supportsAudio === true && (
                    <Tooltip content={value.generateAudio === true ? '音も生成します。押すと映像だけにします' : '映像だけを生成します。押すと音も生成します'}>
                        <Button
                            size="sm"
                            variant={value.generateAudio === true ? 'flat' : 'light'}
                            color={value.generateAudio === true ? 'primary' : 'default'}
                            className={styles['generate-bar__chip']}
                            aria-pressed={value.generateAudio}
                            startContent={<Icon icon={value.generateAudio === true ? 'solar:volume-loud-linear' : 'solar:volume-cross-linear'} width="18" />}
                            onPress={() => update({ generateAudio: !value.generateAudio })}
                        >
                            音
                        </Button>
                    </Tooltip>
                )}
                {model.supportsDraft === true && (
                    <Tooltip content={value.draft === true ? '安く速い下書きで生成します。良いテイクだけを後で本生成します' : '最初から本生成します。押すと下書き (Draft) にします'}>
                        <Button
                            size="sm"
                            variant={value.draft === true ? 'flat' : 'light'}
                            color={value.draft === true ? 'primary' : 'default'}
                            className={styles['generate-bar__chip']}
                            aria-pressed={value.draft}
                            startContent={<Icon icon="solar:pen-2-linear" width="18" />}
                            onPress={() => update({ draft: !value.draft })}
                        >
                            Draft
                        </Button>
                    </Tooltip>
                )}
            </div>
            <div className={styles['generate-bar__main']}>
                <SettingDropdown
                    ariaLabel="エンジン"
                    icon="solar:cpu-bolt-linear"
                    value={engine.engineId}
                    valueLabel={engine.label}
                    // 投入の処理がないエンジンは選択肢に出したうえで、理由を添えて選べなくする
                    options={engines.map(item => ({ key: item.engineId, label: item.label, description: item.unavailableReason ?? undefined, isDisabled: item.unavailableReason !== null }))}
                    isShrinkable
                    onSelect={engineId => update({ engineId: engineId as EngineSettings['engineId'] })}
                />
                <SettingDropdown
                    ariaLabel="モデル"
                    icon="solar:stars-linear"
                    value={model.model}
                    valueLabel={model.label}
                    options={engine.models.map(item => ({ key: item.model, label: item.label }))}
                    isShrinkable
                    onSelect={modelId => update({ model: modelId as EngineSettings['model'] })}
                />
                <div className={styles['generate-bar__submit']}>
                    <Tooltip content={<div className="leading-[1.6]">{estimateTooltip.map(line => <p key={line}>{line}</p>)}</div>} placement="top">
                        <span className={styles['generate-bar__estimate']} tabIndex={0}>{estimateText}</span>
                    </Tooltip>
                    <TwoStepButton
                        isTwoStep={engine.isBillable}
                        label="生成"
                        armedLabel={`約 ¥${formatJpy(estimate?.jpy ?? 0)} で生成`}
                        icon="solar:videocamera-record-linear"
                        className={styles['generate-bar__generate']}
                        isDisabled={reasons.length > 0 || estimate === null}
                        onConfirm={onGenerate}
                    />
                </div>
            </div>
        </div>
    );
}


interface SettingDropdownProps {
    ariaLabel: string;
    icon: string;
    value: string;
    /** ボタンに出す文言 (省略時は value) */
    valueLabel?: string;
    options: { key: string; label: string; description?: string; isDisabled?: boolean }[];
    onSelect: (key: string) => void;
    /** 狭いときに文言を省略して縮めてよいか (エンジンとモデル) */
    isShrinkable?: boolean;
}


/**
 * 生成の設定の1項目 (いまの値を出したボタンから選ぶ)
 */
function SettingDropdown({ ariaLabel, icon, value, valueLabel, options, onSelect, isShrinkable = false }: SettingDropdownProps) {
    return (
        // 選べない理由の説明が長くても、狭い画面の外にはみ出さないようにする
        <Dropdown placement="top-start" classNames={{ content: 'max-w-[calc(100vw-32px)]' }}>
            <DropdownTrigger>
                <Button
                    size="sm"
                    variant="light"
                    className={[styles['generate-bar__chip'], isShrinkable === true ? styles['generate-bar__chip--shrinkable'] : ''].join(' ')}
                    aria-label={`${ariaLabel}: ${valueLabel ?? value}`}
                    startContent={<Icon icon={icon} width="18" />}
                    endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="text-app-placeholder" />}
                >
                    <span className="truncate">{valueLabel ?? value}</span>
                </Button>
            </DropdownTrigger>
            <DropdownMenu
                aria-label={ariaLabel}
                selectionMode="single"
                disallowEmptySelection
                selectedKeys={new Set([value])}
                disabledKeys={options.filter(option => option.isDisabled === true).map(option => option.key)}
                items={options}
                itemClasses={{ description: 'whitespace-normal' }}
                onAction={key => onSelect(String(key))}
            >
                {option => <DropdownItem key={option.key} description={option.description}>{option.label}</DropdownItem>}
            </DropdownMenu>
        </Dropdown>
    );
}
