/** 完成動画アイテムの共通フィールド (サーバー正本と画面モデルで共有する最小形) */
export interface VConVideoItemLike {
    id: string;
    cutId: string;
    offsetInCutSec: number;
    inSec: number;
    outSec: number;
    sourceDurationSec?: number;
}

/** カット尺の計算に必要な最小フィールド */
export interface VConCutDurationLike {
    id: string;
    durationSec: number;
}

/** カット区間を完成動画アイテムと下絵区間へ分解した1区間 */
export interface CutVideoInterval<TItem extends VConVideoItemLike> {
    startSec: number;
    endSec: number;
    item: TItem | null;
    sourceInSec: number;
}

/** 完成動画アイテムの最小再生尺 (秒) */
export const MIN_VIDEO_ITEM_DURATION_SEC = 0.05;

/** VCon.json のカット尺上限 (秒) */
const MAX_CUT_DURATION_SEC = 600;

/**
 * 秒数を 1/240 秒精度へ丸め、浮動小数点誤差の蓄積を抑える。
 * @param seconds 丸める秒数
 * @returns 丸めた秒数
 */
function roundTimeSec(seconds: number): number {
    return Math.round(seconds * 240) / 240;
}

/**
 * 所属カットが存在しない完成動画アイテムを除き、アイテムが所属カットより長い場合はカットの後ろを自動で引き伸ばす。
 * @param cuts カット一覧
 * @param videoItems 完成動画アイテム一覧
 * @returns 正規化済みのカット一覧と完成動画アイテム一覧
 */
export function accommodateCutsForVideoItems<TCut extends VConCutDurationLike, TItem extends VConVideoItemLike>(
    cuts: TCut[],
    videoItems: TItem[],
): { cuts: TCut[]; videoItems: TItem[]; extendedCutIds: string[] } {
    const cutIdSet = new Set(cuts.map((cut) => cut.id));
    const validItems = videoItems.filter((item) => cutIdSet.has(item.cutId) && item.outSec > item.inSec);

    // カットごとに所属する完成動画アイテムの最大終了時刻を求める
    const requiredEndByCut = new Map<string, number>();
    for (const item of validItems) {
        const itemLength = Math.max(MIN_VIDEO_ITEM_DURATION_SEC, item.outSec - item.inSec);
        const itemEnd = roundTimeSec(Math.max(0, item.offsetInCutSec) + itemLength);
        const currentMax = requiredEndByCut.get(item.cutId) ?? 0;
        if (itemEnd > currentMax) {
            requiredEndByCut.set(item.cutId, itemEnd);
        }
    }

    const extendedCutIds: string[] = [];
    const nextCuts = cuts.map((cut) => {
        const requiredEnd = requiredEndByCut.get(cut.id);
        // アイテムの末尾がカット尺を超えるときだけ後ろを引き伸ばし、短いときは元のカット尺を保つ
        if (requiredEnd !== undefined && requiredEnd > cut.durationSec + 1e-4) {
            extendedCutIds.push(cut.id);
            return {
                ...cut,
                durationSec: Math.min(MAX_CUT_DURATION_SEC, requiredEnd),
            };
        }
        return cut;
    });

    return { cuts: nextCuts, videoItems: validItems, extendedCutIds };
}

/**
 * カット内の指定時刻にある完成動画アイテムと、その元動画の再生位置を求める。
 * 複数のアイテムが重なる区間では配列の後方を優先する。
 * @param cutItems 対象カットに属する完成動画アイテム一覧
 * @param localSec カット先頭からの経過秒
 * @returns 該当する完成動画アイテムと元動画の再生秒。該当がなければ null
 */
export function findActiveVideoItemAtLocalSec<TItem extends VConVideoItemLike>(
    cutItems: TItem[],
    localSec: number,
): { item: TItem; sourceTimeSec: number } | null {
    for (let index = cutItems.length - 1; index >= 0; index -= 1) {
        const item = cutItems[index];
        const length = Math.max(0, item.outSec - item.inSec);
        const start = Math.max(0, item.offsetInCutSec);
        const end = start + length;
        if (localSec >= start - 1e-4 && localSec < end - 1e-4) {
            const elapsed = Math.max(0, localSec - start);
            return {
                item,
                sourceTimeSec: Math.min(item.outSec, item.inSec + elapsed),
            };
        }
    }
    return null;
}

/**
 * 1つのカット区間を、完成動画アイテムが再生される区間と下絵が再生される区間へ分割する。
 * @param cutDurationSec カットの尺 (秒)
 * @param cutItems 対象カットに属する完成動画アイテム一覧
 * @returns 時間順に並んだ区間一覧
 */
export function splitCutIntervalsByVideoItems<TItem extends VConVideoItemLike>(
    cutDurationSec: number,
    cutItems: TItem[],
): CutVideoInterval<TItem>[] {
    if (cutDurationSec <= 1e-4) return [];
    if (cutItems.length === 0) {
        return [{ startSec: 0, endSec: cutDurationSec, item: null, sourceInSec: 0 }];
    }

    // 境界点 (0・カット末尾・各アイテムの開始/終了) を集めて小区間ごとに有効アイテムを判定する
    const points = new Set<number>([0, cutDurationSec]);
    for (const item of cutItems) {
        const start = Math.max(0, Math.min(cutDurationSec, item.offsetInCutSec));
        const end = Math.max(0, Math.min(cutDurationSec, item.offsetInCutSec + Math.max(0, item.outSec - item.inSec)));
        if (end - start > 1e-4) {
            points.add(start);
            points.add(end);
        }
    }
    const sortedPoints = [...points].sort((left, right) => left - right);

    const intervals: CutVideoInterval<TItem>[] = [];
    for (let index = 0; index < sortedPoints.length - 1; index += 1) {
        const startSec = sortedPoints[index];
        const endSec = sortedPoints[index + 1];
        if (endSec - startSec <= 1e-4) continue;
        const midSec = (startSec + endSec) / 2;
        const active = findActiveVideoItemAtLocalSec(cutItems, midSec);
        if (active !== null) {
            const sourceInSec = active.item.inSec + Math.max(0, startSec - active.item.offsetInCutSec);
            intervals.push({ startSec, endSec, item: active.item, sourceInSec });
        } else {
            intervals.push({ startSec, endSec, item: null, sourceInSec: 0 });
        }
    }
    return intervals;
}

/**
 * 完成動画アイテムの左端トリム結果を算出する。
 * タイムライン上の映像タイミングを保つため、inSec と offsetInCutSec を同じ増減量で動かす。
 * @param item 対象の完成動画アイテム
 * @param deltaSec 左端の移動量 (秒、右へ動かすと正)
 * @param minDurationSec 維持する最小尺 (秒)
 * @returns 更新後の offsetInCutSec と inSec
 */
export function trimVideoItemLeft(
    item: VConVideoItemLike,
    deltaSec: number,
    minDurationSec = MIN_VIDEO_ITEM_DURATION_SEC,
): { offsetInCutSec: number; inSec: number } {
    // 左へ伸ばす限界は offsetInCutSec=0 または inSec=0、右へ縮める限界は最小尺を残す位置
    const minDelta = -Math.min(item.offsetInCutSec, item.inSec);
    const maxDelta = Math.max(0, (item.outSec - item.inSec) - minDurationSec);
    const clampedDelta = Math.min(maxDelta, Math.max(minDelta, deltaSec));
    const nextOffset = Math.max(0, roundTimeSec(item.offsetInCutSec + clampedDelta));
    const appliedDelta = nextOffset - item.offsetInCutSec;
    const nextInSec = Math.max(0, Math.min(item.outSec - minDurationSec, roundTimeSec(item.inSec + appliedDelta)));
    return { offsetInCutSec: nextOffset, inSec: nextInSec };
}

/**
 * 完成動画アイテムの右端トリム結果を算出する。
 * sourceDurationSec が記録されている場合は元動画の末尾を超えない範囲へ収める。
 * @param item 対象の完成動画アイテム
 * @param deltaSec 右端の移動量 (秒、右へ伸ばすと正)
 * @param minDurationSec 維持する最小尺 (秒)
 * @returns 更新後の outSec
 */
export function trimVideoItemRight(
    item: VConVideoItemLike,
    deltaSec: number,
    minDurationSec = MIN_VIDEO_ITEM_DURATION_SEC,
): number {
    const rawOutSec = roundTimeSec(item.outSec + deltaSec);
    const minOutSec = roundTimeSec(item.inSec + minDurationSec);
    if (item.sourceDurationSec !== undefined && item.sourceDurationSec > minOutSec) {
        return Math.max(minOutSec, Math.min(roundTimeSec(item.sourceDurationSec), rawOutSec));
    }
    return Math.max(minOutSec, rawOutSec);
}

/**
 * 完成動画アイテムをカット内時刻で前半・後半の2つへ分割する。
 * @param item 分割対象の完成動画アイテム
 * @param localSec 分割するカット内時刻 (秒)
 * @param secondId 後半アイテムへ付与する ID
 * @param minDurationSec 分割後に前後それぞれへ残す最小尺 (秒)
 * @returns 分割できた場合は前半と後半の組。端から近すぎる場合は null
 */
export function splitVideoItemAtLocalSec<TItem extends VConVideoItemLike>(
    item: TItem,
    localSec: number,
    secondId: string,
    minDurationSec = MIN_VIDEO_ITEM_DURATION_SEC,
): { first: TItem; second: TItem } | null {
    const startSec = item.offsetInCutSec;
    const lengthSec = item.outSec - item.inSec;
    const endSec = startSec + lengthSec;
    const splitOffsetInItem = roundTimeSec(localSec - startSec);
    if (splitOffsetInItem < minDurationSec || endSec - (startSec + splitOffsetInItem) < minDurationSec) {
        return null;
    }
    const splitSourceSec = roundTimeSec(item.inSec + splitOffsetInItem);
    const first: TItem = {
        ...item,
        outSec: splitSourceSec,
    };
    const second: TItem = {
        ...item,
        id: secondId,
        offsetInCutSec: roundTimeSec(startSec + splitOffsetInItem),
        inSec: splitSourceSec,
    };
    return { first, second };
}
