import { useEffect } from 'react';

import { PrevisEngine } from '~/previs/previs-engine';
import { shotCameraToPrevisCamera } from '~/previs/previs-shot';

import type { PrevisCaptureResult, PrevisCaptureSpec } from '~/previs/previs-shot';

/**
 * バイト列を Base64 文字列へ変換する (大きな画像でも引数の上限を超えないよう区切って変換する)
 *
 * @param bytes 変換するバイト列
 * @returns Base64 文字列
 */
function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

/**
 * 1ショットを新しい描画エンジンで描き、カラーの PNG と深度のグレースケールを返す
 *
 * ジョブごとにエンジンを作って破棄し、前のショットの人物の移動やカメラの状態が次のショットへ残らないようにする。
 *
 * @param spec 描画するショット
 * @returns カラーの PNG と深度のグレースケール (Base64)
 */
async function capturePrevisShot(spec: PrevisCaptureSpec): Promise<PrevisCaptureResult> {
    const engine = new PrevisEngine(document.createElement('canvas'), 'capture');
    try {
        const { width, height } = spec.shot.output;
        engine.setCharacters(spec.characters);
        // 出力解像度で撮影枠を決めてからカメラを当て、CameraRig の画面比率を書き出しと揃える
        engine.rig.setView(width, height, { x: 0, y: 0, width, height });
        await engine.loadWorld(spec.world, spec.assetBaseUrl, { isAssetStrict: true });
        // ピントは保存したショットの距離を使い、顔への自動合焦で書き換えない
        engine.setFocusOptions(false, false);
        engine.applyFrameState(shotCameraToPrevisCamera(spec.shot.camera), spec.shot.objects);
        const result = await engine.captureShotWithDepth({ width, height, ...spec.shot.depth });
        return {
            colorPngBase64: bytesToBase64(new Uint8Array(await result.color.arrayBuffer())),
            depthGrayBase64: bytesToBase64(result.depth),
            width,
            height,
        };
    } finally {
        engine.dispose();
    }
}

/**
 * 3D プリビズのショットをヘッドレスの Chrome で描画するための画面
 *
 * リーダーのプロセスが previs 専用タブで開き、window.r2vPrevisCapture を呼んで描画する。人が操作する画面ではない。
 *
 * @returns 画面
 */
export default function PrevisCapturePage() {
    // 画面の部品はブラウザでだけ動くため、hydration の後に描画関数を公開する
    useEffect(() => {
        window.r2vPrevisCapture = capturePrevisShot;
        return () => {
            delete window.r2vPrevisCapture;
        };
    }, []);
    return <p className="p-4 text-sm text-app-light">3D プリビズの書き出し用の画面です。撮影はプリビズの画面から行います。</p>;
}
