import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { z } from 'zod';


dayjs.extend(utc);

/** 日本時間の UTC からのずれ (分)。日本は夏時間がないので固定値でよい */
const JST_OFFSET_MINUTES = 9 * 60;
const recordedDateTimeSchema = z.iso.datetime({ offset: true });


/**
 * 日時を、ブラウザのタイムゾーンによらず日本時間の「2026/06/13 04:10:58」の形にする
 *
 * @param value ISO 8601 の日時の文字列かミリ秒 (記録がなければ null)
 * @returns 表示用の文字列 (記録がないか読めない日時は null)
 */
export function formatJstDateTime(value: string | number | null | undefined): string | null {
    const timestamp = parseTimestamp(value);
    // 日時として読める値だけ、日本時間の表示に変換する
    if (timestamp === null) {
        return null;
    }
    return dayjs.utc(timestamp).utcOffset(JST_OFFSET_MINUTES).format('YYYY/MM/DD HH:mm:ss');
}

/**
 * 記録された投入から現在までの経過時間を求める。
 *
 * @param submittedAt 投入した日時
 * @param now いまの時刻 (ミリ秒)
 * @returns 経過秒数 (有効な時刻が揃っていなければ null)
 */
export function elapsedSecondsSince(submittedAt: string | null, now: number): number | null {
    const start = parseTimestamp(submittedAt);
    const end = parseTimestamp(now);
    // 描画用の時計がまだ動いていない場合や、投入時刻が読めない場合は表示を省く
    if (start === null || end === null || end <= 0) {
        return null;
    }
    return Math.max(0, Math.floor((end - start) / 1000));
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
    const end = parseTimestamp(times.providerCompletedAt ?? times.completedAt);
    const start = parseTimestamp(times.submittedAt ?? (times.origin === 'generated' ? times.createdAt : null));
    // 投入と完了の両方が日時として読める場合だけ差を求める
    if (end === null || start === null) {
        return null;
    }
    // 時計のずれで終わりが始まりより前になった記録は、所要時間として出さない
    return end >= start ? (end - start) / 1000 : null;
}

/**
 * 日時を Unix エポックからのミリ秒へ変換する。
 *
 * @param value タイムゾーン付きの日時、またはミリ秒
 * @returns ミリ秒 (タイムゾーンが不明な日時や、存在しない日付は null)
 */
function parseTimestamp(value: string | number | null | undefined): number | null {
    // 先に暦とタイムゾーンを検証して、実行環境のローカル時刻への解釈や日付の繰り上がりを防ぐ
    const timestamp = typeof value === 'string' && recordedDateTimeSchema.safeParse(value).success ? Date.parse(value) : value;
    return typeof timestamp === 'number' && dayjs.utc(timestamp).isValid() ? timestamp : null;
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
