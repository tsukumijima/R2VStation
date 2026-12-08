import * as THREE from 'three';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

import { CameraRig } from '~/previs/camera-rig';
import { DepthOfField } from '~/previs/depth-of-field';
import { buildMannequinGroup, disposeObjectTree, MANNEQUIN_HEAD_PIVOT_NAME } from '~/previs/mannequin';

import type { PrevisCameraState } from '~/previs/camera-rig';
import type { SerializedObjectPose } from '~/previs/interpolation';
import type { MannequinPose } from '~/previs/mannequin';

/** ワールド内の配置オブジェクト定義 (World.json の 1 要素) */
interface PrevisWorldObject {
    id: string;
    name: string;
    kind: 'glb' | 'box' | 'cylinder' | 'plane' | 'sphere';
    assetPath?: string;
    dimensions?: [number, number, number];
    position: [number, number, number];
    rotation: [number, number, number];
    scale: [number, number, number];
    color?: string;
    /** 床として扱い、深度画像で床を除く指定のときに隠すか */
    isFloor?: boolean;
}

/** ワールド内のキャラクター配置定義 */
interface PrevisWorldCharacter {
    id: string;
    characterName: string;
    position: [number, number, number];
    rotationY: number;
    headYaw: number;
    headPitch: number;
    pose: MannequinPose;
}

/** 3D ワールドの定義 (03_Previs/Worlds/<name>/World.json) */
export interface PrevisWorldData {
    id: string;
    name: string;
    description: string;
    /** 作品ルート (projectsRoot) からの相対パス (例: 202610_Sample/03_Previs/Worlds/Beach) */
    rootPath?: string;
    ambientLight: { intensity: number; color: string };
    sunDirection: [number, number, number];
    defaultOverrideColor: string;
    useFlatPrevisShading: boolean;
    objects: PrevisWorldObject[];
    characters: PrevisWorldCharacter[];
}

/** キャラクターの寸法・識別色設定 (Character.json + 作品上書き解決済み) */
export interface ResolvedCharacterConfig {
    name: string;
    heightCm: number;
    headRatio: number;
    color: string;
    description: string;
}

/** ファインダー枠の矩形 (CSS px) */
export interface FinderFrameRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** カメラ読み取り値 (ガイド表示用) */
export interface PrevisReadout {
    horizonY: number;
    eyeHeight: number | null;
}

/** カラー画像と深度画像の撮影の指定 */
export interface ShotDepthCaptureOptions {
    width: number;
    height: number;
    /** この距離 (m) より手前を白 (255) にする */
    nearMeters: number;
    /** この距離 (m) より奥を黒 (0) にする */
    farMeters: number;
    /** 深度画像だけ床 (組み込みの床と isFloor のオブジェクト) を隠すか */
    excludeFloor: boolean;
}

/** カラー画像と深度画像の撮影結果 */
export interface ShotDepthCapture {
    /** 撮影枠の中身の PNG (被写界深度と露出を反映) */
    color: Blob;
    /** カメラ前方距離を線形に正規化した 8bit のグレースケール。上の行から順に width × height 画素を並べる */
    depth: Uint8Array;
}

const FINAL_VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const FINAL_FRAGMENT = /* glsl */ `
${THREE.ShaderChunk.tonemapping_pars_fragment}
uniform sampler2D tColor;
uniform float uExposure;
varying vec2 vUv;
void main() {
    vec3 color = texture2D(tColor, vUv).rgb * exp2(uExposure);
    color = NeutralToneMapping(color);
    gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
    #include <colorspace_fragment>
}
`;
// 深度バッファーから depth-of-field.ts と同じ逆射影でカメラ前方距離 (-z / w) を復元し、手前白・奥黒へ線形に割り当てる
// トーンマッピングとガンマ変換を通さないよう、colorspace_fragment は含めない
const DEPTH_FRAGMENT = /* glsl */ `
precision highp float;
uniform sampler2D tDepth;
uniform mat4 uProjInv;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;
void main() {
    float z = texture2D(tDepth, vUv).r;
    vec4 view = uProjInv * vec4(vUv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0);
    float distance = -view.z / view.w;
    // 何も描かれていない画素 (遠クリップ面) は最も奥として黒にする
    float value = z >= 1.0 ? 0.0 : clamp((uFar - distance) / (uFar - uNear), 0.0, 1.0);
    gl_FragColor = vec4(value, value, value, 1.0);
}
`;

/**
 * 3D プリビズ用のレンダリング・操作エンジン
 *
 * CPK-Designers-Mansion-Viewer の CameraRig と DepthOfField に加え、.glb アセットの淡色オーバーライド、
 * 積み木棒人間、TransformControls ギズモ、撮影枠 PNG/Blob 書き出しを統合する。
 */
export class PrevisEngine {
    readonly renderer: THREE.WebGLRenderer;
    readonly scene: THREE.Scene;
    readonly rig: CameraRig;
    readonly transformControls: TransformControls;

    private readonly dof = new DepthOfField();
    private readonly gltfLoader = new GLTFLoader();
    private readonly sceneTarget: THREE.WebGLRenderTarget;
    private readonly dofTarget: THREE.WebGLRenderTarget;
    private readonly finalQuad = new FullScreenQuad();
    private readonly finalMaterial: THREE.ShaderMaterial;
    private readonly worldRoot = new THREE.Group();
    private readonly gridHelper: THREE.GridHelper;
    private readonly floorMesh: THREE.Mesh;
    private readonly ambientLight: THREE.AmbientLight;
    private readonly sunLight: THREE.DirectionalLight;
    private readonly fillLight: THREE.HemisphereLight;
    private readonly objectMap = new Map<string, THREE.Object3D>();
    private readonly characterSpecs = new Map<string, ResolvedCharacterConfig>();
    private readonly glbCache = new Map<string, THREE.Group>();
    // applyFrameState で物が動いたかを比べるための作業用の値 (スクラブ中にフレームごとの生成を避ける)
    private readonly previousPosition = new THREE.Vector3();
    private readonly previousRotation = new THREE.Euler();
    private readonly previousScale = new THREE.Vector3();

    // 予約中のアニメーションフレームの ID (予約していなければ 0)
    private rafId = 0;
    private lastTime = 0;
    private width = 640;
    private height = 360;
    private isDisposed = false;
    private isEditMode = false;
    private isFaceFocus = true;
    private isFocusAuto = true;
    private needsRender = true;
    private selectedObjectId: string | null = null;
    private activeWorld: PrevisWorldData | null = null;
    private assetBaseUrl = '';
    private thumbTarget: THREE.WebGLRenderTarget | null = null;
    private thumbOutputTarget: THREE.WebGLRenderTarget | null = null;
    private thumbCanvas: HTMLCanvasElement | null = null;
    private thumbPixels: Uint8Array | null = null;

    /** 編集モードのクリックでオブジェクトを選んでギズモを付けるか (撮影だけの画面では false にし、クリックはピント合わせだけに使う) */
    isObjectSelectable = true;

    /** カメラ状態が変化したときに呼ばれる */
    onCameraChange: (state: PrevisCameraState, readout: PrevisReadout) => void = () => {};
    /** オブジェクトが選択されたときに呼ばれる */
    onSelectObject: (objectId: string | null) => void = () => {};
    /** ギズモでオブジェクトの位置・回転が変更されたときに呼ばれる */
    onObjectTransform: (objectId: string, pose: SerializedObjectPose) => void = () => {};

    /**
     * @param canvas 描画対象の HTMLCanvasElement
     * @param purpose 画面への表示、または画像の生成
     */
    constructor(canvas: HTMLCanvasElement, private readonly purpose: 'preview' | 'capture' = 'preview') {
        this.renderer = new THREE.WebGLRenderer({
            canvas,
            antialias: true,
            preserveDrawingBuffer: false,
            powerPreference: 'high-performance',
        });
        // 高 DPI での過剰なピクセル数を抑えて滑らかな操作感を保つ
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.autoUpdate = false;
        this.renderer.shadowMap.needsUpdate = true;
        this.renderer.shadowMap.type = THREE.PCFShadowMap;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;

        this.scene = new THREE.Scene();
        this.scene.background = new THREE.Color('#211d1b');

        this.ambientLight = new THREE.AmbientLight('#ffffff', 0.65);
        this.scene.add(this.ambientLight);

        this.fillLight = new THREE.HemisphereLight('#f5ece7', '#59504c', 0.45);
        this.scene.add(this.fillLight);

        this.sunLight = new THREE.DirectionalLight('#fff8ed', 1.15);
        this.sunLight.position.set(8, 14, 6);
        this.sunLight.castShadow = true;
        this.sunLight.shadow.mapSize.set(1024, 1024);
        this.sunLight.shadow.camera.near = 0.5;
        this.sunLight.shadow.camera.far = 60;
        const d = 14;
        this.sunLight.shadow.camera.left = -d;
        this.sunLight.shadow.camera.right = d;
        this.sunLight.shadow.camera.top = d;
        this.sunLight.shadow.camera.bottom = -d;
        this.scene.add(this.sunLight);

        // 基準グリッドと薄い床面 (アイレベル測定と影の受け皿)
        this.gridHelper = new THREE.GridHelper(30, 30, '#625650', '#3d3531');
        this.gridHelper.position.y = 0.001;
        this.scene.add(this.gridHelper);

        this.floorMesh = new THREE.Mesh(
            new THREE.PlaneGeometry(80, 80),
            new THREE.MeshStandardMaterial({ color: '#433a36', roughness: 0.95, metalness: 0 }),
        );
        this.floorMesh.rotation.x = -Math.PI / 2;
        this.floorMesh.receiveShadow = true;
        this.floorMesh.userData = { isFloor: true };
        this.scene.add(this.floorMesh);

        this.scene.add(this.worldRoot);

        const hdrOptions: THREE.RenderTargetOptions = {
            type: THREE.HalfFloatType,
            colorSpace: THREE.LinearSRGBColorSpace,
        };
        this.sceneTarget = new THREE.WebGLRenderTarget(2, 2, {
            ...hdrOptions,
            samples: 2,
            depthTexture: new THREE.DepthTexture(2, 2, THREE.FloatType),
        });
        this.dofTarget = new THREE.WebGLRenderTarget(2, 2, hdrOptions);
        this.finalMaterial = new THREE.ShaderMaterial({
            vertexShader: FINAL_VERTEX,
            fragmentShader: FINAL_FRAGMENT,
            uniforms: {
                tColor: { value: null },
                uExposure: { value: 0 },
            },
            depthTest: false,
            depthWrite: false,
        });

        this.rig = new CameraRig(canvas, () => [this.worldRoot, this.floorMesh], purpose === 'preview');
        this.rig.isEnabled = false;

        this.transformControls = new TransformControls(this.rig.camera, canvas);
        this.transformControls.setSize(0.85);
        this.transformControls.getHelper().visible = false;
        this.transformControls.enabled = false;
        this.scene.add(this.transformControls.getHelper());

        this.transformControls.addEventListener('dragging-changed', (event) => {
            const isDragging = Boolean((event as unknown as { value: boolean }).value);
            this.rig.isEnabled = this.isEditMode && !isDragging;
            this.requestRender();
        });
        this.transformControls.addEventListener('objectChange', () => {
            if (this.selectedObjectId === null) return;
            const target = this.objectMap.get(this.selectedObjectId);
            if (!target) return;
            this.markShadowDirty();
            this.requestRender();
            this.onObjectTransform(this.selectedObjectId, this.extractObjectPose(target));
        });

        // ギズモを掴んだ瞬間は CameraRig のドラッグを止める
        this.rig.interceptPointer = () => {
            if (this.isEditMode === false) return true;
            return this.transformControls.dragging || this.transformControls.axis !== null;
        };

        this.rig.onClick = (ndc) => {
            if (this.isEditMode === false) return;
            // 編集モードでのクリック: オブジェクトがあれば選択し、AF 有効なら被写界深度と同じカメラ前方深度へ合焦する
            const hit = this.rig.pick(ndc, [this.worldRoot]);
            if (hit !== null) {
                if (this.isFocusAuto === true) {
                    const depth = this.computeCameraForwardDepth(hit.point);
                    this.rig.state.focusDistance = Math.max(depth, 0.2);
                    this.rig.apply();
                }
                if (this.isObjectSelectable === false) return;
                const pickedId = this.findPrevisObjectId(hit.object);
                this.selectObject(pickedId);
                return;
            }
            this.selectObject(null);
        };

        this.rig.onChange = () => {
            this.requestRender();
            this.notifyCameraChange();
        };

        this.startLoop();
    }

    /**
     * 次のアニメーションフレームで1回だけ再描画するよう要求する (静止時の GPU 負荷を 0 に抑える)
     */
    requestRender(): void {
        this.needsRender = true;
        this.scheduleFrame();
    }

    /**
     * 次のアニメーションフレームを予約する (予約済みなら何もしない)
     */
    private scheduleFrame(): void {
        // 画像は呼び出し元がレンダーターゲットへ直接描画する
        if (this.purpose === 'capture' || this.isDisposed === true || this.rafId !== 0) return;
        this.rafId = requestAnimationFrame(this.step);
    }

    /**
     * ワールドやオブジェクト配置が変わったときだけシャドウマップを再計算するようマークする
     */
    private markShadowDirty(): void {
        this.renderer.shadowMap.needsUpdate = true;
    }

    /**
     * 編集モード (カメラ操作・オブジェクトギズモ有効) を切り替える
     *
     * @param isEditing 編集モードなら true
     */
    setEditMode(isEditing: boolean): void {
        this.isEditMode = isEditing;
        this.rig.isEnabled = isEditing;
        this.gridHelper.visible = true;
        if (isEditing === false) {
            this.selectObject(null);
        }
        this.requestRender();
    }

    /**
     * ギズモの操作モード (移動または回転) を設定する
     *
     * @param mode 'translate' | 'rotate'
     */
    setTransformMode(mode: 'translate' | 'rotate'): void {
        this.transformControls.setMode(mode);
        this.requestRender();
    }

    /**
     * AF 設定と顔優先 AF 設定を更新する
     *
     * @param isAuto AF 有効か
     * @param isFace 顔優先 AF 有効か
     */
    setFocusOptions(isAuto: boolean, isFace: boolean): void {
        this.isFocusAuto = isAuto;
        this.isFaceFocus = isFace;
        if (isAuto === true && isFace === true) {
            this.updateFaceAutoFocus();
        }
        this.requestRender();
    }

    /**
     * キャンバスと撮影枠のサイズを更新する
     *
     * @param width キャンバス幅 (CSS px)
     * @param height キャンバス高さ (CSS px)
     * @param frame 撮影枠矩形 (CSS px)
     */
    resize(width: number, height: number, frame: FinderFrameRect): void {
        const prevWidth = this.width;
        const prevHeight = this.height;
        this.width = Math.max(Math.round(width), 2);
        this.height = Math.max(Math.round(height), 2);
        const pixelRatio = this.renderer.getPixelRatio();
        const renderW = Math.max(Math.round(this.width * pixelRatio), 2);
        const renderH = Math.max(Math.round(this.height * pixelRatio), 2);
        // Three.js の setSize は同じ寸法でもキャンバスの描画バッファーを初期化する
        if (this.width !== prevWidth || this.height !== prevHeight
            || this.sceneTarget.width !== renderW || this.sceneTarget.height !== renderH) {
            this.renderer.setSize(this.width, this.height, false);
            this.sceneTarget.setSize(renderW, renderH);
            this.dofTarget.setSize(renderW, renderH);
            this.dof.setSize(renderW, renderH);
        }
        this.rig.setView(this.width, this.height, frame);
        this.requestRender();
    }

    /**
     * キャラクター定義一覧をエンジンへ登録する
     *
     * @param characters 解決済みキャラクター設定配列
     */
    setCharacters(characters: ResolvedCharacterConfig[]): void {
        this.characterSpecs.clear();
        for (const character of characters) {
            this.characterSpecs.set(character.name, character);
        }
    }

    private loadToken = 0;

    /**
     * 非同期ワールド読み込みが破棄または別ロードにより中断されたかを判定する
     *
     * @param token 開始時のロードトークン
     * @returns 中断されていれば true
     */
    private isLoadAborted(token: number): boolean {
        return this.isDisposed === true || token !== this.loadToken;
    }

    /**
     * ワールド定義を読み込み、3D シーンへ構築する
     *
     * @param world ワールド定義 (null なら空の標準空間)
     * @param assetBaseUrl ワールドの Assets フォルダ配信 URL 接頭辞 (例: `/api/files/<projectId>/03_Previs/Worlds/<name>/`)
     * @param options isAssetStrict が true なら、.glb を読めなかったときに箱で代用せず、欠けたアセット名を添えて失敗する
     */
    async loadWorld(world: PrevisWorldData | null, assetBaseUrl: string, options: { isAssetStrict?: boolean } = {}): Promise<void> {
        const isAssetStrict = options.isAssetStrict === true;
        const token = ++this.loadToken;
        this.activeWorld = world;
        this.assetBaseUrl = assetBaseUrl;
        this.selectObject(null);
        this.clearWorldObjects();

        if (world === null) {
            // ワールド未設定時も空間感覚を掴めるよう既定の棒人間を1体置く
            const placeholder = buildMannequinGroup({
                id: 'char_default',
                name: 'Character A',
                heightCm: 160,
                headRatio: 6.5,
                color: '#e2b857',
                pose: 'stand',
                headYaw: 0,
                headPitch: 0,
            });
            this.worldRoot.add(placeholder);
            this.objectMap.set('char_default', placeholder);
            this.markShadowDirty();
            this.requestRender();
            return;
        }

        this.ambientLight.color.set(world.ambientLight.color || '#ffffff');
        this.ambientLight.intensity = world.ambientLight.intensity ?? 0.65;
        this.sunLight.position.set(
            world.sunDirection[0] * 14,
            Math.max(world.sunDirection[1] * 14, 3),
            world.sunDirection[2] * 14,
        );

        const defaultColor = world.defaultOverrideColor || '#cfd4dc';

        // 複数 GLB を最大 8 並列でプリフェッチし、ワールド初回ロードの待ち時間を大幅に短縮する
        const uniqueGlbUrls = [
            ...new Set(
                world.objects
                    .filter((obj) => obj.kind === 'glb' && obj.assetPath)
                    .map((obj) => `${this.assetBaseUrl}${encodeURI(obj.assetPath!.replace(/^\/+/, ''))}`)
                    .filter((url) => this.glbCache.has(url) === false),
            ),
        ];
        const failedAssets: string[] = [];
        if (uniqueGlbUrls.length > 0) {
            let cursor = 0;
            const concurrency = Math.min(8, uniqueGlbUrls.length);
            await Promise.all(Array.from({ length: concurrency }, async () => {
                while (cursor < uniqueGlbUrls.length) {
                    if (this.isLoadAborted(token) === true) return;
                    const url = uniqueGlbUrls[cursor++];
                    try {
                        const gltf = await this.gltfLoader.loadAsync(url);
                        if (this.isLoadAborted(token) === true) {
                            disposeObjectTree(gltf.scene, true);
                            return;
                        }
                        this.glbCache.set(url, gltf.scene);
                    } catch (error) {
                        console.warn('Failed to prefetch glb asset', url, error);
                        failedAssets.push(decodeURI(url.slice(this.assetBaseUrl.length)));
                    }
                }
            }));
        }
        if (this.isLoadAborted(token) === true) return;
        // 撮影では代わりの箱で描いた画像を成功として残さないよう、欠けたアセットをまとめて知らせる
        if (isAssetStrict === true && failedAssets.length > 0) {
            throw new Error(`3D アセットを読み込めませんでした (${failedAssets.join('、')})。ワールドのフォルダに .glb があるか確認してください。`);
        }

        // プリミティブと .glb アセットを配置する (キャッシュ済みのため同期的に高速構築できる)
        for (const obj of world.objects) {
            const node = await this.createWorldObjectNode(obj, defaultColor, world.useFlatPrevisShading, isAssetStrict);
            if (this.isLoadAborted(token) === true) {
                disposeObjectTree(node, false);
                return;
            }
            node.position.set(...obj.position);
            node.rotation.set(
                obj.rotation[0] * THREE.MathUtils.DEG2RAD,
                obj.rotation[1] * THREE.MathUtils.DEG2RAD,
                obj.rotation[2] * THREE.MathUtils.DEG2RAD,
            );
            node.scale.set(...obj.scale);
            node.userData = { ...node.userData, previsObjectId: obj.id, previsKind: obj.kind, isFloor: obj.isFloor === true };
            this.worldRoot.add(node);
            this.objectMap.set(obj.id, node);
        }

        if (this.isLoadAborted(token) === true) return;

        // キャラクターの積み木棒人間を配置する
        for (const ch of world.characters) {
            const spec = this.characterSpecs.get(ch.characterName);
            const mannequin = buildMannequinGroup({
                id: ch.id,
                name: ch.characterName,
                heightCm: spec?.heightCm ?? 160,
                headRatio: spec?.headRatio ?? 6.5,
                color: spec?.color ?? '#e2b857',
                pose: ch.pose,
                headYaw: ch.headYaw,
                headPitch: ch.headPitch,
            });
            mannequin.position.set(...ch.position);
            mannequin.rotation.y = ch.rotationY * THREE.MathUtils.DEG2RAD;
            this.worldRoot.add(mannequin);
            this.objectMap.set(ch.id, mannequin);
        }

        if (this.isEditMode === true && this.isFocusAuto === true && this.isFaceFocus === true) {
            this.updateFaceAutoFocus();
        }
        this.markShadowDirty();
        this.requestRender();
    }

    /**
     * 評価済みのカメラとオブジェクト姿勢をシーンへ即座に適用する
     *
     * @param cameraState カメラ状態
     * @param objectPoses オブジェクト ID ごとの姿勢辞書
     */
    applyFrameState(cameraState: PrevisCameraState, objectPoses: Record<string, SerializedObjectPose>): void {
        this.rig.state = { ...cameraState, position: [...cameraState.position] };
        this.rig.apply();

        // 影は光源と物の配置だけで決まるため、カメラだけが動いたフレームではシャドウマップを描き直さない
        let hasObjectChanged = false;
        for (const [id, pose] of Object.entries(objectPoses)) {
            const node = this.objectMap.get(id);
            if (!node) continue;
            this.previousPosition.copy(node.position);
            this.previousRotation.copy(node.rotation);
            this.previousScale.copy(node.scale);
            node.position.set(...pose.position);
            node.rotation.set(
                pose.rotation[0] * THREE.MathUtils.DEG2RAD,
                pose.rotation[1] * THREE.MathUtils.DEG2RAD,
                pose.rotation[2] * THREE.MathUtils.DEG2RAD,
            );
            if (pose.scale) {
                node.scale.set(...pose.scale);
            }
            if (!node.position.equals(this.previousPosition) || !node.rotation.equals(this.previousRotation) || !node.scale.equals(this.previousScale)) {
                hasObjectChanged = true;
            }
            // キャラクターの姿勢が変わったときだけ棒人間を再構築し、頭の向きだけの変化は頭のピボットを回して済ませる
            // (スクラブ中は頭の向きが毎フレーム補間されるため、そのたびにジオメトリを作り直すと引っかかる)
            if (node.userData.previsKind === 'character' && this.activeWorld !== null) {
                const worldChar = this.activeWorld.characters.find((c) => c.id === id);
                if (worldChar && (pose.pose !== undefined || pose.headYaw !== undefined || pose.headPitch !== undefined)) {
                    const nextPose = pose.pose ?? worldChar.pose;
                    const nextHeadYaw = pose.headYaw ?? worldChar.headYaw;
                    const nextHeadPitch = pose.headPitch ?? worldChar.headPitch;
                    const headPivot = node.getObjectByName(MANNEQUIN_HEAD_PIVOT_NAME);
                    if (
                        node.userData.appliedPose === nextPose
                        && headPivot !== undefined
                        && (node.userData.appliedHeadYaw !== nextHeadYaw || node.userData.appliedHeadPitch !== nextHeadPitch)
                    ) {
                        headPivot.rotation.y = nextHeadYaw * THREE.MathUtils.DEG2RAD;
                        headPivot.rotation.x = nextHeadPitch * THREE.MathUtils.DEG2RAD;
                        node.userData.appliedHeadYaw = nextHeadYaw;
                        node.userData.appliedHeadPitch = nextHeadPitch;
                        hasObjectChanged = true;
                    } else if (
                        node.userData.appliedPose !== nextPose
                        || node.userData.appliedHeadYaw !== nextHeadYaw
                        || node.userData.appliedHeadPitch !== nextHeadPitch
                    ) {
                        hasObjectChanged = true;
                        const spec = this.characterSpecs.get(worldChar.characterName);
                        const rebuilt = buildMannequinGroup({
                            id,
                            name: worldChar.characterName,
                            heightCm: spec?.heightCm ?? 160,
                            headRatio: spec?.headRatio ?? 6.5,
                            color: spec?.color ?? '#e2b857',
                            pose: nextPose,
                            headYaw: nextHeadYaw,
                            headPitch: nextHeadPitch,
                        });
                        rebuilt.position.copy(node.position);
                        rebuilt.rotation.copy(node.rotation);
                        rebuilt.scale.copy(node.scale);
                        rebuilt.userData.appliedPose = nextPose;
                        rebuilt.userData.appliedHeadYaw = nextHeadYaw;
                        rebuilt.userData.appliedHeadPitch = nextHeadPitch;
                        this.worldRoot.remove(node);
                        disposeObjectTree(node);
                        this.worldRoot.add(rebuilt);
                        this.objectMap.set(id, rebuilt);
                        if (this.selectedObjectId === id) {
                            this.transformControls.attach(rebuilt);
                        }
                    }
                }
            }
        }
        if (hasObjectChanged === true) {
            this.markShadowDirty();
        }
        this.requestRender();
    }

    /**
     * 現在のシーン内の全オブジェクト・キャラの姿勢スナップショットを取得する
     *
     * @returns オブジェクト ID ごとの姿勢辞書
     */
    captureObjectPoses(): Record<string, SerializedObjectPose> {
        const result: Record<string, SerializedObjectPose> = {};
        for (const [id, node] of this.objectMap.entries()) {
            result[id] = this.extractObjectPose(node);
        }
        return result;
    }

    /**
     * 指定 ID のオブジェクトを選択し、編集モードならギズモを接続する
     *
     * @param objectId 選択するオブジェクト ID (null で選択解除)
     */
    selectObject(objectId: string | null): void {
        this.selectedObjectId = objectId;
        const helper = this.transformControls.getHelper();
        if (objectId === null || this.isEditMode === false) {
            // ドラッグ中に編集終了した場合も TransformControls の dragging 状態を確実に解除して次回のカメラ操作を塞がない
            if (this.transformControls.dragging === true) {
                this.transformControls.reset();
                (this.transformControls as unknown as { dragging: boolean }).dragging = false;
            }
            this.transformControls.detach();
            helper.visible = false;
            this.transformControls.enabled = false;
            this.onSelectObject(null);
            return;
        }
        const target = this.objectMap.get(objectId);
        if (!target) {
            this.transformControls.detach();
            helper.visible = false;
            this.transformControls.enabled = false;
            this.onSelectObject(null);
            return;
        }
        this.transformControls.attach(target);
        helper.visible = true;
        this.transformControls.enabled = true;
        this.onSelectObject(objectId);
        this.requestRender();
    }

    /**
     * 絵コンテ用の超軽量 JPEG サムネイルを生成する (使い回しの小 RenderTarget・MSAA 0・DoF 省略でメインスレッド停止を防ぐ)
     *
     * @param outWidth サムネイル幅 (px)
     * @param outHeight サムネイル高さ (px)
     * @returns JPEG 画像の Blob
     */
    async captureThumbnailBlob(outWidth = 320, outHeight = 180): Promise<Blob> {
        const shotCamera = this.rig.createShotCamera();
        const prevGrid = this.gridHelper.visible;
        const helper = this.transformControls.getHelper();
        const prevHelper = helper.visible;
        this.gridHelper.visible = false;
        helper.visible = false;

        if (this.thumbTarget === null || this.thumbTarget.width !== outWidth || this.thumbTarget.height !== outHeight) {
            this.thumbTarget?.dispose();
            this.thumbOutputTarget?.dispose();
            this.thumbTarget = new THREE.WebGLRenderTarget(outWidth, outHeight, {
                type: THREE.HalfFloatType,
                colorSpace: THREE.LinearSRGBColorSpace,
            });
            this.thumbOutputTarget = new THREE.WebGLRenderTarget(outWidth, outHeight, {
                type: THREE.UnsignedByteType,
                colorSpace: THREE.SRGBColorSpace,
            });
            this.thumbPixels = new Uint8Array(outWidth * outHeight * 4);
            this.thumbCanvas = document.createElement('canvas');
            this.thumbCanvas.width = outWidth;
            this.thumbCanvas.height = outHeight;
        }

        try {
            this.renderer.setRenderTarget(this.thumbTarget);
            this.renderer.clear();
            this.renderer.render(this.scene, shotCamera);

            this.finalMaterial.uniforms.tColor.value = this.thumbTarget.texture;
            this.finalMaterial.uniforms.uExposure.value = this.rig.state.exposureEv;
            this.finalQuad.material = this.finalMaterial;
            this.renderer.setRenderTarget(this.thumbOutputTarget);
            this.finalQuad.render(this.renderer);

            const pixels = this.thumbPixels!;
            this.renderer.readRenderTargetPixels(this.thumbOutputTarget!, 0, 0, outWidth, outHeight, pixels);

            const ctx = this.thumbCanvas!.getContext('2d');
            if (!ctx) throw new Error('2D キャンバスの取得に失敗しました。');
            const imageData = ctx.createImageData(outWidth, outHeight);
            for (let y = 0; y < outHeight; y++) {
                const srcRow = (outHeight - 1 - y) * outWidth * 4;
                const dstRow = y * outWidth * 4;
                imageData.data.set(pixels.subarray(srcRow, srcRow + outWidth * 4), dstRow);
            }
            ctx.putImageData(imageData, 0, 0);

            // JPEG のエンコードを待つ前に描画状態を復元する
            return new Promise<Blob>((resolve, reject) => {
                this.thumbCanvas!.toBlob((result) => {
                    if (result) resolve(result);
                    else reject(new Error('サムネイルのエンコードに失敗しました。'));
                }, 'image/jpeg', 0.82);
            });
        } finally {
            this.renderer.setRenderTarget(null);
            this.gridHelper.visible = prevGrid;
            helper.visible = prevHelper;
        }
    }

    /**
     * 撮影枠の中身だけを指定解像度でレンダリングし、PNG の Blob を返す
     *
     * @param outWidth 書き出し幅 (px)
     * @param outHeight 書き出し高さ (px)
     * @returns PNG 画像の Blob
     */
    async captureShotBlob(outWidth: number, outHeight: number): Promise<Blob> {
        return this.captureShot(outWidth, outHeight, null).color;
    }

    /**
     * 撮影枠の中身をカラー画像と、同じ描画パスの深度バッファーから作る線形の深度画像として撮影する
     *
     * 深度はカメラ前方距離を [nearMeters, farMeters] で手前白・奥黒へ線形に割り当て、被写界深度・露出・ガンマを通さない。
     *
     * @param options 解像度・深度の範囲・床を除くか
     * @returns カラーの PNG と 8bit グレースケールの深度
     */
    async captureShotWithDepth(options: ShotDepthCaptureOptions): Promise<ShotDepthCapture> {
        if (!(options.nearMeters >= 0 && options.nearMeters < options.farMeters)) {
            throw new Error('深度の手前の距離は奥の距離より小さくしてください。');
        }
        // WebGL のコンテキストを失った状態では真っ黒な画像になるため、書き出す前に失敗させる
        if (this.renderer.getContext().isContextLost() === true) {
            throw new Error('3D の描画を初期化できませんでした (WebGL のコンテキストが失われています)。');
        }
        const { color, depth } = this.captureShot(options.width, options.height, options);
        return { color: await color, depth: depth! };
    }

    /**
     * 撮影枠の中身を描画し、PNG のエンコードを始める。深度の指定があれば同じ描画の深度バッファーから深度画像も読む
     *
     * PNG のエンコードを待つ前に描画状態を戻すため、この関数は await を挟まずに描画と読み出しを終える。
     *
     * @param outWidth 書き出し幅 (px)
     * @param outHeight 書き出し高さ (px)
     * @param depthOptions 深度画像の指定 (null なら深度を読まない)
     * @returns エンコード中の PNG と、深度画像 (指定がなければ null)
     */
    private captureShot(outWidth: number, outHeight: number, depthOptions: ShotDepthCaptureOptions | null): { color: Promise<Blob>; depth: Uint8Array | null } {
        const shotCamera = this.rig.createShotCamera();
        const prevGrid = this.gridHelper.visible;
        const helper = this.transformControls.getHelper();
        const prevHelper = helper.visible;
        this.gridHelper.visible = false;
        helper.visible = false;

        const shotTarget = new THREE.WebGLRenderTarget(outWidth, outHeight, {
            type: THREE.HalfFloatType,
            colorSpace: THREE.LinearSRGBColorSpace,
            samples: 4,
            depthTexture: new THREE.DepthTexture(outWidth, outHeight, THREE.FloatType),
        });
        const shotDofTarget = new THREE.WebGLRenderTarget(outWidth, outHeight, {
            type: THREE.HalfFloatType,
            colorSpace: THREE.LinearSRGBColorSpace,
        });
        const outputTarget = new THREE.WebGLRenderTarget(outWidth, outHeight, {
            type: THREE.UnsignedByteType,
            colorSpace: THREE.SRGBColorSpace,
        });

        try {
            this.renderer.setRenderTarget(shotTarget);
            this.renderer.clear();
            this.renderer.render(this.scene, shotCamera);

            let colorTex = shotTarget.texture;
            if (this.rig.state.depthOfField === true && shotTarget.depthTexture !== null) {
                this.dof.setSize(outWidth, outHeight);
                this.dof.render(
                    this.renderer,
                    shotCamera,
                    shotTarget.texture,
                    shotTarget.depthTexture,
                    {
                        isEnabled: true,
                        focalLength: this.rig.state.focalLength,
                        fStop: this.rig.state.fStop,
                        focusDistance: this.rig.state.focusDistance,
                        filmHeight: this.rig.shotFilmHeight,
                        nearBoost: this.rig.state.nearBlur,
                    },
                    shotDofTarget,
                );
                colorTex = shotDofTarget.texture;
            }

            this.finalMaterial.uniforms.tColor.value = colorTex;
            this.finalMaterial.uniforms.uExposure.value = this.rig.state.exposureEv;
            this.finalQuad.material = this.finalMaterial;
            this.renderer.setRenderTarget(outputTarget);
            this.finalQuad.render(this.renderer);

            const pixels = new Uint8Array(outWidth * outHeight * 4);
            this.renderer.readRenderTargetPixels(outputTarget, 0, 0, outWidth, outHeight, pixels);

            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = outWidth;
            tempCanvas.height = outHeight;
            const ctx = tempCanvas.getContext('2d');
            if (!ctx) {
                throw new Error('2D キャンバスの取得に失敗しました。');
            }
            const imageData = ctx.createImageData(outWidth, outHeight);
            // WebGL のピクセル配列は上下反転しているため行を入れ替えてコピーする
            for (let y = 0; y < outHeight; y++) {
                const srcRow = (outHeight - 1 - y) * outWidth * 4;
                const dstRow = y * outWidth * 4;
                imageData.data.set(pixels.subarray(srcRow, srcRow + outWidth * 4), dstRow);
            }
            ctx.putImageData(imageData, 0, 0);

            // 深度は被写界深度で読み替える前の、カラーと同じ描画の深度バッファーから読む
            const depth = depthOptions !== null ? this.readLinearDepth(shotCamera, shotTarget, depthOptions) : null;

            // PNG のエンコード中にもプレビューの DoF と編集補助を使えるようにする
            const color = new Promise<Blob>((resolve, reject) => {
                tempCanvas.toBlob((result) => {
                    if (result) resolve(result);
                    else reject(new Error('PNG のエンコードに失敗しました。'));
                }, 'image/png');
            });
            return { color, depth };
        } finally {
            this.renderer.setRenderTarget(null);
            shotTarget.depthTexture?.dispose();
            shotTarget.dispose();
            shotDofTarget.dispose();
            outputTarget.dispose();
            const pixelRatio = this.renderer.getPixelRatio();
            this.dof.setSize(Math.max(Math.round(this.width * pixelRatio), 2), Math.max(Math.round(this.height * pixelRatio), 2));
            this.gridHelper.visible = prevGrid;
            helper.visible = prevHelper;
        }
    }

    /**
     * 撮影の深度バッファーからカメラ前方距離を復元し、手前白・奥黒の 8bit グレースケールにする
     *
     * 床を除く指定のときは、組み込みの床と isFloor のオブジェクトを隠して深度だけを描き直し、直後に表示を戻す。
     *
     * @param shotCamera 撮影用カメラ
     * @param shotTarget カラーを描いたレンダーターゲット (深度テクスチャ付き)
     * @param options 深度の範囲と床を除くか
     * @returns 上の行から並べた width × height 画素のグレースケール
     */
    private readLinearDepth(shotCamera: THREE.PerspectiveCamera, shotTarget: THREE.WebGLRenderTarget, options: ShotDepthCaptureOptions): Uint8Array {
        const { width, height } = options;
        const hiddenNodes: THREE.Object3D[] = [];
        let floorlessTarget: THREE.WebGLRenderTarget | null = null;
        const depthTarget = new THREE.WebGLRenderTarget(width, height, { type: THREE.UnsignedByteType, colorSpace: THREE.NoColorSpace });
        const depthMaterial = new THREE.ShaderMaterial({
            vertexShader: FINAL_VERTEX,
            fragmentShader: DEPTH_FRAGMENT,
            uniforms: {
                tDepth: { value: shotTarget.depthTexture },
                uProjInv: { value: shotCamera.projectionMatrixInverse.clone() },
                uNear: { value: options.nearMeters },
                uFar: { value: options.farMeters },
            },
            depthTest: false,
            depthWrite: false,
        });
        try {
            if (options.excludeFloor === true) {
                const floors: THREE.Object3D[] = [this.floorMesh];
                this.worldRoot.traverse((node) => {
                    if (node.userData?.isFloor === true) floors.push(node);
                });
                for (const node of floors) {
                    if (node.visible === false) continue;
                    node.visible = false;
                    hiddenNodes.push(node);
                }
                floorlessTarget = new THREE.WebGLRenderTarget(width, height, {
                    type: THREE.HalfFloatType,
                    colorSpace: THREE.LinearSRGBColorSpace,
                    samples: 4,
                    depthTexture: new THREE.DepthTexture(width, height, THREE.FloatType),
                });
                this.renderer.setRenderTarget(floorlessTarget);
                this.renderer.clear();
                this.renderer.render(this.scene, shotCamera);
                depthMaterial.uniforms.tDepth.value = floorlessTarget.depthTexture;
            }
            this.finalQuad.material = depthMaterial;
            this.renderer.setRenderTarget(depthTarget);
            this.finalQuad.render(this.renderer);
            const pixels = new Uint8Array(width * height * 4);
            this.renderer.readRenderTargetPixels(depthTarget, 0, 0, width, height, pixels);
            const gray = new Uint8Array(width * height);
            // WebGL のピクセル配列は下の行から並ぶため、上の行から並べ直して R だけを取り出す
            for (let y = 0; y < height; y++) {
                const sourceRow = (height - 1 - y) * width * 4;
                const destinationRow = y * width;
                for (let x = 0; x < width; x++) gray[destinationRow + x] = pixels[sourceRow + x * 4];
            }
            return gray;
        } finally {
            for (const node of hiddenNodes) node.visible = true;
            this.finalQuad.material = this.finalMaterial;
            floorlessTarget?.depthTexture?.dispose();
            floorlessTarget?.dispose();
            depthTarget.dispose();
            depthMaterial.dispose();
        }
    }

    /**
     * レンダリングループとすべての GPU・DOM リソースを解放する
     */
    dispose(): void {
        this.isDisposed = true;
        this.loadToken += 1;
        cancelAnimationFrame(this.rafId);
        this.rig.dispose();
        this.transformControls.dispose();
        this.clearWorldObjects();
        for (const cached of this.glbCache.values()) {
            disposeObjectTree(cached, true);
        }
        this.glbCache.clear();
        this.gridHelper.dispose();
        this.sunLight.shadow.map?.dispose();
        this.dof.dispose();
        this.sceneTarget.depthTexture?.dispose();
        this.sceneTarget.dispose();
        this.dofTarget.dispose();
        this.thumbTarget?.dispose();
        this.thumbOutputTarget?.dispose();
        this.thumbTarget = null;
        this.thumbOutputTarget = null;
        this.finalMaterial.dispose();
        this.finalQuad.dispose();
        this.floorMesh.geometry.dispose();
        (this.floorMesh.material as THREE.Material).dispose();
        this.renderer.dispose();
        // 一時キャンバスの WebGL コンテキストをバッチの終了時に解放する
        if (this.purpose === 'capture') this.renderer.forceContextLoss();
    }

    private startLoop(): void {
        this.lastTime = performance.now();
        this.scheduleFrame();
    }

    /**
     * 1フレーム分の更新と描画を行う。
     * 編集モードの間はキー移動を拾うため毎フレーム回し、それ以外は requestRender が次のフレームを予約する
     * (表示しているだけの静止中にメインスレッドを毎フレーム起こさない)。
     *
     * @param now requestAnimationFrame が渡す現在時刻 (ms)
     */
    private readonly step = (now: number): void => {
        this.rafId = 0;
        if (this.isDisposed === true) return;
        const dt = Math.min((now - this.lastTime) / 1000, 0.05);
        this.lastTime = now;
        // キー移動などがあるときだけカメラを進める (静止中は rig.onChange が発火せず描画もスキップする)
        if (this.isEditMode === true) {
            this.rig.tick(dt);
        }
        if (this.needsRender === true) {
            this.needsRender = false;
            this.renderFrame();
        }
        if (this.isEditMode === true) {
            this.scheduleFrame();
        }
    };

    private renderFrame(): void {
        this.renderer.setRenderTarget(this.sceneTarget);
        this.renderer.clear();
        this.renderer.render(this.scene, this.rig.camera);

        let colorTex = this.sceneTarget.texture;
        if (this.rig.state.depthOfField === true && this.sceneTarget.depthTexture !== null) {
            this.dof.render(
                this.renderer,
                this.rig.camera,
                this.sceneTarget.texture,
                this.sceneTarget.depthTexture,
                {
                    isEnabled: true,
                    focalLength: this.rig.state.focalLength,
                    fStop: this.rig.state.fStop,
                    focusDistance: this.rig.state.focusDistance,
                    filmHeight: this.rig.previewFilmHeight,
                    nearBoost: this.rig.state.nearBlur,
                },
                this.dofTarget,
            );
            colorTex = this.dofTarget.texture;
        }

        this.finalMaterial.uniforms.tColor.value = colorTex;
        this.finalMaterial.uniforms.uExposure.value = this.rig.state.exposureEv;
        this.finalQuad.material = this.finalMaterial;
        this.renderer.setRenderTarget(null);
        this.finalQuad.render(this.renderer);
    }

    /**
     * ワールド座標のカメラ前方軸における深度 (-local.z) を算出する
     *
     * 被写界深度シェーダーの視点空間深度と一致させ、画面端の対象でも AF がずれないようにする。
     *
     * @param worldPoint 対象点のワールド座標
     * @returns カメラ前方方向の深度 (m)
     */
    private computeCameraForwardDepth(worldPoint: THREE.Vector3): number {
        this.rig.camera.updateMatrixWorld();
        const localPoint = worldPoint.clone().applyMatrix4(this.rig.camera.matrixWorldInverse);
        return Math.max(-localPoint.z, 0.2);
    }

    private updateFaceAutoFocus(): void {
        this.rig.camera.updateMatrixWorld();
        let bestDepth: number | null = null;
        this.worldRoot.traverse((node) => {
            if (node.userData?.isFace !== true) return;
            const worldPos = new THREE.Vector3();
            node.getWorldPosition(worldPos);
            const localPoint = worldPos.clone().applyMatrix4(this.rig.camera.matrixWorldInverse);
            // カメラの後ろにある顔は対象外にする
            if (localPoint.z >= -0.05) return;
            const depth = -localPoint.z;
            if (bestDepth === null || depth < bestDepth) {
                bestDepth = depth;
            }
        });
        if (bestDepth !== null) {
            this.rig.state.focusDistance = Math.max(bestDepth, 0.2);
            this.rig.apply();
        }
    }

    private notifyCameraChange(): void {
        const ndcY = this.rig.horizonNdcY();
        const horizonY = (1 - ndcY) * 0.5 * this.height;
        // 毎フレーム全 GLB ポリゴンへレイキャストすると操作が極端に重くなるため、基準床 y=0 からのカメラ高さを O(1) で返す
        const eyeHeight = Math.max(0, this.rig.state.position[1]);
        this.onCameraChange({ ...this.rig.state, position: [...this.rig.state.position] }, { horizonY, eyeHeight });
    }

    private clearWorldObjects(): void {
        for (const node of this.objectMap.values()) {
            this.worldRoot.remove(node);
            disposeObjectTree(node);
        }
        this.objectMap.clear();
    }

    private findPrevisObjectId(object: THREE.Object3D): string | null {
        let current: THREE.Object3D | null = object;
        while (current !== null) {
            if (typeof current.userData?.previsObjectId === 'string') {
                return current.userData.previsObjectId;
            }
            current = current.parent;
        }
        return null;
    }

    private extractObjectPose(node: THREE.Object3D): SerializedObjectPose {
        return {
            position: [
                Math.round(node.position.x * 1000) / 1000,
                Math.round(node.position.y * 1000) / 1000,
                Math.round(node.position.z * 1000) / 1000,
            ],
            rotation: [
                Math.round(node.rotation.x * THREE.MathUtils.RAD2DEG * 10) / 10,
                Math.round(node.rotation.y * THREE.MathUtils.RAD2DEG * 10) / 10,
                Math.round(node.rotation.z * THREE.MathUtils.RAD2DEG * 10) / 10,
            ],
            scale: [
                Math.round(node.scale.x * 1000) / 1000,
                Math.round(node.scale.y * 1000) / 1000,
                Math.round(node.scale.z * 1000) / 1000,
            ],
            pose: node.userData.appliedPose as MannequinPose | undefined,
            headYaw: node.userData.appliedHeadYaw as number | undefined,
            headPitch: node.userData.appliedHeadPitch as number | undefined,
        };
    }

    private async createWorldObjectNode(
        obj: PrevisWorldObject,
        defaultColor: string,
        useFlatPrevisShading: boolean,
        isAssetStrict: boolean,
    ): Promise<THREE.Object3D> {
        const tint = new THREE.Color(obj.color || defaultColor);
        const material = new THREE.MeshStandardMaterial({
            color: tint,
            roughness: 0.86,
            metalness: 0.02,
            flatShading: useFlatPrevisShading,
        });

        if (obj.kind === 'glb' && obj.assetPath) {
            try {
                const url = `${this.assetBaseUrl}${encodeURI(obj.assetPath.replace(/^\/+/, ''))}`;
                let base = this.glbCache.get(url);
                if (!base) {
                    const gltf = await this.gltfLoader.loadAsync(url);
                    base = gltf.scene;
                    this.glbCache.set(url, base);
                }
                const cloned = base.clone(true);
                cloned.traverse((child) => {
                    if (child instanceof THREE.Mesh) {
                        child.castShadow = true;
                        child.receiveShadow = true;
                        // キャッシュ元 GLB のジオメトリを共有するため、シーン破棄時に誤解放しないよう印を付ける
                        child.userData = {
                            ...child.userData,
                            isSharedGeometry: true,
                            isSharedMaterial: useFlatPrevisShading === false,
                        };
                        // 3D の仮質感が動画生成の最終ルックを引っ張らないよう、淡い単色プリビズマテリアルへ統一する
                        if (useFlatPrevisShading === true) {
                            child.material = material.clone();
                        }
                    }
                });
                material.dispose();
                return cloned;
            } catch (error) {
                // 撮影では箱で代用した画像を残さず、どのアセットが欠けたかを返す
                if (isAssetStrict === true) {
                    material.dispose();
                    throw new Error(`3D アセットを読み込めませんでした (${obj.assetPath})。ワールドのフォルダに .glb があるか確認してください。`, { cause: error });
                }
                console.warn('Failed to load glb asset, falling back to box', obj.assetPath, error);
            }
        }

        const [dx, dy, dz] = obj.dimensions ?? [1, 1, 1];
        let geometry: THREE.BufferGeometry;
        if (obj.kind === 'cylinder') {
            geometry = new THREE.CylinderGeometry(dx * 0.5, dx * 0.5, dy, 20);
        } else if (obj.kind === 'plane') {
            geometry = new THREE.PlaneGeometry(dx, dz);
            geometry.rotateX(-Math.PI / 2);
        } else if (obj.kind === 'sphere') {
            geometry = new THREE.SphereGeometry(dx * 0.5, 20, 16);
        } else {
            geometry = new THREE.BoxGeometry(dx, dy, dz);
        }
        const mesh = new THREE.Mesh(geometry, material);
        mesh.castShadow = obj.kind !== 'plane';
        mesh.receiveShadow = true;
        return mesh;
    }
}
