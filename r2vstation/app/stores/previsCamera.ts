import { signal } from '@preact/signals-react';

import type { PrevisGuidesState } from '~/components/previs/PrevisFinderOverlay';
import type { PrevisCameraState } from '~/previs/camera-rig';

/**
 * プリビズの撮影画面で動かした、まだ撮影していないカメラ (キーは `作品 ID/ワールド ID/ショット ID`)
 *
 * ショットのカメラはシャッターを押したときだけ正本へ保存する。別のショットや画面へ移っても調整中のアングルを失わないよう、リロードまでここに残す。
 */
export const previsCameraDrafts = signal<Record<string, PrevisCameraState>>({});

/** プリビズの撮影画面の構図ガイドの表示 (画面を移っても同じ見え方を保つ) */
export const previsGuides = signal<PrevisGuidesState>({
    isThirdsVisible: true,
    isCenterVisible: false,
    isHorizonVisible: true,
    isFinderBlackout: true,
});
