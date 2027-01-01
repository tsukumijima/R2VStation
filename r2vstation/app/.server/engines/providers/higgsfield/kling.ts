import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import writeFileAtomic from 'write-file-atomic';

import { prepareReferenceImage, referenceCacheDirectory, resolveSendFile } from '~/.server/engines/references';
import { serialize } from '~/.server/fs';

import type { ProviderContext } from '~/.server/engines/providers/types';
import type { Composition } from '~/.server/schema';

/** Kling の先頭フレームに渡す参照シートと、画像番号順の位置を作る。
 * @param context 設定とキャッシュの保存先
 * @param references 参照画像
 * @param engine 出力設定
 * @param signal 終了通知
 * @returns アップロードする画像と各パネルの位置
 */
export async function prepareKlingSheet(context: ProviderContext, references: Composition['references'], engine: Composition['engine'], signal: AbortSignal) {
    if (references.length < 1 || references.length > 9 || references.some(reference => reference.kind !== 'image')) {
        throw new Error('Kling の参照には画像を1〜9枚選んでください。');
    }
    const [horizontal, vertical] = engine.ratio.split(':').map(Number);
    // 約200万画素を目安に、端数で比率が変わらない寸法を選ぶ
    const unit = Math.round(Math.sqrt(1920 * 1080 / (horizontal * vertical)));
    const width = horizontal * unit;
    const height = vertical * unit;
    const images: { filePath: string; aspect: number }[] = [];
    const hash = createHash('sha256').update(JSON.stringify([width, height, engine.shouldTrimReferenceMargins !== false]));
    for (const reference of references) {
        const { filePath, identity } = await resolveSendFile(context.config, context.dataDirectory, reference, signal);
        const image = await prepareReferenceImage(filePath, identity, context.dataDirectory, {
            cacheTag: 'higgsfield', maxEdge: Infinity, maxBytes: 29999999,
            shouldTrimReferenceMargins: engine.shouldTrimReferenceMargins,
        }, signal);
        const metadata = await sharp(image.filePath).metadata();
        const size = metadata.autoOrient;
        if (references.length === 1 && size.width * vertical === size.height * horizontal && !metadata.hasAlpha) {
            return { ...image, panels: ['center'] };
        }
        images.push({ filePath: image.filePath, aspect: size.width / size.height });
        hash.update(identity.fingerprint);
    }

    // 各画像の面積を1にそろえると、幅は縦横比の平方根、高さはその逆数になる
    // 画像の境界ごとに改行するかを全探索する。列方向も含めて最大512通り
    let scale = 0;
    let layout: { x: number; y: number; width: number; height: number; position: string }[] = [];
    for (const transpose of [false, true]) {
        const across = transpose ? height : width;
        const down = transpose ? width : height;
        for (let mask = 0; mask < 2 ** (images.length - 1); mask++) {
            const rows: number[][] = [[]];
            for (const [index, image] of images.entries()) {
                if (index && (mask & (1 << (index - 1)))) rows.push([]);
                rows[rows.length - 1].push(Math.sqrt(transpose ? 1 / image.aspect : image.aspect));
            }
            const widths = rows.map(row => row.reduce((sum, value) => sum + value, 0));
            const heights = rows.map(row => 1 / Math.min(...row));
            const totalHeight = heights.reduce((sum, value) => sum + value, 0);
            const candidate = Math.min(across / Math.max(...widths), down / totalHeight);
            if (candidate <= scale) continue;
            scale = candidate;
            layout = [];
            let top = (down - totalHeight * scale) / 2;
            for (const [rowIndex, row] of rows.entries()) {
                let left = (across - widths[rowIndex] * scale) / 2;
                for (const [columnIndex, value] of row.entries()) {
                    const panelWidth = value * scale;
                    const panelHeight = scale / value;
                    const offset = top + (heights[rowIndex] * scale - panelHeight) / 2;
                    // 行・列が4つ以上のときも位置が重複しないよう、番号を併記する
                    const positions = [
                        [transpose ? rowIndex : columnIndex, transpose ? rows.length : row.length, 'left', 'right', 'column'],
                        [transpose ? columnIndex : rowIndex, transpose ? row.length : rows.length, 'top', 'bottom', 'row'],
                    ] as const;
                    const position = positions.map(([index, count, first, last, axis]) => {
                        if (count === 1) return '';
                        if (count > 3) return axis + ' ' + (index + 1) + ' of ' + count;
                        return index === 0 ? first : index === count - 1 ? last : 'center';
                    }).reverse().filter(Boolean).join('-') || 'center';
                    layout.push({
                        x: transpose ? offset : left, y: transpose ? left : offset,
                        width: transpose ? panelHeight : panelWidth, height: transpose ? panelWidth : panelHeight, position,
                    });
                    left += panelWidth;
                }
                top += heights[rowIndex] * scale;
            }
        }
    }

    const directory = referenceCacheDirectory(context.dataDirectory);
    const destination = path.join(directory, 'kling-' + hash.digest('hex') + '.png');
    await serialize(destination, async () => {
        // 同じ参照順・比率・余白設定の再生成では合成済みの画像を使う
        if (existsSync(destination)) return;
        await mkdir(directory, { recursive: true });
        const layers = [];
        for (const [index, panel] of layout.entries()) {
            signal.throwIfAborted();
            const input = await sharp(images[index].filePath).autoOrient()
                .resize(Math.max(1, Math.floor(panel.width)), Math.max(1, Math.floor(panel.height)), { fit: 'inside' })
                .png().toBuffer();
            layers.push({ input, left: Math.round(panel.x), top: Math.round(panel.y) });
        }
        // 合成時に付くアルファチャンネルを外し、書き込み途中のファイルを再利用しないようにする
        const { data, info } = await sharp({ create: { width, height, channels: 3, background: '#000000' } })
            .composite(layers).raw().toBuffer({ resolveWithObject: true });
        const sheet = await sharp(data, { raw: info }).removeAlpha().png().toBuffer();
        await writeFileAtomic(destination, sheet);
    });
    return { filePath: destination, contentType: 'image/png', panels: layout.map(panel => panel.position) };
}
