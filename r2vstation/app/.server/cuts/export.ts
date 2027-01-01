import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { frameContainerSeconds, probeVideo, seekArgument, type VideoProbe } from '~/.server/cuts/probe';
import { findModelByID, resolveModel } from '~/.server/engines/providers';
import { identify, readJSON, resolveInside, sameFile, serialize, writeJSON } from '~/.server/fs';
import { folderSchema, type FileIdentity, type Folder } from '~/.server/schema';

import type { Operations } from '~/.server/operations';

const execute = promisify(execFile);

/** 単体カットの書き出し方式 */
export type CutExportMethod = 'lossless_copy' | 'smart_cut' | 'reencode_crf10';

/** 単体カットの書き出し結果 */
export type CutExportResult = {
    // 作品ルートからの相対パス (区切りは /)
    path: string;
    method: CutExportMethod;
    frameCount: number;
    // 同じテイク・同じフレーム範囲の既存の書き出しを返したか
    isExisting: boolean;
};

// 内部の Closed GOP 区間をストリームコピーするために必要な最小フレーム数
const MIN_COPY_FRAMES = 24;
// ストリームコピーとスマートカットを適用するコンテナとコーデック (MOV・WebM・VP9・AV1 などは区間全体を再エンコードする)
const STREAM_COPY_EXTENSIONS = new Set(['.mp4', '.m4v']);
const STREAM_COPY_CODECS = new Set(['h264', 'hevc']);
// 端数の再エンコードで元ストリームと同じプロファイルを指定するための対応表
const X264_PROFILES: Record<string, string> = {
    'Constrained Baseline': 'baseline', 'Baseline': 'baseline', 'Main': 'main', 'High': 'high', 'High 10': 'high10', 'High 4:2:2': 'high422', 'High 4:4:4 Predictive': 'high444',
};
const X265_PROFILES: Record<string, string> = { 'Main': 'main', 'Main 10': 'main10' };

/**
 * ffmpeg を実行する。失敗したら stderr を含めて投げる。
 * @param args ffmpeg の引数 (ログ水準の指定を除く)
 * @param signal 中断の合図
 * @returns 標準出力
 */
async function runFFmpeg(args: string[], signal?: AbortSignal): Promise<string> {
    try {
        const { stdout } = await execute('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 256 * 1024 * 1024, signal });
        return stdout;
    } catch (error) {
        // 中断はそのまま伝え、ffmpeg の失敗だけ理由を付けて返す
        if (signal?.aborted === true) throw error;
        const stderr = (error as { stderr?: string }).stderr ?? '';
        throw new Error(`ffmpeg failed: ${stderr.trim() || (error instanceof Error ? error.message : String(error))}`);
    }
}

/**
 * 指定範囲のデコード後のフレームの MD5 を求める。
 * @param filePath 対象の動画
 * @param startFrame 範囲の先頭のフレーム番号
 * @param endFrame 範囲の終端のフレーム番号 (含まない)
 * @param signal 中断の合図
 * @returns 表示順のフレームの MD5
 */
async function decodedFrameHashes(filePath: string, startFrame: number, endFrame: number, signal?: AbortSignal): Promise<string[]> {
    const stdout = await runFFmpeg([
        '-i', filePath, '-map', '0:v:0', '-vf', `select='between(n,${startFrame},${endFrame - 1})'`,
        '-fps_mode', 'passthrough', '-frames:v', String(endFrame - startFrame), '-f', 'framemd5', '-',
    ], signal);
    return stdout.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#')).map((line) => line.split(',').at(-1)!.trim());
}

/**
 * 出力の映像パケットのデータが、原本の Closed GOP の IDR から始まる連続したパケットと完全に一致するか確かめる。
 * シーク先のキーフレームを取り違えた場合や、B フレームの並び替えでパケットが欠けた場合を検出する。
 * @param probe 原本の構造 (パケットのハッシュを含む)
 * @param outputPath ストリームコピーした出力
 * @param startFrame コピーした区間の先頭のフレーム番号 (Closed GOP の IDR)
 * @param frameCount コピーしたフレーム数
 * @param signal 中断の合図
 * @returns 一致しない理由 (一致すれば undefined)
 */
async function verifyCopiedPackets(probe: VideoProbe, outputPath: string, startFrame: number, frameCount: number, signal?: AbortSignal): Promise<string | undefined> {
    const output = await probeVideo(outputPath, { includePacketHashes: true, signal });
    const firstPacket = probe.packetIndexByFrame.get(startFrame)!;
    const expected = probe.packets.slice(firstPacket, firstPacket + frameCount).map((packet) => packet.dataHash);
    const actual = output.packets.map((packet) => packet.dataHash);
    // 比較の両側にハッシュがそろっていなければ、一致とはみなさない
    if (expected.length !== frameCount || actual.length !== frameCount || expected.some((hash, index) => hash === undefined || hash !== actual[index])) {
        return `ストリームコピーした映像のパケットが原本の ${startFrame}〜${startFrame + frameCount - 1} フレーム目と一致しません。`;
    }
    return undefined;
}

/**
 * 区間の表示時間を秒で返す。
 * @param probe 原本の構造
 * @param startFrame 区間の先頭のフレーム番号
 * @param endFrame 区間の終端のフレーム番号 (含まない)
 * @returns 秒数
 */
function rangeDuration(probe: VideoProbe, startFrame: number, endFrame: number): number {
    return probe.frames[endFrame - 1].endSec - probe.frames[startFrame].startSec;
}

/**
 * 区間の端数を、元ストリームと同じ寸法・画素フォーマット・プロファイル・色情報で再エンコードする引数を作る。
 * @param probe 原本の構造
 * @param startFrame 区間の先頭のフレーム番号
 * @param endFrame 区間の終端のフレーム番号 (含まない)
 * @returns 映像のフィルタとエンコーダーの引数
 */
function matchedEncodeArguments(probe: VideoProbe, startFrame: number, endFrame: number): string[] {
    const isHEVC = probe.codecName === 'hevc';
    const profile = (isHEVC ? X265_PROFILES : X264_PROFILES)[probe.profile ?? '']!;
    const sar = probe.sampleAspectRatio === null ? '' : `,setsar=${probe.sampleAspectRatio.replace(':', '/')}`;
    const { range, space, transfer, primaries } = probe.color;
    return [
        '-vf', `select='between(n,${startFrame},${endFrame - 1})',setpts=PTS-STARTPTS${sar}`, '-fps_mode', 'passthrough', '-frames:v', String(endFrame - startFrame),
        '-c:v', isHEVC ? 'libx265' : 'libx264', '-preset', 'slow', '-crf', '10', '-profile:v', profile, '-pix_fmt', probe.pixelFormat!,
        ...range !== null ? ['-color_range', range] : [], ...space !== null ? ['-colorspace', space] : [],
        ...transfer !== null ? ['-color_trc', transfer] : [], ...primaries !== null ? ['-color_primaries', primaries] : [],
        ...isHEVC ? ['-tag:v', 'hvc1', '-x265-params', 'log-level=error'] : [],
        '-video_track_timescale', String(probe.timeBase.denominator),
    ];
}

/**
 * カット区間 [startFrame, endFrame) の映像を3段階の方式のどれかで書き出してから音声を多重化し、出力のフレーム数を検収する。
 * @param probe 原本の構造 (パケットのハッシュを含む)
 * @param source 原本のパス
 * @param startFrame カットの先頭のフレーム番号
 * @param endFrame カットの終端のフレーム番号 (含まない)
 * @param outputPath 一時ファイルの保存先
 * @param workDirectory 端数のエンコードと連結に使う一時フォルダ
 * @param signal 中断の合図
 * @returns 適用した方式
 */
async function renderCut(probe: VideoProbe, source: string, startFrame: number, endFrame: number, outputPath: string, workDirectory: string, signal?: AbortSignal): Promise<CutExportMethod> {
    const frameCount = endFrame - startFrame;
    const idrFrames = new Set(probe.closedGopIdrFrames);
    const audioInput = probe.audio === null ? [] : ['-i', source];
    // 原本の音声は、未シークの第2入力から映像の区間に合わせて1回だけ切り出す
    // シーク済みの入力に原本の絶対時刻で atrim を重ねると、シーク分だけ二重にずれるため
    const audioStart = frameContainerSeconds(probe, startFrame);
    const audioEnd = frameContainerSeconds(probe, endFrame);
    let audio: string[] = [];
    // 音声がない動画と、区間の後から音声が始まる動画では音声を付けない
    if (probe.audio !== null && probe.audio.startSec < audioEnd) {
        const leadingSilence = probe.audio.startSec - audioStart;
        // 映像より音声が遅れて始まる区間では、音声の開始までを無音で埋めて映像との位置を保つ
        const filters = leadingSilence > 0
            ? [`atrim=end=${audioEnd.toFixed(6)}`, 'asetpts=PTS-STARTPTS', `adelay=delays=${Math.round(leadingSilence * probe.audio.sampleRate)}S:all=1`]
            : [`atrim=start=${audioStart.toFixed(6)}:end=${audioEnd.toFixed(6)}`, 'asetpts=PTS-STARTPTS'];
        audio = ['-map', '1:a:0', '-af', filters.join(','), '-c:a', 'aac', '-b:a', '256k'];
    }
    const isCopyable = STREAM_COPY_EXTENSIONS.has(path.extname(source).toLowerCase()) && STREAM_COPY_CODECS.has(probe.codecName);
    const isClosedBoundary = (frame: number) => frame === probe.totalFrames || idrFrames.has(frame);
    // 映像の枚数を -frames:v で確定する処理と音声の多重化を同じ ffmpeg で行うと、映像が終わった時点で音声の末尾まで切れるため、映像だけを先に書き出す
    const videoPath = path.join(workDirectory, 'video.mp4');
    let method: CutExportMethod = 'reencode_crf10';
    // Tier 1: 両端が Closed GOP の IDR (終端は動画の末尾でもよい) なら、区間のパケットが区間内で閉じるので完全にコピーできる
    if (isCopyable && idrFrames.has(startFrame) && isClosedBoundary(endFrame)) {
        method = 'lossless_copy';
        // Closed GOP の IDR へシークすると、先頭のパケットから frameCount 個がそのまま区間になる
        await runFFmpeg([
            '-ss', seekArgument(probe, startFrame), '-i', source,
            '-map', '0:v:0', '-c:v', 'copy', '-frames:v', String(frameCount), '-an', '-sn', '-dn', videoPath,
        ], signal);
        const mismatch = await verifyCopiedPackets(probe, videoPath, startFrame, frameCount, signal);
        if (mismatch !== undefined) throw new Error(`カットを無劣化でコピーできませんでした。${mismatch}`);
    } else {
        const copyStart = probe.closedGopIdrFrames.find((frame) => frame >= startFrame);
        const copyEnd = [...probe.closedGopIdrFrames, probe.totalFrames].filter((frame) => frame <= endFrame).at(-1);
        const hasProfile = probe.pixelFormat !== null && (probe.codecName === 'hevc' ? X265_PROFILES : X264_PROFILES)[probe.profile ?? ''] !== undefined;
        // Tier 2: 内部に24フレーム以上の Closed GOP 区間があり、端数を同じ属性で再エンコードして連結できる場合だけ使う
        // 回転のある動画は再エンコードした端数に表示行列を引き継げないため、区間全体を再エンコードする
        if (isCopyable && hasProfile && probe.isConstantFrameRate && probe.rotation === 0 && copyStart !== undefined && copyEnd !== undefined && copyEnd - copyStart >= MIN_COPY_FRAMES) {
            method = 'smart_cut';
            const parts: { file: string; duration: number }[] = [];
            // 先頭の端数・中央のコピー・末尾の端数を別々の一時 MP4 にし、concat demuxer で結合する
            if (copyStart > startFrame) {
                await runFFmpeg(['-i', source, '-map', '0:v:0', '-an', '-sn', '-dn', ...matchedEncodeArguments(probe, startFrame, copyStart), path.join(workDirectory, 'head.mp4')], signal);
                parts.push({ file: 'head.mp4', duration: rangeDuration(probe, startFrame, copyStart) });
            }
            await runFFmpeg([
                '-ss', seekArgument(probe, copyStart), '-i', source,
                '-map', '0:v:0', '-c:v', 'copy', '-frames:v', String(copyEnd - copyStart), '-an', '-sn', '-dn', path.join(workDirectory, 'middle.mp4'),
            ], signal);
            const mismatch = await verifyCopiedPackets(probe, path.join(workDirectory, 'middle.mp4'), copyStart, copyEnd - copyStart, signal);
            if (mismatch !== undefined) throw new Error(`カットの中央をコピーできませんでした。${mismatch}`);
            parts.push({ file: 'middle.mp4', duration: rangeDuration(probe, copyStart, copyEnd) });
            if (endFrame > copyEnd) {
                await runFFmpeg(['-i', source, '-map', '0:v:0', '-an', '-sn', '-dn', ...matchedEncodeArguments(probe, copyEnd, endFrame), path.join(workDirectory, 'tail.mp4')], signal);
                parts.push({ file: 'tail.mp4', duration: rangeDuration(probe, copyEnd, endFrame) });
            }
            // 各パートの原本の表示尺を明記し、境界のフレームの PTS が衝突して1フレーム重複するのを防ぐ
            const listPath = path.join(workDirectory, 'parts.ffconcat');
            await writeFile(listPath, ['ffconcat version 1.0', ...parts.flatMap((part) => [`file '${part.file}'`, `duration ${part.duration.toFixed(6)}`])].join('\n') + '\n');
            await runFFmpeg(['-f', 'concat', '-i', listPath, '-map', '0:v:0', '-c:v', 'copy', '-video_track_timescale', String(probe.timeBase.denominator), videoPath], signal);
            // 端数と中央でパラメータセットが食い違うと、中央のフレームが壊れたまま枚数だけ合うことがあるため、中央の画素も原本と照合する
            const [expected, actual] = await Promise.all([
                decodedFrameHashes(source, copyStart, copyEnd, signal),
                decodedFrameHashes(videoPath, copyStart - startFrame, copyEnd - startFrame, signal),
            ]);
            if (expected.length !== copyEnd - copyStart || expected.some((hash, index) => hash !== actual[index])) {
                throw new Error(`スマートカットで連結した中央の ${copyStart}〜${copyEnd - 1} フレーム目が原本と一致しません。`);
            }
        } else {
            // Tier 3: 連結の整合を保証できない素材と短い非 IDR カットは、対象フレームだけを視覚的に無劣化な品質で再エンコードする
            await runFFmpeg([
                '-i', source, '-map', '0:v:0', '-an', '-sn', '-dn',
                '-vf', `select='between(n,${startFrame},${endFrame - 1})',setpts=PTS-STARTPTS`, '-fps_mode', 'passthrough', '-frames:v', String(frameCount),
                '-c:v', 'libx264', '-preset', 'slow', '-crf', '10', '-profile:v', 'high', '-pix_fmt', 'yuv420p', videoPath,
            ], signal);
        }
    }
    // 枚数を確定した映像はそのままコピーし、未シークの第2入力から切り出した音声を多重化する
    await runFFmpeg(['-i', videoPath, ...audioInput, '-map', '0:v:0', '-c:v', 'copy', ...audio, '-movflags', '+faststart', outputPath], signal);
    // 出力の映像を最後までデコードしてフレーム数を数える (回転情報を持つ動画では CSV の行末に余分な列が付くため JSON で読む)
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'json', outputPath], { windowsHide: true, signal });
    const decodedCount = Number((JSON.parse(stdout) as { streams: { nb_read_frames?: string }[] }).streams[0]?.nb_read_frames);
    // 方式を黙って切り替えると実装の誤りが隠れるため、フレーム数が合わなければ書き出しを失敗にする
    if (decodedCount !== frameCount) {
        throw new Error(`書き出したカットのフレーム数 (${decodedCount} 枚) が期待するフレーム数 (${frameCount} 枚) と一致しません (方式: ${method})。`);
    }
    return method;
}

/**
 * ファイル名に使えない文字を置き換える。
 * @param name 元の名前
 * @param fallback 空になったときの名前
 * @returns Windows と macOS で使えるファイル名の一部
 */
function safeFileName(name: string, fallback: string): string {
    // eslint-disable-next-line no-control-regex
    const replaced = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim();
    return replaced === '' ? fallback : replaced;
}

/**
 * 書き出し先フォルダの来歴を読む。
 * @param folderPath R2VStation.Folder.json のパス
 * @returns 来歴 (ファイルがなければ空)
 */
async function readFolder(folderPath: string): Promise<Folder> {
    try { return await readJSON(folderPath, folderSchema); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { schemaVersion: 1, files: [] };
    }
}

/**
 * テイクの1カットを、作品の 05_Export/Cuts/ へ単体の MP4 として書き出す。
 * 同じテイク・同じフレーム範囲の書き出しが既にあればそれを返し (force のときだけ作り直して置き換える)、別の内容のファイルと名前が衝突したら -02 からの連番を付ける。
 * @param operations 操作層
 * @param target 書き出すカット
 * @param target.projectID 作品 ID
 * @param target.sessionID セッション ID
 * @param target.takeID テイク ID
 * @param target.cutId カット ID
 * @param target.force 既存の書き出しを作り直すか
 * @param target.signal 中断の合図
 * @returns 書き出したファイルと方式
 */
export async function exportTakeCut(operations: Operations, target: {
    projectID: string;
    sessionID: string;
    takeID: string;
    cutId: string;
    force?: boolean;
    signal?: AbortSignal;
}): Promise<CutExportResult> {
    const { signal } = target;
    const root = operations.config.projectsRoot;
    const { project, sessions } = await operations.openProject(target.projectID, { includeTileMetadata: false });
    const session = sessions.find((entry) => entry.id === target.sessionID);
    if (session === undefined) throw new Error('セッションが見つかりません。');
    const take = session.takes.find((entry) => entry.id === target.takeID);
    if (take === undefined || take.status === 'deleted' || take.path === undefined || take.file === undefined) throw new Error('テイクが見つかりません。一覧を読み直してください。');
    const cutIndex = take.cuts?.findIndex((cut) => cut.id === target.cutId) ?? -1;
    if (take.cuts === undefined || take.cutsAnalysis === undefined || cutIndex < 0) throw new Error(`テイク ${take.number} のカットが見つかりません。カット解析の完了を待ってから一覧を読み直してください。`);
    const { startFrame, endFrame } = take.cuts[cutIndex];
    const source = await resolveInside(root, take.path);
    const sourceIdentity = await identify(source);
    // カット解析の後に動画が差し替わっていたら、別の映像の境界で切り出さない
    if (sourceIdentity.fingerprint !== take.cutsAnalysis.contentFingerprint) {
        throw new Error(`テイク ${take.number} の動画がカット解析の後に変わりました。解析し直されるまで待ってから書き出してください。`);
    }
    const projectDirectory = await resolveInside(root, project.path);
    const directory = await resolveInside(root, path.join(project.path, '05_Export', 'Cuts'));
    const folderPath = path.join(directory, 'R2VStation.Folder.json');
    // 生成テイクはモデルのファイル名用の表示名、手動のテイクは取り込み元のモデル名か Manual をファイル名に使う
    let modelLabel = take.runwaySource?.model ?? 'Manual';
    if (take.engine !== undefined) {
        // 提供元の廃止後も同じモデルのファイル名を使い、モデル自体がなければ ID を残す
        try { modelLabel = resolveModel(take.engine).model.fileLabel; }
        catch { modelLabel = findModelByID(take.engine.model)?.fileLabel ?? take.engine.model; }
    }
    const baseName = `${safeFileName(session.name, 'Session')}_Take${String(take.number).padStart(2, '0')}_C${cutIndex + 1}_${safeFileName(modelLabel, 'Manual')}`;
    const candidateName = (number: number) => `${baseName}${number === 1 ? '' : `-${String(number).padStart(2, '0')}`}.mp4`;
    const relative = (filePath: string) => path.relative(root, filePath).split(path.sep).join('/');

    /**
     * フォルダの来歴から、同じ動画の同じフレーム範囲を書き出したファイルのうち、書き出したときの内容のまま残っているものを探す。
     * 書き出した後にファイルを改名しても、作品の走査が来歴の名前を追随させるので同じ書き出しとして見つかる。
     * 作品の走査は同じファイル ID への上書きにも身元の指紋を追随させるため、書き出したときの出力の指紋 (settings.outputFingerprint) と今の内容を照合し、利用者が別の動画で上書きしたファイルは再利用も置き換えもしない。
     * @param folder 書き出し先の来歴
     * @returns 既存の書き出しのパス・記録・方式 (なければ undefined)
     */
    const findExisting = async (folder: Folder) => {
        for (const record of folder.files) {
            const settings = record.derivedFrom?.settings;
            if (record.derivedFrom?.tool !== 'cut_export' || record.derivedFrom.identity.fingerprint !== sourceIdentity.fingerprint || settings?.startFrame !== startFrame || settings.endFrame !== endFrame) continue;
            const filePath = path.join(directory, record.name);
            let identity: FileIdentity | undefined;
            try { identity = await identify(filePath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            if (identity !== undefined && sameFile(identity, record.identity) && identity.fingerprint === settings.outputFingerprint) return { filePath, record, method: settings.method as CutExportMethod };
        }
        return undefined;
    };
    if (target.force !== true) {
        const existing = await findExisting(await readFolder(folderPath));
        if (existing !== undefined) return { path: relative(existing.filePath), method: existing.method, frameCount: endFrame - startFrame, isExisting: true };
    }
    const probe = await probeVideo(source, { includePacketHashes: true, signal });
    // 解析時と総フレーム数が違えば、記録したカットのフレーム番号が今の動画と対応しない
    if (probe.totalFrames !== take.cutsAnalysis.totalFrames) {
        throw new Error(`テイク ${take.number} の総フレーム数 (${probe.totalFrames} 枚) がカット解析の記録 (${take.cutsAnalysis.totalFrames} 枚) と一致しません。`);
    }
    await mkdir(directory, { recursive: true });
    await mkdir(path.join(operations.dataDirectory, 'cache'), { recursive: true });
    const workDirectory = await mkdtemp(path.join(operations.dataDirectory, 'cache', 'cut-export-'));
    // 書き出し先と同じフォルダの隠しファイルに書き、検収後に同じボリューム内でアトミックに配置する
    const temporary = path.join(directory, `.r2vtmp-${randomUUID()}.mp4`);
    try {
        const method = await renderCut(probe, source, startFrame, endFrame, temporary, workDirectory, signal);
        // 作品の走査がフォルダの来歴を書き戻すのと競合しないよう、作品フォルダと来歴の順にロックする
        return await serialize(projectDirectory, () => serialize(folderPath, async () => {
            const folder = await readFolder(folderPath);
            const existing = await findExisting(folder);
            // 書き出しの間に同じカットが別の要求で書き出されていたら、そちらを返す
            if (existing !== undefined && target.force !== true) return { path: relative(existing.filePath), method: existing.method, frameCount: endFrame - startFrame, isExisting: true };
            let filePath = existing?.filePath;
            if (filePath !== undefined) {
                // 作り直しは同じ名前のまま置き換え、YMM4 に配置したパスを保つ
                try { await rename(temporary, filePath); }
                catch (error) {
                    const code = (error as NodeJS.ErrnoException).code ?? '';
                    if (['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw new Error(`${path.basename(filePath)} を別のアプリが開いているため置き換えられません。ファイルを閉じてから書き出し直してください。`);
                    throw error;
                }
            } else {
                // 別のテイク・別のフレーム範囲・手動で置いたファイルとは、既存の YMM4 の配置素材を壊さないよう名前を分ける
                for (let number = 1; filePath === undefined; number += 1) {
                    const candidate = path.join(directory, candidateName(number));
                    try { await link(temporary, candidate); filePath = candidate; }
                    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
                }
            }
            folder.files = folder.files.filter((file) => file !== existing?.record);
            const exported = await identify(filePath);
            folder.files.push({
                identity: exported, name: path.basename(filePath),
                derivedFrom: {
                    identity: sourceIdentity, name: take.file!.name, tool: 'cut_export',
                    settings: { startFrame, endFrame, method, outputFingerprint: exported.fingerprint }, createdAt: new Date().toISOString(),
                },
            });
            await writeJSON(folderPath, folderSchema, folder);
            operations.sync.notify();
            return { path: relative(filePath), method, frameCount: endFrame - startFrame, isExisting: false };
        }));
    } finally {
        await rm(temporary, { force: true });
        await rm(workDirectory, { recursive: true, force: true });
    }
}
