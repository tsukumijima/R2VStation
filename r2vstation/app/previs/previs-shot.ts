import { previsCameraToSerialized, serializedToPrevisCamera } from '~/previs/interpolation';

import type { PrevisCameraState } from '~/previs/camera-rig';
import type { SerializedObjectPose } from '~/previs/interpolation';
import type { FinderFrameRect, PrevisWorldData, ResolvedCharacterConfig } from '~/previs/previs-engine';

/**
 * World.json のショットに保存するカメラ (app/.server/schema.ts の previsCameraSchema と同じ形)
 *
 * 画面とヘッドレス描画の両方が使うため、サーバー専用のモジュールに依存せずにここで構造を定義する。
 */
export interface PrevisShotCamera {
    position: [number, number, number];
    target: [number, number, number];
    fovMm: number;
    fStop: number;
    focusDistance: number;
    bokehStrength: number;
    exposureEv: number;
    panFocus: boolean;
    roll: number;
    aspect: number;
    verticalCorrection: boolean;
    clipNear: number;
}

/** ショットの深度画像の範囲。カメラからの距離 [nearMeters, farMeters] を手前白・奥黒へ線形に割り当てる */
export interface PrevisDepthSettings {
    nearMeters: number;
    farMeters: number;
    excludeFloor: boolean;
}

/** ヘッドレス描画ページへ渡す1ショット分の描画指示 */
export interface PrevisCaptureSpec {
    world: PrevisWorldData;
    characters: ResolvedCharacterConfig[];
    /** ワールドのフォルダを配信する URL の接頭辞 (末尾スラッシュ付き) */
    assetBaseUrl: string;
    shot: {
        camera: PrevisShotCamera;
        objects: Record<string, SerializedObjectPose>;
        output: { width: number; height: number };
        depth: PrevisDepthSettings;
    };
}

/** ヘッドレス描画ページが返す結果。カラーは PNG、深度は上の行から並べた 1ch 8bit の生の画素 */
export interface PrevisCaptureResult {
    colorPngBase64: string;
    depthGrayBase64: string;
    width: number;
    height: number;
}

declare global {
    interface Window {
        /** /previs-capture が公開する、1ショットをカラーと深度で描画する関数 */
        r2vPrevisCapture?: (spec: PrevisCaptureSpec) => Promise<PrevisCaptureResult>;
    }
}

/**
 * 保存されたショットのカメラを CameraRig の状態へ変換する
 *
 * @param camera ショットのカメラ
 * @returns CameraRig の状態
 */
export function shotCameraToPrevisCamera(camera: PrevisShotCamera): PrevisCameraState {
    // Vコンテのカメラとの違いはレンズシフト量を保存しないことだけなので、縦線補正の有無から復元して共通の変換を通す
    return serializedToPrevisCamera({ ...camera, lensShiftY: camera.verticalCorrection === true ? 1 : 0 });
}

/**
 * CameraRig の状態をショットに保存するカメラへ変換する
 *
 * @param state CameraRig の状態
 * @returns ショットのカメラ
 */
export function previsCameraToShotCamera(state: PrevisCameraState): PrevisShotCamera {
    const { lensShiftY: _lensShiftY, ...camera } = previsCameraToSerialized(state);
    return {
        ...camera,
        roll: camera.roll ?? 0,
        aspect: camera.aspect ?? state.aspect,
        verticalCorrection: camera.verticalCorrection ?? state.verticalCorrection,
        clipNear: camera.clipNear ?? state.clipNear,
    };
}

/**
 * ワールドの基本配置を、オブジェクト ID ごとの姿勢の辞書にする
 *
 * ショットやカットを切り替えるとき、前の姿勢の上書きが残らないよう基本姿勢から当て直すために使う。
 *
 * @param world ワールド定義 (null なら空)
 * @returns オブジェクトとキャラクターの配置 ID ごとの基本姿勢
 */
export function buildWorldDefaultPoses(world: PrevisWorldData | null): Record<string, SerializedObjectPose> {
    if (world === null) return {};
    const map: Record<string, SerializedObjectPose> = {};
    for (const obj of world.objects) {
        map[obj.id] = { position: [...obj.position], rotation: [...obj.rotation], scale: [...obj.scale] };
    }
    for (const ch of world.characters) {
        map[ch.id] = {
            position: [...ch.position],
            rotation: [0, ch.rotationY, 0],
            headYaw: ch.headYaw,
            headPitch: ch.headPitch,
            pose: ch.pose,
        };
    }
    return map;
}

/**
 * 長辺の画素数と画面比率から、偶数に揃えた書き出し解像度を求める
 *
 * @param longSide 長辺の画素数
 * @param aspect 画面比率 (幅 / 高さ)
 * @returns 書き出しの幅と高さ
 */
export function outputSizeForAspect(longSide: number, aspect: number): { width: number; height: number } {
    const safeAspect = aspect > 0 ? aspect : 16 / 9;
    // 動画生成の参照や編集ソフトで扱いやすいよう、幅と高さは偶数にする
    const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
    return safeAspect >= 1
        ? { width: even(longSide), height: even(longSide / safeAspect) }
        : { width: even(longSide * safeAspect), height: even(longSide) };
}

/**
 * ビューポートの中に、操作バーなどの余白を除いて画面比率どおりの撮影枠を中央配置する
 *
 * @param width ビューポートの幅 (CSS px)
 * @param height ビューポートの高さ (CSS px)
 * @param aspect 撮影枠の画面比率 (幅 / 高さ)
 * @param insets 上下左右に空ける余白 (CSS px)
 * @returns 撮影枠の矩形
 */
export function computeFinderRect(
    width: number,
    height: number,
    aspect: number,
    insets: { top: number; right: number; bottom: number; left: number },
): FinderFrameRect {
    const safeAspect = aspect > 0 ? aspect : 16 / 9;
    const availableWidth = Math.max(width - insets.left - insets.right, 40);
    const availableHeight = Math.max(height - insets.top - insets.bottom, 40);
    let frameWidth = availableWidth;
    let frameHeight = frameWidth / safeAspect;
    if (frameHeight > availableHeight) {
        frameHeight = availableHeight;
        frameWidth = frameHeight * safeAspect;
    }
    return {
        x: Math.round(insets.left + (availableWidth - frameWidth) / 2),
        y: Math.round(insets.top + (availableHeight - frameHeight) / 2),
        width: Math.max(Math.round(frameWidth), 1),
        height: Math.max(Math.round(frameHeight), 1),
    };
}
