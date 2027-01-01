import { Button, Input, Select, SelectItem, Slider, Switch } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import styles from './MaterialSettings.module.scss';


/** 素材ツールで選べる処理 (マスクの確認は SAM 3.1 の中の操作として扱う) */
export type MaterialToolId = 'image-ben3' | 'image-rmbg' | 'image-anime-matte' | 'image-color-deburn' | 'image-anime-dehalo' | 'video-ben3' | 'video-rmbg' | 'video-anime-dehalo' | 'matanyone2' | 'sam3';

/** 設定の値 (Worker の処理設定のキーと値) */
export type MaterialOptionValues = Record<string, string | number | boolean>;

/** 撮影馴染みのシーンプリセット定義 (Worker の preset 定数と一致させる) */
export type AnimeDehaloPresetId = 'day' | 'night' | 'reference';

const ANIME_DEHALO_PRESETS: {
    id: AnimeDehaloPresetId;
    label: string;
    caption: string;
    icon: string;
    values: { dehalo_strength: number; edge_softness: number; gamma: number; saturation: number; line_warmth: number };
}[] = [
    {
        id: 'day', label: '昼・標準', caption: '屋外や室内', icon: 'solar:sun-2-linear',
        values: { dehalo_strength: 0.9, edge_softness: 0.16, gamma: 0.88, saturation: 1.1, line_warmth: 0 },
    },
    {
        id: 'night', label: '夜・暗所', caption: '黒を浮かせない', icon: 'solar:moon-stars-linear',
        values: { dehalo_strength: 0.85, edge_softness: 0.14, gamma: 0.96, saturation: 1.06, line_warmth: 0 },
    },
    {
        id: 'reference', label: '再参照用', caption: 'くすみ強め回復', icon: 'solar:refresh-circle-linear',
        values: { dehalo_strength: 0.95, edge_softness: 0.18, gamma: 0.85, saturation: 1.14, line_warmth: 0 },
    },
];

/** 処理の説明 (入力の種類ごとに選べるものを出す) */
export const MATERIAL_TOOLS: { id: MaterialToolId; label: string; kind: 'image' | 'video'; icon: string; runLabel: string; description: string }[] = [
    { id: 'image-ben3', label: 'BEN3', kind: 'image', icon: 'solar:scissors-square-linear', runLabel: '背景を除去', description: '前景を切り抜いて、透過 PNG を作ります。' },
    { id: 'image-rmbg', label: 'RMBG 2.0', kind: 'image', icon: 'solar:scissors-square-linear', runLabel: '背景を除去', description: '前景を切り抜いて、透過 PNG を作ります。' },
    { id: 'image-anime-matte', label: 'アニメ', kind: 'image', icon: 'solar:scissors-square-linear', runLabel: '背景を除去', description: 'アニメ調の画像で、細い主線や毛先を残しつつ、髪の輪の内側のような背景も抜いて透過 PNG を作ります。' },
    { id: 'image-color-deburn', label: '色ムラ', kind: 'image', icon: 'solar:paint-roller-linear', runLabel: '色ムラを除去', description: '生成画像の塗りに出る色ムラや縞模様を均します。主線・瞳・頬の赤みと透明度はそのまま残します。' },
    { id: 'image-anime-dehalo', label: '撮影馴染み', kind: 'image', icon: 'solar:stars-minimalistic-linear', runLabel: '撮影馴染みを適用', description: '瞳や実写背景を壊さずに輪郭の白い硬さ (ハロー) を抑え、暗沈みと彩度低下を自然に復元します。' },
    { id: 'video-ben3', label: 'BEN3', kind: 'video', icon: 'solar:scissors-square-linear', runLabel: '背景を除去', description: 'フレームごとに背景を除去し、ちらつきを抑えます。' },
    { id: 'video-rmbg', label: 'RMBG 2.0', kind: 'video', icon: 'solar:scissors-square-linear', runLabel: '背景を除去', description: 'フレームごとに背景を除去し、ちらつきを抑えます。' },
    { id: 'video-anime-dehalo', label: '撮影馴染み', kind: 'video', icon: 'solar:stars-minimalistic-linear', runLabel: '撮影馴染みを適用', description: '人物マスクの内側だけで輪郭の白い硬さを抑え、実写背景を守りながら明るさと彩度を復元します。' },
    { id: 'matanyone2', label: 'MatAnyone2', kind: 'video', icon: 'solar:layers-linear', runLabel: 'マットを作る', description: '髪の毛のような細かい輪郭まで追いかけて切り抜きます。' },
    { id: 'sam3', label: 'SAM 3.1', kind: 'video', icon: 'solar:magic-stick-3-linear', runLabel: '切り抜く', description: '説明文 (英語) で指定した対象を追いかけて切り抜きます。' },
];

const VIDEO_BACKGROUND_REMOVAL_DEFAULTS: MaterialOptionValues = {
    output_format: 'Transparent WebP', mp4_background: 'GB (Green Background)',
    temporal_stability: 0.32, edge_stability: 0.42, small_object_stability: 0.55, small_object_max_area: 1800,
};

const ANIME_DEHALO_IMAGE_DEFAULTS: MaterialOptionValues = {
    preset: 'day',
    mask_mode: 'foreground',
    ...ANIME_DEHALO_PRESETS[0].values,
};

/** 処理ごとの既定値 (Worker の README の「処理設定」の表と同じ) */
export const MATERIAL_DEFAULTS: Record<MaterialToolId, MaterialOptionValues> = {
    'image-ben3': {},
    'image-rmbg': {},
    'image-anime-matte': { should_decontaminate: true, is_white_background: false },
    'image-color-deburn': { preset: 'standard', strength: 1 },
    'image-anime-dehalo': ANIME_DEHALO_IMAGE_DEFAULTS,
    'video-ben3': VIDEO_BACKGROUND_REMOVAL_DEFAULTS,
    'video-rmbg': VIDEO_BACKGROUND_REMOVAL_DEFAULTS,
    'video-anime-dehalo': { ...ANIME_DEHALO_IMAGE_DEFAULTS, should_keep_audio: true },
    'matanyone2': {
        output_format: 'Transparent WebP', mp4_background: 'GB (Green Background)',
        initial_mask_mode: 'Auto', warmup_frames: 10, erode_kernel: 8, dilate_kernel: 8, max_size: 720,
        use_anime_line_refinement: false,
    },
    'sam3': {
        prompt: 'person', output_format: 'H.264 MP4', mp4_background: 'BB (Blue Background)',
        method: 'matting', should_keep_audio: true, scene_threshold: 0.3, reset_seconds: 0, max_size: 720,
    },
};

type SelectField = { key: string; label: string; type: 'select'; options: { value: string; label: string }[]; isAdvanced?: boolean };
type NumberField = { key: string; label: string; type: 'number'; min: number; max?: number; step: number; isAdvanced: true; description?: string };
type SwitchField = { key: string; label: string; type: 'switch'; isAdvanced?: boolean };
type Field = SelectField | NumberField | SwitchField;

/** 動画の出力形式 */
const OUTPUT_FORMAT_FIELD: SelectField = {
    key: 'output_format', label: '出力形式', type: 'select', options: [
        { value: 'Transparent WebP', label: '透過 WebP' },
        { value: 'Transparent APNG', label: '透過 APNG' },
        { value: 'H.264 MP4', label: 'MP4' },
    ],
};

/** MP4 の背景色 (クロマキー用) */
const BACKGROUND_FIELD: SelectField = {
    key: 'mp4_background', label: '背景色', type: 'select', options: [
        { value: 'BB (Blue Background)', label: '青 (BB)' },
        { value: 'GB (Green Background)', label: '緑 (GB)' },
        { value: 'RB (Red Background)', label: '赤 (RB)' },
    ],
};

/** フレームごとの背景除去で共通の出力・マスク安定化設定 */
const VIDEO_BACKGROUND_REMOVAL_FIELDS: Field[] = [
    OUTPUT_FORMAT_FIELD, BACKGROUND_FIELD,
    { key: 'temporal_stability', label: '時間方向の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true, description: '大きいほど前後のフレームでマスクが揺れにくくなります' },
    { key: 'edge_stability', label: '輪郭の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true },
    { key: 'small_object_stability', label: '小さな物体の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true },
    { key: 'small_object_max_area', label: '小さな物体とみなす面積 (px)', type: 'number', min: 0, max: 20000, step: 100, isAdvanced: true },
];

/** 処理ごとの設定の項目。詳細な設定は折りたたんで出す */
const MATERIAL_FIELDS: Record<MaterialToolId, Field[]> = {
    'image-ben3': [],
    'image-rmbg': [],
    'image-anime-matte': [
        { key: 'is_white_background', label: '白背景の主線を輝度で抜く (白背景素材向け)', type: 'switch' },
        { key: 'should_decontaminate', label: '輪郭に混ざった背景色を取り除く', type: 'switch', isAdvanced: true },
    ],
    'image-color-deburn': [
        {
            key: 'preset', label: '補正の強さ', type: 'select', options: [
                { value: 'standard', label: '標準' },
                { value: 'gentle', label: '弱め (陰影を残す)' },
            ],
        },
        { key: 'strength', label: '適用量 (0 で補正しない)', type: 'number', min: 0, max: 1, step: 0.05, isAdvanced: true },
    ],
    'image-anime-dehalo': [],
    'video-ben3': VIDEO_BACKGROUND_REMOVAL_FIELDS,
    'video-rmbg': VIDEO_BACKGROUND_REMOVAL_FIELDS,
    'video-anime-dehalo': [],
    'matanyone2': [
        OUTPUT_FORMAT_FIELD, BACKGROUND_FIELD,
        { key: 'use_anime_line_refinement', label: 'アニメの主線と髪の隙間を保つ', type: 'switch' },
        {
            key: 'initial_mask_mode', label: '初期マスクの読み方', type: 'select', isAdvanced: true, options: [
                { value: 'Auto', label: '自動' },
                { value: 'Alpha channel', label: '透明度 (アルファ)' },
                { value: 'White foreground', label: '白が前景' },
                { value: 'Black foreground', label: '黒が前景' },
            ],
        },
        { key: 'warmup_frames', label: '準備のフレーム数', type: 'number', min: 1, max: 30, step: 1, isAdvanced: true },
        { key: 'erode_kernel', label: 'マスクの収縮', type: 'number', min: 0, max: 30, step: 1, isAdvanced: true },
        { key: 'dilate_kernel', label: 'マスクの膨張', type: 'number', min: 0, max: 30, step: 1, isAdvanced: true },
        { key: 'max_size', label: '短辺の上限 (px、-1 か 0 で縮小しない)', type: 'number', min: -1, max: 2160, step: 1, isAdvanced: true },
    ],
    'sam3': [
        OUTPUT_FORMAT_FIELD, BACKGROUND_FIELD,
        {
            key: 'method', label: '追いかけ方', type: 'select', isAdvanced: true, options: [
                { value: 'matting', label: '追跡と MatAnyone2 (既定)' },
                { value: 'video', label: '追跡だけ' },
                { value: 'frame', label: 'フレームごとに独立' },
            ],
        },
        { key: 'should_keep_audio', label: 'MP4 に元の音声を残す', type: 'switch', isAdvanced: true },
        { key: 'scene_threshold', label: 'カットの検出 (0 で検出しない)', type: 'number', min: 0, max: 1, step: 0.05, isAdvanced: true },
        { key: 'reset_seconds', label: '対象を指定し直す間隔 (秒、0 でカットのときだけ)', type: 'number', min: 0, step: 0.5, isAdvanced: true },
        { key: 'max_size', label: '短辺の上限 (px、-1 か 0 で縮小しない)', type: 'number', min: -1, max: 2160, step: 1, isAdvanced: true },
    ],
};


interface MaterialSettingsProps {
    tool: MaterialToolId;
    values: MaterialOptionValues;
    onChange: (key: string, value: string | number | boolean) => void;
    /** プリセット選択などで複数項目をまとめて更新する */
    onChangeMany?: (patch: MaterialOptionValues) => void;
    /** 詳細な設定を既定に戻す */
    onReset: () => void;
}


/**
 * 処理の設定 (既定のままで良い結果が出る前提で、よく変える項目だけを出し、ほかは折りたたむ)
 */
export function MaterialSettings({ tool, values, onChange, onChangeMany, onReset }: MaterialSettingsProps) {
    const isAdvancedOpen = useSignal(false);
    // 数の入力欄は打っている途中の値を壊さないよう手元に持つので、既定に戻したときは作り直す
    const resetVersion = useSignal(0);

    // 撮影馴染みツールは数値手打ちではなく、シーンプリセットとスライダーで直感的に調整する専用 UI を使う
    if (tool === 'image-anime-dehalo' || tool === 'video-anime-dehalo') {
        return (
            <AnimeDehaloSettings
                isVideo={tool === 'video-anime-dehalo'}
                values={values}
                onChange={onChange}
                onChangeMany={onChangeMany}
                onReset={onReset}
            />
        );
    }

    const fields = MATERIAL_FIELDS[tool];
    // MP4 を選んだときだけ背景色を出す
    const visible = fields.filter(field => field.key !== 'mp4_background' || values.output_format === 'H.264 MP4');
    const basic = visible.filter(field => field.isAdvanced !== true);
    const advanced = visible.filter(field => field.isAdvanced === true);
    const isChanged = advanced.some(field => values[field.key] !== MATERIAL_DEFAULTS[tool][field.key]);

    return (
        <div className="flex flex-col gap-2">
            {basic.length > 0 && (
                <div className="grid grid-cols-2 gap-2">
                    {basic.map(field => <SettingField key={field.key} field={field} value={values[field.key]} onChange={value => onChange(field.key, value)} />)}
                </div>
            )}
            {advanced.length > 0 && (
                <div>
                    <Button
                        size="sm"
                        variant="light"
                        className="px-1 text-app-light"
                        aria-expanded={isAdvancedOpen.value}
                        startContent={<Icon icon={isAdvancedOpen.value === true ? 'solar:alt-arrow-down-linear' : 'solar:alt-arrow-right-linear'} width="14" />}
                        onPress={() => {
                            isAdvancedOpen.value = !isAdvancedOpen.value;
                        }}
                    >
                        詳細な設定{isChanged === true ? ' (変更あり)' : ''}
                    </Button>
                    {isAdvancedOpen.value === true && (
                        <div className="mt-1 flex flex-col gap-2">
                            {advanced.map(field => (
                                <SettingField key={`${tool}-${field.key}-${resetVersion.value}`} field={field} value={values[field.key]} onChange={value => onChange(field.key, value)} />
                            ))}
                            <Button
                                size="sm"
                                variant="flat"
                                className="self-start"
                                isDisabled={isChanged === false}
                                startContent={<Icon icon="solar:restart-linear" width="16" />}
                                onPress={() => {
                                    resetVersion.value += 1;
                                    onReset();
                                }}
                            >
                                既定に戻す
                            </Button>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

/**
 * 撮影馴染み (De-halo・逆ガンマ・彩度復元) 専用の直感的な設定 UI
 *
 * @param props 動画かどうか・現在値・更新ハンドラ
 */
function AnimeDehaloSettings({
    isVideo, values, onChange, onChangeMany, onReset,
}: {
    isVideo: boolean;
    values: MaterialOptionValues;
    onChange: (key: string, value: string | number | boolean) => void;
    onChangeMany?: (patch: MaterialOptionValues) => void;
    onReset: () => void;
}) {
    const isDetailOpen = useSignal(false);
    const activePresetId = (values.preset as AnimeDehaloPresetId | undefined) ?? 'day';
    const activePreset = ANIME_DEHALO_PRESETS.find(item => item.id === activePresetId) ?? ANIME_DEHALO_PRESETS[0];
    const dehaloStrength = Number(values.dehalo_strength ?? activePreset.values.dehalo_strength);
    const edgeSoftness = Number(values.edge_softness ?? activePreset.values.edge_softness);
    const gamma = Number(values.gamma ?? activePreset.values.gamma);
    const saturation = Number(values.saturation ?? activePreset.values.saturation);
    const lineWarmth = Number(values.line_warmth ?? activePreset.values.line_warmth);
    const isForegroundOnly = (values.mask_mode ?? 'foreground') === 'foreground';
    const shouldKeepAudio = values.should_keep_audio !== false;

    const isCustomFromPreset = Math.abs(dehaloStrength - activePreset.values.dehalo_strength) > 0.001
        || Math.abs(edgeSoftness - activePreset.values.edge_softness) > 0.001
        || Math.abs(gamma - activePreset.values.gamma) > 0.001
        || Math.abs(saturation - activePreset.values.saturation) > 0.001
        || Math.abs(lineWarmth - activePreset.values.line_warmth) > 0.001;

    const isDetailChanged = Math.abs(edgeSoftness - activePreset.values.edge_softness) > 0.001
        || Math.abs(lineWarmth - activePreset.values.line_warmth) > 0.001
        || (isVideo === true && shouldKeepAudio === false);

    /** プリセットの全数値をまとめて反映する */
    const applyPreset = (preset: typeof ANIME_DEHALO_PRESETS[number]) => {
        const patch: MaterialOptionValues = { preset: preset.id, ...preset.values };
        if (onChangeMany !== undefined) {
            onChangeMany(patch);
            return;
        }
        for (const [key, value] of Object.entries(patch)) {
            onChange(key, value);
        }
    };

    const gammaNote = gamma < 0.99 ? '明るく復元' : gamma > 1.01 ? '暗めに締める' : 'そのまま';

    return (
        <div className={styles['dehalo-panel']}>
            {/* シーンに応じた1クリックプリセット */}
            <div className={styles['dehalo-presets']}>
                <div className={styles['dehalo-presets__header']}>
                    <span className={styles['dehalo-presets__label']}>シーンプリセット</span>
                    {isCustomFromPreset === true && (
                        <Button
                            size="sm"
                            variant="light"
                            className="h-6 min-w-0 px-1.5 text-xs text-primary-light"
                            startContent={<Icon icon="solar:restart-linear" width="13" />}
                            onPress={() => applyPreset(activePreset)}
                        >
                            調整を戻す
                        </Button>
                    )}
                </div>
                <div className={styles['dehalo-presets__grid']} role="group" aria-label="撮影馴染みプリセット">
                    {ANIME_DEHALO_PRESETS.map((preset) => {
                        const isSelected = preset.id === activePresetId;
                        return (
                            <button
                                key={preset.id}
                                type="button"
                                aria-pressed={isSelected}
                                className={`${styles['dehalo-presets__card']} ${isSelected === true ? styles['dehalo-presets__card--active'] : ''}`}
                                onClick={() => applyPreset(preset)}
                            >
                                <Icon icon={preset.icon} width="16" />
                                <span className={styles['dehalo-presets__title']}>{preset.label}</span>
                                <span className={styles['dehalo-presets__caption']}>{preset.caption}</span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 人物マスクによる実写背景の保護トグル */}
            <div className={styles['dehalo-mask-box']}>
                <Switch
                    size="sm"
                    isSelected={isForegroundOnly}
                    onValueChange={checked => onChange('mask_mode', checked === true ? 'foreground' : 'full')}
                    classNames={{ label: 'text-xs font-bold text-app-normal' }}
                >
                    人物だけ補正 (背景を守る)
                </Switch>
                <p className={styles['dehalo-mask-box__hint']}>
                    {isForegroundOnly === true
                        ? (isVideo === true
                            ? '前景マスクの内側だけに適用し、実写の背景をそのまま保ちます。'
                            : '前景マスクの内側だけに適用します (透過画像は透明部分を自動で除外)。')
                        : 'フレーム全体へ適用します (背景にも色味補正がかかりますが高速です)。'}
                </p>
            </div>

            {/* よく調整する3項目はスライダーで直感的に操作できる */}
            <div className={styles['dehalo-sliders']}>
                <LabeledSlider
                    label="白フチ抑制 (De-halo)"
                    value={dehaloStrength}
                    min={0}
                    max={1}
                    step={0.05}
                    formattedValue={`${Math.round(dehaloStrength * 100)}%`}
                    onChange={val => onChange('dehalo_strength', val)}
                />
                <LabeledSlider
                    label="明るさ復元 (逆ガンマ)"
                    value={gamma}
                    min={0.7}
                    max={1.2}
                    step={0.01}
                    formattedValue={gamma.toFixed(2)}
                    note={gammaNote}
                    onChange={val => onChange('gamma', val)}
                />
                <LabeledSlider
                    label="彩度復元"
                    value={saturation}
                    min={0.8}
                    max={1.4}
                    step={0.02}
                    formattedValue={`${Math.round(saturation * 100)}%`}
                    onChange={val => onChange('saturation', val)}
                />
            </div>

            {/* 細かい調整項目は折りたたんで縦スペースを節約する */}
            <div>
                <Button
                    size="sm"
                    variant="light"
                    className="px-1 text-app-light"
                    aria-expanded={isDetailOpen.value}
                    startContent={<Icon icon={isDetailOpen.value === true ? 'solar:alt-arrow-down-linear' : 'solar:alt-arrow-right-linear'} width="14" />}
                    onPress={() => {
                        isDetailOpen.value = !isDetailOpen.value;
                    }}
                >
                    詳細な設定{isDetailChanged === true ? ' (変更あり)' : ''}
                </Button>
                {isDetailOpen.value === true && (
                    <div className="mt-2 flex flex-col gap-3">
                        <LabeledSlider
                            label="輪郭のやわらかさ"
                            value={edgeSoftness}
                            min={0}
                            max={0.5}
                            step={0.02}
                            formattedValue={`${Math.round(edgeSoftness * 100)}%`}
                            onChange={val => onChange('edge_softness', val)}
                        />
                        <LabeledSlider
                            label="主線のなじませ (茶灰化)"
                            value={lineWarmth}
                            min={0}
                            max={0.5}
                            step={0.02}
                            formattedValue={`${Math.round(lineWarmth * 100)}%`}
                            note={lineWarmth <= 0.001 ? 'オフ' : undefined}
                            onChange={val => onChange('line_warmth', val)}
                        />
                        {isVideo === true && (
                            <Switch
                                size="sm"
                                isSelected={shouldKeepAudio}
                                onValueChange={checked => onChange('should_keep_audio', checked)}
                                classNames={{ label: 'text-xs text-app-light' }}
                            >
                                MP4 に元の音声を残す
                            </Switch>
                        )}
                        <Button
                            size="sm"
                            variant="flat"
                            className="self-start"
                            startContent={<Icon icon="solar:restart-linear" width="16" />}
                            onPress={onReset}
                        >
                            すべて既定に戻す
                        </Button>
                    </div>
                )}
            </div>
        </div>
    );
}

/**
 * 等幅数値と補足説明を1行に収めたコンパクトなスライダー項目
 *
 * @param props ラベル・範囲・表示値・更新コールバック
 */
function LabeledSlider({
    label, value, min, max, step, formattedValue, note, onChange,
}: {
    label: string;
    value: number;
    min: number;
    max: number;
    step: number;
    formattedValue: string;
    note?: string;
    onChange: (value: number) => void;
}) {
    return (
        <div className={styles['dehalo-slider']}>
            <div className={styles['dehalo-slider__header']}>
                <span className={styles['dehalo-slider__label']}>{label}</span>
                <span className={styles['dehalo-slider__value']}>
                    {formattedValue}
                    {note !== undefined && <span className={styles['dehalo-slider__note']}>({note})</span>}
                </span>
            </div>
            <Slider
                size="sm"
                color="primary"
                aria-label={label}
                minValue={min}
                maxValue={max}
                step={step}
                value={value}
                onChange={(next) => {
                    const numeric = Array.isArray(next) ? next[0] : next;
                    if (Number.isFinite(numeric)) {
                        onChange(Math.round(numeric * 1000) / 1000);
                    }
                }}
            />
        </div>
    );
}

/**
 * 設定の1項目
 */
function SettingField({ field, value, onChange }: { field: Field; value: string | number | boolean | undefined; onChange: (value: string | number | boolean) => void }) {
    if (field.type === 'select') {
        return (
            <Select
                size="sm"
                variant="bordered"
                classNames={{ trigger: 'border-1 border-app-light' }}
                label={field.label}
                selectedKeys={new Set([String(value)])}
                disallowEmptySelection
                onSelectionChange={(keys) => {
                    const selected = [...keys][0];
                    if (selected !== undefined) {
                        onChange(String(selected));
                    }
                }}
            >
                {field.options.map(option => <SelectItem key={option.value}>{option.label}</SelectItem>)}
            </Select>
        );
    }
    if (field.type === 'switch') {
        return (
            <Switch size="sm" isSelected={value === true} onValueChange={onChange} className="col-span-2" classNames={{ label: 'text-sm text-app-light' }}>
                {field.label}
            </Switch>
        );
    }
    return (
        <Input
            size="sm"
            type="number"
            label={field.label}
            description={field.description}
            min={field.min}
            max={field.max}
            step={field.step}
            defaultValue={String(value ?? '')}
            onValueChange={(text) => {
                const number = Number(text);
                // 数として読めて範囲に入る値だけを受け付ける (Worker が範囲外を断るため)
                if (text !== '' && Number.isFinite(number) && number >= field.min && (field.max === undefined || number <= field.max)) {
                    onChange(number);
                }
            }}
        />
    );
}
