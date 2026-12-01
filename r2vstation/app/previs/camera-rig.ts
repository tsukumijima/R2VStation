import * as THREE from 'three';

/** 3D プリビズのカメラ状態 (CPK-Designers-Mansion-Viewer のカメラモデルを踏襲) */
export interface PrevisCameraState {
    position: [number, number, number];
    /** 水平方向の向き (度。-Z が 0、左回りが正) */
    yaw: number;
    /** 上下の向き (度。上向きが正) */
    pitch: number;
    /** 傾き (度) */
    roll: number;
    /** 焦点距離 (mm、35mm フルサイズ換算) */
    focalLength: number;
    /** 縦線を垂直に保つ (レンズシフト) */
    verticalCorrection: boolean;
    /** 画面比率 (幅 / 高さ) */
    aspect: number;
    /** 絞り (F値) */
    fStop: number;
    /** ピント位置までの距離 (m) */
    focusDistance: number;
    /** 被写界深度 (ボケ) を有効にするか */
    depthOfField: boolean;
    /** 前ボケの倍率 (1 で物理どおり) */
    nearBlur: number;
    /** 露出補正 (EV) */
    exposureEv: number;
    /** カメラの手前を削る近クリップ距離 (m) */
    clipNear: number;
}

/** 縦線補正でレンズシフトに回す角度の上限 (度) */
const MAX_SHIFT_PITCH = 20;
const MIN_NEAR = 0.03;

/** 画面比率のプリセット */
export const ASPECT_PRESETS: Record<string, number> = {
    '16:9': 16 / 9,
    '3:2': 3 / 2,
    '4:3': 4 / 3,
    '1:1': 1,
    '2.39:1 (シネスコ)': 2.39,
    '3:4 (縦)': 3 / 4,
    '9:16 (縦)': 9 / 16,
};

/** 焦点距離スライダーの主要目盛り (mm) */
export const FOCAL_MARKS = [16, 24, 35, 50, 85, 135];

/** 絞り (F値) の段数一覧 */
export const F_STOPS = [1.4, 1.6, 1.8, 2, 2.2, 2.5, 2.8, 3.2, 3.5, 4, 4.5, 5, 5.6, 6.3, 7.1, 8, 9, 10, 11, 13, 14, 16, 18, 20, 22];

/** 移動・回転に使うキー */
const MOVE_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'PageUp', 'PageDown']);

/** キーを軽く1回押したときに動かす時間 (秒) */
const NUDGE_SECONDS = 0.16;

/**
 * 既定のカメラ状態を返す
 *
 * @returns 既定のカメラ状態
 */
export function defaultPrevisCameraState(): PrevisCameraState {
    return {
        position: [0, 1.45, 4.2],
        yaw: 0,
        pitch: -4,
        roll: 0,
        focalLength: 35,
        verticalCorrection: true,
        aspect: 16 / 9,
        fStop: 2.8,
        focusDistance: 4,
        depthOfField: true,
        nearBlur: 1,
        exposureEv: 0,
        clipNear: MIN_NEAR,
    };
}

/**
 * 位置と注視点から yaw と pitch (度) を求める
 *
 * @param position カメラ位置
 * @param target 注視点
 * @returns yaw と pitch (度)
 */
export function computeYawPitchFromTarget(
    position: [number, number, number],
    target: [number, number, number],
): { yaw: number; pitch: number } {
    const dx = target[0] - position[0];
    const dy = target[1] - position[1];
    const dz = target[2] - position[2];
    const horizontal = Math.hypot(dx, dz);
    const yaw = THREE.MathUtils.radToDeg(Math.atan2(-dx, -dz));
    const pitch = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(Math.atan2(dy, Math.max(horizontal, 1e-5))), -85, 85);
    return { yaw, pitch };
}

/**
 * カメラ状態から注視点 (距離 distance 先の座標) を計算する
 *
 * @param state カメラ状態
 * @param distance 注視点までの距離 (m)
 * @returns 注視点のワールド座標
 */
export function computeTargetFromCamera(state: PrevisCameraState, distance = 4): [number, number, number] {
    const yawRad = state.yaw * THREE.MathUtils.DEG2RAD;
    const pitchRad = state.pitch * THREE.MathUtils.DEG2RAD;
    const dir = new THREE.Vector3(0, Math.sin(pitchRad), -Math.cos(pitchRad))
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
    return [
        state.position[0] + dir.x * distance,
        state.position[1] + dir.y * distance,
        state.position[2] + dir.z * distance,
    ];
}

/**
 * 一眼カメラ操作系。左ドラッグ移動・右ドラッグ見回し・Ctrl+左ドラッグ回転・ホイール寄り・Alt+ホイール焦点距離・WASD 移動を提供する
 */
export class CameraRig {
    readonly camera: THREE.PerspectiveCamera;
    state: PrevisCameraState;
    isEnabled = true;

    private readonly keys = new Set<string>();
    private nudgeTime = 0;
    private readonly nudgeKeys = new Set<string>();
    private isNudgeShift = false;
    private isShiftHeld = false;
    private drag: {
        mode: 'pan' | 'orbit' | 'orbitPoint' | 'lift';
        x: number;
        y: number;
        grab: THREE.Vector3;
        plane: THREE.Plane;
        pivotDistance: number;
    } | null = null;
    private readonly raycaster = new THREE.Raycaster();
    private animation: { from: THREE.Vector3; to: THREE.Vector3; start: number; duration: number } | null = null;
    private lastWheel = 0;
    private downAt: { x: number; y: number } | null = null;
    private view = { width: 16, height: 9, frameX: 0, frameY: 0, frameWidth: 16, frameHeight: 9 };
    private readonly frameCenter = new THREE.Vector2();
    private readonly cleanups: (() => void)[] = [];

    /** 状態が変わったときに呼ばれるコールバック */
    onChange: () => void = () => {};
    /** ドラッグせずにクリックしたときに呼ばれるコールバック (NDC 座標) */
    onClick: (ndc: THREE.Vector2) => void = () => {};
    /** ポインタ押下を横取りするフック (ギズモやオブジェクト選択時に true を返す) */
    interceptPointer: (event: PointerEvent, ndc: THREE.Vector2) => boolean = () => false;

    /**
     * @param dom イベントを受け取るキャンバス要素
     * @param pickTargets レイキャスト対象を返す関数
     * @param isInteractive キャンバスでカメラの操作を受け付けるか
     */
    constructor(
        private readonly dom: HTMLElement,
        private readonly pickTargets: () => THREE.Object3D[],
        isInteractive = true,
    ) {
        this.camera = new THREE.PerspectiveCamera(50, 16 / 9, MIN_NEAR, 2000);
        this.camera.filmGauge = 36;
        this.state = defaultPrevisCameraState();
        // 画像の生成だけに使うカメラは、画面全体のキー入力を購読する必要がない
        if (isInteractive === true) this.bindEvents();
        this.apply();
    }

    /** 現在カメラを操作中かどうかを返す */
    get isInteracting(): boolean {
        return this.drag !== null
            || this.animation !== null
            || this.nudgeTime > 0
            || [...this.keys].some((key) => MOVE_KEYS.has(key))
            || performance.now() - this.lastWheel < 160;
    }

    /**
     * すべてのイベントリスナーを解除してリソースを解放する
     */
    dispose(): void {
        for (const cleanup of this.cleanups) {
            cleanup();
        }
        this.cleanups.length = 0;
        this.keys.clear();
        this.nudgeKeys.clear();
        this.drag = null;
        this.animation = null;
    }

    /**
     * クライアント座標 (CSS px) を NDC 座標へ変換する
     *
     * @param clientX クライアント X 座標
     * @param clientY クライアント Y 座標
     * @returns NDC 座標
     */
    toNdc(clientX: number, clientY: number): THREE.Vector2 {
        const rect = this.dom.getBoundingClientRect();
        return new THREE.Vector2(
            ((clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1,
            -((clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1,
        );
    }

    /**
     * 指定した対象から、クリップ面と最短距離より奥にある表面を拾う
     *
     * @param ndc NDC 座標
     * @param targets レイキャスト対象一覧
     * @param minDistance 最短距離 (m)
     * @returns 最初の交差結果、なければ null
     */
    pick(ndc: THREE.Vector2, targets = this.pickTargets(), minDistance = 0): THREE.Intersection | null {
        this.raycaster.setFromCamera(ndc, this.camera);
        const forward = this.camera.getWorldDirection(new THREE.Vector3());
        const denom = Math.max(this.raycaster.ray.direction.dot(forward), 1e-4);
        this.raycaster.near = Math.max(minDistance, this.camera.near / denom);
        const hit = this.raycaster.intersectObjects(targets, true)[0] ?? null;
        this.raycaster.near = 0;
        return hit;
    }

    /**
     * 画面の大きさと、その中の撮影枠の位置と大きさ (CSS px) を設定する
     *
     * @param width キャンバス幅
     * @param height キャンバス高さ
     * @param frame 撮影枠の矩形
     */
    setView(width: number, height: number, frame: { x: number; y: number; width: number; height: number }): void {
        this.view = {
            width: Math.max(width, 1),
            height: Math.max(height, 1),
            frameX: frame.x,
            frameY: frame.y,
            frameWidth: Math.max(frame.width, 1),
            frameHeight: Math.max(frame.height, 1),
        };
        this.apply();
    }

    /** 撮影枠の画面比率を返す */
    get frameAspect(): number {
        return this.view.frameWidth / this.view.frameHeight;
    }

    /** 撮影用カメラの縦方向のフィルム幅 (mm) を返す */
    get shotFilmHeight(): number {
        return 36 / Math.max(this.frameAspect, 1);
    }

    /** プレビュー全体の縦に相当するフィルム幅 (mm、ボケ計算用) を返す */
    get previewFilmHeight(): number {
        return this.shotFilmHeight * this.overscan;
    }

    /**
     * 状態をプレビュー用カメラへ反映する
     */
    apply(): void {
        const cam = this.camera;
        const v = this.view;
        this.applyPose(cam);
        cam.near = Math.max(this.state.clipNear, MIN_NEAR);
        cam.aspect = v.width / v.height;
        cam.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(this.shotVerticalFov() / 2) * this.overscan));
        cam.updateProjectionMatrix();
        const centerX = ((v.frameX + v.frameWidth / 2) / v.width) * 2 - 1;
        const centerY = 1 - ((v.frameY + v.frameHeight / 2) / v.height) * 2;
        this.frameCenter.set(centerX, centerY);
        this.applyProjectionOffset(cam, this.shotLensShift() / this.overscan, centerX, centerY);
        this.onChange();
    }

    /**
     * 撮影枠の中身と同じ画角の書き出し用カメラを作成する
     *
     * @returns 書き出し用 PerspectiveCamera
     */
    createShotCamera(): THREE.PerspectiveCamera {
        const cam = new THREE.PerspectiveCamera(
            THREE.MathUtils.radToDeg(this.shotVerticalFov()),
            this.frameAspect,
            this.camera.near,
            this.camera.far,
        );
        this.applyPose(cam);
        cam.updateProjectionMatrix();
        this.applyProjectionOffset(cam, this.shotLensShift());
        return cam;
    }

    /**
     * 画面上の地平線 (アイレベル) の位置 (プレビュー全体の NDC の y) を返す
     *
     * @returns 地平線の NDC Y 座標
     */
    horizonNdcY(): number {
        const cam = this.camera;
        const halfTan = Math.tan((cam.fov * THREE.MathUtils.DEG2RAD) / 2);
        const pitch = this.tiltPitch * THREE.MathUtils.DEG2RAD;
        return -Math.tan(pitch) / halfTan - cam.projectionMatrix.elements[9];
    }

    /**
     * カメラ直下の床からの高さ (アイレベル) を返す
     *
     * @param floorTargets 床の判定対象
     * @returns 高さ (m)、見つからなければ null
     */
    eyeHeight(floorTargets: THREE.Object3D[]): number | null {
        this.raycaster.set(this.camera.position, new THREE.Vector3(0, -1, 0));
        this.raycaster.far = 20;
        const hit = this.raycaster.intersectObjects(floorTargets, true)[0];
        this.raycaster.far = Infinity;
        return hit ? hit.distance : this.state.position[1];
    }

    /**
     * キーボードでの移動とダブルクリック補間を1フレーム進める
     *
     * @param dt 経過秒数
     */
    tick(dt: number): void {
        if (this.isEnabled === false) {
            return;
        }
        if (this.animation !== null) {
            const anim = this.animation;
            const t = Math.min((performance.now() - anim.start) / anim.duration, 1);
            const eased = 1 - Math.pow(1 - t, 3);
            this.position = anim.from.clone().lerp(anim.to, eased);
            if (t >= 1) {
                this.animation = null;
            }
            this.apply();
        }
        const isNudging = this.nudgeTime > 0;
        if (isNudging === true) {
            this.nudgeTime -= dt;
        } else {
            this.nudgeKeys.clear();
        }
        const held = isNudging === true ? new Set([...this.keys, ...this.nudgeKeys]) : this.keys;
        if (held.size === 0) {
            return;
        }
        const has = (code: string) => held.has(code);
        const isShift = this.isShiftHeld || (isNudging && this.isNudgeShift);
        const flatForward = new THREE.Vector3(0, 0, -1).applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yawRad);
        const right = new THREE.Vector3(1, 0, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yawRad);
        const isUp = has('ArrowUp') || has('PageUp');
        const isDown = has('ArrowDown') || has('PageDown');
        const isForward = has('KeyW');
        const isBackward = has('KeyS');
        const isLeft = has('ArrowLeft') || has('KeyA');
        const isRight = has('ArrowRight') || has('KeyD');
        let isChanged = false;
        if (isShift === true && (isUp || isDown || isLeft || isRight)) {
            this.orbit(((isLeft ? 1 : 0) - (isRight ? 1 : 0)) * 70 * dt, ((isUp ? 1 : 0) - (isDown ? 1 : 0)) * 45 * dt, 0);
            isChanged = true;
        } else {
            const move = new THREE.Vector3();
            if (isForward) move.add(flatForward);
            if (isBackward) move.sub(flatForward);
            if (isRight) move.add(right);
            if (isLeft) move.sub(right);
            if (isUp) move.y += 1;
            if (isDown) move.y -= 1;
            if (move.lengthSq() > 0) {
                this.moveCamera(this.position.addScaledVector(move.normalize(), 2.2 * dt));
                isChanged = true;
            }
        }
        if (isChanged === true) {
            this.apply();
        }
    }

    /**
     * 画面上の位置へ向かってカメラを寄せる
     *
     * @param ndc 目標の NDC 座標
     * @param amount 移動量 (正で寄り、負で引き)
     */
    zoomToward(ndc: THREE.Vector2, amount: number): void {
        const hit = this.pick(ndc);
        this.raycaster.setFromCamera(ndc, this.camera);
        const dir = this.raycaster.ray.direction.clone();
        const distance = Math.max(hit?.distance ?? 3, 0.6);
        const step = distance * (1 - Math.exp(-amount));
        this.moveCamera(this.position.addScaledVector(dir, step));
        this.apply();
    }

    /** 視線方向の単位ベクトルを返す */
    forwardVector(): THREE.Vector3 {
        const pitch = this.state.pitch * THREE.MathUtils.DEG2RAD;
        return new THREE.Vector3(0, Math.sin(pitch), -Math.cos(pitch))
            .applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yawRad);
    }

    private get position(): THREE.Vector3 {
        return new THREE.Vector3(...this.state.position);
    }

    private set position(next: THREE.Vector3) {
        this.state.position = [next.x, next.y, next.z];
    }

    private get yawRad(): number {
        return this.state.yaw * THREE.MathUtils.DEG2RAD;
    }

    private get overscan(): number {
        return this.view.height / this.view.frameHeight;
    }

    private get shiftPitch(): number {
        return THREE.MathUtils.clamp(this.state.pitch, -MAX_SHIFT_PITCH, MAX_SHIFT_PITCH);
    }

    private get tiltPitch(): number {
        return this.state.verticalCorrection ? this.state.pitch - this.shiftPitch : this.state.pitch;
    }

    private shotVerticalFov(): number {
        return 2 * Math.atan(this.shotFilmHeight / 2 / Math.max(this.state.focalLength, 1));
    }

    private shotLensShift(): number {
        if (this.state.verticalCorrection === false) {
            return 0;
        }
        return Math.tan(this.shiftPitch * THREE.MathUtils.DEG2RAD) / Math.tan(this.shotVerticalFov() / 2);
    }

    private moveCamera(target: THREE.Vector3): void {
        this.position = target;
    }

    private applyPose(cam: THREE.PerspectiveCamera): void {
        const s = this.state;
        cam.position.set(...s.position);
        cam.rotation.order = 'YXZ';
        cam.rotation.set(this.tiltPitch * THREE.MathUtils.DEG2RAD, this.yawRad, s.roll * THREE.MathUtils.DEG2RAD);
        cam.updateMatrixWorld();
    }

    private applyProjectionOffset(cam: THREE.PerspectiveCamera, shiftY: number, centerX = 0, centerY = 0): void {
        cam.projectionMatrix.elements[8] = -centerX;
        cam.projectionMatrix.elements[9] = shiftY - centerY;
        cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    }

    private orbitAround(pivot: THREE.Vector3, dYaw: number, dPitch: number): void {
        const pitch = THREE.MathUtils.clamp(this.state.pitch + dPitch, -85, 85);
        const actualPitch = pitch - this.state.pitch;
        const offset = this.position.sub(pivot);
        const right = new THREE.Vector3(1, 0, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yawRad);
        offset.applyAxisAngle(right, actualPitch * THREE.MathUtils.DEG2RAD);
        offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), dYaw * THREE.MathUtils.DEG2RAD);
        this.state.yaw += dYaw;
        this.state.pitch = pitch;
        this.moveCamera(pivot.clone().add(offset));
    }

    private orbit(dYaw: number, dPitch: number, distance: number): void {
        const pivot = this.position.addScaledVector(this.forwardVector(), distance);
        this.state.yaw += dYaw;
        this.state.pitch = THREE.MathUtils.clamp(this.state.pitch + dPitch, -85, 85);
        this.moveCamera(pivot.addScaledVector(this.forwardVector(), -distance));
    }

    private bindEvents(): void {
        const dom = this.dom;
        const listen = <T extends EventTarget>(
            target: T,
            type: string,
            handler: EventListenerOrEventListenerObject,
            options?: AddEventListenerOptions,
        ) => {
            target.addEventListener(type, handler, options);
            this.cleanups.push(() => target.removeEventListener(type, handler, options));
        };

        listen(dom, 'contextmenu', (e) => e.preventDefault());
        listen(dom, 'mousedown', (e) => {
            if ((e as MouseEvent).button === 1) {
                e.preventDefault();
            }
        });
        listen(dom, 'pointerdown', (raw) => {
            if (this.isEnabled === false) return;
            const e = raw as PointerEvent;
            this.downAt = { x: e.clientX, y: e.clientY };
            this.animation = null;
            const ndc = this.toNdc(e.clientX, e.clientY);
            if (e.button === 0 && !(e.ctrlKey || e.shiftKey || e.metaKey || e.altKey) && this.interceptPointer(e, ndc)) {
                return;
            }
            if (e.button === 1 || (e.button === 0 && e.altKey)) {
                e.preventDefault();
                this.drag = { mode: 'lift', x: e.clientX, y: e.clientY, grab: new THREE.Vector3(), plane: new THREE.Plane(), pivotDistance: 0 };
                dom.setPointerCapture(e.pointerId);
                dom.style.cursor = 'ns-resize';
                return;
            }
            const isOrbitPoint = e.button === 0 && (e.ctrlKey || e.metaKey);
            const isOrbit = e.button === 2 || (e.button === 0 && e.shiftKey) || isOrbitPoint;
            if (e.button !== 0 && e.button !== 2) return;
            const hit = this.pick(ndc);
            this.raycaster.setFromCamera(ndc, this.camera);
            const grab = hit?.point.clone() ?? this.raycaster.ray.at(3, new THREE.Vector3());
            const dir = this.raycaster.ray.direction;
            const normal = Math.abs(dir.y) > 0.3
                ? new THREE.Vector3(0, 1, 0)
                : new THREE.Vector3(dir.x, 0, dir.z).normalize();
            this.drag = {
                mode: isOrbitPoint ? 'orbitPoint' : isOrbit ? 'orbit' : 'pan',
                x: e.clientX,
                y: e.clientY,
                grab,
                plane: new THREE.Plane().setFromNormalAndCoplanarPoint(normal, grab),
                pivotDistance: 0,
            };
            dom.setPointerCapture(e.pointerId);
            dom.style.cursor = isOrbit ? 'move' : 'grabbing';
        });
        listen(dom, 'pointerup', (raw) => {
            const e = raw as PointerEvent;
            if (this.drag !== null) {
                dom.style.cursor = '';
            }
            this.drag = null;
            if (dom.hasPointerCapture(e.pointerId)) {
                dom.releasePointerCapture(e.pointerId);
            }
            if (this.isEnabled === true && this.downAt !== null && e.button === 0 && Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) < 4) {
                this.onClick(this.toNdc(e.clientX, e.clientY));
            }
            this.downAt = null;
        });
        listen(dom, 'pointermove', (raw) => {
            const drag = this.drag;
            if (drag === null || this.isEnabled === false) return;
            const e = raw as PointerEvent;
            const dx = e.clientX - drag.x;
            const dy = e.clientY - drag.y;
            drag.x = e.clientX;
            drag.y = e.clientY;
            if (drag.mode === 'lift') {
                this.moveCamera(this.position.add(new THREE.Vector3(0, -dy * 0.004, 0)));
            } else if (drag.mode === 'pan') {
                this.raycaster.setFromCamera(this.toNdc(e.clientX, e.clientY), this.camera);
                const point = this.raycaster.ray.intersectPlane(drag.plane, new THREE.Vector3());
                if (!point || point.distanceTo(this.camera.position) > 60) return;
                this.moveCamera(this.position.add(drag.grab.clone().sub(point)));
            } else if (drag.mode === 'orbitPoint') {
                this.orbitAround(drag.grab, -dx * 0.25, -dy * 0.2);
            } else {
                this.orbit(-dx * 0.25, -dy * 0.2, drag.pivotDistance);
            }
            this.apply();
        });
        listen(dom, 'wheel', (raw) => {
            if (this.isEnabled === false) return;
            const e = raw as WheelEvent;
            e.preventDefault();
            this.lastWheel = performance.now();
            this.animation = null;
            if (e.altKey) {
                const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
                this.state.focalLength = THREE.MathUtils.clamp(this.state.focalLength * Math.pow(1.0015, -delta), 10, 300);
                this.apply();
                return;
            }
            this.zoomToward(this.toNdc(e.clientX, e.clientY), -e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
        }, { passive: false });
        listen(dom, 'dblclick', (raw) => {
            if (this.isEnabled === false) return;
            const e = raw as MouseEvent;
            const hit = this.pick(this.toNdc(e.clientX, e.clientY));
            if (hit === null) return;
            const from = this.position;
            const to = from.clone().lerp(hit.point, 0.5);
            this.animation = { from, to, start: performance.now(), duration: 350 };
        });
        listen(window, 'keydown', (raw) => {
            if (this.isEnabled === false) return;
            const e = raw as KeyboardEvent;
            if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
            this.isShiftHeld = e.shiftKey;
            if (!e.repeat && !this.keys.has(e.code) && MOVE_KEYS.has(e.code)) {
                this.nudgeTime = Math.min(Math.max(this.nudgeTime, 0) + NUDGE_SECONDS, NUDGE_SECONDS * 4);
                this.nudgeKeys.add(e.code);
                this.isNudgeShift = e.shiftKey;
            }
            this.keys.add(e.code);
            if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') {
                this.zoomToward(this.frameCenter, 0.25);
            }
            if (e.key === '-' || e.code === 'NumpadSubtract') {
                this.zoomToward(this.frameCenter, -0.25);
            }
        });
        listen(window, 'keyup', (raw) => {
            const e = raw as KeyboardEvent;
            this.isShiftHeld = e.shiftKey;
            this.keys.delete(e.code);
        });
        listen(window, 'blur', () => {
            this.keys.clear();
            this.nudgeKeys.clear();
        });
    }
}
