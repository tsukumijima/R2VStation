/**
 * Vコンテの 3D カット先頭サムネイルを画面遷移をまたいで保持する軽量キャッシュ
 *
 * 画面を切り替えて Vコンテへ戻ったときに毎回 WebGL で全 3D カットを再撮影すると
 * 数百ミリ秒の引っかかりが起きるため、ワールド・キャラ・先頭フレームのシグネチャが
 * 変わっていないカットは既存の ObjectURL を即座に再利用する。
 */

interface CachedThumbEntry {
    signature: string;
    objectUrl: string;
}

/** メモリ圧迫を防ぐためのキャッシュ上限枚数 (長尺 MV の多カットでも追い出し再撮影が起きにくい値) */
const MAX_CACHED_THUMBS = 200;

const thumbCache = new Map<string, CachedThumbEntry>();

/**
 * キャッシュ済みのサムネイル URL マップを取得する
 *
 * @param cutIds 取得対象のカット ID 一覧
 * @returns カット ID から ObjectURL へのマップ
 */
export function getCachedCutThumbnails(cutIds: readonly string[]): Record<string, string> {
    const result: Record<string, string> = {};
    for (const cutId of cutIds) {
        const entry = thumbCache.get(cutId);
        if (entry !== undefined) {
            result[cutId] = entry.objectUrl;
        }
    }
    return result;
}

/**
 * 指定カットのキャッシュ済みシグネチャを取得する
 *
 * @param cutId カット ID
 * @returns 記録済みシグネチャ (未キャッシュなら undefined)
 */
export function getCachedCutThumbSignature(cutId: string): string | undefined {
    return thumbCache.get(cutId)?.signature;
}

/**
 * 指定カットのサムネイルをキャッシュへ保存し、差し替えた古い ObjectURL を解放する
 *
 * @param cutId カット ID
 * @param signature ワールド・キャラ・先頭フレームのシグネチャ
 * @param objectUrl 生成した JPEG Blob の ObjectURL
 */
export function setCachedCutThumbnail(cutId: string, signature: string, objectUrl: string): void {
    const previous = thumbCache.get(cutId);
    if (previous !== undefined) {
        if (previous.objectUrl !== objectUrl) {
            URL.revokeObjectURL(previous.objectUrl);
        }
        thumbCache.delete(cutId);
    }
    thumbCache.set(cutId, { signature, objectUrl });

    // 上限を超えたら最も古い項目から ObjectURL を解放して追い出す
    while (thumbCache.size > MAX_CACHED_THUMBS) {
        const oldestKey = thumbCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = thumbCache.get(oldestKey);
        if (oldest !== undefined) {
            URL.revokeObjectURL(oldest.objectUrl);
        }
        thumbCache.delete(oldestKey);
    }
}

/**
 * 削除された、または 3D 以外へ変わったカットのキャッシュを解放する
 *
 * @param cutId カット ID
 */
export function deleteCachedCutThumbnail(cutId: string): void {
    const previous = thumbCache.get(cutId);
    if (previous !== undefined) {
        URL.revokeObjectURL(previous.objectUrl);
        thumbCache.delete(cutId);
    }
}
