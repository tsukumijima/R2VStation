import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { identify, resolveInside, sameFile, serialize, videoExtensions, writeJSON } from '~/.server/fs';
import { generationGroup } from '~/.server/schema';
import { assertAbsent } from '~/.server/sync';
import { TileGenerator } from '~/.server/tiles';
import { tileMetadataPath, tileMetadataSchema } from '~/.server/tiles/metadata';

import type { EngineAdapter } from '~/.server/engines/adapter';
import type { Operations } from '~/.server/operations';

type GenerationEntry = Awaited<ReturnType<Operations['listGenerationTakes']>>[number];

/** server.js が所有する投入処理。正本を読み、投入からタイルの取り込みまで進める。 */
export class GenerationRunner {
    readonly id = randomUUID();
    private readonly abort = new AbortController();
    private readonly running = new Map<string, Promise<void>>();
    private timer?: ReturnType<typeof setTimeout>;
    private tick?: Promise<void>;
    private materialTick?: Promise<void>;
    private readonly pollRetryAt = new Map<string, number>();
    private readonly pollFailures = new Map<string, number>();
    private readonly preparationFailures = new Map<string, number>();
    private readonly tileFailures = new Map<string, { identity: string; attempts: number; retryAt: number }>();

    /**
     * @param operations プロセスで共有する操作層
     * @param dataDirectory 一時ダウンロードとキャッシュの置き場
     */
    constructor(private readonly operations: Operations, private readonly dataDirectory: string) {}

    /** 起動時に未確定の投入を区別し、既存ジョブの完了待ちを再開する。 */
    async start(): Promise<void> {
        await this.operations.initializeBudget();
        for (const entry of await this.operations.listGenerationTakes()) {
            if (entry.take.groupIndex && entry.take.groupIndex !== 1) continue;
            // 受付結果を保存できなかった投入は自動再送せず、二重課金を避ける
            if (entry.take.status === 'submitting' && !entry.take.job?.engineJobId) {
                const adapter = this.operations.adapters.find((item) => item.id === entry.take.engine?.engineId);
                let recoveryError: RunwayError | undefined;
                // Runway は投入前に記録したセッションだけを照合し、生成ボタンを再度押さない
                try {
                    const recovered = await adapter?.recoverSubmission?.(entry.take.id, this.abort.signal);
                    if (recovered) {
                        await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                            const take = session.takes.find((item) => item.id === entry.take.id)!;
                            take.status = 'generating';
                            take.job = { ...take.job, engineJobId: recovered.engineJobId };
                            delete take.job.error;
                            for (const member of generationGroup(session, take)) { member.status = take.status; member.job = take.job; }
                        });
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
                    if (error instanceof RunwayError) recoveryError = error;
                }
                await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                    const take = session.takes.find((item) => item.id === entry.take.id)!;
                    take.job = { ...take.job, error: {
                        step: 'submit-unknown',
                        message: recoveryError?.message ?? '投入の途中でサーバーが終了し、受付結果を確認できません。エンジン側の履歴を確認してください。',
                        screenshot: recoveryError?.screenshot,
                    } };
                });
            }
        }
        console.log(`Generation runner started: 1 (${this.id})`);
        this.schedule();
    }

    /** 前の走査が終わってから次の走査を予約する。 */
    private schedule(): void {
        if (this.abort.signal.aborted) return;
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
        const entries = (await this.operations.listGenerationTakes()).filter(({ take }) => !take.groupIndex || take.groupIndex === 1);
        // 手動追加も、生成した動画と同じタイル生成の待ち行列に入れる
        for (const entry of entries.filter(({ take }) => take.status === 'completed' && take.file && !take.file.isIdentityPending && !take.tile && videoExtensions.has(path.extname(take.file.name).toLowerCase()))) {
            if (this.abort.signal.aborted || this.running.has(entry.take.id)) continue;
            const failure = this.tileFailures.get(entry.take.id);
            // ファイルの差し替えと再起動では再試行でき、同じ動画の失敗は間隔と回数で抑える
            if (failure && failure.identity === JSON.stringify(entry.take.file!.identity) && Date.now() < failure.retryAt) continue;
            const job = this.manualTile(entry).catch((error) => console.error('Manual tile job failed', error));
            this.running.set(entry.take.id, job);
            void job.finally(() => this.running.delete(entry.take.id));
        }
        // 受付不明の投入も枠を使っている可能性があるため、次の投入の判定には含める
        const active = entries.filter(({ take }) => ['submitting', 'generating'].includes(take.status));
        const running = active.filter(({ take }) => {
            if (take.job?.error?.step !== 'submit-unknown') return true;
            const adapter = this.operations.adapters.find((item) => item.id === take.engine?.engineId);
            return Boolean(adapter?.recoverSubmission);
        });
        const queued = entries.filter(({ take }) => take.status === 'queued').sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? ''));
        // 画像モデルごとの枠待ちで、投入できる別の画像モデルまで止めない
        const available = queued.filter(({ take }) => take.engine?.engineId !== 'runway-unlimited' || !isImageEngine(take.engine) || Date.now() >= (this.pollRetryAt.get(take.id) ?? 0));
        const selected = selectNextTakes(available.map(({ take }) => take), active.map(({ take }) => take));
        // 作品ごとの読み書きに時間差があっても、2.5 の受付前に 2.0 の画面操作を始めない
        const isStartingUnlimited25 = active.some(({ take }) => take.engine?.engineId === 'runway-unlimited' && take.engine.model === 'seedance-2.5' && take.status === 'submitting') ||
            selected.some((take) => take.engine?.engineId === 'runway-unlimited' && take.engine.model === 'seedance-2.5');
        // 同じ Runway セッションでは受付を確定してから次を投入し、受付不明の間も後続を待たせる
        const submittingSessions = new Set(active.filter(({ take }) => take.status === 'submitting' && take.engine?.engineId.startsWith('runway-'))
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
            if (this.abort.signal.aborted || this.running.has(entry.take.id)) continue;
            if (Date.now() < (this.pollRetryAt.get(entry.take.id) ?? 0)) continue;
            const adapter = this.operations.adapters.find((item) => item.id === entry.take.engine?.engineId);
            // 未接続のエンジンは、対応するアダプタが登録されるまで実行を待つ
            if (!adapter) continue;
            const job = this.run(entry, adapter).catch((error) => console.error('Generation job failed', error));
            this.running.set(entry.take.id, job);
            void job.finally(() => this.running.delete(entry.take.id));
        }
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
                await assertAbsent(destination);
                const metadataPath = tileMetadataPath(destination);
                await assertAbsent(metadataPath);
                await copyFile(tilePath, destination, constants.COPYFILE_EXCL);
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
        let step = 'submit';
        let temporary: string | undefined;
        let take = entry.take;
        try {
            if (!take.engine) throw new Error('生成テイクのエンジン設定がありません。');
            if (take.status === 'queued') {
                // 状態の確認と変更を正本のロック内で行い、取り消しとの競合を解決する
                const session = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    if (target.status !== 'queued') return;
                    if (target.engine && capabilities(target.engine).isBillable && !target.approval) throw new Error('課金のある投入の承認が記録されていません。');
                    target.status = 'submitting';
                    for (const member of generationGroup(data, target)) member.status = target.status;
                });
                take = session.takes.find((item) => item.id === take.id)!;
                if (take.status !== 'submitting') return;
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
                step = 'submit';
                const project = adapter.id.startsWith('runway-') ? (await this.operations.listProjects()).projects.find((item) => item.id === entry.projectID) : undefined;
                // 同期型の画像 API は応答までが生成時間なので、呼び出す前に投入時刻を残す
                let submittedAt = new Date().toISOString();
                const isSynchronous = adapter.id === 'openai' || adapter.id === 'google';
                if (isSynchronous) await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    for (const member of generationGroup(data, target)) member.job = { ...member.job, submittedAt, engineStatus: 'running' };
                });
                const result = await adapter.submit(take, references, draftTaskID, signal, project ? { ...project, sessionID: entry.sessionID } : undefined);
                this.preparationFailures.delete(take.id);
                if (!isSynchronous) submittedAt = new Date().toISOString();
                const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.status = 'generating';
                    target.job = { engineJobId: result.engineJobId, submittedAt };
                    for (const member of generationGroup(data, target)) { member.status = target.status; member.job = target.job; }
                });
                take = updated.takes.find((item) => item.id === take.id)!;
            }
            // 受付が未確定の Runway は再送せず、同じセッションの入力を照合して完了待ちへ戻す
            if (take.status === 'submitting' && !take.job?.engineJobId && adapter.recoverSubmission) {
                step = 'reconcile';
                const recovered = await adapter.recoverSubmission(take.id, signal);
                if (!recovered) { this.pollRetryAt.set(take.id, Date.now() + 30000); return; }
                const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.status = 'generating';
                    target.job = { ...target.job, engineJobId: recovered.engineJobId };
                    delete target.job.error;
                    for (const member of generationGroup(data, target)) { member.status = target.status; member.job = target.job; }
                });
                take = updated.takes.find((item) => item.id === take.id)!;
            }
            if (!take.job?.engineJobId) throw new Error('完了待ちに必要なタスク ID がありません。');
            const engineJobID = take.job.engineJobId;
            step = 'poll';
            while (!signal.aborted) {
                const result = await adapter.poll(engineJobID, signal);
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
                            for (const member of generationGroup(data, target)) {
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
                await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.job = { ...target.job, completedAt: target.job?.completedAt ?? new Date().toISOString() };
                    // 再確認で直接完成した場合も、完了確認のエラーを解消済みにする
                    if (target.job.error?.step === 'poll') delete target.job.error;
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
                    if (!urls || urls.length !== (take.groupSize ?? 1)) throw new Error('完了画像の枚数が組の枚数と一致しません。提供元の履歴を確認してください。');
                    const cache = path.join(this.dataDirectory, 'cache/downloads');
                    await mkdir(cache, { recursive: true });
                    temporary = await mkdtemp(path.join(cache, 'images-'));
                    for (const [index, url] of urls.entries()) {
                        const imagePath = path.join(temporary, String(index + 1));
                        await adapter.download(url, imagePath, signal);
                        const metadata = await sharp(imagePath).metadata();
                        if (!metadata.width || !metadata.height || !['png', 'jpeg', 'webp'].includes(metadata.format!)) throw new Error('取得した画像の形式を読み取れません。');
                        const extension = metadata.format === 'jpeg' ? 'jpg' : metadata.format!;
                        step = 'import';
                        await this.operations.changeSession(entry.projectID, entry.sessionID, async (data, directory) => {
                            const leader = data.takes.find((item) => item.id === take.id)!;
                            const target = generationGroup(data, leader).find((item) => item.groupIndex === index + 1)!;
                            // 再起動後の取り込みでは、既に保存した同じ画像をそのまま使う
                            if (target.file) return;
                            const suffix = (target.groupSize ?? 1) > 1 ? String.fromCharCode(97 + index) : '';
                            const modelName = imageModels[target.engine!.model as keyof typeof imageModels].replaceAll(' ', '');
                            const name = `Take${String(target.number).padStart(2, '0')}${suffix}_${modelName}.${extension}`;
                            const destination = await resolveInside(this.operations.config.projectsRoot, path.relative(this.operations.config.projectsRoot, path.join(directory, name)));
                            await assertAbsent(destination);
                            await copyFile(imagePath, destination, constants.COPYFILE_EXCL);
                            target.file = { name, identity: await identify(destination) };
                            target.job = { ...leader.job };
                        });
                    }
                    await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                        const leader = data.takes.find((item) => item.id === take.id)!;
                        for (const member of generationGroup(data, leader)) { member.status = 'completed'; delete member.queueKey; }
                    });
                    break;
                }
                if (!result.videoUrl) throw new Error('完了したタスクに動画の URL がありません。');
                const cache = path.join(this.dataDirectory, 'cache/downloads');
                await mkdir(cache, { recursive: true });
                temporary = await mkdtemp(path.join(cache, 'take-'));
                const videoPath = path.join(temporary, 'video.mp4');
                await adapter.download(result.videoUrl, videoPath, signal);
                signal.throwIfAborted();
                step = 'import';
                await this.operations.changeSession(entry.projectID, entry.sessionID, async (data, directory) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    if (!target.engine) throw new Error('生成テイクのエンジン設定がありません。');
                    const modelName = target.engine.model.startsWith('minimax/') ?
                        (target.engine.model.startsWith('minimax/h3-max-turbo/') ? 'H3MaxTurbo' : target.engine.model.startsWith('minimax/h3-max/') ? 'H3Max' : 'H3') :
                        target.engine.model.startsWith('sand/magi-2/') ? 'MAGI2' :
                            target.engine.model === 'h3' ? 'H3' : target.engine.model === 'seedance-2.5' ? 'Seedance2.5' : target.engine.model === 'seedance-2.5-flash' ? 'Seedance2.5Flash' : 'Seedance2.0';
                    const name = `Take${String(target.number).padStart(2, '0')}_${modelName}${target.engine.draft ? '_draft' : ''}`;
                    const destination = await resolveInside(this.operations.config.projectsRoot, path.relative(this.operations.config.projectsRoot, path.join(directory, name + '.mp4')));
                    // 手作業の同名ファイルを上書きせず、衝突は取り込み工程の失敗として残す
                    await assertAbsent(destination);
                    await copyFile(videoPath, destination, constants.COPYFILE_EXCL);
                    target.file = { name: name + '.mp4', identity: await identify(destination) };
                    target.status = 'completed';
                    delete target.queueKey;
                });
                // 動画の取り込みはタイルの成否から独立して確定し、欠けたタイルは常駐処理でも再生成する
                await this.manualTile(entry);
                break;
            }
        } catch (error) {
            // 終了のための中断は失敗へ変えず、次の起動で未完了の処理を再開する
            if (!signal.aborted) {
                await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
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
                    const isPreparationFailure = isTransientSubmit || (['submit', 'reconcile'].includes(step) && error instanceof RunwayError && !error.isSubmissionUnknown &&
                        ['browser', 'login', 'session', 'model', 'mode', 'settings', 'references', 'prompt', 'ready'].includes(error.step));
                    const isUnknownSubmission = !isPreparationFailure && (step === 'reconcile' || error instanceof SubmissionUnknownError || (error instanceof RunwayError && error.isSubmissionUnknown));
                    const preparationAttempts = isPreparationFailure ? (this.preparationFailures.get(take.id) ?? 0) + 1 : 0;
                    const shouldRetryPreparation = preparationAttempts > 0 && preparationAttempts < 10;
                    // 枠待ちとは区別し、同じテイクの準備や混雑制限が連続10回失敗したら理由を残して止める
                    if (shouldRetryPreparation) this.preparationFailures.set(take.id, preparationAttempts);
                    else this.preparationFailures.delete(take.id);
                    // 状態確認だけでなく完了後のダウンロードの一時障害も再試行し、URL を取り直して動画を取り込めるようにする
                    const attempts = ['poll', 'download'].includes(step) && error instanceof TransientPollError ? (this.pollFailures.get(take.id) ?? 0) + 1 : 0;
                    const isTransientPoll = attempts > 0 && attempts < 10;
                    // 同じテイクの確認・取得が連続10回失敗したら、最後の理由を残して失敗にする
                    if (isTransientPoll) this.pollFailures.set(take.id, attempts);
                    else { this.pollFailures.delete(take.id); this.pollRetryAt.delete(take.id); }
                    // 準備・混雑制限・完了確認・ダウンロードの再試行と受付不明の照合は間隔を空けて行う
                    const retryAfterMs = error instanceof TransientPollError && error.retryAfterMs !== undefined ? error.retryAfterMs : 30000;
                    if (isTransientPoll || isUnknownSubmission || shouldRetryPreparation) this.pollRetryAt.set(take.id, Date.now() + retryAfterMs);
                    target.status = isUnknownSubmission ? 'submitting' : isTransientPoll ? 'generating' : shouldRetryPreparation ? 'queued' : 'failed';
                    target.job = { ...target.job, error: {
                        step: isUnknownSubmission ? 'submit-unknown' : error instanceof RunwayError ? error.step : step,
                        message: `${preparationAttempts === 10 ? '投入前の準備に連続10回失敗しました。' : ''}${error instanceof Error ? error.message : String(error)}`,
                        screenshot: error instanceof RunwayError ? error.screenshot : undefined,
                    } };
                    const status = target.status;
                    const job = target.job;
                    for (const member of generationGroup(data, target)) {
                        // 恒久的な失敗では、保存済みの画像を評価できる状態にする
                        if (member.file && !isTransientPoll && !isUnknownSubmission) { member.status = 'completed'; delete member.queueKey; continue; }
                        member.status = status; member.job = job;
                    }
                });
            }
        } finally {
            await delivery.close();
            // このジョブが作った再生成可能な一時ファイルだけを削除する
            if (temporary) await rm(temporary, { recursive: true });
        }
    }

    /** 新しい投入を止め、通信とトンネルの終了を待つ。 */
    async close(): Promise<void> {
        this.abort.abort();
        this.operations.materials.close();
        if (this.timer) clearTimeout(this.timer);
        await this.tick;
        await this.materialTick;
        await Promise.allSettled(this.running.values());
        console.log(`Generation runner stopped: 0 (${this.id})`);
    }
}
