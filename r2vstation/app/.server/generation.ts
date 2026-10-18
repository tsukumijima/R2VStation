import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { selectNextTakes } from '~/.server/engines/capabilities';
import { ModelArkAdapter } from '~/.server/engines/modelark';
import { modelarkTokenPrice } from '~/.server/engines/pricing';
import { prepareReferences, ReferenceDelivery } from '~/.server/engines/references';
import { identify, resolveInside } from '~/.server/fs';
import { assertAbsent } from '~/.server/sync';
import { TileGenerator } from '~/.server/tiles';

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
    private readonly adapters: EngineAdapter[];

    /**
     * @param operations プロセスで共有する操作層
     * @param dataDirectory 一時ダウンロードとキャッシュの置き場
     */
    constructor(private readonly operations: Operations, private readonly dataDirectory: string) {
        this.adapters = [new ModelArkAdapter(operations.config.modelark)];
    }

    /** 起動時に未確定の投入を区別し、既存ジョブの完了待ちを再開する。 */
    async start(): Promise<void> {
        for (const entry of await this.operations.listGenerationTakes()) {
            // 受付結果を保存できなかった投入は自動再送せず、二重課金を避ける
            if (entry.take.status === 'submitting' && !entry.take.job?.engineJobId) {
                await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                    const take = session.takes.find((item) => item.id === entry.take.id)!;
                    take.status = 'failed';
                    take.job = { ...take.job, error: { step: 'submit', message: '投入の途中でサーバーが終了し、受付結果を確認できません。エンジン側の履歴を確認してください。' } };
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
        await this.operations.materials.refresh();
        const entries = await this.operations.listGenerationTakes();
        // 手動追加も、生成した動画と同じタイル生成の待ち行列に入れる
        for (const entry of entries.filter(({ take }) => take.status === 'completed' && take.file && !take.tile && take.job?.error?.step !== 'manual-tile')) {
            if (this.abort.signal.aborted || this.running.has(entry.take.id)) continue;
            const job = this.manualTile(entry).catch((error) => console.error('Manual tile job failed', error));
            this.running.set(entry.take.id, job);
            void job.finally(() => this.running.delete(entry.take.id));
        }
        const running = entries.filter(({ take }) => ['submitting', 'generating'].includes(take.status));
        const queued = entries.filter(({ take }) => take.status === 'queued').sort((left, right) => (left.take.queueKey ?? '').localeCompare(right.take.queueKey ?? ''));
        const selected = selectNextTakes(queued.map(({ take }) => take), running.map(({ take }) => take));
        const candidates = [...running, ...queued.filter(({ take }) => selected.includes(take))];
        for (const entry of candidates) {
            if (this.abort.signal.aborted || this.running.has(entry.take.id)) continue;
            const adapter = this.adapters.find((item) => item.id === entry.take.engine?.engineId);
            // Runway は後続の工程でアダプタを登録するまで、正本の待ち行列に残す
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
        try {
            await this.operations.changeSession(entry.projectID, entry.sessionID, async (session, directory) => {
                const take = session.takes.find((item) => item.id === entry.take.id);
                if (!take?.file || take.tile || take.status !== 'completed' || this.abort.signal.aborted) return;
                const source = await resolveInside(this.operations.config.projectsRoot, path.relative(this.operations.config.projectsRoot, path.join(directory, take.file.name)));
                const destination = path.join(path.dirname(source), path.parse(source).name + '_tile.jpg');
                await assertAbsent(destination);
                const cache = path.join(this.dataDirectory, 'cache/tiles');
                await mkdir(cache, { recursive: true });
                const temporary = await mkdtemp(path.join(cache, 'tile-'));
                try {
                    const tilePath = path.join(temporary, 'tile.jpg');
                    await TileGenerator.generate(source, tilePath);
                    await copyFile(tilePath, destination, constants.COPYFILE_EXCL);
                    take.tile = { name: path.relative(directory, destination).split(path.sep).join('/'), identity: await identify(destination) };
                } finally { await rm(temporary, { recursive: true }); }
            });
        } catch (error) {
            if (this.abort.signal.aborted) return;
            await this.operations.changeSession(entry.projectID, entry.sessionID, (session) => {
                const take = session.takes.find((item) => item.id === entry.take.id);
                if (take && !take.tile) take.job = { ...take.job, error: { step: 'manual-tile', message: error instanceof Error ? error.message : String(error) } };
            });
        }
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
                    if (target.engine?.engineId !== 'runway-unlimited' && !target.approval) throw new Error('課金のある投入の承認が記録されていません。');
                    target.status = 'submitting';
                });
                take = session.takes.find((item) => item.id === take.id)!;
                if (take.status !== 'submitting') return;
                const draftTaskID = take.draftOf ? session.takes.find((item) => item.id === take.draftOf)?.job?.engineJobId : undefined;
                if (take.draftOf && !draftTaskID) throw new Error('本生成の元の下書きタスクが見つかりません。');
                step = 'references';
                const references = draftTaskID ? [] : await prepareReferences(this.operations.config, this.dataDirectory, take.sentReferences ?? [], delivery, signal);
                signal.throwIfAborted();
                step = 'submit';
                const result = await adapter.submit(take, references, draftTaskID, signal);
                const updated = await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.status = 'generating';
                    target.job = { engineJobId: result.engineJobId, submittedAt: new Date().toISOString() };
                });
                take = updated.takes.find((item) => item.id === take.id)!;
            }
            if (!take.job?.engineJobId) throw new Error('完了待ちに必要なタスク ID がありません。');
            step = 'poll';
            while (!signal.aborted) {
                const result = await adapter.poll(take.job.engineJobId, signal);
                if (result.status === 'failed') throw new Error(result.error ?? 'エンジンで生成に失敗しました。');
                if (result.status === 'unknown') throw new Error('エンジンが未対応の状態を返しました。タスクの履歴を確認してください。');
                if (result.status !== 'succeeded') { await delay(2000, undefined, { signal }); continue; }
                // 課金実績は取り込みの成否に関係なく、エンジンの成功が分かった時点で残す
                await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.job = { ...target.job, completedAt: new Date().toISOString() };
                    if (target.cost && result.tokens !== undefined) {
                        target.cost.tokens = result.tokens;
                        target.cost.usd = result.tokens / 1_000_000 * modelarkTokenPrice(target.engine!, (target.cost.referenceVideoSeconds ?? 0) > 0);
                        target.cost.actualJpy = target.cost.usd * target.cost.fxRate;
                    }
                });
                await delivery.close();
                step = 'download';
                if (!result.videoUrl) throw new Error('完了したタスクに動画の URL がありません。');
                const cache = path.join(this.dataDirectory, 'cache/downloads');
                await mkdir(cache, { recursive: true });
                temporary = await mkdtemp(path.join(cache, 'take-'));
                const videoPath = path.join(temporary, 'video.mp4');
                const tilePath = path.join(temporary, 'tile.jpg');
                await adapter.download(result.videoUrl, videoPath, signal);
                step = 'tile';
                await TileGenerator.generate(videoPath, tilePath);
                signal.throwIfAborted();
                step = 'import';
                await this.operations.changeSession(entry.projectID, entry.sessionID, async (data, directory) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    if (!target.engine) throw new Error('生成テイクのエンジン設定がありません。');
                    const modelName = target.engine.model === 'h3' ? 'H3' : target.engine.model === 'seedance-2.5' ? 'Seedance2.5' : 'Seedance2.0';
                    const name = `Take${String(target.number).padStart(2, '0')}_${modelName}${target.engine.draft ? '_draft' : ''}`;
                    const destination = await resolveInside(this.operations.config.projectsRoot, path.relative(this.operations.config.projectsRoot, path.join(directory, name + '.mp4')));
                    const tileDestination = destination.slice(0, -4) + '_tile.jpg';
                    // 手作業の同名ファイルを上書きせず、衝突は取り込み工程の失敗として残す
                    await assertAbsent(destination);
                    await assertAbsent(tileDestination);
                    await copyFile(videoPath, destination, constants.COPYFILE_EXCL);
                    try { await copyFile(tilePath, tileDestination, constants.COPYFILE_EXCL); }
                    catch (error) { await unlink(destination); throw error; }
                    target.file = { name: name + '.mp4', identity: await identify(destination) };
                    target.tile = { name: name + '_tile.jpg', identity: await identify(tileDestination) };
                    target.status = 'completed';
                    delete target.queueKey;
                });
                break;
            }
        } catch (error) {
            // 終了のための中断は失敗へ変えず、次の起動で generating から再開する
            if (!signal.aborted) {
                await this.operations.changeSession(entry.projectID, entry.sessionID, (data) => {
                    const target = data.takes.find((item) => item.id === take.id)!;
                    target.status = 'failed';
                    target.job = { ...target.job, error: { step, message: error instanceof Error ? error.message : String(error) } };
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
        await Promise.allSettled(this.running.values());
        console.log(`Generation runner stopped: 0 (${this.id})`);
    }
}
