import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';

const execute = promisify(execFile);

/** 表示順の1フレームの時刻。pts と duration はストリームの time_base の整数 tick */
export type ProbedFrame = {
    pts: number;
    duration: number;
    // 映像の先頭フレームを0とした秒数
    startSec: number;
    endSec: number;
};

/** 復号順 (DTS 順) の1パケット */
export type ProbedPacket = {
    pts: number;
    isKey: boolean;
    // パケットのデータのハッシュ (includePacketHashes を指定したときだけ)
    dataHash?: string;
};

/** 動画の映像ストリームと音声ストリームの構造 */
export type VideoProbe = {
    codecName: string;
    profile: string | null;
    pixelFormat: string | null;
    codedWidth: number;
    codedHeight: number;
    // 回転と画素の縦横比を反映した表示寸法
    displayWidth: number;
    displayHeight: number;
    sampleAspectRatio: string | null;
    color: { range: string | null; space: string | null; transfer: string | null; primaries: string | null };
    rotation: number;
    timeBase: { numerator: number; denominator: number };
    // コンテナの開始時刻 (ffmpeg の -ss と未シーク入力の時刻の原点)
    formatStartSec: number;
    // 映像の先頭フレームの、コンテナの開始時刻からの秒数
    videoStartSec: number;
    // 音声の開始時刻 (コンテナの開始時刻からの秒数) とサンプルレート (音声がなければ null)
    audio: { startSec: number; sampleRate: number } | null;
    frames: ProbedFrame[];
    totalFrames: number;
    durationSec: number;
    // 全フレームの表示間隔が1 tick 以内の誤差で一定か
    isConstantFrameRate: boolean;
    // 独立して復号できる Closed GOP の IDR フレームの番号 (表示順)
    closedGopIdrFrames: number[];
    packets: ProbedPacket[];
    // Closed GOP の IDR フレームの番号から、そのパケットの復号順の位置への対応
    packetIndexByFrame: Map<number, number>;
};

const optionalNumber = z.preprocess((value) => value === undefined || value === 'N/A' ? undefined : Number(value), z.number().optional());
const streamsSchema = z.object({
    format: z.object({ start_time: z.string().optional() }),
    streams: z.array(z.object({
        codec_type: z.string(),
        codec_name: z.string().optional(),
        profile: z.string().optional(),
        pix_fmt: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        sample_aspect_ratio: z.string().optional(),
        color_range: z.string().optional(),
        color_space: z.string().optional(),
        color_transfer: z.string().optional(),
        color_primaries: z.string().optional(),
        time_base: z.string().optional(),
        start_time: z.string().optional(),
        sample_rate: z.string().optional(),
        side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
    })),
});
const framesSchema = z.object({
    frames: z.array(z.object({
        pts: optionalNumber,
        best_effort_timestamp: optionalNumber,
        duration: optionalNumber,
        pkt_duration: optionalNumber,
    })),
});
const packetsSchema = z.object({
    packets: z.array(z.object({
        pts: optionalNumber,
        flags: z.string(),
        data_hash: z.string().optional(),
    })),
});

/**
 * ffprobe を実行して JSON を検証する。
 * @param args ffprobe の引数 (出力形式の指定を除く)
 * @param schema 出力の検証に使うスキーマ
 * @param signal 中断の合図
 * @returns 検証済みの出力
 */
async function runProbe<T>(args: string[], schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', ...args, '-of', 'json'], { windowsHide: true, maxBuffer: 512 * 1024 * 1024, signal });
    return schema.parse(JSON.parse(stdout));
}

/**
 * ffprobe が返す未定義の色情報を null にそろえる。
 * @param value ffprobe の値
 * @returns 指定された値 (未指定なら null)
 */
function colorTag(value: string | undefined): string | null {
    return value === undefined || value === 'unknown' || value === 'unspecified' || value === 'reserved' ? null : value;
}

/**
 * 動画の映像ストリームの全フレームの整数 PTS と表示長、Closed GOP の IDR フレーム、音声との開始時刻の差を取得する。
 * 表示順のフレームの並びは ffmpeg が未シークで復号したときの出力順と同じで、カットのフレーム番号と書き出しの select 式はこの番号を使う。
 * @param videoPath 動画の絶対パス
 * @param options パケットのデータのハッシュも取得するか、中断の合図
 * @returns 映像と音声の構造
 */
export async function probeVideo(videoPath: string, options: { includePacketHashes?: boolean; signal?: AbortSignal } = {}): Promise<VideoProbe> {
    const { signal } = options;
    const probes = [
        runProbe(['-show_format', '-show_streams', videoPath], streamsSchema, signal),
        runProbe(['-threads', '1', '-select_streams', 'v:0', '-show_entries', 'frame=pts,best_effort_timestamp,duration,pkt_duration', videoPath], framesSchema, signal),
        runProbe([
            '-select_streams', 'v:0',
            ...(options.includePacketHashes === true ? ['-show_data_hash', 'adler32', '-show_entries', 'packet=pts,flags,data_hash'] : ['-show_entries', 'packet=pts,flags']),
            videoPath,
        ], packetsSchema, signal),
    ] as const;
    const [info, decoded, demuxed] = await Promise.all(probes).catch(async (error: unknown) => {
        // 1本が失敗しても残りの ffprobe の終了まで待ち、直後に動画を削除や差し替えできる状態で失敗を返す
        await Promise.allSettled(probes);
        throw error;
    });
    const stream = info.streams.find((entry) => entry.codec_type === 'video');
    // 音声だけのファイルや、フレームのない動画は解析できない
    if (stream === undefined || stream.width === undefined || stream.height === undefined || decoded.frames.length === 0) {
        throw new Error('動画のフレームを取得できませんでした。');
    }
    const [numerator, denominator] = (stream.time_base ?? '').split('/').map(Number);
    // 時刻の単位が分からなければ、フレームの時刻とシーク位置を正しく求められない
    if (!(numerator > 0 && denominator > 0)) throw new Error('動画の時刻の単位 (time_base) を取得できませんでした。');
    const ptsList = decoded.frames.map((frame) => frame.pts ?? frame.best_effort_timestamp);
    // PTS が欠けたフレームや、表示順に増えない PTS は、フレーム番号と時刻の対応が決まらない
    if (ptsList.some((pts, index) => pts === undefined || index > 0 && pts <= ptsList[index - 1]!)) {
        throw new Error('動画のフレームの時刻が欠けているか、表示順に並んでいません。');
    }
    const firstPts = ptsList[0]!;
    const toSeconds = (ticks: number) => ticks * numerator / denominator;
    const frames: ProbedFrame[] = [];
    for (const [index, frame] of decoded.frames.entries()) {
        const pts = ptsList[index]!;
        const next = ptsList[index + 1];
        // フレームの表示長が記録されていない場合は、次のフレームとの PTS の差を使う (最終フレームは直前の表示長)
        const duration = frame.duration ?? frame.pkt_duration ?? (next !== undefined ? next - pts : frames.at(-1)?.duration);
        if (duration === undefined || !(duration > 0)) throw new Error('動画の最終フレームの表示長を取得できませんでした。');
        frames.push({ pts, duration, startSec: toSeconds(pts - firstPts), endSec: toSeconds(pts - firstPts + duration) });
    }
    const frameIndexByPts = new Map(frames.map((frame, index) => [frame.pts, index]));
    const packets: ProbedPacket[] = demuxed.packets.flatMap((packet) => {
        // エディットリストで表示しないことになっているパケットは、出力フレームにならない
        if (packet.flags.includes('D') || packet.pts === undefined) return [];
        return [{ pts: packet.pts, isKey: packet.flags.includes('K'), ...packet.data_hash !== undefined ? { dataHash: packet.data_hash } : {} }];
    });
    // キーフレームのパケットより後に復号するパケットがすべて、そのキーフレーム以降に表示されるなら独立して復号できる境界とみなす
    // Open GOP では、キーフレームの後に復号する先行 B フレームが前の GOP を参照して手前に表示されるため除外する
    const closedGopIdrFrames: number[] = [];
    const packetIndexByFrame = new Map<number, number>();
    let laterMinimumPts = Number.POSITIVE_INFINITY;
    for (let index = packets.length - 1; index >= 0; index -= 1) {
        const packet = packets[index];
        const frameIndex = frameIndexByPts.get(packet.pts);
        if (packet.isKey && laterMinimumPts >= packet.pts && frameIndex !== undefined) {
            closedGopIdrFrames.push(frameIndex);
            packetIndexByFrame.set(frameIndex, index);
        }
        laterMinimumPts = Math.min(laterMinimumPts, packet.pts);
    }
    closedGopIdrFrames.reverse();
    const formatStartSec = Number(info.format.start_time ?? stream.start_time ?? 0) || 0;
    const audioStream = info.streams.find((entry) => entry.codec_type === 'audio');
    const sampleAspectRatio = stream.sample_aspect_ratio !== undefined && stream.sample_aspect_ratio !== '0:1' ? stream.sample_aspect_ratio : null;
    const [sarNumerator, sarDenominator] = (sampleAspectRatio ?? '1:1').split(':').map(Number);
    const displayWidth = Math.round(stream.width * (sarNumerator > 0 && sarDenominator > 0 ? sarNumerator / sarDenominator : 1));
    const rotation = stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0;
    const isRotated = Math.abs(rotation) % 180 === 90;
    const firstInterval = frames.length > 1 ? frames[1].pts - frames[0].pts : frames[0].duration;
    return {
        codecName: stream.codec_name ?? 'unknown',
        profile: stream.profile ?? null,
        pixelFormat: stream.pix_fmt ?? null,
        codedWidth: stream.width,
        codedHeight: stream.height,
        displayWidth: isRotated ? stream.height : displayWidth,
        displayHeight: isRotated ? displayWidth : stream.height,
        sampleAspectRatio,
        color: { range: colorTag(stream.color_range), space: colorTag(stream.color_space), transfer: colorTag(stream.color_transfer), primaries: colorTag(stream.color_primaries) },
        rotation,
        timeBase: { numerator, denominator },
        formatStartSec,
        videoStartSec: toSeconds(firstPts) - formatStartSec,
        audio: audioStream === undefined ? null : {
            startSec: (Number(audioStream.start_time ?? info.format.start_time ?? 0) || 0) - formatStartSec,
            sampleRate: Number(audioStream.sample_rate ?? 48000),
        },
        frames,
        totalFrames: frames.length,
        durationSec: frames.at(-1)!.endSec,
        isConstantFrameRate: frames.every((frame, index) => index === 0 || Math.abs(frame.pts - frames[index - 1].pts - firstInterval) <= 1),
        closedGopIdrFrames,
        packets,
        packetIndexByFrame,
    };
}

/**
 * フレームの表示開始時刻を、ffmpeg の -ss と未シーク入力の時刻 (コンテナの開始時刻を原点とする秒数) で返す。
 * @param probe 動画の構造
 * @param frameIndex フレーム番号 (totalFrames を指定すると最終フレームの終端)
 * @returns コンテナの開始時刻からの秒数
 */
export function frameContainerSeconds(probe: VideoProbe, frameIndex: number): number {
    const frame = probe.frames[frameIndex];
    return probe.videoStartSec + (frame === undefined ? probe.durationSec : frame.startSec);
}

/**
 * フレームの表示開始時刻を、マイクロ秒単位で切り上げた -ss の引数にする。
 * -ss は指定時刻以前で最後のキーフレームへシークするため、切り捨てると丸め誤差で1つ前のキーフレームへ戻ることがある。
 * @param probe 動画の構造
 * @param frameIndex シーク先のフレーム番号
 * @returns 小数6桁の秒数
 */
export function seekArgument(probe: VideoProbe, frameIndex: number): string {
    const { numerator, denominator } = probe.timeBase;
    // 浮動小数の誤差を避けるため、tick とマイクロ秒の整数で計算する
    const ptsMicroseconds = probe.frames[frameIndex].pts * numerator * 1000000 / denominator;
    const microseconds = Math.ceil(ptsMicroseconds - 1e-6) - Math.round(probe.formatStartSec * 1000000);
    return (Math.max(0, microseconds) / 1000000).toFixed(6);
}
