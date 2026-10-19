import { Button, Input, Select, SelectItem, Switch } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';


/** 素材ツールで選べる処理 (マスクの確認は SAM 3.1 の中の操作として扱う) */
export type MaterialToolId = 'image-rmbg' | 'video-rmbg' | 'matanyone2' | 'sam3';

/** 設定の値 (Worker の処理設定のキーと値) */
export type MaterialOptionValues = Record<string, string | number | boolean>;

/** 処理の説明 (入力の種類ごとに選べるものを出す) */
export const MATERIAL_TOOLS: { id: MaterialToolId; label: string; kind: 'image' | 'video'; runLabel: string; description: string }[] = [
    { id: 'image-rmbg', label: '背景除去', kind: 'image', runLabel: '背景を除去', description: 'キャラクターだけを残して、背景を透明にします。' },
    { id: 'video-rmbg', label: '背景除去', kind: 'video', runLabel: '背景を除去', description: 'フレームごとに背景を除去し、ちらつきを抑えます。' },
    { id: 'matanyone2', label: 'MatAnyone2', kind: 'video', runLabel: 'マットを作る', description: '髪の毛のような細かい輪郭まで追いかけて切り抜きます。' },
    { id: 'sam3', label: 'SAM 3.1', kind: 'video', runLabel: '切り抜く', description: '説明文 (英語) で指定した対象を追いかけて切り抜きます。' },
];

/** 処理ごとの既定値 (Worker の README の「処理設定」の表と同じ) */
export const MATERIAL_DEFAULTS: Record<MaterialToolId, MaterialOptionValues> = {
    'image-rmbg': {},
    'video-rmbg': {
        output_format: 'Transparent WebP', mp4_background: 'GB (Green Background)',
        temporal_stability: 0.32, edge_stability: 0.42, small_object_stability: 0.55, small_object_max_area: 1800,
    },
    'matanyone2': {
        output_format: 'Transparent WebP', mp4_background: 'GB (Green Background)',
        initial_mask_mode: 'Auto', warmup_frames: 10, erode_kernel: 8, dilate_kernel: 8, max_size: 720,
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

/** 処理ごとの設定の項目。詳細な設定は折りたたんで出す */
const MATERIAL_FIELDS: Record<MaterialToolId, Field[]> = {
    'image-rmbg': [],
    'video-rmbg': [
        OUTPUT_FORMAT_FIELD, BACKGROUND_FIELD,
        { key: 'temporal_stability', label: '時間方向の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true, description: '大きいほど前後のフレームでマスクが揺れにくくなります' },
        { key: 'edge_stability', label: '輪郭の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true },
        { key: 'small_object_stability', label: '小さな物体の安定化', type: 'number', min: 0, max: 0.9, step: 0.01, isAdvanced: true },
        { key: 'small_object_max_area', label: '小さな物体とみなす面積 (px)', type: 'number', min: 0, max: 20000, step: 100, isAdvanced: true },
    ],
    'matanyone2': [
        OUTPUT_FORMAT_FIELD, BACKGROUND_FIELD,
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
    /** 詳細な設定を既定に戻す */
    onReset: () => void;
}


/**
 * 処理の設定 (既定のままで良い結果が出る前提で、よく変える項目だけを出し、ほかは折りたたむ)
 */
export function MaterialSettings({ tool, values, onChange, onReset }: MaterialSettingsProps) {
    const isAdvancedOpen = useSignal(false);
    // 数の入力欄は打っている途中の値を壊さないよう手元に持つので、既定に戻したときは作り直す
    const resetVersion = useSignal(0);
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
            <Switch size="sm" isSelected={value === true} onValueChange={onChange} classNames={{ label: 'text-sm text-app-light' }}>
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
