import { Button, Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import dayjs from 'dayjs';

import { IMAGE_QUALITY_LABELS } from '~/components/GenerateViewModels';
import { TwoStepButton } from '~/components/TwoStepButton';
import { formatJpy } from '~/utils/PromptDoc';

import styles from './GenerateBar.module.scss';

import type { CostEstimate, EngineOption, EngineSettings, ImageCount, ImageQuality, ModelCapability, MonthlyBudget, ReferenceImageSize } from '~/components/GenerateViewModels';


/** 参照画像を送る大きさの選択肢 (既定は元の画質のまま。料金は画像の大きさで変わらない) */
const REFERENCE_IMAGE_SIZES: { value: ReferenceImageSize; label: string; shortLabel: string; description: string }[] = [
    { value: 'max', label: '元の画質のまま', shortLabel: '参照 元画質', description: 'エンジンの上限を超える画像だけ、上限まで縮小して送ります' },
    { value: 2048, label: '長辺 2048px', shortLabel: '参照 2048px', description: 'これより大きい画像だけ縮小します (拡大はしません)' },
    { value: 1440, label: '長辺 1440px', shortLabel: '参照 1440px', description: 'これより大きい画像だけ縮小します (拡大はしません)' },
    { value: 1024, label: '長辺 1024px', shortLabel: '参照 1024px', description: 'これより大きい画像だけ縮小します (拡大はしません)' },
];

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
        // 音声を切る設定がないモデルは、音声つきに固定する
        generateAudio: model.isAudioAlwaysOn === true ? true : model.supportsAudio === true ? settings.generateAudio : false,
        draft: model.supportsDraft === true ? settings.draft : false,
        // 画像の枚数と品質は、選べるモデルだけが持つ (エンジンを替えて選べなくなった枚数は1枚に戻す)
        imageCount: model.imageCounts.length === 0
            ? undefined
            : (model.imageCounts.includes(settings.imageCount ?? 1) ? settings.imageCount ?? 1 : model.imageCounts[0]) as ImageCount,
        quality: model.qualities.length === 0
            ? undefined
            : (model.qualities.includes(settings.quality ?? 'medium') ? settings.quality ?? 'medium' : model.qualities[0]) as ImageQuality,
        // 参照画像の大きさは、エンジンを替えても選んだ値を保つ (効かないエンジンでは使われない)
        referenceImageSize: settings.referenceImageSize ?? 'max',
    };
}


/**
 * 生成バー: エンジン・モデル・解像度・縦横比・尺・音・Draft の選択、見積もり、生成ボタン
 *
 * 選べるものはエンジンとモデルの能力から決める。課金のあるエンジンは生成ボタンが2段階になる。
 * 画像のモデルでは、尺・音・Draft の代わりに枚数と品質 (選べるモデルだけ) を選ぶ。
 */
export function GenerateBar({ engines, value, onChange, estimate, budget, blockedReasons, isEstimatePending, onGenerate }: GenerateBarProps) {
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
    // 作り方 (R2V・T2V・I2V) が分かれるモデルは、モデルの名前と作り方を別々に選ぶ
    const families = [...new Map(engine.models.map(item => [item.family, item])).values()];
    const modes = engine.models.filter(item => item.family === model.family);
    const notes = estimate?.note !== null && estimate?.note !== undefined && engine.isBillable === true
        ? estimate.note.split(/(?<=。)\s*/).filter(note => note !== '')
        : [];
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
        ...notes,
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
            {/* 画像のモデルは尺・音・Draft を持たないので、枚数・縦横比・解像度・品質だけを並べる */}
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
                        icon="solar:crop-linear"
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
                            icon="solar:magic-stick-3-linear"
                            value={value.quality}
                            valueLabel={IMAGE_QUALITY_LABELS[value.quality] ?? value.quality}
                            options={model.qualities.map(quality => ({ key: quality, label: IMAGE_QUALITY_LABELS[quality] ?? quality }))}
                            onSelect={quality => update({ quality: quality as ImageQuality })}
                        />
                    )}
                </div>
            ) : (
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
                    {/* 音声を切る設定がないモデルは切り替えを出さず、音声つきに固定であることを理由とともに出す */}
                    {model.isAudioAlwaysOn === true ? (
                        <Tooltip content="このモデルは必ず音声つきで生成します。音声を切る設定はありません">
                            <span className={`${styles['generate-bar__draft-resolution']} text-primary`} tabIndex={0} aria-label="音: 必ず音声つき">
                                <Icon icon="solar:volume-loud-linear" width="18" />
                            音
                                <Icon icon="solar:lock-keyhole-minimalistic-linear" width="14" className="text-app-placeholder" />
                            </span>
                        </Tooltip>
                    ) : model.supportsAudio === true && (
                        <Tooltip content={value.generateAudio === true ? '音も生成します。押すと映像だけにします' : '映像だけを生成します。押すと音も生成します'}>
                            <Button
                                size="md"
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
                                size="md"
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
                    {/* 画像を縮小して送るエンジンだけ、参照画像を送る大きさを選べる */}
                    {model.supportsReferenceImageSize === true && (
                        <SettingDropdown
                            ariaLabel="参照画像の大きさ"
                            icon="solar:gallery-minimalistic-linear"
                            value={String(value.referenceImageSize ?? 'max')}
                            valueLabel={REFERENCE_IMAGE_SIZES.find(size => String(size.value) === String(value.referenceImageSize ?? 'max'))?.shortLabel}
                            options={REFERENCE_IMAGE_SIZES.map(size => ({ key: String(size.value), label: size.label, description: size.description }))}
                            onSelect={size => update({ referenceImageSize: size === 'max' ? 'max' : Number(size) as ReferenceImageSize })}
                        />
                    )}
                </div>
            )}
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
                    value={model.family}
                    valueLabel={model.familyLabel}
                    options={families.map(item => ({
                        key: item.family,
                        label: item.familyLabel,
                        // 作り方が分かれるモデルは、選べる作り方を添える
                        description: item.mode !== null ? engine.models.filter(entry => entry.family === item.family).map(entry => entry.mode?.label).join('・') : undefined,
                    }))}
                    isShrinkable
                    onSelect={(family) => {
                        // モデルを替えても、同じ作り方があればそれを保つ
                        const candidates = engine.models.filter(item => item.family === family);
                        const next = candidates.find(item => item.mode?.id === model.mode?.id) ?? candidates[0];
                        update({ model: next.model });
                    }}
                />
                {model.mode !== null && (
                    <SettingDropdown
                        ariaLabel="作り方"
                        icon="solar:routing-2-linear"
                        value={model.model}
                        valueLabel={model.mode.label}
                        options={modes.map(item => ({ key: item.model, label: item.mode?.label ?? item.label, description: item.mode?.description }))}
                        onSelect={modelId => update({ model: modelId as EngineSettings['model'] })}
                    />
                )}
                <div className={styles['generate-bar__submit']}>
                    <Tooltip content={<div className="leading-[1.6]">{estimateTooltip.map(line => <p key={line}>{line}</p>)}</div>} placement="top">
                        <span className={styles['generate-bar__estimate']} tabIndex={0}>
                            {/* 割引や参照の料金などの注記があるときは、ツールチップに注記があることを印で示す */}
                            {notes.length > 0 && <Icon icon="solar:info-circle-linear" width="16" className="shrink-0" />}
                            <span className="truncate">{estimateText}</span>
                        </span>
                    </Tooltip>
                    <TwoStepButton
                        isTwoStep={engine.isBillable}
                        label="生成"
                        armedLabel={`約 ¥${formatJpy(estimate?.jpy ?? 0)} で生成`}
                        icon={isImage === true ? 'solar:gallery-add-linear' : 'solar:videocamera-record-linear'}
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
                    size="md"
                    variant="light"
                    className={[styles['generate-bar__chip'], styles['generate-bar__chip--select'], isShrinkable === true ? styles['generate-bar__chip--shrinkable'] : ''].join(' ')}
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
