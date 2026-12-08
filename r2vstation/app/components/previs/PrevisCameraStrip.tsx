import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { ASPECT_PRESETS, F_STOPS, FOCAL_MARKS } from '~/previs/camera-rig';

import styles from './PrevisCameraStrip.module.scss';

import type { WheelEvent } from 'react';
import type { PrevisGuidesState, PrevisReferenceOverlayState } from '~/components/previs/PrevisFinderOverlay';
import type { PrevisCameraState } from '~/previs/camera-rig';
import type { MannequinPose } from '~/previs/mannequin';

const FOCAL_MIN = 10;
const FOCAL_MAX = 300;
const POSE_OPTIONS: { value: MannequinPose; label: string }[] = [
    { value: 'stand', label: '立ち' },
    { value: 'sit', label: '座り' },
    { value: 'walk', label: '歩き' },
    { value: 'wave', label: '手を振る' },
    { value: 'point', label: '指差し' },
];

/**
 * 対数目盛りの値を 0〜1 のトラック位置へ変換する
 *
 * @param value 実際の値
 * @param min 最小値
 * @param max 最大値
 * @returns 0〜1 のトラック位置
 */
function logarithmicPosition(value: number, min: number, max: number): number {
    return Math.log(Math.min(Math.max(value, min), max) / min) / Math.log(max / min);
}

/**
 * 0〜1 のトラック位置を対数目盛りの実値へ戻す
 *
 * @param position 0〜1 のトラック位置
 * @param min 最小値
 * @param max 最大値
 * @returns 実際の値
 */
function logarithmicValue(position: number, min: number, max: number): number {
    return min * Math.pow(max / min, position);
}

/** カメラ操作バーの右端に並べる操作 */
export interface PrevisCameraStripAction {
    key: string;
    icon: string;
    label: string;
    tooltip?: string;
    isPrimary?: boolean;
    isDisabled?: boolean;
    /** 処理中は押せなくし、アイコンを読み込み中の表示に替える */
    isLoading?: boolean;
    onPress: () => void;
}

/** オブジェクトを動かす画面 (Vコンテ) だけが使う、ギズモと姿勢の操作 */
export interface PrevisObjectTools {
    transformMode: 'translate' | 'rotate';
    selectedObjectLabel: string | null;
    selectedCharacterPose: MannequinPose | null;
    onChangeTransformMode: (mode: 'translate' | 'rotate') => void;
    onChangeCharacterPose: (pose: MannequinPose) => void;
}

interface PrevisCameraStripProps {
    camera: PrevisCameraState;
    guides: PrevisGuidesState;
    reference: PrevisReferenceOverlayState;
    isFocusAuto: boolean;
    isFaceFocus: boolean;
    onUpdateCamera: (patch: Partial<PrevisCameraState>) => void;
    onUpdateGuides: (patch: Partial<PrevisGuidesState>) => void;
    onUpdateReference: (next: PrevisReferenceOverlayState) => void;
    onUpdateFocusOptions: (isAuto: boolean, isFace: boolean) => void;
    onResetCamera: () => void;
    /** カメラを戻すボタンのツールチップ */
    resetTooltip?: string;
    /** ギズモと姿勢の操作 (省略するとカメラの操作だけを出す) */
    objectTools?: PrevisObjectTools;
    actions: PrevisCameraStripAction[];
    /** overlay はステージの下端に重ね、docked は通常の流れに置いて狭い画面では折り返す */
    placement?: 'overlay' | 'docked';
}

/**
 * 3D プリビズの下部カメラ操作バー
 *
 * CPK-Designers-Mansion-Viewer の CameraStrip を R2VStation の React + signals へ移植したもの。
 * Vコンテではギズモ切替・キャラ姿勢プリセット・確定/破棄を、プリビズの撮影画面ではシャッターを右端の操作として渡す。
 */
export function PrevisCameraStrip({
    camera,
    guides,
    reference,
    isFocusAuto,
    isFaceFocus,
    onUpdateCamera,
    onUpdateGuides,
    onUpdateReference,
    onUpdateFocusOptions,
    onResetCamera,
    resetTooltip = 'カメラを初期位置へ戻す',
    objectTools,
    actions,
    placement = 'overlay',
}: PrevisCameraStripProps) {
    const focalDisplay = useSignal<'full' | 'apsc'>('full');
    const openPopover = useSignal<'none' | 'composition' | 'reference'>('none');
    const referenceInputRef = useRef<HTMLInputElement | null>(null);

    const aspects = Object.entries(ASPECT_PRESETS).map(([label, value]) => ({
        label: label.replace(/ \(.+\)$/, ''),
        full: label,
        value,
    }));

    const focalPos = logarithmicPosition(camera.focalLength, FOCAL_MIN, FOCAL_MAX);
    const displayFocal = focalDisplay.value === 'full' ? camera.focalLength : camera.focalLength / 1.5;
    const focalLabel = `${displayFocal < 100 ? displayFocal.toFixed(1).replace('.0', '') : Math.round(displayFocal)}mm`;

    const apertureIndex = camera.depthOfField === true
        ? F_STOPS.reduce((best, value, index) => (
            Math.abs(value - camera.fStop) < Math.abs(F_STOPS[best] - camera.fStop) ? index : best
        ), 0)
        : F_STOPS.length;
    const apertureLabel = camera.depthOfField === true
        ? `F${camera.fStop.toFixed(1).replace('.0', '')}`
        : 'パンフォーカス';

    const focusPos = logarithmicPosition(camera.focusDistance, 0.2, 30);
    const clipPos = logarithmicPosition(camera.clipNear, 0.03, 8);
    const clipLabel = camera.clipNear <= 0.031 ? 'なし' : `${camera.clipNear.toFixed(2)}m`;

    /**
     * スライダー上のホイールで値を微調整する
     *
     * @param event ホイールイベント
     * @param steps ステップ数
     */
    const handleWheelRange = (event: WheelEvent<HTMLInputElement>, steps: number) => {
        const input = event.currentTarget;
        if (input.disabled === true) return;
        event.preventDefault();
        if (event.deltaY < 0) input.stepUp(steps);
        else input.stepDown(steps);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    /**
     * 参考画像ファイルを読み込んで重ね合わせ状態へ反映する
     *
     * @param file 画像ファイル
     */
    const applyReferenceFile = (file: File) => {
        if (file.type.startsWith('image/') === false) return;
        if (reference.url !== null && reference.url.startsWith('blob:')) {
            URL.revokeObjectURL(reference.url);
        }
        onUpdateReference({
            url: URL.createObjectURL(file),
            name: file.name || '貼り付けた画像',
            isVisible: true,
            opacity: reference.opacity,
        });
    };

    // 編集モード中は画面へのドロップ・Ctrl+V 貼り付けで参考画像を重ねられる
    useEffect(() => {
        const onDragOver = (event: DragEvent) => {
            if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
        };
        const onDrop = (event: DragEvent) => {
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            const file = [...(event.dataTransfer.files ?? [])].find((item) => item.type.startsWith('image/'));
            if (file) applyReferenceFile(file);
        };
        const onPaste = (event: ClipboardEvent) => {
            const file = [...(event.clipboardData?.files ?? [])].find((item) => item.type.startsWith('image/'));
            if (file) applyReferenceFile(file);
        };
        window.addEventListener('dragover', onDragOver);
        window.addEventListener('drop', onDrop);
        window.addEventListener('paste', onPaste);
        return () => {
            window.removeEventListener('dragover', onDragOver);
            window.removeEventListener('drop', onDrop);
            window.removeEventListener('paste', onPaste);
        };
    });

    return (
        <div className={[styles['camera-strip'], placement === 'docked' ? styles['camera-strip--docked'] : ''].join(' ')}>
            {openPopover.value === 'reference' && (
                <div className={[styles['camera-strip__popover'], styles['camera-strip__popover--reference']].join(' ')}>
                    <header className={styles['camera-strip__popover-head']}>
                        <strong>参考画像を重ねる</strong>
                        <button
                            type="button"
                            className={styles['camera-strip__icon-btn']}
                            aria-label="閉じる"
                            onClick={() => { openPopover.value = 'none'; }}
                        >
                            <Icon icon="material-symbols:close" width={18} />
                        </button>
                    </header>
                    <p className={styles['camera-strip__hint']}>
                        ロケハン写真などを撮影枠に半透明で重ねて構図を合わせます。ドロップや Ctrl+V 貼り付けでも読み込めます。
                    </p>
                    <div className={styles['camera-strip__row']}>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], styles['camera-strip__chip--primary']].join(' ')}
                            onClick={() => referenceInputRef.current?.click()}
                        >
                            <Icon icon="material-symbols:add-photo-alternate" width={18} />
                            <span>{reference.url !== null ? '画像を変更' : '画像を選ぶ'}</span>
                        </button>
                        <span className={styles['camera-strip__file-name']}>
                            {reference.url !== null ? reference.name : 'まだ選んでいません'}
                        </span>
                        <button
                            type="button"
                            className={styles['camera-strip__icon-btn']}
                            disabled={reference.url === null}
                            aria-label="参考画像を外す"
                            onClick={() => {
                                if (reference.url !== null && reference.url.startsWith('blob:')) {
                                    URL.revokeObjectURL(reference.url);
                                }
                                onUpdateReference({ url: null, name: '', isVisible: false, opacity: reference.opacity });
                            }}
                        >
                            <Icon icon="material-symbols:delete-outline" width={18} />
                        </button>
                    </div>
                    <input
                        ref={referenceInputRef}
                        type="file"
                        accept="image/*"
                        hidden
                        onChange={(event) => {
                            const file = event.target.files?.[0];
                            if (file) applyReferenceFile(file);
                            event.target.value = '';
                        }}
                    />
                    <div className={styles['camera-strip__row']}>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], reference.isVisible === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            disabled={reference.url === null}
                            onClick={() => onUpdateReference({ ...reference, isVisible: !reference.isVisible })}
                        >
                            <Icon icon={reference.isVisible === true ? 'material-symbols:visibility' : 'material-symbols:visibility-off'} width={17} />
                            <span>{reference.isVisible === true ? '表示中' : '隠し中'}</span>
                        </button>
                        <label className={styles['camera-strip__slider-row']}>
                            <span>濃さ <b>{Math.round(reference.opacity * 100)}%</b></span>
                            <input
                                type="range"
                                min={0.05}
                                max={1}
                                step={0.05}
                                value={reference.opacity}
                                disabled={reference.url === null}
                                onChange={(e) => onUpdateReference({ ...reference, opacity: Number(e.target.value) })}
                                onWheel={(e) => handleWheelRange(e, 1)}
                            />
                        </label>
                    </div>
                </div>
            )}

            {openPopover.value === 'composition' && (
                <div className={[styles['camera-strip__popover'], styles['camera-strip__popover--composition']].join(' ')}>
                    <header className={styles['camera-strip__popover-head']}>
                        <strong>構図とガイド</strong>
                        <button
                            type="button"
                            className={styles['camera-strip__icon-btn']}
                            aria-label="閉じる"
                            onClick={() => { openPopover.value = 'none'; }}
                        >
                            <Icon icon="material-symbols:close" width={18} />
                        </button>
                    </header>
                    <label className={styles['camera-strip__aspect-row']}>
                        <span>画面比率</span>
                        <select
                            value={camera.aspect}
                            onChange={(e) => onUpdateCamera({ aspect: Number(e.target.value) })}
                        >
                            {aspects.map((item) => (
                                <option key={item.full} value={item.value}>{item.label}</option>
                            ))}
                        </select>
                    </label>
                    <div className={styles['camera-strip__comp-grid']}>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], camera.verticalCorrection === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            onClick={() => onUpdateCamera({ verticalCorrection: !camera.verticalCorrection })}
                        >
                            <Icon icon="material-symbols:straighten" width={16} /><span>縦線補正</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], guides.isThirdsVisible === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            onClick={() => onUpdateGuides({ isThirdsVisible: !guides.isThirdsVisible })}
                        >
                            <Icon icon="material-symbols:grid-on" width={16} /><span>三分割</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], guides.isHorizonVisible === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            onClick={() => onUpdateGuides({ isHorizonVisible: !guides.isHorizonVisible })}
                        >
                            <Icon icon="material-symbols:height" width={16} /><span>アイレベル</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], guides.isCenterVisible === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            onClick={() => onUpdateGuides({ isCenterVisible: !guides.isCenterVisible })}
                        >
                            <Icon icon="material-symbols:center-focus-strong" width={16} /><span>中心</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['camera-strip__chip'], guides.isFinderBlackout === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                            onClick={() => onUpdateGuides({ isFinderBlackout: !guides.isFinderBlackout })}
                        >
                            <Icon icon="material-symbols:crop-free" width={16} /><span>枠外黒塗り</span>
                        </button>
                    </div>
                    <label className={styles['camera-strip__slider-row']}>
                        <span>傾き <b>{camera.roll.toFixed(0)}°</b></span>
                        <input
                            type="range"
                            min={-30}
                            max={30}
                            step={0.5}
                            value={camera.roll}
                            onChange={(e) => onUpdateCamera({ roll: Number(e.target.value) })}
                            onWheel={(e) => handleWheelRange(e, 1)}
                        />
                    </label>
                </div>
            )}

            {/* 上段: 焦点距離・絞り・ピント + 選択オブジェクト操作 */}
            <div className={styles['camera-strip__primary']}>
                <div className={[styles['camera-strip__box'], styles['camera-strip__box--focal']].join(' ')}>
                    <span className={styles['camera-strip__name']}>焦点距離</span>
                    <span className={styles['camera-strip__val']}>{focalLabel}</span>
                    <div className={styles['camera-strip__seg']}>
                        <button
                            type="button"
                            className={focalDisplay.value === 'full' ? styles['camera-strip__seg-on'] : ''}
                            onClick={() => { focalDisplay.value = 'full'; }}
                        >
                            35mm
                        </button>
                        <button
                            type="button"
                            className={focalDisplay.value === 'apsc' ? styles['camera-strip__seg-on'] : ''}
                            onClick={() => { focalDisplay.value = 'apsc'; }}
                        >
                            APS-C
                        </button>
                    </div>
                    <div className={styles['camera-strip__range-marks']}>
                        <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.001}
                            value={focalPos}
                            aria-label="焦点距離"
                            onChange={(e) => {
                                const next = Math.round(logarithmicValue(Number(e.target.value), FOCAL_MIN, FOCAL_MAX) * 10) / 10;
                                onUpdateCamera({ focalLength: next });
                            }}
                            onWheel={(e) => handleWheelRange(e, 12)}
                        />
                        {FOCAL_MARKS.map((mark) => (
                            <button
                                key={mark}
                                type="button"
                                style={{ left: `${logarithmicPosition(mark, FOCAL_MIN, FOCAL_MAX) * 100}%` }}
                                onClick={() => onUpdateCamera({ focalLength: mark })}
                            >
                                {mark}
                            </button>
                        ))}
                    </div>
                </div>

                <div className={[styles['camera-strip__box'], styles['camera-strip__box--aperture']].join(' ')}>
                    <span className={styles['camera-strip__name']}>絞り</span>
                    <span className={styles['camera-strip__val-sm']}>{apertureLabel}</span>
                    <div className={styles['camera-strip__range-marks']}>
                        <input
                            type="range"
                            min={0}
                            max={F_STOPS.length}
                            step={1}
                            value={apertureIndex}
                            aria-label="絞り"
                            onChange={(e) => {
                                const idx = Number(e.target.value);
                                if (idx >= F_STOPS.length) {
                                    onUpdateCamera({ depthOfField: false });
                                } else {
                                    onUpdateCamera({ depthOfField: true, fStop: F_STOPS[idx] });
                                }
                            }}
                            onWheel={(e) => handleWheelRange(e, 1)}
                        />
                        <span className={styles['camera-strip__end-left']}>F1.4</span>
                        <span className={styles['camera-strip__end-right']}>パン</span>
                    </div>
                </div>

                <div className={[styles['camera-strip__box'], styles['camera-strip__box--focus']].join(' ')}>
                    <span className={styles['camera-strip__name']}>ピント</span>
                    <div className={styles['camera-strip__seg']}>
                        <button
                            type="button"
                            className={isFocusAuto === true ? styles['camera-strip__seg-on'] : ''}
                            onClick={() => onUpdateFocusOptions(true, isFaceFocus)}
                        >
                            <Icon icon="material-symbols:center-focus-strong-outline" width={13} />
                            <span>AF</span>
                        </button>
                        <button
                            type="button"
                            className={isFocusAuto === false ? styles['camera-strip__seg-on'] : ''}
                            onClick={() => onUpdateFocusOptions(false, isFaceFocus)}
                        >
                            <Icon icon="material-symbols:tune" width={13} />
                            <span>MF</span>
                        </button>
                    </div>
                    <button
                        type="button"
                        className={[styles['camera-strip__chip'], isFaceFocus === true ? styles['camera-strip__chip--on'] : ''].join(' ')}
                        disabled={isFocusAuto === false}
                        onClick={() => onUpdateFocusOptions(isFocusAuto, !isFaceFocus)}
                    >
                        <Icon icon="material-symbols:face" width={16} /><span>顔</span>
                    </button>
                    <span className={styles['camera-strip__val-sm']}>{camera.focusDistance.toFixed(2)}m</span>
                    <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.001}
                        value={focusPos}
                        disabled={isFocusAuto === true}
                        aria-label="ピント距離"
                        onChange={(e) => {
                            const dist = Math.round(logarithmicValue(Number(e.target.value), 0.2, 30) * 100) / 100;
                            onUpdateCamera({ focusDistance: dist });
                        }}
                        onWheel={(e) => handleWheelRange(e, 12)}
                    />
                </div>
            </div>

            {/* 下段: 露出・前ボケ・クリップ + ギズモ・姿勢・ガイド・スナップ・確定/破棄 */}
            <div className={styles['camera-strip__secondary']}>
                <div className={[styles['camera-strip__box'], styles['camera-strip__box--mini']].join(' ')}>
                    <span className={styles['camera-strip__name']}>露出</span>
                    <span className={styles['camera-strip__val-xs']}>{camera.exposureEv > 0 ? '+' : ''}{camera.exposureEv.toFixed(1)}</span>
                    <input
                        type="range"
                        min={-2}
                        max={2}
                        step={0.1}
                        value={camera.exposureEv}
                        aria-label="露出補正"
                        onChange={(e) => onUpdateCamera({ exposureEv: Number(e.target.value) })}
                        onWheel={(e) => handleWheelRange(e, 1)}
                    />
                </div>

                <div className={[styles['camera-strip__box'], styles['camera-strip__box--mini']].join(' ')}>
                    <span className={styles['camera-strip__name']}>前ボケ</span>
                    <span className={styles['camera-strip__val-xs']}>×{camera.nearBlur.toFixed(1)}</span>
                    <input
                        type="range"
                        min={1}
                        max={12}
                        step={0.5}
                        value={camera.nearBlur}
                        disabled={camera.depthOfField === false}
                        aria-label="前ボケ強度"
                        onChange={(e) => onUpdateCamera({ nearBlur: Number(e.target.value) })}
                        onWheel={(e) => handleWheelRange(e, 1)}
                    />
                </div>

                <div className={[styles['camera-strip__box'], styles['camera-strip__box--mini']].join(' ')}>
                    <span className={styles['camera-strip__name']}>手前削り</span>
                    <span className={styles['camera-strip__val-xs']}>{clipLabel}</span>
                    <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.001}
                        value={clipPos}
                        aria-label="近クリップ距離"
                        onChange={(e) => {
                            const next = Math.round(logarithmicValue(Number(e.target.value), 0.03, 8) * 100) / 100;
                            onUpdateCamera({ clipNear: next });
                        }}
                        onWheel={(e) => handleWheelRange(e, 12)}
                    />
                </div>

                {/* ギズモ切替と選択キャラの姿勢 (オブジェクトを動かす画面だけ) */}
                {objectTools !== undefined && (
                    <div className={styles['camera-strip__gizmo']}>
                        <Tooltip content="オブジェクト移動ギズモ (W)">
                            <button
                                type="button"
                                className={[styles['camera-strip__chip'], objectTools.transformMode === 'translate' ? styles['camera-strip__chip--on'] : ''].join(' ')}
                                onClick={() => objectTools.onChangeTransformMode('translate')}
                            >
                                <Icon icon="material-symbols:open-with" width={16} /><span>移動</span>
                            </button>
                        </Tooltip>
                        <Tooltip content="オブジェクト回転ギズモ (E)">
                            <button
                                type="button"
                                className={[styles['camera-strip__chip'], objectTools.transformMode === 'rotate' ? styles['camera-strip__chip--on'] : ''].join(' ')}
                                onClick={() => objectTools.onChangeTransformMode('rotate')}
                            >
                                <Icon icon="material-symbols:360" width={16} /><span>回転</span>
                            </button>
                        </Tooltip>
                        {objectTools.selectedObjectLabel !== null && objectTools.selectedCharacterPose !== null && (
                            <select
                                className={styles['camera-strip__pose-select']}
                                value={objectTools.selectedCharacterPose}
                                aria-label={`${objectTools.selectedObjectLabel} の姿勢`}
                                onChange={(e) => objectTools.onChangeCharacterPose(e.target.value as MannequinPose)}
                            >
                                {POSE_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{objectTools.selectedObjectLabel}: {opt.label}</option>
                                ))}
                            </select>
                        )}
                    </div>
                )}

                <div className={styles['camera-strip__actions']}>
                    <button
                        type="button"
                        className={[
                            styles['camera-strip__chip'],
                            openPopover.value === 'reference' || (reference.url !== null && reference.isVisible === true) ? styles['camera-strip__chip--on'] : '',
                        ].join(' ')}
                        onClick={() => { openPopover.value = openPopover.value === 'reference' ? 'none' : 'reference'; }}
                    >
                        <Icon icon="material-symbols:layers" width={17} /><span>重ねる</span>
                    </button>
                    <button
                        type="button"
                        className={[styles['camera-strip__chip'], openPopover.value === 'composition' ? styles['camera-strip__chip--on'] : ''].join(' ')}
                        onClick={() => { openPopover.value = openPopover.value === 'composition' ? 'none' : 'composition'; }}
                    >
                        <Icon icon="material-symbols:tune" width={17} /><span>構図</span>
                    </button>
                    <Tooltip content={resetTooltip}>
                        <button type="button" className={styles['camera-strip__icon-btn']} aria-label={resetTooltip} onClick={onResetCamera}>
                            <Icon icon="material-symbols:restart-alt" width={18} />
                        </button>
                    </Tooltip>
                    {actions.map((action) => {
                        const button = (
                            <button
                                key={action.key}
                                type="button"
                                className={[styles['camera-strip__chip'], action.isPrimary === true ? styles['camera-strip__chip--primary'] : ''].join(' ')}
                                disabled={action.isDisabled === true || action.isLoading === true}
                                aria-busy={action.isLoading === true ? true : undefined}
                                onClick={action.onPress}
                            >
                                <Icon icon={action.isLoading === true ? 'svg-spinners:ring-resize' : action.icon} width={17} /><span>{action.label}</span>
                            </button>
                        );
                        return action.tooltip !== undefined ? <Tooltip key={action.key} content={action.tooltip}>{button}</Tooltip> : button;
                    })}
                </div>
            </div>
        </div>
    );
}
