import { computeTargetFromCamera, computeYawPitchFromTarget, defaultPrevisCameraState } from '~/previs/camera-rig';

import type { PrevisCameraState } from '~/previs/camera-rig';
import type { MannequinPose } from '~/previs/mannequin';

/** 楔フレーム間の補間カーブ */
export type FrameEasing = 'linear' | 'ease-in-out' | 'ease-in' | 'ease-out' | 'quick';

/** VCon.json 側で保持する 3D カメラデータ */
export interface SerializedCamera {
    position: [number, number, number];
    target: [number, number, number];
    fovMm: number;
    fStop: number;
    focusDistance: number;
    bokehStrength: number;
    exposureEv: number;
    lensShiftY: number;
    panFocus: boolean;
    roll?: number;
    aspect?: number;
    verticalCorrection?: boolean;
    clipNear?: number;
}

/** 楔フレーム内に保存する 3D オブジェクトまたはキャラの状態 */
export interface SerializedObjectPose {
    position: [number, number, number];
    rotation: [number, number, number];
    scale?: [number, number, number];
    headYaw?: number;
    headPitch?: number;
    pose?: MannequinPose;
}

/** 2D キャンバス上の画像レイヤー */
export interface Layer2D {
    id: string;
    filePath: string;
    x: number;
    y: number;
    scale: number;
    rotationDeg: number;
    opacity: number;
    zIndex: number;
}

/** カット内に配置する楔フレーム */
export interface VConFrameData {
    id: string;
    offsetSec: number;
    easing: FrameEasing;
    camera?: SerializedCamera;
    objects?: Record<string, SerializedObjectPose>;
    layers2d?: Layer2D[];
    canvasBg?: 'black' | 'white';
}

/**
 * 補間カーブに従って 0〜1 の進捗を変換する
 *
 * @param t 0〜1 の線形進捗
 * @param easing 補間カーブ名
 * @returns 変換後の 0〜1 進捗
 */
export function applyFrameEasing(t: number, easing: FrameEasing): number {
    const x = Math.min(Math.max(t, 0), 1);
    switch (easing) {
        case 'ease-in':
            return x * x * x;
        case 'ease-out':
            return 1 - Math.pow(1 - x, 3);
        case 'ease-in-out':
            return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
        case 'quick': {
            // 中盤 (0.3〜0.7) で一気に移動し、両端を滑らかに止める
            const scaled = Math.min(Math.max((x - 0.25) / 0.5, 0), 1);
            return scaled * scaled * (3 - 2 * scaled);
        }
        case 'linear':
        default:
            return x;
    }
}

/**
 * 3要素ベクトルを線形補間する
 *
 * @param a 開始ベクトル
 * @param b 終了ベクトル
 * @param t 補間係数 (0〜1)
 * @returns 補間後のベクトル
 */
function lerpVec3(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
    return [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ];
}

/**
 * 角度 (度) を最短経路で補間する
 *
 * @param a 開始角 (度)
 * @param b 終了角 (度)
 * @param t 補間係数 (0〜1)
 * @returns 補間後の角度 (度)
 */
function lerpAngleDeg(a: number, b: number, t: number): number {
    const diff = ((((b - a) % 360) + 540) % 360) - 180;
    return a + diff * t;
}

/**
 * VCon.json のシリアライズ済みカメラを CameraRig 用の PrevisCameraState へ変換する
 *
 * @param serialized シリアライズ済みカメラ (未指定なら既定値)
 * @returns PrevisCameraState
 */
export function serializedToPrevisCamera(serialized?: SerializedCamera): PrevisCameraState {
    const base = defaultPrevisCameraState();
    if (!serialized) {
        return base;
    }
    const { yaw, pitch } = computeYawPitchFromTarget(serialized.position, serialized.target);
    return {
        position: [...serialized.position],
        yaw,
        pitch,
        roll: serialized.roll ?? 0,
        focalLength: serialized.fovMm || base.focalLength,
        verticalCorrection: serialized.verticalCorrection ?? (serialized.lensShiftY !== 0 ? true : base.verticalCorrection),
        aspect: serialized.aspect ?? base.aspect,
        fStop: serialized.fStop || base.fStop,
        focusDistance: serialized.focusDistance || base.focusDistance,
        depthOfField: !serialized.panFocus,
        nearBlur: serialized.bokehStrength ?? 1,
        exposureEv: serialized.exposureEv ?? 0,
        clipNear: serialized.clipNear ?? base.clipNear,
    };
}

/**
 * CameraRig の PrevisCameraState を VCon.json 保存用の SerializedCamera へ変換する
 *
 * @param state PrevisCameraState
 * @returns SerializedCamera
 */
export function previsCameraToSerialized(state: PrevisCameraState): SerializedCamera {
    const target = computeTargetFromCamera(state, Math.max(state.focusDistance, 2));
    return {
        position: [...state.position],
        target,
        fovMm: Math.round(state.focalLength * 10) / 10,
        fStop: state.fStop,
        focusDistance: Math.round(state.focusDistance * 100) / 100,
        bokehStrength: Math.round(state.nearBlur * 10) / 10,
        exposureEv: Math.round(state.exposureEv * 10) / 10,
        lensShiftY: state.verticalCorrection ? 1 : 0,
        panFocus: !state.depthOfField,
        roll: Math.round(state.roll * 10) / 10,
        aspect: state.aspect,
        verticalCorrection: state.verticalCorrection,
        clipNear: Math.round(state.clipNear * 1000) / 1000,
    };
}

/** 補間済みのカット時刻状態 */
export interface EvaluatedFrameState {
    camera: PrevisCameraState;
    objects: Record<string, SerializedObjectPose>;
    layers2d: Layer2D[];
    canvasBg: 'black' | 'white';
    /** 直前に通過した楔フレーム ID */
    activeFrameId: string | null;
}

/**
 * 楔フレーム列とカット内時刻から、その瞬間の 3D カメラ・オブジェクト・2D レイヤー状態を算出する
 *
 * 最後の楔より後ろの時刻では最後の楔の状態を維持する (自然なお尻の止め)。
 * 2D レイヤーはモーフィングせず、直前の楔の内容を保持する (絵変わり)。
 *
 * @param frames カット内の楔フレーム配列
 * @param localSec カット内の経過秒数
 * @param fallbackObjects ワールド初期状態のオブジェクト辞書
 * @returns 指定時刻の描画状態
 */
export function evaluateCutFramesAtTime(
    frames: VConFrameData[],
    localSec: number,
    fallbackObjects: Record<string, SerializedObjectPose> = {},
): EvaluatedFrameState {
    if (frames.length === 0) {
        return {
            camera: defaultPrevisCameraState(),
            objects: { ...fallbackObjects },
            layers2d: [],
            canvasBg: 'black',
            activeFrameId: null,
        };
    }

    const sorted = [...frames].sort((a, b) => a.offsetSec - b.offsetSec);
    let prev = sorted[0];
    let next: VConFrameData | null = null;

    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i].offsetSec <= localSec + 1e-4) {
            prev = sorted[i];
            next = sorted[i + 1] ?? null;
        } else {
            break;
        }
    }

    const prevCam = serializedToPrevisCamera(prev.camera);
    const prevObjects: Record<string, SerializedObjectPose> = { ...fallbackObjects, ...(prev.objects ?? {}) };

    // 次の楔が存在しない、または時刻が同じ場合は直前の楔の状態をそのまま保持する
    if (next === null || next.offsetSec <= prev.offsetSec + 1e-5) {
        return {
            camera: prevCam,
            objects: prevObjects,
            layers2d: prev.layers2d ?? [],
            canvasBg: prev.canvasBg ?? 'black',
            activeFrameId: prev.id,
        };
    }

    const rawT = (localSec - prev.offsetSec) / (next.offsetSec - prev.offsetSec);
    const t = applyFrameEasing(rawT, next.easing ?? prev.easing ?? 'linear');
    const nextCam = serializedToPrevisCamera(next.camera ?? prev.camera);

    const camera: PrevisCameraState = {
        position: lerpVec3(prevCam.position, nextCam.position, t),
        yaw: lerpAngleDeg(prevCam.yaw, nextCam.yaw, t),
        pitch: prevCam.pitch + (nextCam.pitch - prevCam.pitch) * t,
        roll: prevCam.roll + (nextCam.roll - prevCam.roll) * t,
        focalLength: prevCam.focalLength + (nextCam.focalLength - prevCam.focalLength) * t,
        verticalCorrection: prevCam.verticalCorrection,
        aspect: prevCam.aspect + (nextCam.aspect - prevCam.aspect) * t,
        fStop: prevCam.fStop + (nextCam.fStop - prevCam.fStop) * t,
        focusDistance: prevCam.focusDistance + (nextCam.focusDistance - prevCam.focusDistance) * t,
        depthOfField: prevCam.depthOfField || nextCam.depthOfField,
        nearBlur: prevCam.nearBlur + (nextCam.nearBlur - prevCam.nearBlur) * t,
        exposureEv: prevCam.exposureEv + (nextCam.exposureEv - prevCam.exposureEv) * t,
        clipNear: prevCam.clipNear + (nextCam.clipNear - prevCam.clipNear) * t,
    };

    const nextObjects: Record<string, SerializedObjectPose> = { ...prevObjects, ...(next.objects ?? {}) };
    const objectIds = new Set([...Object.keys(prevObjects), ...Object.keys(nextObjects)]);
    const objects: Record<string, SerializedObjectPose> = {};

    for (const id of objectIds) {
        const a = prevObjects[id];
        const b = nextObjects[id];
        if (!a && b) {
            objects[id] = b;
            continue;
        }
        if (a && !b) {
            objects[id] = a;
            continue;
        }
        if (!a || !b) continue;
        objects[id] = {
            position: lerpVec3(a.position, b.position, t),
            rotation: [
                lerpAngleDeg(a.rotation[0], b.rotation[0], t),
                lerpAngleDeg(a.rotation[1], b.rotation[1], t),
                lerpAngleDeg(a.rotation[2], b.rotation[2], t),
            ],
            scale: a.scale && b.scale ? lerpVec3(a.scale, b.scale, t) : (a.scale ?? b.scale),
            headYaw: a.headYaw !== undefined && b.headYaw !== undefined
                ? lerpAngleDeg(a.headYaw, b.headYaw, t)
                : (a.headYaw ?? b.headYaw),
            headPitch: a.headPitch !== undefined && b.headPitch !== undefined
                ? a.headPitch + (b.headPitch - a.headPitch) * t
                : (a.headPitch ?? b.headPitch),
            pose: t >= 0.99 ? (b.pose ?? a.pose) : (a.pose ?? b.pose),
        };
    }

    return {
        camera,
        objects,
        layers2d: prev.layers2d ?? [],
        canvasBg: prev.canvasBg ?? 'black',
        activeFrameId: prev.id,
    };
}
