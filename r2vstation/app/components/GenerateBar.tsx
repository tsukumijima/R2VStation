import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import dayjs from 'dayjs';

import { IMAGE_QUALITY_LABELS } from '~/components/GenerateViewModels';
import { TwoStepButton } from '~/components/TwoStepButton';
import { klingDraftModels, normalizeDraftSettings } from '~/utils/EngineSettings';
import { formatEstimate, formatJpy } from '~/utils/PromptDoc';

import styles from './GenerateBar.module.scss';

import type { CostEstimate, EngineOption, EngineSettings, ImageCount, ImageQuality, ModelCapability, MonthlyBudget } from '~/components/GenerateViewModels';


/** 1回に作る画像の枚数の選択肢 (モデルが作れない枚数は理由を添えて選べなくする) */
const IMAGE_COUNTS: ImageCount[] = [1, 2, 4];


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
    /** 'compact' はスマホの畳んだシートに置く1段 (モデル・見積もり・生成ボタン) */
    variant?: 'full' | 'compact';
    /** スナックバーをこの生成バーの上に出すか (スマホで引き出したシートの下端にあるとき) */
    isSnackbarAnchor?: boolean;
}


/**
 * エンジンとモデルの能力を探す
 *
 * @param engines エンジンの一覧
 * @param settings いまの設定
 * @returns エンジンとモデルの能力 (見つからなければ先頭)
 */
export function findCapability(engines: readonly EngineOption[], settings: EngineSettings): { engine: EngineOption; model: ModelCapability } {
    // 廃止した提供元の版を復元するときは、同じモデルを扱う提供元を優先する
    const engine = engines.find(item => item.engineId === settings.engineId)
        ?? engines.find(item => item.models.some(model => model.model === settings.model))
        ?? engines[0];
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
    return normalizeDraftSettings(settings, { engineId: engine.engineId, model });
}


/**
 * 生成バー: エンジン・モデル・解像度・縦横比・尺・音声・Draft の選択、見積もり、生成ボタン
 *
 * 選べるものはエンジンとモデルの能力から決める。課金のあるエンジンは生成ボタンが2段階になる。
 * 画像のモデルでは、尺・音・Draft の代わりに枚数と品質 (選べるモデルだけ) を選ぶ。
 */
export function GenerateBar({ engines, value, onChange, estimate, budget, blockedReasons, isEstimatePending, onGenerate, variant = 'full', isSnackbarAnchor = false }: GenerateBarProps) {
    const { engine, model } = findCapability(engines, value);
    // 画像のモデルは枚数を選べるので、それで画像の生成バーにする
    const isImage = model.imageCounts.length > 0;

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
    const notes = estimate?.note !== null && estimate?.note !== undefined && engine.isBillable === true
        ? estimate.note.split(/(?<=。)\s*/).filter(note => note !== '')
        : [];
    const durations = Array.from({ length: model.durations.max - model.durations.min + 1 }, (_, index) => model.durations.min + index);
    const estimateText = estimate === null
        ? (isEstimatePending === true ? '計算中' : '見積もれません')
        : engine.isBillable === false
            ? '追加の料金なし'
            : formatEstimate(estimate.jpy, estimate.usd);
    const estimateTooltip = [
        estimate === null
            ? (isEstimatePending === true ? '見積もりを計算しています' : '入力を直すと見積もりを出します')
            : engine.isBillable === false
                ? '追加の料金はかかりません'
                : estimate.fxSource === 'default' || estimate.fxDate === null || estimate.fxDate === ''
                    ? `相場を取得できないため、設定の既定値 1 USD = ${estimate.fxRate?.toFixed(2) ?? '-'} 円で換算しています`
                    : `1 USD = ${estimate.fxRate?.toFixed(2) ?? '-'} 円 (${dayjs(estimate.fxDate).format('YYYY/M/D')} の相場${estimate.fxFetchedOn !== null ? `、${dayjs(estimate.fxFetchedOn).format('YYYY/M/D')} に取得` : ''})`,
        ...notes,
        budget.limitJpy !== null
            ? `今月の実績 ¥${formatJpy(budget.usedJpy)}・投入済み ¥${formatJpy(budget.committedJpy)} / 上限 ¥${formatJpy(budget.limitJpy)}`
            : `今月の実績 ¥${formatJpy(budget.usedJpy)}・投入済み ¥${formatJpy(budget.committedJpy)} (上限なし)`,
    ];

    const modelDropdown = (
        <SettingDropdown
            ariaLabel="モデル"
            icon="solar:box-minimalistic-linear"
            value={model.model}
            valueLabel={model.label}
            options={engine.models.map(item => ({ key: item.model, label: item.label }))}
            isShrinkable
            onSelect={modelId => update({ model: modelId as EngineSettings['model'] })}
        />
    );

    const hasAudioSetting = !isImage && (model.isAudioAlwaysOn || model.supportsAudio);
    const isAudioEnabled = model.isAudioAlwaysOn || value.generateAudio;
    const shouldTrimReferenceMargins = value.shouldTrimReferenceMargins !== false;
    const hasCustomSettings = (hasAudioSetting && !isAudioEnabled) || !shouldTrimReferenceMargins;
    const audioStatus = model.isAudioAlwaysOn ? 'オン（固定）' : isAudioEnabled ? 'オン' : 'オフ';
    const detailedSettings = (
        <Dropdown placement="top-start" closeOnSelect={false} classNames={{ content: 'max-w-[calc(100vw-32px)]' }}>
            <DropdownTrigger>
                <Button
                    size="md"
                    variant="light"
                    className={[styles['generate-bar__chip'], styles['generate-bar__chip--select'], 'control', hasCustomSettings ? 'control--active' : ''].join(' ')}
                    aria-label={`詳細設定: ${hasAudioSetting ? `音声${audioStatus}、` : ''}参照画像の余白カット${shouldTrimReferenceMargins ? 'オン' : 'オフ'}`}
                    startContent={<Icon icon="solar:tuning-2-linear" width="18" />}
                    endContent={<Icon icon="solar:alt-arrow-down-linear" width="14" className="text-app-placeholder" />}
                >
                    詳細設定
                </Button>
            </DropdownTrigger>
            <DropdownMenu
                aria-label="詳細設定"
                selectionMode="multiple"
                selectedKeys={[
                    ...(hasAudioSetting && isAudioEnabled ? ['audio'] : []),
                    ...(shouldTrimReferenceMargins ? ['trim'] : []),
                ]}
                disabledKeys={model.isAudioAlwaysOn ? ['audio'] : []}
                className="max-w-[340px]"
                itemClasses={{ description: 'whitespace-normal leading-[1.6]' }}
                onAction={key => {
                    if (key === 'audio') update({ generateAudio: !isAudioEnabled });
                    if (key === 'trim') update({ shouldTrimReferenceMargins: !shouldTrimReferenceMargins });
                }}
            >
                {hasAudioSetting ? (
                    <DropdownItem
                        key="audio"
                        startContent={<Icon icon={isAudioEnabled ? 'solar:volume-loud-linear' : 'solar:volume-cross-linear'} width="18" />}
                        endContent={model.isAudioAlwaysOn ? <Icon icon="solar:lock-keyhole-minimalistic-linear" width="16" /> : undefined}
                        description={model.isAudioAlwaysOn
                            ? <>このモデルは音声付きで生成されます。<br />オフにはできません。</>
                            : <>オフにすると映像のみを生成できます。<br />多くのモデルでは料金は変わりません。</>}
                    >
                        {model.isAudioAlwaysOn ? '音声を生成（固定）' : '音声を生成'}
                    </DropdownItem>
                ) : null}
                <DropdownItem
                    key="trim"
                    startContent={<Icon icon="solar:crop-linear" width="18" />}
                    description={<>単色や透明の余白を自動で省き、<br />被写体を大きく扱えます。<br />額縁を残したい場合はオフにしてください。</>}
                >
                    参照画像の余白カット
                </DropdownItem>
            </DropdownMenu>
        </Dropdown>
    );
    const finalResolution = model.resolutions.includes('4K') ? '1080p / 4K' : '1080p';
    const generateButton = (
        <TwoStepButton
            isTwoStep={engine.isBillable}
            label="生成"
            // 畳んだシートは隣に見積もりが出ているので、2回目の文言を短くしてモデル名の幅を残す
            armedLabel={variant === 'compact' ? '生成を確定' : `${formatEstimate(estimate?.jpy ?? 0, estimate?.usd)} で生成`}
            icon={isImage === true ? 'solar:gallery-add-linear' : 'solar:videocamera-record-linear'}
            className={styles['generate-bar__generate']}
            isDisabled={reasons.length > 0 || estimate === null}
            onConfirm={onGenerate}
        />
    );

    // スマホの畳んだシートでは、モデル・見積もり (押せないときは直す点)・生成ボタンだけを1段に並べる
    if (variant === 'compact') {
        return (
            <div className={`${styles['generate-bar__main']} ${styles['generate-bar__main--compact']}`}>
                {modelDropdown}
                <span className={[styles['generate-bar__estimate'], reasons.length > 0 ? styles['generate-bar__estimate--blocked'] : ''].join(' ')}>
                    <span className="truncate">{reasons.length > 0 ? reasons[0].replace(/。$/, '') : estimateText}</span>
                </span>
                {generateButton}
            </div>
        );
    }

    return (
        <div className={styles['generate-bar']} data-snackbar-anchor={isSnackbarAnchor === true ? '' : undefined}>
            {/* 押せない理由があるときだけ、何を直せば押せるかを出す */}
            {reasons.length > 0 && (
                <div className={styles['generate-bar__blocked']} role="status">
                    <Icon icon="solar:danger-triangle-linear" width="16" className="mt-0.5 shrink-0" />
                    {/* サーバーの理由は句点で終わるので、そろえてからつなぐ */}
                    <span>{reasons.map(reason => reason.replace(/。$/, '')).join('。')}。</span>
                </div>
            )}
            {/* 画像のモデルでは尺・Draft の代わりに枚数・品質を選ぶ */}
            {isImage === true ? (
                <div className={styles['generate-bar__settings']}>
                    <SettingDropdown
                        ariaLabel="枚数"
                        icon="solar:gallery-wide-linear"
                        value={String(value.imageCount ?? 1)}
                        valueLabel={`${value.imageCount ?? 1}枚`}
                        options={IMAGE_COUNTS.map(count => ({
                            key: String(count),
                            label: `${count}枚`,
                            description: model.imageCounts.includes(count) === false ? `${engine.label} では ${count}枚を選べません` : undefined,
                            isDisabled: model.imageCounts.includes(count) === false,
                        }))}
                        onSelect={count => update({ imageCount: Number(count) as ImageCount })}
                    />
                    <SettingDropdown
                        ariaLabel="縦横比"
                        icon="material-symbols:aspect-ratio-outline"
                        value={value.ratio}
                        options={model.ratios.map(ratio => ({ key: ratio, label: ratio }))}
                        onSelect={ratio => update({ ratio })}
                    />
                    <SettingDropdown
                        ariaLabel="解像度"
                        icon="solar:high-quality-linear"
                        value={value.resolution}
                        options={model.resolutions.map(resolution => ({ key: resolution, label: resolution }))}
                        onSelect={resolution => update({ resolution })}
                    />
                    {model.qualities.length > 0 && value.quality !== undefined && (
                        <SettingDropdown
                            ariaLabel="品質"
                            icon="solar:medal-ribbon-star-linear"
                            value={value.quality}
                            valueLabel={IMAGE_QUALITY_LABELS[value.quality] ?? value.quality}
                            options={model.qualities.map(quality => ({ key: quality, label: IMAGE_QUALITY_LABELS[quality] ?? quality }))}
                            onSelect={quality => update({ quality: quality as ImageQuality })}
                        />
                    )}
                    {detailedSettings}
                </div>
            ) : (
                <div className={styles['generate-bar__settings']}>
                    {/* Draft のときは選んだ解像度ではなく 480p の下書きを作るので、そのことを解像度の欄に出す */}
                    {value.draft === true ? (
                        <Tooltip className="pointer-events-none" content={`480p の下書きを作り、気に入ったテイクだけを ${finalResolution} で本生成できます。`} placement="top">
                            <span className={styles['generate-bar__draft-resolution']} tabIndex={0}>
                                <Icon icon="solar:high-quality-linear" width="18" />
                                480p
                                <span className={styles['generate-bar__draft-description']}>
                                    下書き
                                    <Icon icon="solar:arrow-right-linear" width="14" className="text-app-placeholder" />
                                    本生成 {finalResolution}
                                </span>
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
                        icon="material-symbols:aspect-ratio-outline"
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
                    {model.supportsDraft === true && (
                        <Tooltip content={value.draft === true ? '安く速い下書きで生成します。良いテイクだけを後で本生成します' : '最初から本生成します。押すと下書き (Draft) にします'}>
                            <Button
                                size="md"
                                variant="light"
                                className={[styles['generate-bar__chip'], 'control', value.draft === true ? 'control--active' : ''].join(' ')}
                                aria-pressed={value.draft}
                                startContent={<Icon icon="solar:pen-2-linear" width="18" />}
                                onPress={() => update(klingDraftModels.includes(model.model) && value.draft
                                    ? { draft: false, resolution: '1080p' }
                                    : { draft: !value.draft })}
                            >
                            Draft
                            </Button>
                        </Tooltip>
                    )}
                    {detailedSettings}
                </div>
            )}
            <div className={styles['generate-bar__main']}>
                <SettingDropdown
                    ariaLabel="エンジン"
                    icon="solar:server-square-linear"
                    value={engine.engineId}
                    valueLabel={engine.label}
                    // 投入の処理がないエンジンは選択肢に出したうえで、理由を添えて選べなくする
                    options={engines.map(item => ({ key: item.engineId, label: item.label, description: item.unavailableReason ?? undefined, isDisabled: item.unavailableReason !== null }))}
                    isShrinkable
                    onSelect={engineId => update({ engineId: engineId as EngineSettings['engineId'] })}
                />
                {modelDropdown}
                <div className={styles['generate-bar__submit']}>
                    <Tooltip content={<div className="leading-[1.6]">{estimateTooltip.map(line => <p key={line}>{line}</p>)}</div>} placement="top">
                        <span className={styles['generate-bar__estimate']} tabIndex={0}>
                            {/* 割引や参照の料金などの注記があるときは、ツールチップに注記があることを印で示す */}
                            {notes.length > 0 && <Icon icon="solar:info-circle-linear" width="16" className="shrink-0" />}
                            <span className="truncate">{estimateText}</span>
                        </span>
                    </Tooltip>
                    {generateButton}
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
                    size="md"
                    variant="light"
                    className={[styles['generate-bar__chip'], styles['generate-bar__chip--select'], 'control', isShrinkable === true ? styles['generate-bar__chip--shrinkable'] : ''].join(' ')}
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
