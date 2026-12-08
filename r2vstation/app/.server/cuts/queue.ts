import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { listSessions } from '~/.server/catalog';
import { analyzeCuts, CUT_ANALYZER_VERSION, toTakeCuts } from '~/.server/cuts/detector';
import { identify, readJSON, resolveInside, sameFile, serialize, videoExtensions, writeJSON } from '~/.server/fs';
import { importDigest } from '~/.server/generation';
import { recomputeDerivedRatings } from '~/.server/ratings';
import { sessionSchema, type Session, type Take, type TakeCut, type TakeCutsAnalysis } from '~/.server/schema';
import { TileGenerator, type GeneratedTile } from '~/.server/tiles';
import { tileMetadataPath, tileMetadataSchema } from '~/.server/tiles/metadata';

import type { Operations } from '~/.server/operations';
import type { LeaderService, LeaderServiceContext } from '~/.server/services';

/** テイクに不足しているメディア解析 */
type AnalysisNeeds = { needsCuts: boolean; needsTile: boolean };

/** 解析するテイクの所在 */
type AnalysisTarget = {
    projectDirectory: string;
    sessionID: string;
    sessionDirectory: string;
    take: Take;
};

// 連続して解析するときに、Session.json の書き込み (と画面への変更通知) を間引く間隔
const WRITE_INTERVAL_MS = 2000;
// 変更通知が続けて届いたときに、正本の読み直しをまとめる待ち時間
const WAKE_DEBOUNCE_MS = 500;
// 変更通知も再試行の予定もないときに、念のため正本を見直す間隔
const IDLE_RESCAN_MS = 60000;

/**
 * テイクに不足しているカット解析とタイル画像を判定する。
 * 解析の規則の版が古いだけのカットは、評価・メモ・AI の採点が記録されていれば自動では解析し直さない。
 * @param take 対象のテイク
 * @returns カット解析とタイル画像のそれぞれが必要か
 */
function analysisNeeds(take: Take): AnalysisNeeds {
    const file = take.file;
    if (take.status !== 'completed' || file === undefined || file.isIdentityPending === true || !videoExtensions.has(path.extname(file.name).toLowerCase())) {
        return { needsCuts: false, needsTile: false };
    }
    const analysis = take.cutsAnalysis;
    const isCurrentContent = analysis !== undefined && (take.cuts?.length ?? 0) > 0 && analysis.contentFingerprint === file.identity.fingerprint;
    const isOutdated = analysis !== undefined && analysis.analyzerVersion < CUT_ANALYZER_VERSION;
    const hasReviewData = take.cuts?.some((cut) => cut.rating !== null || cut.memo !== '' || cut.agentRating !== null || cut.agentReviews.length > 0) === true;
    return { needsCuts: !isCurrentContent || (isOutdated && !hasReviewData), needsTile: take.tile === undefined };
}

/**
 * セッションのロックの中でテイクを読み、変更があれば Session.json を書き戻す。
 * 作品の走査と同じく、作品フォルダ → Session.json の順にロックする。
 * @param projectDirectory 作品の絶対パス
 * @param sessionID セッション ID
 * @param takeID テイク ID
 * @param change テイクを書き換える処理 (false を返すと保存しない)
 * @returns 書き換え後のテイクと、保存したか (テイクが見つからなければ undefined)
 */
async function updateTake(
    projectDirectory: string, sessionID: string, takeID: string,
    change: (take: Take, session: Session, sessionDirectory: string) => Promise<void | false>,
): Promise<{ take: Take; isWritten: boolean } | undefined> {
    return serialize(projectDirectory, async () => {
        const matches = (await listSessions(projectDirectory)).filter((entry) => entry.data.id === sessionID);
        // ID が重複している間は、どちらのセッションへ書くべきか決まらない
        if (matches.length !== 1) throw new Error(matches.length === 0 ? 'セッションが見つかりません。' : 'セッションの ID が重複しています。一覧を読み直してから操作してください。');
        const filePath = path.join(matches[0].path, 'Session.json');
        return serialize(filePath, async () => {
            const session = await readJSON(filePath, sessionSchema);
            const take = session.takes.find((entry) => entry.id === takeID);
            if (take === undefined) return undefined;
            if (await change(take, session, matches[0].path) === false) return { take, isWritten: false };
            await writeJSON(filePath, sessionSchema, session);
            return { take, isWritten: true };
        });
    });
}

/**
 * テイクの動画をロックの外で解析し、セッションのロックの中で動画の指紋を照合してからカットとタイルを記録する。
 * @param operations 操作層
 * @param target 解析するテイク
 * @param needs 実行する解析
 * @param options タイルの一時保存先、書き込み前の待機、中断の合図
 * @returns 書き換え後のテイクと、保存したか
 */
async function analyzeTake(operations: Operations, target: AnalysisTarget, needs: AnalysisNeeds, options: {
    dataDirectory: string;
    beforeWrite?: () => Promise<void>;
    signal?: AbortSignal;
}): Promise<{ take: Take; isWritten: boolean } | undefined> {
    const root = operations.config.projectsRoot;
    const file = target.take.file!;
    const source = await resolveInside(root, path.relative(root, path.join(target.sessionDirectory, file.name)));
    const sourceIdentity = await identify(source);
    // 記録と違う動画が置かれていれば、作品の走査で記録が更新されるのを待つ
    if (!sameFile(sourceIdentity, file.identity) || sourceIdentity.fingerprint !== file.identity.fingerprint) {
        throw new Error('解析を始める前に動画が変わりました。更新された動画で解析し直します。');
    }
    // 重い解析とタイルの描画は作品のロックを保持せずに行う
    const analysis = await analyzeCuts(source, options.signal);
    let temporary: string | undefined;
    let generated: GeneratedTile | undefined;
    // タイルを作れなくてもカットの記録は保存し、タイルの失敗は書き込みの後で呼び出し元へ返す
    let tileError: unknown;
    try {
        if (needs.needsTile) {
            const cache = path.join(options.dataDirectory, 'cache/tiles');
            await mkdir(cache, { recursive: true });
            temporary = await mkdtemp(path.join(cache, 'tile-'));
            try { generated = await TileGenerator.generate(source, path.join(temporary, 'tile.jpg'), analysis, options.signal); }
            catch (error) {
                options.signal?.throwIfAborted();
                tileError = error;
            }
        }
        await options.beforeWrite?.();
        options.signal?.throwIfAborted();
        const result = await updateTake(target.projectDirectory, target.sessionID, target.take.id, async (take, session, directory) => {
            if (take.file === undefined || take.status !== 'completed') return false;
            const current = await resolveInside(root, path.relative(root, path.join(directory, take.file.name)));
            const currentIdentity = await identify(current);
            // 解析中に同じパスへ別の動画が置かれたら、別の映像のカットやタイルを記録しない
            if (!sameFile(currentIdentity, sourceIdentity) || currentIdentity.fingerprint !== sourceIdentity.fingerprint) {
                throw new Error('解析中に動画が変わりました。更新された動画で解析し直します。');
            }
            let hasChanged = false;
            // 解析中に評価が付いた古い版のカットは、解析し直した境界で上書きしない
            if (needs.needsCuts && analysisNeeds(take).needsCuts) {
                Object.assign(take, toTakeCuts(analysis, currentIdentity.fingerprint));
                recomputeDerivedRatings(take, session.kind);
                hasChanged = true;
            }
            try {
                if (generated !== undefined && take.tile === undefined) {
                    const destination = path.join(path.dirname(current), path.parse(current).name + '_tile.jpg');
                    const staged = path.join(path.dirname(destination), `.r2vtmp-${randomUUID()}.jpg`);
                    try {
                        await copyFile(generated.outputPath, staged, constants.COPYFILE_EXCL);
                        try { await link(staged, destination); }
                        catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                            // 配置だけ済んだタイルは同じ内容なら引き継ぎ、別内容のファイルは保持する
                            const [placed, expected] = await Promise.all([importDigest(destination), importDigest(staged)]);
                            if (placed.size !== expected.size || placed.sha256 !== expected.sha256) throw new Error('同名のタイル画像があります。画像の名前を確認してください。');
                        }
                    } finally { await rm(staged, { force: true }); }
                    // 描画に使ったフレーム情報を保存し、画面へ実際の時刻とカットを返す
                    const metadataPath = tileMetadataPath(destination);
                    await serialize(metadataPath, () => writeJSON(metadataPath, tileMetadataSchema, generated!.metadata));
                    take.tile = { name: path.relative(directory, destination).split(path.sep).join('/'), identity: await identify(destination) };
                    hasChanged = true;
                }
            } catch (error) {
                tileError = error;
            }
            // 解析に成功したら、以前の失敗の表示を消す (manual-tile はタイル生成を投入処理が担っていた頃の記録)
            if (tileError === undefined && take.job?.error !== undefined && ['media-analysis', 'manual-tile'].includes(take.job.error.step)) {
                delete take.job.error;
                hasChanged = true;
            }
            return hasChanged ? undefined : false;
        });
        if (tileError !== undefined) throw tileError;
        return result;
    } finally {
        if (temporary !== undefined) await rm(temporary, { recursive: true, force: true });
    }
}

/**
 * 1本のテイクのカット解析をその場で実行し、カットを返す。カット解析が最新なら解析せずに返す。
 * 画面の書き出しや MCP の検品で、キューの順番を待たずにカットが必要なときに呼ぶ。
 * @param operations 操作層
 * @param target 解析するテイク
 * @param target.projectID 作品 ID
 * @param target.sessionID セッション ID
 * @param target.takeID テイク ID
 * @param target.signal 中断の合図
 * @returns テイクのカットと解析メタデータ
 */
export async function analyzeTakeOnDemand(operations: Operations, target: {
    projectID: string;
    sessionID: string;
    takeID: string;
    signal?: AbortSignal;
}): Promise<{ cuts: TakeCut[]; cutsAnalysis: TakeCutsAnalysis }> {
    const root = operations.config.projectsRoot;
    const project = (await operations.listProjects()).projects.find((entry) => entry.id === target.projectID);
    if (project === undefined) throw new Error('作品が見つかりません。');
    const projectDirectory = await resolveInside(root, project.path);
    /**
     * 作品の正本から、解析するセッションとテイクを読む。
     * @returns セッションと、ファイルのある動画のテイク
     */
    const readTake = async () => {
        const session = (await listSessions(projectDirectory)).find((entry) => entry.data.id === target.sessionID);
        if (session === undefined) throw new Error('セッションが見つかりません。');
        const take = session.data.takes.find((entry) => entry.id === target.takeID);
        if (take?.file === undefined || take.status !== 'completed') throw new Error('解析できる動画のテイクが見つかりません。一覧を読み直してください。');
        if (!videoExtensions.has(path.extname(take.file.name).toLowerCase())) throw new Error(`テイク ${take.number} は動画ではないため、カットを解析できません。`);
        return { session, take: take as Take & { file: NonNullable<Take['file']> } };
    };
    let { session, take } = await readTake();
    const current = await identify(await resolveInside(root, path.relative(root, path.join(session.path, take.file.name))));
    // 差し替えの直後で作品の走査が追いついていなければ、走査して記録を今の動画に合わせてから、記録済みのカットを使えるか判定する
    if (!sameFile(current, take.file.identity) || current.fingerprint !== take.file.identity.fingerprint) {
        await operations.sync.scanProject(project.path, true);
        ({ session, take } = await readTake());
    }
    let analyzed: Take = take;
    if (analysisNeeds(take).needsCuts) {
        const result = await analyzeTake(operations, { projectDirectory, sessionID: session.data.id, sessionDirectory: session.path, take }, { needsCuts: true, needsTile: false }, {
            dataDirectory: operations.dataDirectory, signal: target.signal,
        });
        if (result === undefined) throw new Error('解析中にテイクが削除されました。一覧を読み直してください。');
        if (result.isWritten) operations.sync.notify();
        analyzed = result.take;
    }
    if (analyzed.cuts === undefined || analyzed.cutsAnalysis === undefined) throw new Error(`テイク ${take.number} のカットを解析できませんでした。動画が変わっていないか確認してください。`);
    return { cuts: analyzed.cuts, cutsAnalysis: analyzed.cutsAnalysis };
}

/**
 * リーダーのプロセスで、カット解析とタイル画像が不足している動画テイクを1本ずつ順番に解析する常駐処理。
 * 既存作品の数百本のテイクを一斉にデコードしないよう1並列に限り、直前に開いていたセッションの採用候補 → 同じセッションの不採用 → ほかのセッションの順に進める。
 * 解析は再試行すれば済むため、リーダーの交代を待たせない (isBusy を返さない)。
 */
export class MediaAnalysisQueue implements LeaderService {
    private operations?: Operations;
    private context?: LeaderServiceContext;
    private abort?: AbortController;
    private loop?: Promise<void>;
    private resolveWait?: () => void;
    private isDirty = false;
    private lastWriteAt = 0;
    // 同じ動画の失敗は間隔と回数で抑え、ファイルの差し替えと再起動では再試行する
    private readonly failures = new Map<string, { fingerprint: string; attempts: number; retryAt: number }>();

    /** 変更通知を受けて、待機中の解析ループを起こす。 */
    private readonly wake = () => {
        this.isDirty = true;
        this.resolveWait?.();
    };

    /**
     * リーダーになったときに解析ループを開始する。
     * @param context リーダーの常駐処理が共有する処理
     */
    start(context: LeaderServiceContext): void {
        this.context = context;
        this.operations = context.operations;
        this.abort = new AbortController();
        context.sync.events.on('change', this.wake);
        this.loop = this.run(this.abort.signal);
        console.log('Media analysis queue started: 1');
    }

    /** リーダーを降りるときに、実行中の ffmpeg を止めて解析ループを終了する。 */
    async stop(): Promise<void> {
        this.abort?.abort();
        this.context?.sync.events.off('change', this.wake);
        this.resolveWait?.();
        await this.loop;
        console.log('Media analysis queue stopped: 0');
    }

    /**
     * 解析するテイクがなくなるまで1本ずつ解析し、なくなったら変更通知か再試行の時刻まで待つ。
     * @param signal 停止の合図
     */
    private async run(signal: AbortSignal): Promise<void> {
        while (!signal.aborted) {
            this.isDirty = false;
            let hasProcessed = false;
            try { hasProcessed = await this.processNext(signal); }
            catch (error) { if (!signal.aborted) console.error('Media analysis queue failed', error); }
            if (signal.aborted) break;
            if (hasProcessed) continue;
            // 待機の前に届いた通知は、待たずにもう一度正本を読み直す
            if (!this.isDirty) {
                const retryAt = Math.min(...[...this.failures.values()].map((failure) => failure.retryAt));
                const waitMs = Math.min(IDLE_RESCAN_MS, Math.max(0, retryAt - Date.now()));
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, waitMs);
                    this.resolveWait = () => { clearTimeout(timer); resolve(); };
                });
                this.resolveWait = undefined;
            }
            // 生成の進行などで続けて届く通知は、少し待ってまとめて読み直す
            await delay(WAKE_DEBOUNCE_MS, undefined, { signal }).catch(() => {});
        }
    }

    /**
     * 全作品から解析が必要な動画テイクを集め、優先順に並べる。
     * @returns 優先順の解析対象と、それぞれに必要な解析
     */
    private async collect(): Promise<(AnalysisTarget & { needs: AnalysisNeeds })[]> {
        const operations = this.operations!;
        const { lastSessionID } = await operations.readUIState();
        const candidates: (AnalysisTarget & { needs: AnalysisNeeds; rank: number })[] = [];
        for (const project of (await operations.listProjects()).projects) {
            const projectDirectory = await resolveInside(operations.config.projectsRoot, project.path);
            for (const session of await listSessions(projectDirectory)) {
                if (session.data.kind !== 'video') continue;
                for (const take of session.data.takes) {
                    const needs = analysisNeeds(take);
                    if (!needs.needsCuts && !needs.needsTile) continue;
                    const isRejected = take.file!.name.startsWith('Rejected/');
                    const rank = session.data.id === lastSessionID ? (isRejected ? 1 : 0) : 2;
                    candidates.push({ projectDirectory, sessionID: session.data.id, sessionDirectory: session.path, take, needs, rank });
                }
            }
        }
        // 同じ順位では、画面にタイルがまだ出ていない新しいテイクを先に解析する
        return candidates.sort((left, right) => left.rank - right.rank || Number(right.needs.needsTile) - Number(left.needs.needsTile) || right.take.createdAt.localeCompare(left.take.createdAt));
    }

    /**
     * 優先順で最初の解析対象を1本だけ解析する。
     * @param signal 停止の合図
     * @returns 解析を試みたテイクがあれば true
     */
    private async processNext(signal?: AbortSignal): Promise<boolean> {
        const now = Date.now();
        const candidates = await this.collect();
        // 解析の対象から外れたテイク (削除・解析済み・画像) の失敗の記録を残すと、待機時間の計算で過去の再試行時刻を拾って全走査を繰り返すため捨てる
        const candidateIDs = new Set(candidates.map(({ take }) => take.id));
        for (const takeID of this.failures.keys()) {
            if (!candidateIDs.has(takeID)) this.failures.delete(takeID);
        }
        const next = candidates.find(({ take }) => {
            const failure = this.failures.get(take.id);
            return failure === undefined || failure.fingerprint !== take.file!.identity.fingerprint || now >= failure.retryAt;
        });
        if (next === undefined) return false;
        const { take } = next;
        const fingerprint = take.file!.identity.fingerprint;
        try {
            const result = await analyzeTake(this.operations!, next, next.needs, {
                dataDirectory: this.context?.dataDirectory ?? this.operations!.dataDirectory,
                beforeWrite: async () => { await delay(Math.max(0, this.lastWriteAt + WRITE_INTERVAL_MS - Date.now()), undefined, { signal }); },
                signal,
            });
            this.failures.delete(take.id);
            if (result?.isWritten === true) {
                this.lastWriteAt = Date.now();
                this.operations!.sync.notify();
            } else {
                // 記録を変えられなかったテイクを、次の走査ですぐに選び直し続けないようにする
                this.failures.set(take.id, { fingerprint, attempts: 0, retryAt: Date.now() + IDLE_RESCAN_MS });
            }
        } catch (error) {
            if (signal?.aborted === true) return true;
            const previous = this.failures.get(take.id);
            const attempts = (previous?.fingerprint === fingerprint ? previous.attempts : 0) + 1;
            // 失敗しても動画は保持し、3回目以降は再起動かファイルの差し替えを待つ
            this.failures.set(take.id, { fingerprint, attempts, retryAt: attempts >= 3 ? Number.POSITIVE_INFINITY : Date.now() + (attempts === 1 ? 30000 : 120000) });
            const reason = error instanceof Error ? error.message : String(error);
            const message = attempts >= 3 ? `${reason} 動画の解析に3回失敗したため停止しました。動画を差し替えるか、サーバーを再起動すると再試行できます。` : reason;
            const result = await updateTake(next.projectDirectory, next.sessionID, take.id, async (current) => {
                if (current.file === undefined) return false;
                current.job = { ...current.job, error: { step: 'media-analysis', message } };
            });
            if (result?.isWritten === true) this.operations!.sync.notify();
        }
        return true;
    }
}
