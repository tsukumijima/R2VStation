import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { analyzeTakeOnDemand, exportTakeCut, probeVideo } from '~/.server/cuts';
import { identify, readJSON } from '~/.server/fs';
import { Operations } from '~/.server/operations';
import { folderSchema, type Take } from '~/.server/schema';
import { FileSync } from '~/.server/sync';
import { tileMetadataPath, tileMetadataSchema } from '~/.server/tiles/metadata';

import { createAnalysisQueue } from '../helpers/internals';
import { ffmpeg } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';


const execute = promisify(execFile);
const directory = await createTempDirectory('cuts');
const sources = path.join(directory, 'sources');
// Closed GOP の IDR を強制するキーフレーム間隔の設定 (B フレーム2枚)
const closedGop = 'keyint=24:min-keyint=24:scenecut=0:open-gop=0:bframes=2:b-adapt=0';

/** 内容の異なるテストパターンを連結し、指定したフレーム数ごとにカットが切り替わる H.264 動画を作る。
 * @param filePath 出力先
 * @param segments 各カットのフレーム数
 * @param x264Params x264 の設定
 * @param forceKeyFrames キーフレームを強制するフレーム番号
 */
async function createCutVideo(filePath: string, segments: number[], x264Params: string, forceKeyFrames: number[] = []): Promise<void> {
    const patterns = ['testsrc2', 'mandelbrot', 'testsrc', 'rgbtestsrc'];
    const inputs = segments.flatMap((frames, index) => ['-f', 'lavfi', '-i', `${patterns[index % patterns.length]}=s=320x180:r=24,trim=end_frame=${frames}`]);
    const filter = segments.map((_, index) => `[${index}:v]setsar=1,format=yuv420p,setpts=PTS-STARTPTS[s${index}]`).join(';') +
        `;${segments.map((_, index) => `[s${index}]`).join('')}concat=n=${segments.length}:v=1:a=0[v]`;
    await ffmpeg(
        ...inputs, '-filter_complex', filter, '-map', '[v]', '-c:v', 'libx264', '-profile:v', 'high', '-x264-params', x264Params,
        ...forceKeyFrames.length > 0 ? ['-force_key_frames', `expr:${forceKeyFrames.map((frame) => `eq(n,${frame})`).join('+')}`] : [],
        '-video_track_timescale', '12288', filePath,
    );
}

/** 動画に音声を付け、映像と音声の開始時刻をずらした MP4 を作る。
 * @param filePath 出力先
 * @param video 映像の入力
 * @param audio 音声の入力
 * @param offsets 映像と音声それぞれを遅らせる秒数
 * @param offsets.video 映像を遅らせる秒数
 * @param offsets.audio 音声を遅らせる秒数
 */
async function muxWithOffset(filePath: string, video: string, audio: string, offsets: { video: number; audio: number }): Promise<void> {
    await ffmpeg('-itsoffset', String(offsets.video), '-i', video, '-itsoffset', String(offsets.audio), '-i', audio, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', filePath);
}

/** 指定範囲のデコード後のフレームの MD5 を求める。
 * @param filePath 対象の動画
 * @param startFrame 範囲の先頭のフレーム番号
 * @param endFrame 範囲の終端のフレーム番号 (含まない)
 * @returns 表示順のフレームの MD5
 */
async function frameHashes(filePath: string, startFrame: number, endFrame: number): Promise<string[]> {
    const { stdout } = await execute('ffmpeg', [
        '-v', 'error', '-i', filePath, '-map', '0:v:0', '-vf', `select='between(n,${startFrame},${endFrame - 1})'`, '-fps_mode', 'passthrough', '-f', 'framemd5', '-',
    ], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#')).map((line) => line.split(',').at(-1)!.trim());
}

/** 映像を最後までデコードしてフレーム数を数える。
 * @param filePath 対象の動画
 * @returns フレーム数
 */
async function countFrames(filePath: string): Promise<number> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', filePath], { windowsHide: true });
    return Number(stdout.trim());
}

/** 映像と音声それぞれのストリームの長さを読む。
 * @param filePath 対象の動画
 * @returns ストリームの種類ごとの秒数
 */
async function streamDurations(filePath: string): Promise<{ video: number; audio: number }> {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', filePath], { windowsHide: true });
    const streams = (JSON.parse(stdout) as { streams: { codec_type: string; duration: string }[] }).streams;
    return { video: Number(streams.find((stream) => stream.codec_type === 'video')!.duration), audio: Number(streams.find((stream) => stream.codec_type === 'audio')!.duration) };
}

/** 音声の無音が終わって音が鳴り始める時刻を求める。
 * @param filePath 対象の動画
 * @returns 最初に音が鳴り始める秒数 (先頭から鳴っていれば 0)
 */
async function toneOnset(filePath: string): Promise<number> {
    const { stderr } = await execute('ffmpeg', ['-hide_banner', '-i', filePath, '-map', '0:a:0', '-af', 'silencedetect=noise=-30dB:d=0.05', '-f', 'null', '-'], { windowsHide: true });
    const match = /silence_start: (-?[\d.]+)[\s\S]*?silence_end: ([\d.]+)/.exec(stderr);
    // 先頭が無音でなければ、最初から音が鳴っている
    return match === null || Number(match[1]) > 0.05 ? 0 : Number(match[2]);
}

/** 一時作品に操作層を組み立て、動画を手動のテイクとしてセッションへ取り込む。
 * @param label ケース名
 * @param videos セッションへ置く動画 (ファイル名と元の動画)
 * @returns 検証対象
 */
async function createProject(label: string, videos: Record<string, string>) {
    const root = path.join(directory, label, 'projects');
    const data = path.join(directory, label, 'data');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, data);
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A');
    const sessionPath = path.join(root, session.path);
    for (const [name, source] of Object.entries(videos)) await writeFile(path.join(sessionPath, name), await readFile(source));
    await sync.scanProject(project.path);
    onTestFinished(async () => { await sync.close(); });

    /** セッションの正本からファイル名でテイクを探す。
     * @param name テイクのファイル名
     * @returns テイク
     */
    const findTake = async (name: string): Promise<Take> => {
        const { sessions } = await operations.openProject(project.id);
        return sessions[0].takes.find((take) => take.file?.name === name)!;
    };

    /** テイクのカットを解析し、指定したカットを書き出す。
     * @param name テイクのファイル名
     * @param cutNumber カット番号 (1始まり)
     * @param force 既存の書き出しを作り直すか
     * @returns 書き出しの結果と、書き出したファイルの絶対パスとカット
     */
    const exportCut = async (name: string, cutNumber: number, force = false) => {
        const take = await findTake(name);
        const { cuts } = await analyzeTakeOnDemand(operations, { projectID: project.id, sessionID: session.id, takeID: take.id });
        const cut = cuts[cutNumber - 1];
        const result = await exportTakeCut(operations, { projectID: project.id, sessionID: session.id, takeID: take.id, cutId: cut.id, force });
        return { ...result, absolutePath: path.join(root, result.path), cut };
    };
    return { root, data, operations, sync, project, session, sessionPath, findTake, exportCut };
}

const videos = {
    closed: path.join(sources, 'closed.mp4'),
    open: path.join(sources, 'open.mp4'),
    smart: path.join(sources, 'smart.mp4'),
    videoDelayed: path.join(sources, 'video-delayed.mp4'),
    audioDelayed: path.join(sources, 'audio-delayed.mp4'),
};

beforeAll(async () => {
    await mkdir(sources, { recursive: true });
    const plainAudio = path.join(sources, 'plain.wav');
    await ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', plainAudio);
    // 冒頭 10 フレームの短いカットを含み、カット境界とキーフレーム間隔の両方に Closed GOP の IDR がある動画
    const closedVideo = path.join(sources, 'closed-video.mp4');
    await createCutVideo(closedVideo, [10, 38, 36, 48], closedGop, [0, 10, 48, 84]);
    await muxWithOffset(videos.closed, closedVideo, plainAudio, { video: 0, audio: 0 });
    // 同じ内容を Open GOP で符号化した動画 (キーフレームの直後に前の GOP を参照する先行 B フレームが並ぶ)
    await createCutVideo(videos.open, [10, 38, 36, 48], 'keyint=24:min-keyint=24:scenecut=0:open-gop=1:bframes=2:b-adapt=0');
    // カット境界が IDR と一致せず、24 フレームおきの IDR だけを持つ動画
    await createCutVideo(videos.smart, [40, 60, 32], closedGop);
    // 1秒後から音が鳴る音声と、カット境界に IDR を持つ動画を、開始時刻をずらして重ねる
    const toneAudio = path.join(sources, 'tone.wav');
    await ffmpeg('-f', 'lavfi', '-i', 'aevalsrc=\'if(gte(t,1),sin(2*PI*440*t),0)\':s=48000:d=5', toneAudio);
    const offsetVideo = path.join(sources, 'offset-video.mp4');
    await createCutVideo(offsetVideo, [48, 48], 'keyint=48:min-keyint=48:scenecut=0:open-gop=0:bframes=2:b-adapt=0', [0, 48]);
    await muxWithOffset(videos.videoDelayed, offsetVideo, toneAudio, { video: 0.2, audio: 0 });
    await muxWithOffset(videos.audioDelayed, offsetVideo, toneAudio, { video: 0, audio: 0.5 });
});

describe('カット境界の検出', () => {
    it('Closed GOP の動画で、冒頭の短いカットも含めてフレーム単位の境界を確定し、カット以外の IDR では区切らない', async () => {
        const f = await createProject('closed-detection', { 'closed.mp4': videos.closed });
        const take = await f.findTake('closed.mp4');
        const { cuts, cutsAnalysis } = await analyzeTakeOnDemand(f.operations, { projectID: f.project.id, sessionID: f.session.id, takeID: take.id });
        expect(cuts.map((cut) => [cut.id, cut.startFrame, cut.endFrame])).toEqual([['cut-0', 0, 10], ['cut-10', 10, 48], ['cut-48', 48, 84], ['cut-84', 84, 132]]);
        expect(cuts[0].startSec).toBe(0);
        expect(cuts.at(-1)!.endSec).toBeCloseTo(132 / 24, 6);
        expect(cutsAnalysis.totalFrames).toBe(132);
        expect(cutsAnalysis.timeBase).toBe('1/12288');
        expect(cutsAnalysis.contentFingerprint).toBe(take.file!.identity.fingerprint);
        // キーフレーム間隔の IDR (34・72・108) も独立復号の境界として記録するが、カットにはしない
        expect(cutsAnalysis.closedGopIdrFrames).toEqual([0, 10, 34, 48, 72, 84, 108]);
    });

    it('Closed GOP の IDR と一致して周囲より大きく突出した切り替えは、変化量が控えめでもカットにし、IDR でない位置では区切らない', async () => {
        // 明るさだけが変わる静止画の切り替え (変化量はおよそ 0.15 で、通常のしきい値 0.16 を下回る)
        const createGrayCut = async (filePath: string, forceKeyFrames: string[]) => {
            await ffmpeg(
                '-f', 'lavfi', '-i', 'color=c=0x404040:s=320x180:r=24:d=1.25', '-f', 'lavfi', '-i', 'color=c=0xB0B0B0:s=320x180:r=24:d=1.25',
                '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v]', '-map', '[v]', '-c:v', 'libx264', '-x264-params', closedGop,
                ...forceKeyFrames, '-video_track_timescale', '12288', filePath,
            );
        };
        const atIdr = path.join(sources, 'gray-at-idr.mp4');
        await createGrayCut(atIdr, ['-force_key_frames', 'expr:eq(n,0)+eq(n,30)']);
        const withoutIdr = path.join(sources, 'gray-without-idr.mp4');
        await createGrayCut(withoutIdr, []);
        const f = await createProject('subtle-idr-cut', { 'at-idr.mp4': atIdr, 'without-idr.mp4': withoutIdr });
        const cutsOf = async (name: string) => {
            const take = await f.findTake(name);
            const { cuts } = await analyzeTakeOnDemand(f.operations, { projectID: f.project.id, sessionID: f.session.id, takeID: take.id });
            return cuts.map((cut) => [cut.startFrame, cut.endFrame]);
        };
        expect(await cutsOf('at-idr.mp4')).toEqual([[0, 30], [30, 60]]);
        expect(await cutsOf('without-idr.mp4')).toEqual([[0, 60]]);
    });

    it('Open GOP の見かけのキーフレームは独立復号の境界とみなさない', async () => {
        const probe = await probeVideo(videos.open);
        expect(probe.closedGopIdrFrames).toEqual([0]);
        expect(probe.packets.filter((packet) => packet.isKey).length).toBeGreaterThan(1);
    });
});

describe('単体カットの書き出し', () => {
    it('Runway のテイクを書き出すときもファイル名にモデルの表示名を使う', async () => {
        const f = await createProject('legacy-runway', { 'closed.mp4': videos.closed });
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            session.takes[0].origin = 'generated';
            session.takes[0].engine = { ...session.draft.engine, engineId: 'runway-unlimited', model: 'seedance-2.0' };
        });
        const result = await f.exportCut('closed.mp4', 1);
        expect(path.basename(result.path)).toBe('Session A_Take01_C1_Seedance2.0.mp4');
    });

    it('両端が Closed GOP の IDR のカットはストリームコピーし、原本の該当フレームと画素ハッシュが完全に一致する', async () => {
        const f = await createProject('lossless', { 'closed.mp4': videos.closed });
        for (const cutNumber of [3, 4]) {
            const result = await f.exportCut('closed.mp4', cutNumber);
            expect(result.method, `C${cutNumber}`).toBe('lossless_copy');
            expect(await frameHashes(result.absolutePath, 0, result.frameCount)).toEqual(await frameHashes(videos.closed, result.cut.startFrame, result.cut.endFrame));
            expect(await countFrames(result.absolutePath)).toBe(result.cut.endFrame - result.cut.startFrame);
            // 映像の枚数の制限で音声の末尾が欠けず、映像の区間の終わりまで音声が続く
            const durations = await streamDurations(result.absolutePath);
            expect(durations.audio, `C${cutNumber}`).toBeGreaterThanOrEqual(durations.video - 0.005);
        }
        expect((await stat(path.join(f.root, f.project.path, '05_Export', 'Cuts', 'Session A_Take01_C3_Manual.mp4'))).size).toBeGreaterThan(0);
    });

    it('表示の回転情報を持つ動画も、フレーム数を検収して無劣化で書き出す', async () => {
        const rotated = path.join(sources, 'rotated.mp4');
        await ffmpeg('-display_rotation', '90', '-i', path.join(sources, 'offset-video.mp4'), '-c', 'copy', rotated);
        const f = await createProject('rotated', { 'rotated.mp4': rotated });
        const result = await f.exportCut('rotated.mp4', 1);
        expect([result.cut.startFrame, result.cut.endFrame, result.method]).toEqual([0, 48, 'lossless_copy']);
        expect(await frameHashes(result.absolutePath, 0, 48)).toEqual(await frameHashes(rotated, 0, 48));
    });

    it('Open GOP の動画のカットは区間全体を再エンコードし、カットと同じフレーム数で書き出す', async () => {
        const f = await createProject('open-gop', { 'open.mp4': videos.open });
        const result = await f.exportCut('open.mp4', 3);
        expect([result.cut.startFrame, result.cut.endFrame]).toEqual([48, 84]);
        expect(result.method).toBe('reencode_crf10');
        expect(await countFrames(result.absolutePath)).toBe(36);
    });

    it('IDR で終わらないカットは端数だけを再エンコードし、内部の Closed GOP 区間は原本と画素が一致する', async () => {
        const f = await createProject('smart-cut', { 'smart.mp4': videos.smart });
        const first = await f.exportCut('smart.mp4', 1);
        expect([first.cut.startFrame, first.cut.endFrame, first.method]).toEqual([0, 40, 'smart_cut']);
        expect(await countFrames(first.absolutePath)).toBe(40);
        expect(await frameHashes(first.absolutePath, 0, 24)).toEqual(await frameHashes(videos.smart, 0, 24));
        const middle = await f.exportCut('smart.mp4', 2);
        expect([middle.cut.startFrame, middle.cut.endFrame, middle.method]).toEqual([40, 100, 'smart_cut']);
        expect(await countFrames(middle.absolutePath)).toBe(60);
        expect(await frameHashes(middle.absolutePath, 8, 56)).toEqual(await frameHashes(videos.smart, 48, 96));
        // 内部の Closed GOP 区間が 24 フレームに満たない短いカットは、区間全体を再エンコードする
        const last = await f.exportCut('smart.mp4', 3);
        expect([last.cut.startFrame, last.cut.endFrame, last.method]).toEqual([100, 132, 'reencode_crf10']);
        expect(await countFrames(last.absolutePath)).toBe(32);
    });

    it('映像と音声の開始時刻がずれていても、映像のシーク位置と音声の位置を原本の区間に合わせる', async () => {
        const f = await createProject('audio-offset', { 'video-delayed.mp4': videos.videoDelayed, 'audio-delayed.mp4': videos.audioDelayed });
        // 映像が 0.2 秒遅れて始まる動画では、映像の 0.2〜2.2 秒が切り出され、1秒から鳴る音は 0.8 秒に来る
        const videoDelayed = await f.exportCut('video-delayed.mp4', 1);
        expect(videoDelayed.method).toBe('lossless_copy');
        expect(await frameHashes(videoDelayed.absolutePath, 0, 48)).toEqual(await frameHashes(videos.videoDelayed, 0, 48));
        expect(Math.abs(await toneOnset(videoDelayed.absolutePath) - 0.8)).toBeLessThan(0.03);
        const secondCut = await f.exportCut('video-delayed.mp4', 2);
        expect(await frameHashes(secondCut.absolutePath, 0, 48)).toEqual(await frameHashes(videos.videoDelayed, 48, 96));
        expect(await toneOnset(secondCut.absolutePath)).toBe(0);
        // 音声が 0.5 秒遅れて始まる動画では、音声の前を無音で埋め、1.5 秒に鳴る音の位置を保つ
        const audioDelayed = await f.exportCut('audio-delayed.mp4', 1);
        expect(audioDelayed.method).toBe('lossless_copy');
        expect(Math.abs(await toneOnset(audioDelayed.absolutePath) - 1.5)).toBeLessThan(0.03);
    });

    it('同じカットの再書き出しは既存のファイルを返し、名前が衝突した別のファイルは壊さずに -02 を付ける', async () => {
        const f = await createProject('idempotent', { 'closed.mp4': videos.closed });
        const first = await f.exportCut('closed.mp4', 2);
        expect(first.isExisting).toBe(false);
        expect(path.basename(first.path)).toBe('Session A_Take01_C2_Manual.mp4');
        const firstIdentity = await identify(first.absolutePath);
        const second = await f.exportCut('closed.mp4', 2);
        expect([second.isExisting, second.path]).toEqual([true, first.path]);
        expect(await identify(first.absolutePath)).toEqual(firstIdentity);
        // 強制指定のときだけ作り直し、同じ名前のまま置き換える
        const forced = await f.exportCut('closed.mp4', 2, true);
        expect([forced.isExisting, forced.path]).toEqual([false, first.path]);
        // YMM4 に配置した手作業のファイルと同じ名前になるカットは、連番を付けて書き出す
        const cutsDirectory = path.join(f.root, f.project.path, '05_Export', 'Cuts');
        await writeFile(path.join(cutsDirectory, 'Session A_Take01_C3_Manual.mp4'), 'handmade');
        const collided = await f.exportCut('closed.mp4', 3);
        expect(path.basename(collided.path)).toBe('Session A_Take01_C3_Manual-02.mp4');
        expect(await readFile(path.join(cutsDirectory, 'Session A_Take01_C3_Manual.mp4'), 'utf8')).toBe('handmade');
        expect((await f.exportCut('closed.mp4', 3)).path).toBe(collided.path);
        const folder = await readJSON(path.join(cutsDirectory, 'R2VStation.Folder.json'), folderSchema);
        const take = await f.findTake('closed.mp4');
        expect(folder.files.map((file) => [file.name, file.derivedFrom?.tool, file.derivedFrom?.identity.fingerprint, file.derivedFrom?.settings]).sort()).toEqual([
            ['Session A_Take01_C2_Manual.mp4', 'cut_export', take.file!.identity.fingerprint, { startFrame: 10, endFrame: 48, method: 'lossless_copy', outputFingerprint: (await identify(forced.absolutePath)).fingerprint }],
            ['Session A_Take01_C3_Manual-02.mp4', 'cut_export', take.file!.identity.fingerprint, { startFrame: 48, endFrame: 84, method: 'lossless_copy', outputFingerprint: (await identify(collided.absolutePath)).fingerprint }],
        ]);
    });

    it('書き出したファイルを利用者が別の動画で上書きしていたら、そのファイルを再利用も置き換えもせずに連番で書き出し直す', async () => {
        const f = await createProject('overwritten-export', { 'closed.mp4': videos.closed });
        const first = await f.exportCut('closed.mp4', 2);
        // 同じファイル ID のまま別の動画で上書きし、作品の走査で来歴の身元が上書き後の内容へ追随した状態にする
        const replacement = await readFile(videos.smart);
        await writeFile(first.absolutePath, replacement);
        await f.sync.scanProject(f.project.path);
        const reused = await f.exportCut('closed.mp4', 2);
        expect([reused.isExisting, path.basename(reused.path)]).toEqual([false, 'Session A_Take01_C2_Manual-02.mp4']);
        expect(await readFile(first.absolutePath)).toEqual(replacement);
        // 強制指定でも、上書きされたファイルは壊さずに、内容が書き出したときのままのファイルだけを置き換える
        await writeFile(reused.absolutePath, replacement);
        await f.sync.scanProject(f.project.path);
        const forced = await f.exportCut('closed.mp4', 2, true);
        expect(path.basename(forced.path)).toBe('Session A_Take01_C2_Manual-03.mp4');
        expect(await readFile(first.absolutePath)).toEqual(replacement);
        expect(await readFile(reused.absolutePath)).toEqual(replacement);
        expect(await frameHashes(forced.absolutePath, 0, 38)).toEqual(await frameHashes(videos.closed, 10, 48));
    });
});

describe('メディア解析キューと作品の走査', () => {
    it('解析キューがカットとタイルを記録し、改名ではカットを保持して、同じパスへ別の動画を上書きするとカットとタイルを外す', async () => {
        const f = await createProject('queue', { 'closed.mp4': videos.closed });
        const queue = createAnalysisQueue(f.operations, f.data);
        expect(await queue.processNext()).toBe(true);
        const analyzed = await f.findTake('closed.mp4');
        expect(analyzed.cuts?.map((cut) => cut.id)).toEqual(['cut-0', 'cut-10', 'cut-48', 'cut-84']);
        expect(analyzed.tile?.name).toBe('closed_tile.jpg');
        const metadata = await readJSON(tileMetadataPath(path.join(f.sessionPath, analyzed.tile!.name)), tileMetadataSchema);
        // タイルの代表フレームはカットの区間内から選び、各カットに1枚以上を割り当てる
        expect(new Set(metadata.frames.map((frame) => frame.cutId))).toEqual(new Set(['cut-0', 'cut-10', 'cut-48', 'cut-84']));
        for (const frame of metadata.frames) {
            const cut = analyzed.cuts!.find((entry) => entry.id === frame.cutId)!;
            expect(frame.frameIndex).toBeGreaterThanOrEqual(cut.startFrame);
            expect(frame.frameIndex).toBeLessThan(cut.endFrame);
        }
        expect(await queue.processNext()).toBe(false);
        // 人のカット評価を付けてから改名しても、同じ映像なのでカットと評価を保持する
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            const take = session.takes[0];
            take.cuts![1].rating = 4;
            // 人が手動で固定した全体評価・旧形式の評価・AI の全体評価も付けておく
            Object.assign(take, { ratings: { video: 5, audio: 2 }, isVideoRatingManual: true, isLegacyRating: true, agentRatings: { video: 4, audio: 1 } });
        });
        await rename(path.join(f.sessionPath, 'closed.mp4'), path.join(f.sessionPath, 'renamed.mp4'));
        await f.sync.scanProject(f.project.path);
        const renamed = await f.findTake('renamed.mp4');
        expect(renamed.cuts?.[1].rating).toBe(4);
        expect([renamed.ratings, renamed.isVideoRatingManual, renamed.agentRatings]).toEqual([{ video: 5, audio: 2 }, true, { video: 4, audio: 1 }]);
        expect(renamed.tile?.name).toBe('renamed_tile.jpg');
        // 同じパス (同じファイル ID) へ別の動画を上書きしたら、旧カット・解析・評価・タイルを別の映像へ引き継がない
        await writeFile(path.join(f.sessionPath, 'renamed.mp4'), await readFile(videos.smart));
        await f.sync.scanProject(f.project.path);
        const overwritten = await f.findTake('renamed.mp4');
        expect(overwritten.id).toBe(renamed.id);
        expect(overwritten.cuts).toBeUndefined();
        expect(overwritten.cutsAnalysis).toBeUndefined();
        expect(overwritten.tile).toBeUndefined();
        expect(overwritten.ratings).toEqual({ video: null, audio: null });
        expect([overwritten.isVideoRatingManual, overwritten.isLegacyRating, overwritten.agentRatings]).toEqual([undefined, undefined, undefined]);
        await expect(stat(path.join(f.sessionPath, 'renamed_tile.jpg'))).rejects.toThrow();
        // 解析し直すと、上書き後の動画の境界とタイルを記録する
        expect(await queue.processNext()).toBe(true);
        const reanalyzed = await f.findTake('renamed.mp4');
        expect(reanalyzed.cuts?.map((cut) => [cut.startFrame, cut.endFrame])).toEqual([[0, 40], [40, 100], [100, 132]]);
        expect(reanalyzed.tile?.name).toBe('renamed_tile.jpg');
    });

    it('解析に失敗したテイクが削除されたら、その再試行の予定を捨てて正本の読み直しを繰り返さない', async () => {
        const f = await createProject('removed-failure', { 'broken.mp4': videos.closed });
        await writeFile(path.join(f.sessionPath, 'broken.mp4'), 'unsupported video');
        await f.sync.scanProject(f.project.path);
        const queue = createAnalysisQueue(f.operations, f.data);
        expect(await queue.processNext()).toBe(true);
        expect(queue.failures.size).toBe(1);
        await rm(path.join(f.sessionPath, 'broken.mp4'));
        await f.sync.scanProject(f.project.path);
        expect(await queue.processNext()).toBe(false);
        expect(queue.failures.size).toBe(0);
    });

    it('オンデマンド解析は、同じパスへ別の動画を置いた直後でも記録済みの古いカットを返さずに解析し直す', async () => {
        const f = await createProject('on-demand-replaced', { 'clip.mp4': videos.closed });
        const take = await f.findTake('clip.mp4');
        const target = { projectID: f.project.id, sessionID: f.session.id, takeID: take.id };
        expect((await analyzeTakeOnDemand(f.operations, target)).cuts).toHaveLength(4);
        // 作品の走査を待たずに、同じファイル ID のまま中身を差し替える
        await writeFile(path.join(f.sessionPath, 'clip.mp4'), await readFile(videos.smart));
        const replaced = await analyzeTakeOnDemand(f.operations, target);
        expect(replaced.cuts.map((cut) => [cut.startFrame, cut.endFrame])).toEqual([[0, 40], [40, 100], [100, 132]]);
        expect(replaced.cutsAnalysis.contentFingerprint).toBe((await identify(path.join(f.sessionPath, 'clip.mp4'))).fingerprint);
    });

    it('検品済みのテイクを別のセッションへ移すと、テイクと AI の採点が参照するルーブリックの版を移動先の同じ内容の版へ付け替える', async () => {
        const f = await createProject('criteria-move', { 'closed.mp4': videos.closed });
        const take = await f.findTake('closed.mp4');
        await analyzeTakeOnDemand(f.operations, { projectID: f.project.id, sessionID: f.session.id, takeID: take.id });
        const criteria = (mustHavePositive: string[]) => ({
            version: 1, updatedAt: '2026-12-08T00:00:00.000Z', isFrozen: true, mustHavePositive, mustAvoidNegative: ['Extra fingers'],
            niceToHavePositive: [], niceToHaveNegative: [], cutExpectations: [],
        });
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            session.qcCriteria = { currentVersion: 1, versions: [criteria(['Character A holds a red umbrella'])] };
            session.takes[0].qcCriteriaVersion = 1;
            session.takes[0].cuts![0].agentReviews = [{ reviewer: 'sol', model: 'gpt-6.2-sol', gate: 'pass', rating: null, memo: '', qcCriteriaVersion: 1, reviewedAt: '2026-12-08T00:00:00.000Z' }];
        });
        // 移動先には同じ版番号で別の基準がある
        const target = await f.operations.createSession(f.project.id, 'Session B');
        await f.operations.changeSession(f.project.id, target.id, (session) => { session.qcCriteria = { currentVersion: 1, versions: [criteria(['Character B waves'])] }; });
        await rename(path.join(f.sessionPath, 'closed.mp4'), path.join(f.root, target.path, 'closed.mp4'));
        await f.sync.scanProject(f.project.path);
        const moved = (await f.operations.openProject(f.project.id)).sessions.find((session) => session.id === target.id)!;
        const movedTake = moved.takes.find((entry) => entry.id === take.id)!;
        expect(moved.qcCriteria?.currentVersion).toBe(1);
        expect(movedTake.qcCriteriaVersion).toBe(2);
        expect(movedTake.cuts![0].agentReviews[0].qcCriteriaVersion).toBe(2);
        expect(moved.qcCriteria?.versions.find((entry) => entry.version === 2)?.mustHavePositive).toEqual(['Character A holds a red umbrella']);
        // 凍結した版を、移動先の未凍結の同じ内容の版へ対応付けたら、移動先の版も凍結する
        const third = await f.operations.createSession(f.project.id, 'Session C');
        await f.operations.changeSession(f.project.id, third.id, (session) => {
            session.qcCriteria = { currentVersion: 1, versions: [{ ...criteria(['Character A holds a red umbrella']), isFrozen: false }] };
        });
        await rename(path.join(f.root, target.path, 'closed.mp4'), path.join(f.root, third.path, 'closed.mp4'));
        await f.sync.scanProject(f.project.path);
        const reused = (await f.operations.openProject(f.project.id)).sessions.find((session) => session.id === third.id)!;
        expect(reused.takes.find((entry) => entry.id === take.id)?.qcCriteriaVersion).toBe(1);
        expect(reused.qcCriteria?.versions.map((entry) => [entry.version, entry.isFrozen])).toEqual([[1, true]]);
    });
});
