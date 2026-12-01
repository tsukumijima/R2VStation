import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultPrevisCameraState } from '~/previs/camera-rig';
import { PrevisEngine } from '~/previs/previs-engine';


// GPU 境界だけを置き換え、カメラ・シーン・描画予約は実装を通す
vi.mock('three', async (importOriginal) => {
    const three = await importOriginal<typeof import('three')>();
    return {
        ...three,
        WebGLRenderer: class {
            shadowMap = {};
            setPixelRatio = vi.fn();
            getPixelRatio = () => 1;
            setSize = vi.fn();
            setRenderTarget = vi.fn();
            clear = vi.fn();
            render = vi.fn();
            readRenderTargetPixels = vi.fn();
            dispose = vi.fn();
            forceContextLoss = vi.fn();
        },
    };
});

const requestFrame = vi.fn(() => 1);
const encode = vi.fn<(callback: BlobCallback) => void>();

describe('3D プリビズの描画と撮影', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('window', new EventTarget());
        vi.stubGlobal('requestAnimationFrame', requestFrame);
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        vi.stubGlobal('document', {
            createElement: () => ({
                getContext: () => ({
                    createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
                    putImageData: vi.fn(),
                }),
                toBlob: encode,
            }),
        });
    });

    afterEach(() => vi.unstubAllGlobals());

    it('別カットのサムネイルを描いても表示用のカメラや描画予約には影響しない', async () => {
        const previewCanvas = Object.assign(new EventTarget(), { style: {} }) as unknown as HTMLCanvasElement;
        const captureCanvas = Object.assign(new EventTarget(), { style: {} }) as unknown as HTMLCanvasElement;
        const preview = new PrevisEngine(previewCanvas);
        const capture = new PrevisEngine(captureCanvas, 'capture');
        try {
            const camera = defaultPrevisCameraState();
            preview.applyFrameState(camera, {});
            await capture.loadWorld(null, '');
            capture.applyFrameState({ ...camera, position: [20, 3, 1] }, {});
            const thumbnail = capture.captureThumbnailBlob(2, 2);

            expect(encode).toHaveBeenCalledOnce();
            expect(requestFrame).toHaveBeenCalledOnce();
            expect(preview.rig.state.position).toEqual(camera.position);
            expect(preview.renderer.render).not.toHaveBeenCalled();
            expect(capture.renderer.setRenderTarget).toHaveBeenLastCalledWith(null);

            encode.mock.calls[0][0](new Blob(['thumbnail']));
            await expect(thumbnail).resolves.toBeInstanceOf(Blob);
        } finally {
            capture.dispose();
            preview.dispose();
        }
    });

    it.each([true, false])('PNG のエンコード中にプレビューの描画状態を利用できる (DoF=%s)', async (isDoFEnabled) => {
        const canvas = Object.assign(new EventTarget(), { style: {} }) as unknown as HTMLCanvasElement;
        const engine = new PrevisEngine(canvas);
        try {
            engine.applyFrameState({ ...defaultPrevisCameraState(), depthOfField: isDoFEnabled }, {});
            const helper = engine.transformControls.getHelper();
            helper.visible = true;
            const shot = engine.captureShotBlob(2, 2);
            expect(helper.visible).toBe(true);
            expect(engine.renderer.setRenderTarget).toHaveBeenLastCalledWith(null);
            encode.mock.calls[0][0](new Blob(['shot']));
            await expect(shot).resolves.toBeInstanceOf(Blob);
        } finally {
            engine.dispose();
        }
    });

    it('描画サイズが同じならプレビューの描画バッファーを再初期化しない', () => {
        const canvas = Object.assign(new EventTarget(), { style: {} }) as unknown as HTMLCanvasElement;
        const engine = new PrevisEngine(canvas);
        try {
            const frame = { x: 0, y: 0, width: 640, height: 360 };
            engine.resize(640, 360, frame);
            engine.resize(640, 360, frame);
            expect(engine.renderer.setSize).toHaveBeenCalledExactlyOnceWith(640, 360, false);
        } finally {
            engine.dispose();
        }
    });
});
