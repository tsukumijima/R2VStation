import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useRef } from 'react';

import styles from './Canvas2DEditor.module.scss';

import type { PointerEvent, WheelEvent } from 'react';
import type { Layer2D } from '~/previs/interpolation';

/** 作品内の選択可能な画像アセット */
export interface CanvasImageOption {
    filePath: string;
    label: string;
    previewUrl: string;
}

interface Canvas2DEditorProps {
    projectFolderPath: string;
    layers: Layer2D[];
    canvasBg: 'black' | 'white';
    aspectRatio?: number;
    isEditMode: boolean;
    availableImages: CanvasImageOption[];
    onChangeLayers: (next: Layer2D[]) => void;
    onChangeCanvasBg: (bg: 'black' | 'white') => void;
    onCommit?: () => void;
    onDiscard?: () => void;
}

/**
 * 2D コンテ・簡易コラージュ用のキャンバス
 *
 * 白または黒のキャンバス上に複数枚の画像を配置し、ドラッグで移動、ホイールやスライダーで拡大縮小・回転できる。
 * キャンバスからはみ出した部分はクリップされるため、拡大と位置合わせだけで実質トリミングが行える。
 */
export function Canvas2DEditor({
    projectFolderPath,
    layers,
    canvasBg,
    aspectRatio = 16 / 9,
    isEditMode,
    availableImages,
    onChangeLayers,
    onChangeCanvasBg,
    onCommit,
    onDiscard,
}: Canvas2DEditorProps) {
    const selectedLayerId = useSignal<string | null>(layers[0]?.id ?? null);
    const isPickerOpen = useSignal(false);
    const dragRef = useRef<{ layerId: string; startX: number; startY: number; origX: number; origY: number } | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);

    const sortedLayers = [...layers].sort((a, b) => a.zIndex - b.zIndex);
    const selectedLayer = layers.find((item) => item.id === selectedLayerId.value) ?? null;

    /**
     * 指定レイヤーの部分更新を適用する
     *
     * @param id レイヤー ID
     * @param patch 更新フィールド
     */
    const patchLayer = (id: string, patch: Partial<Layer2D>) => {
        onChangeLayers(layers.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    };

    /**
     * 画像を新しいレイヤーとしてキャンバスへ追加する
     *
     * @param filePath 作品相対パス
     */
    const addImageLayer = (filePath: string) => {
        const nextId = `layer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const maxZ = layers.reduce((acc, item) => Math.max(acc, item.zIndex), 0);
        const nextLayer: Layer2D = {
            id: nextId,
            filePath,
            x: 0,
            y: 0,
            scale: 1,
            rotationDeg: 0,
            opacity: 1,
            zIndex: maxZ + 1,
        };
        onChangeLayers([...layers, nextLayer]);
        selectedLayerId.value = nextId;
        isPickerOpen.value = false;
    };

    /**
     * 選択レイヤーのドラッグ移動を開始する
     *
     * @param event ポインタ押下イベント
     * @param layer 対象レイヤー
     */
    const handlePointerDown = (event: PointerEvent<HTMLDivElement>, layer: Layer2D) => {
        if (isEditMode === false) return;
        event.stopPropagation();
        selectedLayerId.value = layer.id;
        dragRef.current = {
            layerId: layer.id,
            startX: event.clientX,
            startY: event.clientY,
            origX: layer.x,
            origY: layer.y,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    /**
     * ドラッグ中の移動量をキャンバス比率 (%) へ変換して反映する
     *
     * @param event ポインタ移動イベント
     */
    const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        const stage = stageRef.current;
        if (drag === null || stage === null || isEditMode === false) return;
        const rect = stage.getBoundingClientRect();
        const dxPct = ((event.clientX - drag.startX) / Math.max(rect.width, 1)) * 100;
        const dyPct = ((event.clientY - drag.startY) / Math.max(rect.height, 1)) * 100;
        patchLayer(drag.layerId, {
            x: Math.round((drag.origX + dxPct) * 10) / 10,
            y: Math.round((drag.origY + dyPct) * 10) / 10,
        });
    };

    /**
     * ドラッグ移動を終了する
     */
    const handlePointerUp = () => {
        dragRef.current = null;
    };

    /**
     * ホイール操作で選択レイヤーを拡大縮小する
     *
     * @param event ホイールイベント
     * @param layer 対象レイヤー
     */
    const handleWheelLayer = (event: WheelEvent<HTMLDivElement>, layer: Layer2D) => {
        if (isEditMode === false) return;
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.06 : 0.94;
        const nextScale = Math.round(Math.min(Math.max(layer.scale * factor, 0.1), 8) * 100) / 100;
        patchLayer(layer.id, { scale: nextScale });
    };

    return (
        <div className={styles['canvas2d']}>
            <div className={styles['canvas2d__viewport']}>
                <div
                    ref={stageRef}
                    className={[
                        styles['canvas2d__stage'],
                        canvasBg === 'white' ? styles['canvas2d__stage--white'] : styles['canvas2d__stage--black'],
                    ].join(' ')}
                    style={{ '--canvas-aspect': String(aspectRatio > 0 ? aspectRatio : 16 / 9) } as Record<string, string>}
                    onClick={(e) => { if (isEditMode === true && e.target === e.currentTarget) selectedLayerId.value = null; }}
                >
                    {sortedLayers.length === 0 && (
                        <div className={styles['canvas2d__empty']}>
                            <Icon icon="solar:gallery-add-linear" width={36} />
                            <span>{isEditMode === true ? '下の「画像を追加」から2Dコンテやコラージュを配置できます' : '2D 画像がまだ配置されていません'}</span>
                        </div>
                    )}
                    {sortedLayers.map((layer) => {
                        const url = `/api/files/${`${projectFolderPath}/${layer.filePath}`.split('/').map(encodeURIComponent).join('/')}`;
                        const isSelected = isEditMode === true && selectedLayerId.value === layer.id;
                        return (
                            <div
                                key={layer.id}
                                className={[
                                    styles['canvas2d__layer'],
                                    isEditMode === true ? styles['canvas2d__layer--editable'] : '',
                                    isSelected === true ? styles['canvas2d__layer--selected'] : '',
                                ].join(' ')}
                                style={{
                                    left: `calc(50% + ${layer.x}%)`,
                                    top: `calc(50% + ${layer.y}%)`,
                                    transform: `translate(-50%, -50%) scale(${layer.scale}) rotate(${layer.rotationDeg}deg)`,
                                    opacity: layer.opacity,
                                    zIndex: layer.zIndex,
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onPointerDown={(e) => handlePointerDown(e, layer)}
                                onPointerMove={handlePointerMove}
                                onPointerUp={handlePointerUp}
                                onWheel={(e) => handleWheelLayer(e, layer)}
                            >
                                <img src={url} alt="" draggable={false} />
                            </div>
                        );
                    })}
                </div>
            </div>

            {isEditMode === true && (
                <div className={styles['canvas2d__toolbar']}>
                    <div className={styles['canvas2d__group']}>
                        <button
                            type="button"
                            className={styles['canvas2d__btn']}
                            onClick={() => { isPickerOpen.value = !isPickerOpen.value; }}
                        >
                            <Icon icon="solar:gallery-add-linear" width={17} />
                            <span>画像を追加</span>
                        </button>
                        <button
                            type="button"
                            className={styles['canvas2d__btn']}
                            onClick={() => onChangeCanvasBg(canvasBg === 'black' ? 'white' : 'black')}
                        >
                            <Icon icon="material-symbols:contrast" width={17} />
                            <span>背景: {canvasBg === 'black' ? '黒' : '白'}</span>
                        </button>
                    </div>

                    {selectedLayer !== null && (
                        <div className={styles['canvas2d__inspector']}>
                            <label>
                                <span>拡大 {Math.round(selectedLayer.scale * 100)}%</span>
                                <input
                                    type="range"
                                    min={0.1}
                                    max={4}
                                    step={0.05}
                                    value={selectedLayer.scale}
                                    onChange={(e) => patchLayer(selectedLayer.id, { scale: Number(e.target.value) })}
                                />
                            </label>
                            <label>
                                <span>回転 {Math.round(selectedLayer.rotationDeg)}°</span>
                                <input
                                    type="range"
                                    min={-180}
                                    max={180}
                                    step={1}
                                    value={selectedLayer.rotationDeg}
                                    onChange={(e) => patchLayer(selectedLayer.id, { rotationDeg: Number(e.target.value) })}
                                />
                            </label>
                            <label>
                                <span>不透明度 {Math.round(selectedLayer.opacity * 100)}%</span>
                                <input
                                    type="range"
                                    min={0.05}
                                    max={1}
                                    step={0.05}
                                    value={selectedLayer.opacity}
                                    onChange={(e) => patchLayer(selectedLayer.id, { opacity: Number(e.target.value) })}
                                />
                            </label>
                            <button
                                type="button"
                                className={styles['canvas2d__btn']}
                                onClick={() => patchLayer(selectedLayer.id, { x: 0, y: 0, scale: 1, rotationDeg: 0 })}
                            >
                                <Icon icon="material-symbols:center-focus-strong" width={16} />
                                <span>中央に戻す</span>
                            </button>
                            <button
                                type="button"
                                className={[styles['canvas2d__btn'], styles['canvas2d__btn--danger']].join(' ')}
                                onClick={() => {
                                    onChangeLayers(layers.filter((item) => item.id !== selectedLayer.id));
                                    selectedLayerId.value = null;
                                }}
                            >
                                <Icon icon="solar:trash-bin-trash-linear" width={16} />
                                <span>削除</span>
                            </button>
                        </div>
                    )}

                    <div className={styles['canvas2d__group']}>
                        {onDiscard && (
                            <button type="button" className={styles['canvas2d__btn']} onClick={onDiscard}>
                                <Icon icon="material-symbols:close" width={17} />
                                <span>破棄</span>
                            </button>
                        )}
                        {onCommit && (
                            <button
                                type="button"
                                className={[styles['canvas2d__btn'], styles['canvas2d__btn--primary']].join(' ')}
                                onClick={onCommit}
                            >
                                <Icon icon="material-symbols:check" width={17} />
                                <span>この配置で確定</span>
                            </button>
                        )}
                    </div>
                </div>
            )}

            {isEditMode === true && isPickerOpen.value === true && (
                <div className={styles['canvas2d__picker']}>
                    <header className={styles['canvas2d__picker-head']}>
                        <strong>作品内の画像から追加</strong>
                        <button type="button" className={styles['canvas2d__btn']} onClick={() => { isPickerOpen.value = false; }}>
                            <Icon icon="material-symbols:close" width={16} />
                            <span>閉じる</span>
                        </button>
                    </header>
                    <div className={styles['canvas2d__picker-grid']}>
                        {availableImages.length === 0 && (
                            <p className={styles['canvas2d__picker-empty']}>02_Reference や 03_Previs に画像がありません</p>
                        )}
                        {availableImages.map((img) => (
                            <button
                                key={img.filePath}
                                type="button"
                                className={styles['canvas2d__picker-item']}
                                onClick={() => addImageLayer(img.filePath)}
                            >
                                <img src={img.previewUrl} alt={img.label} loading="lazy" />
                                <span>{img.label}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
