import { ASPECT_PRESETS } from '~/previs/camera-rig';

import styles from './PrevisFinderOverlay.module.scss';

import type { PrevisCameraState } from '~/previs/camera-rig';
import type { FinderFrameRect, PrevisReadout } from '~/previs/previs-engine';

/** 構図ガイドの表示フラグ */
export interface PrevisGuidesState {
    isThirdsVisible: boolean;
    isCenterVisible: boolean;
    isHorizonVisible: boolean;
    isFinderBlackout: boolean;
}

/** 参考画像重ね合わせの状態 */
export interface PrevisReferenceOverlayState {
    url: string | null;
    name: string;
    isVisible: boolean;
    opacity: number;
}

interface PrevisFinderOverlayProps {
    camera: PrevisCameraState;
    frame: FinderFrameRect;
    readout: PrevisReadout;
    guides: PrevisGuidesState;
    reference: PrevisReferenceOverlayState;
    /** 編集モード中は撮影枠とガイドを表示する */
    isEditMode: boolean;
}

/**
 * 3D プリビズ用の撮影枠・構図ガイド・半透明参考画像・アイレベル線のオーバーレイ
 *
 * CPK-Designers-Mansion-Viewer の FrameOverlay を React + SCSS Modules へ移植したもの。
 */
export function PrevisFinderOverlay({
    camera,
    frame,
    readout,
    guides,
    reference,
    isEditMode,
}: PrevisFinderOverlayProps) {
    const frameStyle = {
        left: `${frame.x}px`,
        top: `${frame.y}px`,
        width: `${frame.width}px`,
        height: `${frame.height}px`,
    };
    const aspectLabel = Object.entries(ASPECT_PRESETS)
        .find(([, value]) => Math.abs(value - camera.aspect) < 1e-3)?.[0]
        ?.replace(/ \(.+\)$/, '') ?? '';
    const eyeLabel = readout.eyeHeight !== null
        ? `アイレベル ${readout.eyeHeight.toFixed(2)}m`
        : 'アイレベル';

    return (
        <div className={styles['finder-overlay']} aria-hidden="true">
            {isEditMode === true && (
                <div
                    className={[
                        styles['finder-overlay__frame'],
                        guides.isFinderBlackout === true ? styles['finder-overlay__frame--blackout'] : '',
                    ].join(' ')}
                    style={frameStyle}
                >
                    {reference.url !== null && reference.isVisible === true && (
                        <img
                            className={styles['finder-overlay__reference']}
                            src={reference.url}
                            style={{ opacity: reference.opacity }}
                            alt=""
                        />
                    )}
                    <div className={[styles['finder-overlay__corner'], styles['finder-overlay__corner--tl']].join(' ')} />
                    <div className={[styles['finder-overlay__corner'], styles['finder-overlay__corner--tr']].join(' ')} />
                    <div className={[styles['finder-overlay__corner'], styles['finder-overlay__corner--bl']].join(' ')} />
                    <div className={[styles['finder-overlay__corner'], styles['finder-overlay__corner--br']].join(' ')} />
                    <div className={styles['finder-overlay__info']}>
                        <span>{Math.round(camera.focalLength)}mm</span>
                        {aspectLabel !== '' && <span>{aspectLabel}</span>}
                        {camera.depthOfField === true && <span>F{camera.fStop.toFixed(1).replace('.0', '')}</span>}
                    </div>
                </div>
            )}

            <div className={styles['finder-overlay__guides']} style={isEditMode === true ? frameStyle : { inset: 0 }}>
                {isEditMode === true && guides.isThirdsVisible === true && (
                    <>
                        <div className={[styles['finder-overlay__line'], styles['finder-overlay__line--v']].join(' ')} style={{ left: '33.333%' }} />
                        <div className={[styles['finder-overlay__line'], styles['finder-overlay__line--v']].join(' ')} style={{ left: '66.666%' }} />
                        <div className={[styles['finder-overlay__line'], styles['finder-overlay__line--h']].join(' ')} style={{ top: '33.333%' }} />
                        <div className={[styles['finder-overlay__line'], styles['finder-overlay__line--h']].join(' ')} style={{ top: '66.666%' }} />
                    </>
                )}
                {isEditMode === true && guides.isCenterVisible === true && (
                    <div className={styles['finder-overlay__center']} />
                )}
            </div>

            {isEditMode === true && guides.isHorizonVisible === true && (
                <div
                    className={styles['finder-overlay__horizon']}
                    style={{
                        top: `${readout.horizonY}px`,
                        transform: `rotate(${-camera.roll}deg)`,
                    }}
                >
                    <span className={styles['finder-overlay__horizon-label']}>{eyeLabel}</span>
                </div>
            )}
        </div>
    );
}
