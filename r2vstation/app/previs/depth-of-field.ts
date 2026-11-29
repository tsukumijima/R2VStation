import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

/** 被写界深度 (DoF) のパラメータ */
export interface DofParams {
    isEnabled: boolean;
    focalLength: number;
    fStop: number;
    focusDistance: number;
    /** 写る範囲の縦の長さ (mm、35mm 判横位置なら 24) */
    filmHeight: number;
    /** ピントより手前のボケ倍率 (1 で物理どおり) */
    nearBoost?: number;
}

const VERTEX = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const SAMPLES = 128;
const DISK = Array.from({ length: SAMPLES }, (_, i) => {
    const radius = Math.sqrt((i + 0.5) / SAMPLES);
    return new THREE.Vector2(Math.cos(i * 2.39996323), Math.sin(i * 2.39996323)).multiplyScalar(radius);
});

const COC = /* glsl */ `
uniform sampler2D tDepth;
uniform mat4 uProjInv;
uniform float uFocusDistance;
uniform float uCocScale;
uniform float uNearBoost;
uniform float uMaxRadius;
float coc(vec2 uv) {
    float z = texture2D(tDepth, uv).r;
    vec4 view = uProjInv * vec4(uv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0);
    float depth = max(-view.z / view.w, 0.01);
    float radius = uCocScale * (1.0 - uFocusDistance / depth);
    return clamp(radius * (radius < 0.0 ? uNearBoost : 1.0), -uMaxRadius, uMaxRadius);
}
`;

const PREFILTER = /* glsl */ `
${COC}
uniform sampler2D tColor;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
    vec3 colors[4];
    float radii[4];
    float nearest = uMaxRadius;
    float farthest = -uMaxRadius;
    for (int i = 0; i < 4; i++) {
        vec2 uv = vUv + (vec2(float(i % 2), float(i / 2)) - 0.5) * uTexel;
        colors[i] = texture2D(tColor, uv).rgb;
        radii[i] = coc(uv);
        nearest = min(nearest, radii[i]);
        farthest = max(farthest, radii[i]);
    }
    float radius = -nearest > farthest ? nearest : farthest;
    vec3 color = vec3(0.0);
    float weight = 0.0;
    for (int i = 0; i < 4; i++) {
        float w = max(0.0, 1.0 - abs(radii[i] - radius));
        color += colors[i] * w;
        weight += w;
    }
    gl_FragColor = vec4(color / max(weight, 0.0001), radius);
}
`;

const REDUCE = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uInputSize;
uniform bool uFirst;
void main() {
    vec2 start = floor(gl_FragCoord.xy) * 4.0;
    vec2 radius = vec2(0.0);
    for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
        vec2 uv = (min(start + vec2(float(x), float(y)), uInputSize - 1.0) + 0.5) / uInputSize;
        vec4 pixel = texture2D(tInput, uv);
        radius = max(radius, uFirst ? vec2(-pixel.a, pixel.a) : pixel.rg);
    }
    gl_FragColor = vec4(radius, 0.0, 1.0);
}
`;

const DILATE = /* glsl */ `
uniform sampler2D tInput;
uniform vec2 uInputSize;
uniform int uRange;
void main() {
    vec2 tile = floor(gl_FragCoord.xy);
    vec2 radius = vec2(0.0);
    for (int y = -uRange; y <= uRange; y++) for (int x = -uRange; x <= uRange; x++) {
        vec2 offset = vec2(float(x), float(y));
        vec2 at = tile + offset;
        if (any(lessThan(at, vec2(0.0))) || any(greaterThanEqual(at, uInputSize))) continue;
        vec2 sampleRadius = texture2D(tInput, (at + 0.5) / uInputSize).rg;
        float distance = length(max(abs(offset) - 1.0, 0.0)) * 16.0;
        radius = max(radius, sampleRadius * step(vec2(distance), sampleRadius));
    }
    gl_FragColor = vec4(radius, 0.0, 1.0);
}
`;

const GATHER = /* glsl */ `
uniform sampler2D tInput;
uniform sampler2D tRadius;
uniform vec2 uInputSize;
uniform vec2 uTileSize;
uniform vec2 uDisk[${SAMPLES}];
varying vec2 vUv;
layout(location = 0) out vec4 outFar;
layout(location = 1) out vec4 outNear;
void main() {
    vec4 center = texture2D(tInput, vUv);
    vec2 tile = floor(gl_FragCoord.xy / 16.0);
    vec2 radii = texture2D(tRadius, (tile + 0.5) / uTileSize).rg;
    float nearRadius = radii.x;
    float farRadius = radii.y;
    vec3 farColor = vec3(0.0);
    float farWeight = 0.0;
    vec3 nearColor = vec3(0.0);
    float nearWeight = 0.0;
    vec3 fillColor = vec3(0.0);
    float fillWeight = 0.0;
    for (int i = 0; i < ${SAMPLES}; i++) {
        if (center.a > 0.5) {
            vec2 offset = uDisk[i] * farRadius;
            vec4 pixel = texture2D(tInput, clamp(vUv + offset / uInputSize, 0.0, 1.0));
            float radius = max(0.0, min(center.a, pixel.a));
            float w = clamp(radius - length(offset) + 0.5, 0.0, 1.0) * smoothstep(0.5, 1.0, pixel.a)
                / max(radius * radius, 1.0);
            farColor += pixel.rgb * w;
            farWeight += w;
        }
        if (nearRadius > 0.5) {
            vec2 offset = uDisk[i] * nearRadius;
            vec4 pixel = texture2D(tInput, clamp(vUv + offset / uInputSize, 0.0, 1.0));
            float radius = max(-pixel.a, 0.0);
            float coverage = clamp(radius - length(offset) + 0.5, 0.0, 1.0) * smoothstep(0.5, 1.0, radius);
            float w = coverage / max(radius * radius, 1.0);
            nearColor += pixel.rgb * w;
            nearWeight += w;
            float fill = step(-0.5, pixel.a);
            fillColor += pixel.rgb * fill;
            fillWeight += fill;
        }
    }
    vec3 far = farWeight > 0.0 ? farColor / farWeight : center.rgb;
    if (center.a < -0.5 && fillWeight > 0.0) far = fillColor / fillWeight;
    float alpha = clamp(nearWeight * nearRadius * nearRadius / float(${SAMPLES}), 0.0, 1.0);
    vec3 near = nearWeight > 0.0 ? nearColor / nearWeight : vec3(0.0);
    outFar = vec4(far, 1.0);
    outNear = vec4(near * alpha, alpha);
}
`;

const COMPOSITE = /* glsl */ `
${COC}
uniform sampler2D tColor;
uniform sampler2D tFar;
uniform sampler2D tNear;
uniform vec2 uHalfTexel;
varying vec2 vUv;
void main() {
    vec3 original = texture2D(tColor, vUv).rgb;
    vec3 far = vec3(0.0);
    vec4 near = vec4(0.0);
    for (int i = 0; i < 4; i++) {
        vec2 uv = vUv + (vec2(float(i % 2), float(i / 2)) - 0.5) * uHalfTexel;
        far += texture2D(tFar, uv).rgb * 0.25;
        near += texture2D(tNear, uv) * 0.25;
    }
    float amount = smoothstep(0.5, 1.5, abs(coc(vUv)));
    vec3 base = mix(original, far, amount);
    gl_FragColor = vec4(base * (1.0 - near.a) + near.rgb, 1.0);
}
`;

/**
 * レンズの錯乱円に沿って前景と背景を別々に集める実時間被写界深度フィルタ
 */
export class DepthOfField {
    private readonly quad = new FullScreenQuad();
    private readonly prefiltered = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    private readonly reduced = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, format: THREE.RGFormat, depthBuffer: false });
    private readonly tiles = this.reduced.clone();
    private readonly dilated = this.reduced.clone();
    private readonly blurred = new THREE.WebGLRenderTarget(1, 1, { count: 2, type: THREE.HalfFloatType, depthBuffer: false });
    private readonly lens = {
        tDepth: { value: null as THREE.Texture | null },
        uProjInv: { value: new THREE.Matrix4() },
        uFocusDistance: { value: 3 },
        uCocScale: { value: 1 },
        uNearBoost: { value: 1 },
        uMaxRadius: { value: 32 },
    };
    private readonly prefilter = new THREE.ShaderMaterial({
        vertexShader: VERTEX,
        fragmentShader: PREFILTER,
        uniforms: { ...this.lens, tColor: { value: null }, uTexel: { value: new THREE.Vector2() } },
    });
    private readonly reduce = new THREE.ShaderMaterial({
        vertexShader: VERTEX,
        fragmentShader: REDUCE,
        uniforms: { tInput: { value: null }, uInputSize: { value: new THREE.Vector2() }, uFirst: { value: true } },
    });
    private readonly dilate = new THREE.ShaderMaterial({
        vertexShader: VERTEX,
        fragmentShader: DILATE,
        uniforms: { tInput: { value: this.tiles.texture }, uInputSize: { value: new THREE.Vector2() }, uRange: { value: 2 } },
    });
    private readonly gather = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VERTEX,
        fragmentShader: GATHER,
        uniforms: {
            tInput: { value: this.prefiltered.texture },
            tRadius: { value: this.dilated.texture },
            uInputSize: { value: new THREE.Vector2() },
            uTileSize: { value: new THREE.Vector2() },
            uDisk: { value: DISK },
        },
    });
    private readonly composite = new THREE.ShaderMaterial({
        vertexShader: VERTEX,
        fragmentShader: COMPOSITE,
        uniforms: {
            ...this.lens,
            tColor: { value: null },
            tFar: { value: this.blurred.textures[0] },
            tNear: { value: this.blurred.textures[1] },
            uHalfTexel: { value: new THREE.Vector2() },
        },
    });

    /**
     * レンダーターゲットの解像度を更新する
     *
     * @param width 描画幅 (px)
     * @param height 描画高さ (px)
     */
    setSize(width: number, height: number): void {
        const safeW = Math.max(Math.round(width), 2);
        const safeH = Math.max(Math.round(height), 2);
        const halfWidth = Math.ceil(safeW / 2);
        const halfHeight = Math.ceil(safeH / 2);
        this.prefiltered.setSize(halfWidth, halfHeight);
        this.blurred.setSize(halfWidth, halfHeight);
        this.reduced.setSize(Math.max(Math.ceil(halfWidth / 4), 1), Math.max(Math.ceil(halfHeight / 4), 1));
        this.tiles.setSize(Math.max(Math.ceil(this.reduced.width / 4), 1), Math.max(Math.ceil(this.reduced.height / 4), 1));
        this.dilated.setSize(this.tiles.width, this.tiles.height);
        this.prefilter.uniforms.uTexel.value.set(1 / safeW, 1 / safeH);
        this.gather.uniforms.uInputSize.value.set(halfWidth, halfHeight);
        this.gather.uniforms.uTileSize.value.set(this.tiles.width, this.tiles.height);
        this.dilate.uniforms.uInputSize.value.set(this.tiles.width, this.tiles.height);
        this.composite.uniforms.uHalfTexel.value.set(1 / halfWidth, 1 / halfHeight);
    }

    /**
     * 色テクスチャと深度テクスチャから被写界深度を適用し出力ターゲットへ描く
     *
     * @param renderer Three.js WebGLRenderer
     * @param camera 描画に使用したカメラ
     * @param color 入力カラーテクスチャ
     * @param depth 入力深度テクスチャ
     * @param params DoF パラメータ
     * @param output 出力レンダーターゲット
     */
    render(
        renderer: THREE.WebGLRenderer,
        camera: THREE.PerspectiveCamera,
        color: THREE.Texture,
        depth: THREE.Texture,
        params: DofParams,
        output: THREE.WebGLRenderTarget,
    ): void {
        const focusMM = params.focusDistance * 1000;
        this.lens.tDepth.value = depth;
        this.lens.uProjInv.value.copy(camera.projectionMatrixInverse);
        this.lens.uFocusDistance.value = params.focusDistance;
        this.lens.uCocScale.value = params.focalLength ** 2 / (2 * params.fStop * Math.max(focusMM - params.focalLength, 1))
            / params.filmHeight * this.prefiltered.height;
        this.lens.uNearBoost.value = params.nearBoost ?? 1;
        this.lens.uMaxRadius.value = this.prefiltered.height * 0.07;
        this.prefilter.uniforms.tColor.value = color;
        this.draw(renderer, this.prefilter, this.prefiltered);
        this.reduce.uniforms.tInput.value = this.prefiltered.texture;
        this.reduce.uniforms.uInputSize.value.set(this.prefiltered.width, this.prefiltered.height);
        this.reduce.uniforms.uFirst.value = true;
        this.draw(renderer, this.reduce, this.reduced);
        this.reduce.uniforms.tInput.value = this.reduced.texture;
        this.reduce.uniforms.uInputSize.value.set(this.reduced.width, this.reduced.height);
        this.reduce.uniforms.uFirst.value = false;
        this.draw(renderer, this.reduce, this.tiles);
        this.dilate.uniforms.uRange.value = Math.min(Math.ceil(this.lens.uMaxRadius.value / 16), 4);
        this.draw(renderer, this.dilate, this.dilated);
        this.draw(renderer, this.gather, this.blurred);
        this.composite.uniforms.tColor.value = color;
        this.draw(renderer, this.composite, output);
    }

    /**
     * 確保した GPU リソースをすべて解放する
     */
    dispose(): void {
        this.prefiltered.dispose();
        this.reduced.dispose();
        this.tiles.dispose();
        this.dilated.dispose();
        this.blurred.dispose();
        this.prefilter.dispose();
        this.reduce.dispose();
        this.dilate.dispose();
        this.gather.dispose();
        this.composite.dispose();
        this.quad.dispose();
    }

    private draw(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget): void {
        this.quad.material = material;
        renderer.setRenderTarget(target);
        this.quad.render(renderer);
    }
}
