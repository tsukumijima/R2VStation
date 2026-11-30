import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import sharp from 'sharp';

import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities, imageModels, isImageEngine, selectNextTakes } from '~/.server/engines/capabilities';
import { HiggsfieldAdapter } from '~/.server/engines/higgsfield';
import { SubmissionUnknownError } from '~/.server/engines/modelark';
import { modelarkTokenPrice } from '~/.server/engines/pricing';
import { prepareReferences, ReferenceDelivery } from '~/.server/engines/references';
import { RunwayError } from '~/.server/engines/runway';
import { drainFileOperations, identify, resolveInside, sameFile, serialize, videoExtensions, writeJSON } from '~/.server/fs';
import { generationGroup } from '~/.server/schema';
import { TileGenerator } from '~/.server/tiles';
import { tileMetadataPath, tileMetadataSchema } from '~/.server/tiles/metadata';

import type { EngineAdapter, SubmissionReceipt } from '~/.server/engines/adapter';
import type { Operations } from '~/.server/operations';

type GenerationEntry = Awaited<ReturnType<Operations['listGenerationTakes']>>[number];

/** server.js が所有する投入処理。正本を読み、投入からタイルの取り込みまで進める。 */
export class GenerationRunner {
    readonly id = randomUUID();
    // 既存のジョブを終えて本番へ引き継ぐ間は、待ち行列から新しい投入を始めない
    shouldYield = false;
    private readonly abort = new AbortController();
    private readonly running = new Map<string, Promise<void>>();
    private timer?: ReturnType<typeof setTimeout>;
    private tick?: Promise<void>;
    private materialTick?: Promise<void>;
    private readonly pollRetryAt = new Map<string, number>();
    private readonly pollFailures = new Map<string, number>();
    private readonly downloadFailures = new Map<string, number>();
    private readonly preparationFailures = new Map<string, number>();
    private readonly tileFailures = new Map<string, { identity: string; attempts: number; retryAt: number }>();
    private readonly awaitingReceipts = new Set<Promise<void>>();
    private isStopping = false;

    /**
     * @param operations プロセスで共有する操作層
     * @param dataDirectory 一時ダウンロードとキャッシュの置き場
     */
    constructor(private readonly operations: Operations, private readonly dataDirectory: string) {}

    /** 起動時に未確定の投入を区別し、既存ジョブの完了待ちを再開する。
     * @param enableReconciliation 取り込みの回収後にファイル走査を始める処理
     */
    async start(enableReconciliation?: () => Promise<void>): Promise<void> {
        const beforeScan = await this.operations.listGenerationTakes();
        const directories = new Map<string, Set<string>>();
        for (const { sessionID, directory } of beforeScan) {
            if (!directories.has(sessionID)) directories.set(sessionID, new Set());
            directories.get(sessionID)!.add(directory);
        }
        for (const entry of beforeScan.filter(({ take, sessionID }) => take.pendingImport && directories.get(sessionID)?.size === 1)) {
            try { await this.completeImport(entry, entry.take.id); }
            catch (error) { console.error('Pending import recovery failed', error); }
        }
        await enableReconciliation?.();
        const entries = await this.operations.listGenerationTakes();
        await this.operations.initializeBudget();
        for (const entry of entries) {
            if (entry.take.groupIndex && entry.take.groupIndex !== 1) continue;
            const adapter = this.operations.adapters.find((item) => item.id === entry.take.engine?.engineId);
            if (entry.take.job?.engineJobId) {
                await adapter?.confirmSubmission?.(entry.take.id, entry.take.job.engineJobId).catch((error) => console.error('Submission cleanup failed', error));
            }
            if (entry.take.status === 'preparing') {
                await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                    const take = session.takes.find((item) => item.id === entry.take.id);
                    if (take?.status !== 'preparing') return false;
                    for (const member of generationGroup(session, take)) member.status = 'queued';
                });
                continue;
            }
            // 受付結果を保存できなかった投入は自動再送せず、二重課金を避ける
            if (entry.take.status === 'submitting' && !entry.take.job?.engineJobId) {
                let recoveryError: unknown;
                // Runway は投入前に記録したセッションだけを照合し、生成ボタンを再度押さない
                try {
                    const recovered = await adapter?.recoverSubmission?.(entry.take.id, this.abort.signal, entry.take);
                    if (recovered) {
                        await this.recordReceipt(entry, adapter!, recovered);
                        continue;
                    }
                } catch (error) {
                    // Runway のクリック前の記録が残っている場合は、受付の照合を待たず準備から再開する
                    if (error instanceof RunwayError && error.step === 'ready' && !error.isSubmissionUnknown) {
                        await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                            const take = session.takes.find((item) => item.id === entry.take.id)!;
                            for (const member of generationGroup(session, take)) {
                                member.status = 'queued';
                                if (member.job) delete member.job.error;
                            }
                        });
                        continue;
                    }
                    console.error('Submission recovery failed', error);
                    recoveryError = error;
                }
                await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                    const take = session.takes.find((item) => item.id === entry.take.id)!;
                    if (take.status !== 'submitting' || take.job?.engineJobId) return false;
                    take.job = { ...take.job, error: {
                        step: 'submit-unknown',
                        message: recoveryError instanceof Error ? recoveryError.message : '投入の途中でサーバーが終了し、受付結果を確認できません。エンジン側の履歴を確認してください。',
                        screenshot: recoveryError instanceof RunwayError ? recoveryError.screenshot : undefined,
                    } };
                    for (const member of generationGroup(session, take)) member.job = take.job;
                });
            }
        }
        console.log(`Generation runner started: 1 (${this.id})`);
        this.schedule();
    }

    /** 前の走査が終わってから次の走査を予約する。 */
    private schedule(): void {
        if (this.isStopping) return;
        this.timer = setTimeout(() => {
            this.tick = this.dispatch().catch((error) => console.error('Generation dispatch failed', error));
            void this.tick.finally(() => this.schedule());
        }, 1000);
    }

    /** 全作品から投入候補と再開対象を選び、1テイクにつき1つの処理を起動する。 */
    private async dispatch(): Promise<void> {
        // 素材ツールの更新は動画生成とは独立に進め、前の更新が終わったら次を開始する
        if (!this.materialTick) {
            this.materialTick = this.operations.materials.refresh().catch((error) => console.error('Material refresh failed', error))
                .finally(() => { this.materialTick = undefined; });
        }
        const allEntries = await this.operations.listGenerationTakes();
        const entries = allEntries.filter(({ take }) => !take.groupIndex || take.groupIndex === 1);
        const unfinishedGroups = new Set(allEntries.filter(({ take }) => take.groupID && take.status === 'generating').map(({ take }) => take.groupID));
        // 手動追加も、生成した動画と同じタイル生成の待ち行列に入れる
        for (const entry of entries.filter(({ take }) => take.status === 'completed' && take.file && !take.file.isIdentityPending && !take.tile && videoExtensions.has(path.extname(take.file.name).toLowerCase()))) {
            if (this.isStopping || this.shouldYield || this.running.has(entry.take.id)) continue;
            const failure = this.tileFailures.get(entry.take.id);
            // ファイルの差し替えと再起動では再試行でき、同じ動画の失敗は間隔と回数で抑える
            if (failure && failure.identity === JSON.stringify(entry.take.file!.identity) && Date.now() < failure.retryAt) continue;
            const job = this.manualTile(entry).catch((error) => console.error('Manual tile job failed', error));
            this.running.set(entry.take.id, job);
            void job.finally(() => this.running.delete(entry.take.id));
        }
        // 受付不明の投入も枠を使っている可能性があるため、次の投入の判定には含める
        const active = entries.filter(({ take }) => ['preparing', 'submitting', 'generating'].includes(take.status) ||
            (['completed', 'failed'].includes(take.status) && unfinishedGroups.has(take.groupID)));
        const running = active.filter(({ take }) => {
            if (take.status === 'preparing') return false;
            if (take.job?.error?.step !== 'submit-unknown') return true;
            const adapter = this.operations.adapters.find((item) => item.id === take.engine?.engineId);
            return Boolean(adapter?.recoverSubmission);
        });
        const queued = this.shouldYield ? [] : entries.filter(({ take }) => take.status === 'queued')
            .sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? ''));
        // 画像モデルごとの枠待ちで、投入できる別の画像モデルまで止めない
        const available = queued.filter(({ take }) => take.engine?.engineId !== 'runway-unlimited' || !isImageEngine(take.engine) || Date.now() >= (this.pollRetryAt.get(take.id) ?? 0));
        const selected = selectNextTakes(available.map(({ take }) => take), active.map(({ take }) => take));
        // 作品ごとの読み書きに時間差があっても、2.5 の受付前に 2.0 の画面操作を始めない
        const isStartingUnlimited25 = active.some(({ take }) => take.engine?.engineId === 'runway-unlimited' && take.engine.model === 'seedance-2.5' && ['preparing', 'submitting'].includes(take.status)) ||
            selected.some((take) => take.engine?.engineId === 'runway-unlimited' && take.engine.model === 'seedance-2.5');
        // 同じ Runway セッションでは受付を確定してから次を投入し、受付不明の間も後続を待たせる
        const submittingSessions = new Set(active.filter(({ take }) => ['preparing', 'submitting'].includes(take.status) && take.engine?.engineId.startsWith('runway-'))
            .map((entry) => `${entry.projectID}/${entry.sessionID}`));
        const candidates = [...running, ...queued.filter((entry) => {
            const { take } = entry;
            if (!selected.includes(take) || (isStartingUnlimited25 && take.engine?.engineId === 'runway-unlimited' && take.engine.model === 'seedance-2.0')) return false;
            if (take.engine?.engineId.startsWith('runway-')) {
                const sessionKey = `${entry.projectID}/${entry.sessionID}`;
                if (submittingSessions.has(sessionKey)) return false;
                submittingSessions.add(sessionKey);
            }
            return true;
        })];
        for (const entry of candidates) {
            if (this.isStopping || this.running.has(entry.take.id)) continue;
            if (Date.now() < (this.pollRetryAt.get(entry.take.id) ?? 0)) continue;
            const adapter = this.operations.adapters.find((item) => item.id === entry.take.engine?.engineId);
            // 未接続のエンジンは、対応するアダプタが登録されるまで実行を待つ
            if (!adapter) continue;
            const job = this.run(entry, adapter).catch((error) => console.error('Generation job failed', error));
            this.running.set(entry.take.id, job);
            void job.finally(() => this.running.delete(entry.take.id));
        }
    }

    /** 新規投入の実行中に本番への引き継ぎを行わないようにする。
     * @returns 準備、受付、取得またはタイル生成の実行中なら true
     */
    get isBusy(): boolean { return this.running.size > 0; }

    /** 受付を正本へ反映し、その後にエンジン側の一時記録を掃除する。
     * @param entry 固定入力の位置
     * @param adapter 投入先
     * @param result エンジンの受付 ID と接続情報
     * @returns 更新した先頭テイク
     */
    private async recordReceipt(entry: GenerationEntry, adapter: EngineAdapter, result: SubmissionReceipt) {
        const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
            const take = session.takes.find((item) => item.id === entry.take.id)!;
            if (take.status !== 'submitting' || take.job?.engineJobId) return false;
            // Runway が受付を先に保存して終了した場合も、このセッションの後続を再開できるようにする
            if (session.runway?.pendingTakeID === take.id) delete session.runway.pendingTakeID;
            for (const member of generationGroup(session, take)) {
                member.status = 'generating';
                member.job = {
                    ...member.job, engineJobId: result.engineJobId, connection: result.connection,
                    submittedAt: member.job?.submittedAt ?? new Date().toISOString(), error: undefined,
                };
            }
        });
        const take = updated.takes.find((item) => item.id === entry.take.id)!;
        if (take.job?.engineJobId === result.engineJobId) await adapter.confirmSubmission?.(take.id, result.engineJobId).catch((error) => console.error('Submission cleanup failed', error));
        return take;
    }

    /** 完成ファイルを予定と照合し、元のテイクへ記録する。
     * @param entry テイクの所属セッション
     * @param takeID 取り込むテイクの ID
     */
    private async completeImport(entry: GenerationEntry, takeID: string): Promise<void> {
        let temporary: string | undefined;
        await this.operations.changeSession(entry.projectID, entry.sessionID, async (session, directory) => {
            const take = session.takes.find((item) => item.id === takeID);
            const scheduled = take?.pendingImport;
            if (!take || !scheduled) return false;
            const destination = await resolveInside(directory, scheduled.name);
            temporary = await resolveInside(directory, scheduled.temporary);
            let current;
            try { current = await importDigest(destination); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                try { current = await importDigest(temporary); }
                catch (error) {
                    // 両方のファイルがなくなっているときは、取得から再開する
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    delete take.pendingImport;
                    return;
                }
                if (current.size !== scheduled.size || current.sha256 !== scheduled.sha256) throw new Error('一時ファイルが取得時の内容と一致しません。');
                // ハードリンクは同一ボリューム上で原子的に公開し、既存ファイルを上書きしない
                try { await link(temporary, destination); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                    current = await importDigest(destination);
                }
            }
            if (current.size !== scheduled.size || current.sha256 !== scheduled.sha256) throw new Error('同じ名前のファイルがあり、取得した結果と内容が異なります。ファイル名を確認してください。');
            take.file = { name: scheduled.name, identity: await identify(destination) };
            take.status = 'completed';
            take.job = { ...take.job, completedAt: take.job?.completedAt ?? new Date().toISOString(), error: undefined };
            delete take.pendingImport;
            delete take.queueKey;
        });
        if (temporary) await rm(temporary, { force: true });
    }

    /** ダウンロードを検証し、最終配置を行う前に正本へ取り込み予定を保存する。
     * @param entry テイクの所属セッション
     * @param takeID 取り込むテイクの ID
     * @param downloaded 検証する一時ファイル
     * @param name 結果のファイル名
     */
    private async importOutput(entry: GenerationEntry, takeID: string, downloaded: string, name: string): Promise<void> {
        const digest = await importDigest(downloaded);
        if (digest.size === 0) throw new Error('取得したファイルが空です。');
        const handle = await open(downloaded, 'r+');
        try { await handle.sync(); }
        finally { await handle.close(); }
        await this.operations.changeSession(entry.projectID, entry.sessionID, (session, directory) => {
            if (directory !== path.dirname(downloaded)) throw new Error('取得中にセッションが移動しました。');
            const take = session.takes.find((item) => item.id === takeID)!;
            if (take.file || take.pendingImport) return false;
            take.pendingImport = { name, temporary: path.basename(downloaded), ...digest };
        });
        await this.completeImport(entry, takeID);
    }

    /** 手動追加された動画の保存先でタイルを作り、同じテイクへ記録する。
     * @param entry タイルがないテイク
     */
    private async manualTile(entry: GenerationEntry): Promise<void> {
        let temporary: string | undefined;
        let identity = JSON.stringify(entry.take.file?.identity);
        try {
            const { session } = await this.operations.readSession(entry.projectID, entry.sessionID);
            const sourceTake = session.takes.find((item) => item.id === entry.take.id);
            if (!sourceTake?.file || sourceTake.tile || sourceTake.status !== 'completed' || this.abort.signal.aborted) return;
            const sourceIdentity = sourceTake.file.identity;
            identity = JSON.stringify(sourceIdentity);
            const source = await resolveInside(this.operations.config.projectsRoot, path.join(session.path, sourceTake.file.name));
            const cache = path.join(this.dataDirectory, 'cache/tiles');
            await mkdir(cache, { recursive: true });
            temporary = await mkdtemp(path.join(cache, 'tile-'));
            const tilePath = path.join(temporary, 'tile.jpg');
            // 動画の解析とタイル生成は作品のロックを保持せずに行う
            const generated = await TileGenerator.generate(source, tilePath);
            await this.operations.changeSession(entry.projectID, entry.sessionID, async (session, directory) => {
                const take = session.takes.find((item) => item.id === entry.take.id);
                if (!take?.file || take.tile || take.status !== 'completed' || this.abort.signal.aborted) return;
                const current = await resolveInside(this.operations.config.projectsRoot, path.relative(this.operations.config.projectsRoot, path.join(directory, take.file.name)));
                const currentIdentity = await identify(current);
                if (!sameFile(currentIdentity, sourceIdentity) || currentIdentity.fingerprint !== sourceIdentity.fingerprint) throw new Error('タイルの作成中に動画が変わりました。更新された動画で再試行します。');
                const destination = path.join(path.dirname(current), path.parse(current).name + '_tile.jpg');
                const metadataPath = tileMetadataPath(destination);
                const staged = path.join(path.dirname(destination), `.r2vtmp-${randomUUID()}.jpg`);
                try {
                    await copyFile(tilePath, staged, constants.COPYFILE_EXCL);
                    try { await link(staged, destination); }
                    catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                        // 配置だけ済んだタイルは同じ内容なら引き継ぎ、別内容のファイルは保持する
                        const [placed, expected] = await Promise.all([importDigest(destination), importDigest(staged)]);
                        if (placed.size !== expected.size || placed.sha256 !== expected.sha256) throw new Error('同名のタイル画像があります。画像の名前を確認してください。');
                    }
                } finally { await rm(staged, { force: true }); }
                // 描画に使ったフレーム情報を保存し、画面へ実際の時刻を返す
                if (generated?.metadata) await serialize(metadataPath, () => writeJSON(metadataPath, tileMetadataSchema, generated.metadata));
                take.tile = { name: path.relative(directory, destination).split(path.sep).join('/'), identity: await identify(destination) };
                if (take.job?.error?.step === 'manual-tile') delete take.job.error;
            });
            this.tileFailures.delete(entry.take.id);
        } catch (error) {
            if (this.abort.signal.aborted) return;
            const previous = this.tileFailures.get(entry.take.id);
            const attempts = (previous?.identity === identity ? previous.attempts : 0) + 1;
            // 再生成に失敗しても動画は保持し、3回目以降は再起動かファイルの差し替えを待つ
            this.tileFailures.set(entry.take.id, { identity, attempts, retryAt: attempts >= 3 ? Infinity : Date.now() + (attempts === 1 ? 30000 : 120000) });
            const reason = error instanceof Error ? error.message : String(error);
            const message = attempts >= 3 ? `${reason} タイルの生成に3回失敗したため停止しました。動画を差し替えるか、サーバーを再起動すると再試行できます。` : reason;
            await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                const take = session.takes.find((item) => item.id === entry.take.id);
                if (take && !take.tile) take.job = { ...take.job, error: { step: 'manual-tile', message } };
            });
        } finally { if (temporary) await rm(temporary, { recursive: true }); }
    }

    /** 投入・完了待ち・ダウンロード・タイル生成・取り込みを実行する。
     * @param entry 処理するテイク
     * @param adapter 投入先のエンジン
     */
    private async run(entry: GenerationEntry, adapter: EngineAdapter): Promise<void> {
        const signal = this.abort.signal;
        const delivery = new ReferenceDelivery(this.operations.config.cloudflaredPath);
        let step = 'references';
        let downloaded: string | undefined;
        let finishReceipt: (() => void) | undefined;
        let hasStartedSubmission = false;
        let take = entry.take;
        try {
            if (!take.engine) throw new Error('生成テイクのエンジン設定がありません。');
            if (take.status === 'queued') {
                // 状態の確認と変更を正本のロック内で行い、取り消しとの競合を解決する
                let hasClaim = false;
                const session = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    if (target.status !== 'queued' || this.isStopping || this.shouldYield) return false;
                    if (target.engine && capabilities(target.engine).isBillable && !target.approval) throw new Error('課金のある投入の承認が記録されていません。');
                    for (const member of generationGroup(data, target)) member.status = 'preparing';
                    hasClaim = true;
                });
                take = session.takes.find((item) => item.id === take.id)!;
                if (!hasClaim) return;
                const draftTaskID = take.draftOf ? session.takes.find((item) => item.id === take.draftOf)?.job?.engineJobId : undefined;
                if (take.draftOf && !draftTaskID) throw new Error('本生成の元の下書きタスクが見つかりません。');
                step = 'references';
                // API 経由では送信先に合わせて参照を用意し、Runway はブラウザから元ファイルをアップロードする
                const references = !draftTaskID && (adapter.id === 'modelark' || adapter.id === 'fal' || adapter.id === 'higgsfield') ?
                    await prepareReferences(
                        this.operations.config,
                        this.dataDirectory,
                        take.sentReferences ?? [],
                        delivery,
                        signal,
                        adapter.id,
                        adapter instanceof HiggsfieldAdapter ? (filePath, contentType, uploadSignal) => adapter.uploadFile(filePath, contentType, uploadSignal) : undefined,
                    ) : [];
                signal.throwIfAborted();
                const project = adapter.id.startsWith('runway-') ? (await this.operations.listProjects()).projects.find((item) => item.id === entry.projectID) : undefined;
                const result = await adapter.submit(take, references, draftTaskID, signal, project ? { ...project, sessionID: entry.sessionID } : undefined, async () => {
                    if (this.isStopping) throw new DOMException('Server is stopping', 'AbortError');
                    const receipt = new Promise<void>((resolve) => { finishReceipt = resolve; });
                    this.awaitingReceipts.add(receipt);
                    void receipt.then(() => this.awaitingReceipts.delete(receipt));
                    await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                        signal.throwIfAborted();
                        const target = data.takes.find((item) => item.id === take.id)!;
                        if (target.status !== 'preparing') throw new Error('投入前のテイクの状態が変わりました。');
                        for (const member of generationGroup(data, target)) {
                            member.status = 'submitting';
                            member.job = { ...member.job, submittedAt: new Date().toISOString(), error: undefined };
                        }
                    });
                    step = 'submit';
                    hasStartedSubmission = true;
                });
                this.preparationFailures.delete(take.id);
                step = 'receipt';
                take = await this.recordReceipt(entry, adapter, result);
                finishReceipt?.();
            }
            // 受付が未確定の Runway は再送せず、同じセッションの入力を照合して完了待ちへ戻す
            if (take.status === 'submitting' && !take.job?.engineJobId && adapter.recoverSubmission) {
                step = 'reconcile';
                const recovered = await adapter.recoverSubmission(take.id, signal, take);
                if (!recovered) { this.pollRetryAt.set(take.id, Date.now() + 30000); return; }
                take = await this.recordReceipt(entry, adapter, recovered);
            }
            if (!take.job?.engineJobId) throw new Error('完了待ちに必要なタスク ID がありません。');
            const engineJobID = take.job.engineJobId;
            while (!signal.aborted) {
                step = 'poll';
                const result = await adapter.poll(engineJobID, signal, take.job?.connection, take);
                this.pollRetryAt.delete(take.id);
                this.pollFailures.delete(take.id);
                if (result.status === 'failed') { step = 'engine'; throw new Error(result.error ?? 'エンジンで生成に失敗しました。'); }
                if (result.status === 'unknown') throw new Error('エンジンが未対応の状態を返しました。タスクの履歴を確認してください。');
                if (result.status !== 'succeeded') {
                    // 値が変わったときだけ保存し、待ち順やパーセンテージが表示から消えた場合も正本へ反映する
                    const engineStatus = result.status;
                    if (take.job?.engineStatus !== engineStatus || take.job?.queuePosition !== result.queuePosition || take.job?.progress !== result.progress || take.job?.error?.step === 'poll') {
                        const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                            const target = data.takes.find((item) => item.id === take.id)!;
                            if (target.status !== 'generating' || !target.job || target.job.engineJobId !== engineJobID) return false;
                            if (target.job.engineStatus === engineStatus && target.job.queuePosition === result.queuePosition && target.job.progress === result.progress && target.job.error?.step !== 'poll') return false;
                            for (const member of generationGroup(data, target).filter((item) => !item.file)) {
                                member.job = { ...member.job, engineStatus, queuePosition: result.queuePosition, progress: result.progress };
                                // 状態の取得に成功したら、その工程の一時的なエラーも解消済みにする
                                if (member.job.error?.step === 'poll') delete member.job.error;
                            }
                        });
                        take = updated.takes.find((item) => item.id === take.id)!;
                    }
                    await delay(2000, undefined, { signal }); continue;
                }
                // 課金実績は取り込みの成否に関係なく、エンジンの成功が分かった時点で残す
                const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    const providerCompletedAt = result.providerCompletedAt ?? target.job?.providerCompletedAt;
                    const resultAvailableAt = target.job?.resultAvailableAt ??
                        (!result.hasPendingImages && (!result.imageUrls || result.imageUrls.some(Boolean)) ? new Date().toISOString() : undefined);
                    for (const member of generationGroup(data, target)) {
                        member.job = { ...member.job, providerCompletedAt, resultAvailableAt, isChargeUncertain: result.isChargeUncertain };
                        // 旧バージョンで画像だけ保存済みのテイクも、取り込み直さずに完了へ進める
                        if (result.imageUrls && member.file && member.status === 'generating') {
                            member.status = 'completed';
                            member.job.completedAt ??= new Date().toISOString();
                            delete member.queueKey;
                        }
                    }
                    // 再確認で直接完成した場合も、完了確認のエラーを解消済みにする
                    if (target.job?.error?.step === 'poll') delete target.job.error;
                    if (target.cost && result.tokens !== undefined) {
                        target.cost.tokens = result.tokens;
                        target.cost.usd = result.tokens / 1_000_000 * modelarkTokenPrice(target.engine!, (target.cost.referenceVideoSeconds ?? 0) > 0);
                        target.cost.actualJpy = target.cost.usd * target.cost.fxRate;
                    }
                    if (target.cost && result.actualUsd !== undefined) {
                        target.cost.usd = result.actualUsd;
                        target.cost.actualJpy = result.actualUsd * target.cost.fxRate;
                        target.cost.usage = result.usage;
                    }
                });
                await delivery.close();
                step = 'download';
                if (isImageEngine(take.engine!)) {
                    const urls = result.imageUrls;
                    if (!urls) throw new Error('完了画像の URL がありません。提供元の履歴を確認してください。');
                    const targets = updated.takes.filter((item) => item.id === take.id || (take.groupID && item.groupID === take.groupID));
                    const failures = new Map<string, { step: 'download' | 'import'; message: string; retryMs?: number }>();
                    for (const target of targets) {
                        const index = (target.groupIndex ?? 1) - 1;
                        const url = urls[index];
                        if (target.file || !url || target.status === 'failed') continue;
                        let imagePath: string | undefined;
                        let outputStep: 'download' | 'import' = 'import';
                        try {
                            if (target.pendingImport) await this.completeImport(entry, target.id);
                            else {
                                outputStep = 'download';
                                imagePath = path.join(entry.directory, `.r2vtmp-${randomUUID()}.image`);
                                await adapter.download(url, imagePath, signal);
                                const metadata = await sharp(imagePath).metadata();
                                if (!metadata.width || !metadata.height || !['png', 'jpeg', 'webp'].includes(metadata.format!)) throw new Error('取得した画像の形式を読み取れません。');
                                const extension = metadata.format === 'jpeg' ? 'jpg' : metadata.format!;
                                outputStep = 'import';
                                const suffix = (target.groupSize ?? 1) > 1 ? String.fromCharCode(97 + index) : '';
                                const modelName = imageModels[target.engine!.model as keyof typeof imageModels].replaceAll(' ', '');
                                const name = `Take${String(target.number).padStart(2, '0')}${suffix}_${modelName}.${extension}`;
                                await this.importOutput(entry, target.id, imagePath, name);
                            }
                            this.downloadFailures.delete(target.id);
                        } catch (error) {
                            signal.throwIfAborted();
                            const attempts = error instanceof TransientPollError ? (this.downloadFailures.get(target.id) ?? 0) + 1 : 0;
                            const retryMs = error instanceof TransientPollError && attempts < 10 ? error.retryAfterMs ?? Math.min(1000 * 2 ** attempts, 30000) : undefined;
                            if (retryMs !== undefined) this.downloadFailures.set(target.id, attempts);
                            else this.downloadFailures.delete(target.id);
                            failures.set(target.id, { step: outputStep, message: error instanceof Error ? error.message : String(error), retryMs });
                        } finally {
                            if (imagePath && outputStep === 'download') await rm(imagePath, { force: true });
                        }
                    }
                    await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                        const leader = data.takes.find((item) => item.id === take.id)!;
                        for (const member of generationGroup(data, leader)) {
                            if (member.file || member.status === 'failed') continue;
                            const failure = failures.get(member.id);
                            const index = (member.groupIndex ?? 1) - 1;
                            const isEngineFailure = result.failedImageIndexes?.includes(index);
                            if (!failure && !isEngineFailure && result.hasPendingImages) continue;
                            if (failure?.retryMs === undefined) member.status = 'failed';
                            member.job = { ...member.job, error: {
                                step: failure?.step ?? (isEngineFailure ? 'engine' : 'retrieve'),
                                message: failure?.message ?? result.imageErrors?.[index] ?? 'この画像の結果を取得できませんでした。',
                            } };
                        }
                    });
                    const retries = [...failures.values()].flatMap((failure) => failure.retryMs === undefined ? [] : [failure.retryMs]);
                    if (result.hasPendingImages || retries.length) {
                        await delay(Math.max(2000, ...retries), undefined, { signal });
                        continue;
                    }
                    break;
                }
                if (take.pendingImport) { await this.completeImport(entry, take.id); break; }
                if (!result.videoUrl) throw new TransientPollError('完了したタスクに動画の URL がありません。');
                downloaded = path.join(entry.directory, `.r2vtmp-${randomUUID()}.mp4`);
                await adapter.download(result.videoUrl, downloaded, signal);
                signal.throwIfAborted();
                step = 'import';
                const engine = take.engine!;
                const modelName = engine.model.startsWith('minimax/') ?
                    (engine.model.startsWith('minimax/h3-max-turbo/') ? 'H3MaxTurbo' : engine.model.startsWith('minimax/h3-max/') ? 'H3Max' : 'H3') :
                    engine.model.startsWith('sand/magi-2/') ? 'MAGI2' :
                        engine.model === 'h3' ? 'H3' : engine.model === 'seedance-2.5' ? 'Seedance2.5' : engine.model === 'seedance-2.5-flash' ? 'Seedance2.5Flash' : 'Seedance2.0';
                const name = `Take${String(take.number).padStart(2, '0')}_${modelName}${engine.draft ? '_draft' : ''}.mp4`;
                await this.importOutput(entry, take.id, downloaded, name);
                downloaded = undefined;
                this.downloadFailures.delete(take.id);
                // 動画の取り込みはタイルの成否から独立して確定し、欠けたタイルは常駐処理でも再生成する
                await this.manualTile(entry);
                break;
            }
        } catch (error) {
            // 終了のための中断は失敗へ変えず、次の起動で未完了の処理を再開する
            if (!signal.aborted && !(this.isStopping && !hasStartedSubmission)) {
                await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    if (['receipt', 'reconcile'].includes(step) && target.job?.engineJobId) return false;
                    // 生成ボタンを押す前の枠待ちは元の順番へ戻し、Runway 側の枠が空いてから投入する
                    if (error instanceof RunwayError && error.step === 'capacity') {
                        this.preparationFailures.delete(take.id);
                        for (const member of generationGroup(data, target)) {
                            member.status = 'queued';
                            if (member.job) delete member.job.error;
                        }
                        this.pollRetryAt.set(take.id, Date.now() + 30000);
                        return;
                    }
                    // 生成ボタンの操作に入る前の失敗や、未受付確定の混雑制限 (429) だけを元の順番へ戻す
                    const isTransientSubmit = step === 'submit' && error instanceof TransientPollError;
                    const isPreparationFailure = isTransientSubmit || (error instanceof RunwayError && !error.isSubmissionUnknown &&
                        ['browser', 'login', 'session', 'model', 'mode', 'settings', 'references', 'prompt', 'ready'].includes(error.step) && ['references', 'submit', 'reconcile'].includes(step));
                    const isUnknownSubmission = !isPreparationFailure && (['receipt', 'reconcile'].includes(step) || error instanceof SubmissionUnknownError || (error instanceof RunwayError && error.isSubmissionUnknown));
                    const preparationAttempts = isPreparationFailure ? (this.preparationFailures.get(take.id) ?? 0) + 1 : 0;
                    const shouldRetryPreparation = preparationAttempts > 0 && preparationAttempts < 10;
                    // 枠待ちとは区別し、同じテイクの準備や混雑制限が連続10回失敗したら理由を残して止める
                    if (shouldRetryPreparation) this.preparationFailures.set(take.id, preparationAttempts);
                    else this.preparationFailures.delete(take.id);
                    // URL を取り直せても、ダウンロードが成功するまで取得の失敗回数は維持する
                    const failures = step === 'download' ? this.downloadFailures : this.pollFailures;
                    const attempts = ['poll', 'download'].includes(step) && error instanceof TransientPollError ? (failures.get(take.id) ?? 0) + 1 : 0;
                    const isTransientPoll = attempts > 0 && attempts < 10;
                    if (isTransientPoll) failures.set(take.id, attempts);
                    else { failures.delete(take.id); this.pollRetryAt.delete(take.id); }
                    // 準備・混雑制限・完了確認・ダウンロードの再試行と受付不明の照合は間隔を空けて行う
                    const retryAfterMs = error instanceof TransientPollError && error.retryAfterMs !== undefined ? error.retryAfterMs :
                        step === 'download' ? Math.min(1000 * 2 ** attempts, 30000) : 30000;
                    if (isTransientPoll || isUnknownSubmission || shouldRetryPreparation) this.pollRetryAt.set(take.id, Date.now() + retryAfterMs);
                    const status = isUnknownSubmission ? 'submitting' : isTransientPoll ? 'generating' : shouldRetryPreparation ? 'queued' : 'failed';
                    const job = { ...target.job, error: {
                        step: isUnknownSubmission ? 'submit-unknown' : ['poll', 'download', 'import'].includes(step) ? step : error instanceof RunwayError ? error.step : step,
                        message: `${preparationAttempts === 10 ? '投入前の準備に連続10回失敗しました。' : ''}${error instanceof Error ? error.message : String(error)}`,
                        screenshot: error instanceof RunwayError ? error.screenshot : undefined,
                    } };
                    for (const member of generationGroup(data, target)) {
                        // 取得に失敗したメンバーだけ状態を変え、保存済みの画像は引き続き評価できるようにする
                        if (member.file) continue;
                        member.status = status; member.job = job;
                    }
                });
            }
        } finally {
            finishReceipt?.();
            await delivery.close();
            // 取り込み予定を保存したファイルは、再起動後の回収まで残す
            if (downloaded && step !== 'import') await rm(downloaded, { force: true });
        }
    }

    /** 新しい投入を止め、送信済みの受付を待ってから通信を中断する。
     * @param interrupt ブラウザの待機を解消する処理
     */
    async close(interrupt?: () => Promise<void>): Promise<void> {
        this.isStopping = true;
        if (this.timer) clearTimeout(this.timer);
        if (this.awaitingReceipts.size) await Promise.race([Promise.allSettled(this.awaitingReceipts), delay(3000, undefined, { ref: false })]);
        this.abort.abort();
        await drainFileOperations();
        const interrupted = interrupt?.();
        await this.tick;
        await this.materialTick;
        await Promise.allSettled(this.running.values());
        await interrupted;
        console.log(`Generation runner stopped: 0 (${this.id})`);
    }
}

/** 取り込み前のファイルの全バイトを照合する。
 * @param filePath 対象のファイル
 * @returns 照合用のサイズと SHA-256
 */
async function importDigest(filePath: string): Promise<{ sha256: string; size: number }> {
    const info = await stat(filePath);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    return { sha256: hash.digest('hex'), size: info.size };
}
