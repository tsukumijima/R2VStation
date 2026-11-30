import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';


dayjs.extend(utc);

/** 日本時間の UTC からのずれ (分)。日本は夏時間がないので固定値でよい */
const JST_OFFSET_MINUTES = 9 * 60;


/**
 * 日時を、ブラウザのタイムゾーンによらず日本時間の「2026/06/13 04:10:58」の形にする
 *
 * @param value ISO 8601 の日時の文字列かミリ秒 (記録がなければ null)
 * @returns 表示用の文字列 (記録がないか読めない日時は null)
 */
export function formatJstDateTime(value: string | number | null | undefined): string | null {
    if (value === null || value === undefined || value === '') {
        return null;
    }
    const parsed = dayjs(value);
    if (parsed.isValid() === false) {
        return null;
    }
    return parsed.utcOffset(JST_OFFSET_MINUTES).format('YYYY/MM/DD HH:mm:ss');
}

/**
 * 生成にかかった時間を「42秒」「6分30秒」「1時間2分3秒」の形にする
 *
 * @param seconds 秒数
 * @returns 表示用の文字列
 */
export function formatGenerationDuration(seconds: number): string {
    const rounded = Math.max(0, Math.round(seconds));
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const rest = rounded % 60;
    if (hours > 0) {
        return `${hours}時間${minutes}分${rest}秒`;
    }
    return minutes > 0 ? `${minutes}分${rest}秒` : `${rest}秒`;
}

/**
 * 生成にかかった時間 (秒) を、テイクの記録から求める
 *
 * 投入から提供元の完了 (なければ取り込みの完了) までを測る。
 * 投入の記録がない生成テイクは、テイクを作ったときから取り込みの完了までで代用する。
 *
 * @param times テイクの日時の記録
 * @returns 秒数 (完了していないか、記録が足りなければ null)
 */
export function computeGenerationDurationSeconds(times: {
    origin: 'generated' | 'manual';
    createdAt: string;
    submittedAt: string | null;
    providerCompletedAt: string | null;
    completedAt: string | null;
}): number | null {
    const end = times.providerCompletedAt ?? times.completedAt;
    const start = times.submittedAt ?? (times.origin === 'generated' ? times.createdAt : null);
    if (end === null || start === null) {
        return null;
    }
    const seconds = dayjs(end).diff(dayjs(start), 'second', true);
    // 時計のずれで終わりが始まりより前になった記録は、所要時間として出さない
    return Number.isFinite(seconds) === true && seconds >= 0 ? seconds : null;
}

/**
 * ファイルの大きさを「12.3 MB」の形にする
 *
 * @param bytes バイト数
 * @returns 表示用の文字列
 */
export function formatFileSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let index = 0;
    // 1024 を超えるたびに単位を1つ上げる
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return index === 0 ? `${value} B` : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`;
}
