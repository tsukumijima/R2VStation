import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { z } from 'zod';

import { listProjects, listSessions } from '~/.server/catalog';
import { locateReference } from '~/.server/engines/references';
import { fileConcurrency, identify, imageExtensions, mapConcurrent, readJSON, recycle, resolveInside, sameFile, serialize, validateName, videoExtensions, walk, writeJSON, writeUniqueFile } from '~/.server/fs';
import { previewJpeg, serveFile, type MediaAccess } from '~/.server/media';
import { folderSchema, identitySchema } from '~/.server/schema';
import { WorkerClient, workerJobSchema, workerOptionsSchema } from '~/.server/worker';

import type { Config } from '~/.server/config';
import type { FileSync } from '~/.server/sync';

const materialJobSchema = z.object({
    id: z.string().uuid(), projectID: z.string().uuid(), createdAt: z.string(), updatedAt: z.string(),
    input: z.object({ path: z.string(), identity: identitySchema, kind: z.enum(['image', 'video']) }),
    initialCutout: z.object({ path: z.string(), identity: identitySchema }).optional(),
    options: workerOptionsSchema, workerUrl: z.string().optional(), worker: workerJobSchema,
    files: z.array(z.object({ name: z.string(), url: z.string() })).default([]),
});
type MaterialJob = z.infer<typeof materialJobSchema>;
const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled']);
const tools = {
    'image-ben3': { suffix: '_ben3', provenance: 'ben3-image' },
    'image-rmbg': { suffix: '_rmbg', provenance: 'rmbg-image' },
    'image-anime-matte': { suffix: '_anime', provenance: 'anime-matte-image' },
    'image-color-deburn': { suffix: '_deburn', provenance: 'color-deburn-image' },
    'image-anime-dehalo': { suffix: '_dehalo', provenance: 'anime-dehalo-image' },
    'video-ben3': { suffix: '_ben3', provenance: 'ben3-video' },
    'video-rmbg': { suffix: '_rmbg', provenance: 'rmbg-video' },
    'video-anime-dehalo': { suffix: '_dehalo', provenance: 'anime-dehalo-video' },
    matanyone2: { suffix: '_matte', provenance: 'matanyone' },
    sam3: { suffix: '_cutout', provenance: 'sam-cutout' },
    'sam3-preview': { suffix: '_cutout', provenance: 'sam-cutout' },
} as const;

/** 素材ツールの実行・一時結果・保存操作を受け持つ。進捗の確認は、生成ジョブの常駐処理から呼び出す。 */
export class Materials {
    private worker?: { url: string; client: WorkerClient };
    private readonly cacheDirectory: string;
    private readonly abort = new AbortController();

    /**
     * @param config 作品ルートと Worker の接続先
     * @param sync 正本の変更通知
     * @param media 読み取りとフォルダ変更の調整
     * @param dataDirectory アプリのデータ保存先
     */
    constructor(private readonly config: Config, private readonly sync: FileSync, private readonly media: MediaAccess, dataDirectory: string) {
        this.cacheDirectory = path.join(dataDirectory, 'cache/materials');
    }

    /** 現在の接続先では疎通確認のキャッシュを共有する。
     * @param url ジョブの投入先 (記録がなければ現在の接続先)
     * @returns 指定した接続先のクライアント
     */
    private workerClient(url = this.config.worker.url): WorkerClient {
        // 以前の接続先のジョブを確認しても、現在の接続先のキャッシュは維持する
        if (url !== this.config.worker.url) return new WorkerClient(url);
        // URL が変わったときは、疎通確認の結果も新しい接続先で取り直す
        if (this.worker?.url !== url) this.worker = { url, client: new WorkerClient(url) };
        return this.worker.client;
    }

    /** 作品と Library の画像・動画を、フォルダの相対パスとともに列挙する。
     * @param projectID 作品 ID
     * @returns 入力候補の素材
     */
    async inputs(projectID: string) {
        const project = (await listProjects(this.config.projectsRoot)).projects.find((entry) => entry.id === projectID);
        // 入力の範囲を、開いている作品と共有素材に限定する
        if (!project) throw new Error('作品が見つかりません。');
        const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path));
        // フォルダ構成をパスに残し、画面で素材の置き場所を判別できるようにする
        const ownerInputs = await Promise.all([project.path, 'Library'].map(async (owner) => {
            const root = await resolveInside(this.config.projectsRoot, owner);
            const candidates = (await walk(root)).flatMap((filePath) => {
                const extension = path.extname(filePath).toLowerCase();
                const kind = imageExtensions.has(extension) ? 'image' as const : videoExtensions.has(extension) ? 'video' as const : undefined;
                if (!kind || /_tile(?:-\d+)?$/i.test(path.parse(filePath).name)) return [];
                return [{ filePath, kind }];
            });
            // 素材の数だけファイルを同時に開かないよう、身元の取得は同時実行数を絞る
            return mapConcurrent(candidates, fileConcurrency, async ({ filePath, kind }) => {
                const folder = path.dirname(filePath);
                const session = sessions.find((entry) => folder === entry.path || folder.startsWith(entry.path + path.sep));
                const sessionName = session?.data.name ?? null;
                const folderName = session ? path.join(session.data.name, path.relative(session.path, folder)).split(path.sep).join('/') : null;
                return { path: this.relative(filePath), name: path.basename(filePath), folder: this.relative(folder), folderName, sessionName, kind, identity: await identify(filePath) };
            });
        }));
        return ownerInputs.flat();
    }

    /** 選択順に画像を並べ、1枚目の隣へ保存する。
     * @param projectID 操作中の作品 ID
     * @param paths 画像の相対パス。配列の順に左上から並べる
     * @returns 保存した画像の相対パスと名前
     */
    async composeGrid(projectID: string, paths: string[]) {
        z.array(z.string()).min(2).parse(paths);
        const candidates = await this.inputs(projectID);
        const projectPath = await this.projectPath(projectID);
        const inputs = paths.map((relativePath) => {
            const input = this.matchInput(candidates, projectPath, relativePath);
            if (!input || input.kind !== 'image') throw new Error('作品か Library の画像を2枚以上選んでください。');
            return input;
        });
        const images = [];
        // 画像を向き情報に合わせて展開し、各入力を元の大きさで配置する
        for (const input of inputs) {
            const filePath = await resolveInside(this.config.projectsRoot, input.path);
            images.push(await this.media.read(filePath, async () => {
                const identity = await identify(filePath);
                if (!sameFile(identity, input.identity) || identity.fingerprint !== input.identity.fingerprint) throw new Error('素材が変わりました。一覧を読み直してください。');
                return sharp(filePath).rotate().toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
            }));
        }
        const columns = inputs.length === 2 ? 2 : inputs.length <= 4 ? 2 : inputs.length <= 9 ? 3 : Math.ceil(Math.sqrt(inputs.length));
        const rows = Math.ceil(inputs.length / columns);
        const cellWidth = Math.max(...images.map((image) => image.info.width));
        const cellHeight = Math.max(...images.map((image) => image.info.height));
        const hasTransparency = images.some((image) => {
            // アルファチャンネルの有無ではなく、透過した画素の有無で保存形式を選ぶ
            for (let offset = 3; offset < image.data.length; offset += 4) if (image.data[offset] < 255) return true;
            return false;
        });
        const cells = [];
        // マスごとに黒い余白を作り、画像自体の透過はそのまま残す
        for (let index = 0; index < columns * rows; index++) {
            const image = images[index];
            const left = image ? Math.floor((cellWidth - image.info.width) / 2) : 0;
            const top = image ? Math.floor((cellHeight - image.info.height) / 2) : 0;
            const input = image ? await sharp(image.data, { raw: { width: image.info.width, height: image.info.height, channels: 4 } }).extend({
                left, top, right: cellWidth - image.info.width - left, bottom: cellHeight - image.info.height - top, background: '#000000',
            }).png().toBuffer() : await sharp({ create: { width: cellWidth, height: cellHeight, channels: 4, background: '#000000' } }).png().toBuffer();
            cells.push({ input, left: (index % columns) * cellWidth, top: Math.floor(index / columns) * cellHeight });
        }
        const grid = sharp({ create: { width: cellWidth * columns, height: cellHeight * rows, channels: 4, background: '#00000000' } }).composite(cells);
        const output = await (hasTransparency ? grid.png() : grid.jpeg({ quality: 92 })).toBuffer();
        const first = await resolveInside(this.config.projectsRoot, inputs[0].path);
        const metadataPath = path.join(path.dirname(first), 'R2VStation.Folder.json');
        const result = await serialize(path.join(this.config.projectsRoot, inputs[0].path.split('/')[0]), () => serialize(metadataPath, async () => {
            let folder;
            // 説明と他の派生物の来歴を保持し、入力の並びを今回の記録へ追加する
            try { folder = await readJSON(metadataPath, folderSchema); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; folder = folderSchema.parse({ schemaVersion: 1, files: [] }); }
            const destination = await writeUniqueFile(path.join(path.dirname(first), path.parse(first).name + '_grid' + (hasTransparency ? '.png' : '.jpg')), output);
            try {
                folder.files.push({ name: path.basename(destination), identity: await identify(destination), derivedFrom: {
                    identity: inputs[0].identity, name: inputs[0].name, tool: 'grid',
                    settings: { inputs: inputs.map((input) => ({ path: input.path, identity: input.identity })) }, createdAt: new Date().toISOString(),
                } });
                await writeJSON(metadataPath, folderSchema, folder);
            } catch (error) {
                // 既存の素材保存と同じく、来歴を書けなかった出力はごみ箱へ送る
                await recycle([destination]);
                throw error;
            }
            return { path: this.relative(destination), name: path.basename(destination) };
        }));
        this.sync.notify();
        return result;
    }

    /** 入力を Worker へ送り、以後の進捗取得に必要な状態を一時領域へ残す。
     * @param projectID 操作中の作品 ID
     * @param relativePath 作品か Library に保存済みの入力
     * @param options ツールと設定
     * @param initialCutoutPath 保存済みの初期マスクの相対パス
     * @returns 受け付けたジョブ
     */
    async execute(projectID: string, relativePath: string, options: z.input<typeof workerOptionsSchema>, initialCutoutPath?: string): Promise<MaterialJob> {
        // 画面に列挙する素材と同じ範囲から入力を選ぶ
        const candidates = await this.inputs(projectID);
        const projectPath = await this.projectPath(projectID);
        const input = this.matchInput(candidates, projectPath, relativePath);
        if (!input) throw new Error('作品か Library の画像・動画を選んでください。');
        const valid = workerOptionsSchema.parse(options);
        const isImageTool = valid.tool === 'image-ben3' || valid.tool === 'image-rmbg' || valid.tool === 'image-anime-matte' || valid.tool === 'image-color-deburn' || valid.tool === 'image-anime-dehalo';
        if (isImageTool !== (input.kind === 'image')) throw new Error('画像には画像のツールを、動画には動画のツールを選んでください。');
        const filePath = await resolveInside(this.config.projectsRoot, input.path);
        let initialCutout: string | undefined;
        let initialCutoutRecord: { path: string; identity: z.infer<typeof identitySchema> } | undefined;
        // MatAnyone2 の初期マスクも、保存済みの素材の身元を記録する
        if (initialCutoutPath) {
            const mask = this.matchInput(candidates, projectPath, initialCutoutPath);
            if (!mask || mask.kind !== 'image' || valid.tool !== 'matanyone2') throw new Error('初期マスクには作品か Library の画像を選んでください。');
            initialCutout = await resolveInside(this.config.projectsRoot, mask.path);
            initialCutoutRecord = { path: mask.path, identity: mask.identity };
        }
        const id = randomUUID();
        const workerUrl = this.config.worker.url;
        // アップロード中は作品ごとの排他を保持し、送信完了後にフォルダを変更できるようにする
        const worker = await this.media.read(filePath, async () => {
            input.identity = await identify(filePath);
            return this.workerClient(workerUrl).create(filePath, valid, this.abort.signal, initialCutout);
        });
        const now = new Date().toISOString();
        const job = materialJobSchema.parse({ id, projectID, createdAt: now, updatedAt: now, input,
            initialCutout: initialCutoutRecord, options: valid, workerUrl, worker, files: [] });
        await serialize(this.jobDirectory(id), () => writeJSON(this.jobPath(id), materialJobSchema, job));
        this.sync.notify();
        return job;
    }

    /** Worker の稼働状態を返す。
     * @returns Worker の状態
     */
    async health() { return this.workerClient().health(); }

    /** 一時領域の正本から、実行中と完了したジョブを読み出す。
     * @param projectID 作品で絞り込む場合の ID
     * @returns 新しい順のジョブ
     */
    async list(projectID?: string): Promise<MaterialJob[]> {
        let names: string[];
        // 初回の実行前は一時領域がまだないため、空の一覧を返す
        try { names = await readdir(this.cacheDirectory); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return [];
        }
        const jobs: MaterialJob[] = [];
        // 保存や破棄と重なって消えた一時記録は、次の一覧からも外す
        for (const name of names) {
            if (!z.string().uuid().safeParse(name).success) continue;
            try {
                const job = await readJSON(this.jobPath(name), materialJobSchema);
                if (!projectID || job.projectID === projectID) jobs.push(job);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Material job record could not be read', { path: this.jobPath(name), error });
            }
        }
        return jobs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    }

    /** 生成ジョブの常駐処理から呼び出し、進捗取得と結果の受け取りを実行する。結果は保存か破棄まで保持する。 */
    async refresh(): Promise<void> {
        // 前回の通信が終わってから次のジョブを確認する
        for (const entry of await this.list()) {
            if (this.abort.signal.aborted) return;
            await serialize(this.jobDirectory(entry.id), async () => {
                let job: MaterialJob;
                try { job = await readJSON(this.jobPath(entry.id), materialJobSchema); }
                catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
                if (terminalStatuses.has(job.worker.status) && (job.worker.status !== 'succeeded' || job.files.length > 0)) return;
                const previous = JSON.stringify(job);
                // Worker の成功だけでは保存可能とせず、結果ファイルをすべて受け取る
                try {
                    const client = this.workerClient(job.workerUrl);
                    job.worker = await client.progress(job.worker.id, this.abort.signal);
                    if (job.worker.status === 'succeeded') {
                        for (const file of job.worker.files) {
                            const name = validateName(file.name);
                            const destination = path.join(this.jobDirectory(job.id), name);
                            await client.download(job.worker.id, name, destination, this.abort.signal);
                            job.files.push({ name, url: `/api/files/_?materialJobID=${job.id}&file=${encodeURIComponent(name)}` });
                        }
                        if (job.files.length === 0) throw new Error('Worker から結果が返りませんでした。もう一度実行してください。');
                    }
                } catch (error) {
                    if (this.abort.signal.aborted) return;
                    job.worker.status = 'failed';
                    job.worker.error = error instanceof Error ? error.message : String(error);
                    job.files = [];
                }
                // 進捗が変わったときに記録し、接続中の画面へ再取得を通知する
                if (previous !== JSON.stringify(job)) {
                    job.updatedAt = new Date().toISOString();
                    await writeJSON(this.jobPath(job.id), materialJobSchema, job);
                    this.sync.notify();
                }
            }).catch((error) => console.error('Material job refresh failed', { id: entry.id, error }));
        }
    }

    /** Worker に取り消しを要求する。
     * @param projectID 操作中の作品
     * @param jobID アプリのジョブ ID
     * @returns 取消要求後の状態
     */
    async cancel(projectID: string, jobID: string): Promise<MaterialJob> {
        return serialize(this.jobDirectory(jobID), async () => {
            const job = await this.find(projectID, jobID);
            job.worker = await this.workerClient(job.workerUrl).cancel(job.worker.id, this.abort.signal);
            job.updatedAt = new Date().toISOString();
            await writeJSON(this.jobPath(job.id), materialJobSchema, job);
            this.sync.notify();
            return job;
        });
    }

    /** 保存前の結果を配信する。
     * @param jobID アプリのジョブ ID
     * @param name 結果ファイル名
     * @param request 配信リクエスト
     * @returns 結果ファイルの応答
     */
    async result(jobID: string, name: string, request: Request): Promise<Response> {
        return serialize(this.jobDirectory(jobID), async () => {
            const job = await readJSON(this.jobPath(jobID), materialJobSchema);
            if (!job.files.some((file) => file.name === name)) throw new Error('結果が見つかりません。ジョブの状態を確認してください。');
            return serveFile(this.cacheDirectory, path.join(job.id, name), request, this.media);
        });
    }

    /** 入力の現在地の隣へ結果を保存し、身元と処理内容を来歴に残す。
     * @param projectID 操作中の作品
     * @param jobID アプリのジョブ ID
     * @param name 複数の結果がある場合のファイル名
     * @returns 保存したファイルのパスと身元
     */
    async save(projectID: string, jobID: string, name?: string) {
        return serialize(this.jobDirectory(jobID), async () => {
            const job = await this.find(projectID, jobID);
            const file = name ? job.files.find((entry) => entry.name === name) : job.files.find((entry) => entry.name.startsWith('result.'));
            // 一時結果が揃っていることを確認してから、入力の改名や移動を身元で追う
            if (job.worker.status !== 'succeeded' || !file) throw new Error('処理が完了した結果を選んでください。');
            const located = await locateReference(this.config.projectsRoot, { ...job.input, refId: job.id });
            const owner = located.reference.path.split('/')[0];
            const result = await serialize(path.join(this.config.projectsRoot, owner), async () => {
                const inputPath = await resolveInside(this.config.projectsRoot, located.reference.path);
                const inputIdentity = await identify(inputPath);
                if (inputIdentity.fingerprint !== job.input.identity.fingerprint) throw new Error('元の素材が変わっています。現在の素材で処理し直してください。');
                const tool = tools[job.options.tool];
                const parent = path.dirname(inputPath);
                const metadataPath = path.join(parent, 'R2VStation.Folder.json');
                return serialize(metadataPath, async () => {
                    let folder;
                    // フォルダ内の説明や既存の来歴に、今回の出力を追記する
                    try { folder = await readJSON(metadataPath, folderSchema); }
                    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; folder = folderSchema.parse({ schemaVersion: 1, files: [] }); }
                    let destination = '';
                    // 作成そのものを排他的に行い、外から同名ファイルが追加されても次の番号を選ぶ
                    for (let number = 1; ; number++) {
                        destination = path.join(parent, path.parse(inputPath).name + tool.suffix + (number === 1 ? '' : `-${String(number).padStart(2, '0')}`) + path.extname(file.name));
                        try { await copyFile(path.join(this.jobDirectory(job.id), file.name), destination, constants.COPYFILE_EXCL); break; }
                        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
                    }
                    // 保存した出力の身元を記録し、セッションの追随処理でも派生物として扱う
                    try {
                        const identity = await identify(destination);
                        folder.files.push({ name: path.basename(destination), identity, derivedFrom: {
                            identity: inputIdentity, name: path.basename(inputPath), tool: tool.provenance,
                            settings: { ...job.options, ...(job.initialCutout ? { initialCutout: job.initialCutout } : {}) }, createdAt: new Date().toISOString(),
                        } });
                        await writeJSON(metadataPath, folderSchema, folder);
                        return { path: this.relative(destination), identity };
                    } catch (error) {
                        // 来歴を書けなかった出力はごみ箱へ移し、一時結果から保存をやり直せるようにする
                        await recycle([destination]);
                        throw error;
                    }
                });
            });
            await this.remove(job);
            this.sync.notify();
            return result;
        });
    }

    /** 完了・失敗・取消済みの一時結果を破棄する。
     * @param projectID 操作中の作品
     * @param jobID アプリのジョブ ID
     */
    async discard(projectID: string, jobID: string): Promise<void> {
        await serialize(this.jobDirectory(jobID), async () => {
            const job = await this.find(projectID, jobID);
            if (!terminalStatuses.has(job.worker.status)) throw new Error('実行中の処理は、取り消してから破棄してください。');
            await this.remove(job);
            this.sync.notify();
        });
    }

    /** 結果の配信を閉じてから、このジョブの一時領域を除去する。
     * @param job 削除するジョブ
     */
    private async remove(job: MaterialJob): Promise<void> {
        const directory = this.jobDirectory(job.id);
        await this.media.release(directory);
        await rm(directory, { recursive: true });
    }

    /** 作品に属するジョブだけを取得する。
     * @param projectID 操作中の作品
     * @param jobID ジョブ ID
     * @returns 一時領域のジョブ
     */
    private async find(projectID: string, jobID: string): Promise<MaterialJob> {
        const job = await readJSON(this.jobPath(jobID), materialJobSchema);
        if (job.projectID !== projectID) throw new Error('この作品のジョブを選んでください。');
        return job;
    }

    /** 保存前の結果ファイルの絶対パスを返す。名前を省略したときは、確認用の画像 (preview) か主な結果 (result) を選ぶ。
     * @param projectID 操作中の作品
     * @param jobID アプリのジョブ ID
     * @param name 結果ファイル名
     * @returns 結果ファイルの名前と絶対パス
     */
    async resultFile(projectID: string, jobID: string, name?: string): Promise<{ name: string; filePath: string }> {
        return serialize(this.jobDirectory(jobID), async () => {
            const job = await this.find(projectID, jobID);
            const file = name ? job.files.find((entry) => entry.name === name)
                : job.files.find((entry) => entry.name.startsWith('preview.')) ?? job.files.find((entry) => entry.name.startsWith('result.')) ?? job.files[0];
            if (!file) throw new Error(job.worker.status === 'succeeded' ? '結果ファイルが見つかりません。list_material_jobs で結果ファイルの名前を確認してください。' : '処理が完了していません。完了を待ってから確認してください。');
            return { name: file.name, filePath: path.join(this.jobDirectory(job.id), file.name) };
        });
    }

    /** 保存前の結果画像を、MCP で見せる大きさの JPEG にする。
     * @param projectID 操作中の作品
     * @param jobID アプリのジョブ ID
     * @param name 結果ファイル名 (省略時は確認用の画像か主な結果)
     * @returns 結果ファイルの名前と JPEG のバイト列
     */
    async resultPreview(projectID: string, jobID: string, name?: string): Promise<{ name: string; data: Buffer }> {
        const file = await this.resultFile(projectID, jobID, name);
        if (!imageExtensions.has(path.extname(file.name).toLowerCase())) throw new Error(`結果 ${file.name} は画像ではないため表示できません。画像の結果ファイル名を指定するか、保存してから extract_frame でフレームを切り出してください。`);
        return { name: file.name, data: await serialize(this.jobDirectory(jobID), () => previewJpeg(file.filePath)) };
    }

    /** 作品フォルダの、作品ルートからの相対パスを返す。
     * @param projectID 作品 ID
     * @returns 作品ルートからの相対パス
     */
    private async projectPath(projectID: string): Promise<string> {
        const project = (await listProjects(this.config.projectsRoot)).projects.find((entry) => entry.id === projectID);
        if (!project) throw new Error('作品が見つかりません。');
        return project.path;
    }

    /** 入力候補から指定のパスの素材を選ぶ。作品ルートからのパスと、作品フォルダからのパスの両方を受け付ける。
     * @param candidates inputs() の結果
     * @param projectPath 作品フォルダの、作品ルートからの相対パス
     * @param relativePath 指定されたパス
     * @returns 一致した素材 (なければ undefined)
     */
    private matchInput<T extends { path: string }>(candidates: T[], projectPath: string, relativePath: string): T | undefined {
        const normalized = relativePath.replaceAll('\\', '/');
        // 作品ルートからのパスの完全一致を優先し、なければ作品フォルダ内のパスとして読む
        return candidates.find((entry) => entry.path === normalized) ?? candidates.find((entry) => entry.path === `${projectPath}/${normalized}`);
    }

    /** 一時記録の保存先を求める。
     * @param id ジョブ ID
     * @returns JSON の絶対パス
     */
    private jobPath(id: string): string { return path.join(this.jobDirectory(id), 'job.json'); }

    /** 保存・破棄の排他対象を返す。ロックは削除されるジョブのフォルダと同じ階層に置く。
     * @param id アプリのジョブ ID
     * @returns ジョブの一時フォルダ
     */
    private jobDirectory(id: string): string { return path.join(this.cacheDirectory, z.string().uuid().parse(id)); }

    /** 作品ルートからの相対パスへそろえる。
     * @param filePath 絶対パス
     * @returns 相対パス
     */
    private relative(filePath: string): string { return path.relative(this.config.projectsRoot, filePath).split(path.sep).join('/'); }

    /** サーバー終了時に、この操作層の通信を中断する。 */
    close(): void { this.abort.abort(); }
}
