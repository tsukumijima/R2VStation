import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { chromium, errors, type BrowserContext, type Locator, type Page } from 'patchright';
import { z } from 'zod';

import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities, imageModels, isImageEngine } from '~/.server/engines/capabilities';
import { estimateCost } from '~/.server/engines/pricing';
import { formatReference } from '~/.server/engines/prompt';
import { resolveSendFile } from '~/.server/engines/references';
import { identify, readJSON, sameFile, serialize, writeJSON } from '~/.server/fs';
import { identitySchema } from '~/.server/schema';

import type { Config } from '~/.server/config';
import type { EngineAdapter, GenerationProject, PollResult, PreparedReference } from '~/.server/engines/adapter';
import type { Operations } from '~/.server/operations';
import type { Take } from '~/.server/schema';

const models = { 'seedance-2.5': 'Seedance 2.5', 'seedance-2.0': 'Seedance 2.0', h3: 'MiniMax H3', ...imageModels };
const stepNames: Record<string, string> = {
    browser: 'ブラウザの起動', login: 'ログインの確認', session: 'セッションの準備', model: 'モデルの選択',
    mode: '生成モードの選択', settings: '設定の指定', references: '参照の追加', prompt: 'プロンプトの入力',
    ready: '投入前の確認', submit: '投入', reconcile: '受付結果の照合', poll: '完了の確認', download: 'ダウンロード',
    capacity: '生成枠の確認',
};
const assetSchema = z.object({
    identity: identitySchema, name: z.string(), assetID: z.string().uuid().optional(), folderUrl: z.string().url().optional(),
    version: z.number().int().positive().optional(), previousAssetIDs: z.array(z.string().uuid()).optional(),
});
const assetsSchema = z.object({
    assets: z.array(assetSchema),
    folders: z.array(z.object({ projectID: z.string().uuid(), name: z.string(), url: z.string().url() })).default([]),
});
const jobSchema = z.object({
    sessionUrl: z.string().url(), state: z.enum(['prepared', 'attempted', 'accepted']),
    previousIndexes: z.array(z.number().int()), resultIndex: z.number().int().optional(),
    projectID: z.string().uuid().optional(), sessionID: z.string().uuid().optional(), resultVideoPath: z.string().optional(),
    expectedModel: z.string().optional(),
    inputPrompt: z.string().optional(),
    inputReferences: z.array(z.object({ label: z.string(), assetID: z.string().uuid(), mediaPath: z.string() })).optional(),
    outputKind: z.enum(['image', 'video']).optional(), imageCount: z.number().optional(),
    resultImagePaths: z.array(z.string()).optional(),
});
type RunwayJob = z.infer<typeof jobSchema>;
type SetStep = (step: string) => void;

/** Runway で失敗した工程と、スクリーンショットの保存先を保持するエラー。 */
export class RunwayError extends Error {
    /**
     * @param step 失敗した画面操作の工程
     * @param message 利用者に返す理由
     * @param screenshot 保存できたスクリーンショットのパス
     * @param isSubmissionUnknown 生成ボタンの操作後で受付が未確定か
     */
    constructor(readonly step: string, message: string, readonly screenshot?: string, readonly isSubmissionUnknown = false) {
        super(message);
    }
}

/** server.js が所有する1つの Chrome で、画面操作を直列に実行する。 */
export class RunwayBrowser {
    private context?: BrowserContext;
    private page?: Page;
    private pending: Promise<unknown> = Promise.resolve();
    private isClosed = false;
    private readonly directory: string;

    /**
     * @param config プロファイルと作品フォルダの設定
     * @param dataDirectory アセットの対応とジョブの保存先
     * @param operations Runway セッションの URL を保存する操作層
     */
    constructor(private readonly config: Config, private readonly dataDirectory: string, private readonly operations?: Pick<Operations, 'readSession' | 'changeSession'>) {
        this.directory = path.join(dataDirectory, 'runway');
    }

    /** 同じプロファイルの画面操作を、エンジンの種類にかかわらず1本ずつ行う。
     * @param signal サーバー終了時の中断通知
     * @param operation 画面を使う処理
     * @returns 操作の結果
     */
    private async operate<T>(signal: AbortSignal, operation: (page: Page, setStep: SetStep) => Promise<T>): Promise<T> {
        const job = this.pending.catch(() => undefined).then(async () => {
            signal.throwIfAborted();
            if (this.isClosed) throw new Error('Runway の自動操作を終了しています。');
            let step = 'browser';
            try {
                // 初めて使うときだけ専用プロファイルを開き、普段使いの Chrome へは接続しない
                if (!this.context) {
                    this.context = await chromium.launchPersistentContext(this.config.runway.userDataDir, {
                        channel: 'chrome', headless: false, chromiumSandbox: true, colorScheme: 'dark', viewport: null,
                        args: ['--start-maximized'], acceptDownloads: true,
                    });
                    this.context.setDefaultTimeout(15000);
                    this.page = this.context.pages()[0] ?? await this.context.newPage();
                    this.context.on('close', () => { this.context = undefined; this.page = undefined; });
                    // 起動待ちの間に終了が要求された場合も、起動した Chrome を残さない
                    if (this.isClosed) { await this.context.close(); throw new Error('Runway の自動操作を終了しています。'); }
                }
                if (!this.page || this.page.isClosed()) this.page = await this.context.newPage();
                return await operation(this.page, (value) => { step = value; signal.throwIfAborted(); });
            } catch (error) {
                // 時間切れになったページ移動は裏で続くため、次の操作中に別画面へ移らないよう終了させる
                if (error instanceof errors.TimeoutError && error.message.startsWith('page.goto:') && this.page && !this.page.isClosed()) {
                    try {
                        const browserSession = await this.page.context().newCDPSession(this.page);
                        try { await browserSession.send('Page.stopLoading'); }
                        finally { await browserSession.detach(); }
                    } catch (stopError) { console.error('Runway navigation stop failed', stopError); }
                }
                // 生成枠の待機は正常な状態なので、エラー画像を作らず待ち行列へ返す
                if (step === 'capacity') throw new RunwayError(step, error instanceof Error ? error.message : String(error));
                // DOM の変更やログイン切れを、失敗した工程と実画面で追えるようにする
                const screenshot = path.join(this.directory, 'errors', `${Date.now()}-${step}.png`);
                let saved: string | undefined;
                try {
                    await mkdir(path.dirname(screenshot), { recursive: true });
                    if (this.page && !this.page.isClosed()) { await this.page.screenshot({ path: screenshot, timeout: 5000 }); saved = screenshot; }
                } catch (captureError) { console.error('Runway screenshot failed', captureError); }
                const message = error instanceof Error ? error.message : String(error);
                const isUnknown = error instanceof RunwayError && error.isSubmissionUnknown;
                if (step === 'poll' && error instanceof TransientPollError) {
                    throw new TransientPollError(`${message}${saved ? ` スクリーンショット: ${saved}` : ''}`, { cause: error });
                }
                // 完了確認中の接続エラーや読み込み待ちの時間切れは、同じジョブで再試行する
                if (step === 'poll' && (error instanceof errors.TimeoutError || /page\.(goto|reload): net::ERR_/.test(message))) {
                    throw new TransientPollError(`Runway の完了状況を取得できませんでした。通信の回復を待って再試行します。${message}${saved ? ` スクリーンショット: ${saved}` : ''}`, { cause: error });
                }
                throw new RunwayError(step, `Runway の${stepNames[step] ?? step}で失敗しました。${message}`, saved, isUnknown);
            }
        });
        this.pending = job;
        return job;
    }

    /** 生成画面を待ち、ログイン画面へ移った場合は人の操作を求める。
     * @param page 操作するページ
     */
    private async requireEditor(page: Page): Promise<void> {
        try { await page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ }).waitFor({ timeout: 30000 }); }
        catch (error) {
            if (/auth|login|sign[-_]?in/i.test(page.url()) || await page.getByRole('button', { name: /^(Log in|Sign in|Continue with Google)$/i }).count() > 0) {
                throw new Error('Runway にログインしてください。');
            }
            throw error;
        }
    }

    /** 画面のメニューで項目を選び、無効な項目には理由を付けてエラーを返す。
     * @param page 生成画面
     * @param control メニューを開くボタンの名前
     * @param value 選ぶ項目の名前
     */
    private async choose(page: Page, control: string, value: string): Promise<void> {
        await page.getByRole('button', { name: control, exact: true }).click();
        const option = page.getByRole('option', { name: value, exact: true });
        await option.waitFor();
        if (await option.isDisabled()) throw new Error(`${control} の ${value} は、現在のモデルと生成モードでは選べません。設定を選び直してください。`);
        await option.click();
        await page.getByRole('dialog', { name: control, exact: true }).waitFor({ state: 'hidden' });
    }

    /** Assets の現在のフォルダ内で、指定した名前の子フォルダを開くか作成する。
     * @param page Assets の一覧
     * @param name フォルダの名前
     */
    private async openFolder(page: Page, name: string): Promise<void> {
        await page.getByRole('button').filter({ has: page.getByRole('cell') }).first()
            .or(page.getByText('You’ve reached the end of your asset library.', { exact: true })).first().waitFor({ timeout: 30000 });
        const folder = page.getByRole('button').filter({ has: page.getByRole('cell', { name, exact: true }) });
        // 作成の応答が失われても、次回は同じ名前のフォルダを探してから進む
        if (await folder.count() === 0) {
            await page.getByRole('button', { name: 'New Folder', exact: true }).click();
            await page.getByRole('textbox', { name: 'Folder name', exact: true }).fill(name);
            await page.getByRole('button', { name: 'Create', exact: true }).click();
            await folder.waitFor();
        }
        const previous = page.url();
        await folder.dblclick();
        await page.waitForURL((url) => url.href !== previous && url.searchParams.has('parentId'));
    }

    /** 同名の候補を詳細画面で開き、画像・動画・音声に共通するアセット ID を読む。
     * @param page Assets の表
     * @param name アップロードに使ったファイル名
     * @returns 表の候補順に並ぶ ID
     */
    private async assetIDs(page: Page, name: string): Promise<string[]> {
        const rows = page.getByRole('button').filter({ has: page.getByRole('cell').filter({ hasText: name }) });
        const ids: string[] = [];
        for (let index = 0; index < await rows.count(); index++) {
            await rows.nth(index).dblclick();
            const viewer = page.getByRole('dialog', { name: 'Asset viewer', exact: true });
            try {
                const reuse = viewer.getByRole('link', { name: 'Reuse prompt', exact: true });
                await reuse.waitFor({ timeout: 120000 });
                ids.push(z.string().uuid().parse(new URL((await reuse.getAttribute('href'))!, page.url()).searchParams.get('assetId')));
            } finally {
                await viewer.getByRole('button', { name: 'Close lightbox', exact: true }).click();
                await viewer.waitFor({ state: 'hidden' });
            }
        }
        return ids;
    }

    /** 新しい参照を作品のフォルダへアップロードし、指紋とアセット ID の対応を記録する。
     * @param page Assets を開くページ
     * @param take 固定した参照
     * @param project 投入元の作品
     * @param homeUrl 画面から取得した生成ページの URL
     * @param signal 終了通知
     */
    private async uploadReferences(page: Page, take: Take, project: GenerationProject | undefined, homeUrl: URL, signal: AbortSignal): Promise<void> {
        if (!take.sentReferences?.length) return;
        if (!project) throw new Error('Runway の参照の保存先となる作品が指定されていません。');
        const cachePath = path.join(this.directory, 'assets.json');
        const cache = await this.readOptional(cachePath, assetsSchema) ?? { assets: [], folders: [] };
        for (const reference of take.sentReferences) {
            signal.throwIfAborted();
            // 音声を渡さない設定の参照動画は、音声を外した複製をアセットとして上げる
            const { filePath, identity } = await resolveSendFile(this.config, this.dataDirectory, reference, signal);
            const located = { identity };
            // 同じファイル ID を優先し、移動や複製では内容の一致から既存アセットを再利用する
            let asset = cache.assets.find((item) => sameFile(item.identity, located.identity) && item.identity.fingerprint === located.identity.fingerprint) ??
                cache.assets.find((item) => item.identity.fingerprint === located.identity.fingerprint);
            if (asset?.assetID || (asset && !asset.folderUrl)) continue;
            let folder = cache.folders.find((item) => asset?.folderUrl ? item.url === asset.folderUrl : item.projectID === project.id);
            // 作品名はローカルの作品フォルダ名に揃え、以降は作品 ID と保存した URL で追う
            if (!folder) {
                const url = new URL(homeUrl);
                url.pathname = url.pathname.replace(/\/ai-tools\/generate\/?$/, '/assets');
                url.search = '?tab=private&viewAs=table';
                await page.goto(url.href, { waitUntil: 'domcontentloaded' });
                await this.openFolder(page, 'R2VStation');
                await this.openFolder(page, project.path);
                folder = { projectID: project.id, name: project.path, url: page.url() };
                cache.folders.push(folder);
                await serialize(cachePath, () => writeJSON(cachePath, assetsSchema, cache));
            } else {
                await page.goto(folder.url, { waitUntil: 'domcontentloaded' });
            }
            await page.getByRole('button').filter({ has: page.getByRole('cell') }).first()
                .or(page.getByText('You’ve reached the end of your asset library.', { exact: true })).first().waitFor({ timeout: 30000 });
            const versions = cache.assets.filter((item) => sameFile(item.identity, located.identity));
            const version = Math.max(versions.length, ...versions.map((item) => item.version ?? 1), 0) + 1;
            const source = path.parse(filePath);
            const name = asset?.name ?? (version === 1 ? source.base : `${source.name}_v${version}${source.ext}`);
            // 名前は候補の検索に使い、詳細画面の ID の増分で新しいアセットを確定する
            const rows = page.getByRole('button').filter({ has: page.getByRole('cell').filter({ hasText: name }) });
            const before = asset?.previousAssetIDs ?? await this.assetIDs(page, name);
            // 途中の記録があれば Assets の増分を先に調べ、まだファイルがなければ送信を再開する
            let ids = asset ? await this.assetIDs(page, name) : before;
            if (!asset || ids.every((id) => before.includes(id))) {
                const uploadRoot = path.join(this.directory, 'uploads');
                await mkdir(uploadRoot, { recursive: true });
                const temporary = await mkdtemp(path.join(uploadRoot, 'reference-'));
                try {
                    const upload = path.join(temporary, name);
                    await copyFile(filePath, upload, constants.COPYFILE_EXCL);
                    if ((await identify(upload)).fingerprint !== located.identity.fingerprint) throw new Error('アップロードの準備中に参照の内容が変わりました。参照を確認して再試行してください。');
                    if (!asset) {
                        asset = { identity: located.identity, name, version, folderUrl: folder.url, previousAssetIDs: before };
                        cache.assets.push(asset);
                    }
                    await serialize(cachePath, () => writeJSON(cachePath, assetsSchema, cache));
                    await page.getByRole('button', { name: 'Upload', exact: true }).click();
                    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('menuitem', { name: 'File', exact: true }).click()]);
                    await chooser.setFiles(upload);
                    await rows.nth(before.length).waitFor({ timeout: 120000 });
                } finally {
                    // この操作で作ったアップロード用のコピーだけを片付ける
                    await rm(temporary, { recursive: true });
                }
            }
            ids = await this.assetIDs(page, name);
            const added = ids.filter((id) => !before.includes(id));
            if (added.length !== 1) throw new Error(`参照「${source.base}」のアップロード結果を一意に確認できません。Runway の Assets を確認してください。`);
            const assetID = z.string().uuid().parse(added[0]);
            await rows.nth(ids.indexOf(assetID)).dblclick();
            // アセットの詳細リンクでも ID を照合し、Runway が調整した実際の表示名を記録する
            const reuse = page.getByRole('dialog', { name: 'Asset viewer', exact: true }).getByRole('link', { name: 'Reuse prompt', exact: true });
            await reuse.waitFor();
            if (new URL((await reuse.getAttribute('href'))!, page.url()).searchParams.get('assetId') !== assetID) throw new Error('アップロードした参照のアセット ID が一致しません。');
            asset!.assetID = assetID;
            await page.getByRole('button', { name: 'Asset options', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
            const rename = page.getByRole('dialog', { name: 'Rename asset', exact: true });
            asset!.name = await rename.getByRole('textbox').inputValue();
            await rename.getByRole('button', { name: 'Cancel', exact: true }).click();
            const options = page.getByRole('dialog', { name: 'Asset options', exact: true });
            if (await options.isVisible()) await options.press('Escape');
            delete asset!.previousAssetIDs;
            await serialize(cachePath, () => writeJSON(cachePath, assetsSchema, cache));
            await page.getByRole('button', { name: 'Close lightbox', exact: true }).click();
        }
    }

    /** 参照を1件ずつ追加し、種類ごとの番号と入力の並びを保つ。
     * @param page 生成画面
     * @param take 入力を固定したテイク
     * @param signal 終了通知
     * @returns 入力の番号とアセット ID の対応
     */
    private async addReferences(page: Page, take: Take, signal: AbortSignal): Promise<{ label: string; assetID: string }[]> {
        const cachePath = path.join(this.directory, 'assets.json');
        const cache = await this.readOptional(cachePath, assetsSchema) ?? { assets: [], folders: [] };
        const numbers = { image: 0, video: 0, audio: 0 };
        const references: { label: string; assetID: string }[] = [];
        // 並列アップロードでは完了順に番号が付くため、各素材の表示を待ってから次へ進む
        for (const reference of take.sentReferences ?? []) {
            signal.throwIfAborted();
            const { filePath, identity } = await resolveSendFile(this.config, this.dataDirectory, reference, signal);
            const number = ++numbers[reference.kind];
            const label = `${{ image: 'Image', video: 'Video', audio: 'Audio' }[reference.kind]} ${number}`;
            // アップロードしたファイル (音声を外した複製を含む) の指紋でアセットを引く
            const known = cache.assets.find((asset) => asset.identity.fingerprint === identity.fingerprint);
            // 名前は検索の手掛かりにだけ使い、追加したチップのアセット ID で対応を確定する
            if (known) {
                let isMatched = false;
                for (let candidateIndex = 0; !isMatched; candidateIndex++) {
                    await page.getByRole('button', { name: 'Reference', exact: true }).click();
                    const dialog = page.getByRole('dialog', { name: 'Asset selector', exact: true });
                    await dialog.getByRole('searchbox', { name: 'Search', exact: true }).fill(known.name);
                    const candidates = dialog.getByRole('button').filter({ has: page.getByText(known.name, { exact: true }) });
                    try { await candidates.first().waitFor({ timeout: 30000 }); }
                    catch { throw new Error(`参照「${path.basename(filePath)}」の既存アセットが見つかりません。Runway の Assets を確認してください。`); }
                    if (candidateIndex >= await candidates.count()) throw new Error(`参照「${path.basename(filePath)}」の名前が一致する候補に、記録したアセット ID がありません。Runway の Assets を確認してください。`);
                    await candidates.nth(candidateIndex).dblclick();
                    await page.getByRole('button', { name: `Remove ${label}`, exact: true }).waitFor({ timeout: 120000 });
                    await page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ }).fill(`@${label} `);
                    const chip = page.locator('[data-reference]').filter({ hasText: label });
                    await chip.waitFor();
                    const assetID = z.string().uuid().parse(await chip.getAttribute('data-asset-id'));
                    // ID の記録がない旧キャッシュだけは、指紋から付けた旧名を照合して ID を補完する
                    if (!known.assetID && known.name.startsWith(`R2VStation_${reference.identity.fingerprint}.`)) {
                        known.assetID = assetID;
                        await serialize(cachePath, () => writeJSON(cachePath, assetsSchema, cache));
                    }
                    isMatched = assetID === known.assetID;
                    if (isMatched) references.push({ label: `@${label}`, assetID });
                    if (!isMatched) {
                        await page.getByRole('button', { name: `Remove ${label}`, exact: true }).click();
                        await page.getByRole('button', { name: `Remove ${label}`, exact: true }).waitFor({ state: 'hidden' });
                    }
                }
            } else throw new Error('Runway の参照の対応が記録されていません。');
            await page.getByRole('button', { name: `Remove ${label}`, exact: true }).waitFor({ timeout: 120000 });
        }
        return references;
    }

    /** 対応する Runway セッションの入力を入れ替える。生成ボタンを押す処理は含めない。
     * @param page 操作するページ
     * @param take 入力を固定したテイク
     * @param signal 終了通知
     * @param setStep 現在の工程の記録
     * @param project 投入元の作品
     * @returns Runway のセッションと投入前の記録
     */
    private async prepareOnPage(page: Page, take: Take, signal: AbortSignal, setStep: SetStep, project?: GenerationProject): Promise<RunwayJob> {
        setStep('settings');
        const engine = take.engine;
        if (!engine || !engine.engineId.startsWith('runway-')) throw new Error('Runway のエンジンを選んでください。');
        if (!(engine.model in models)) throw new Error('Runway ではこのモデルを使えません。');
        const model = models[engine.model as keyof typeof models];
        const isImage = isImageEngine(engine);
        const ability = capabilities(engine);
        if (isImage && !ability.imageCounts.includes(engine.imageCount ?? 1)) throw new Error('Runway の画像枚数は1枚か4枚にしてください。');
        if (engine.draft || take.draftOf) throw new Error('Runway では下書きモードを使えません。通常の生成を選んでください。');
        if (engine.generateAudio && !ability.supportsAudio) throw new Error('この Runway のモデルでは音声付きの生成を選べません。音声の設定をオフにしてください。');
        if (!ability.resolutions.includes(engine.resolution) || !ability.ratios.includes(engine.ratio) || !Number.isInteger(engine.duration) || engine.duration < ability.durations.min || engine.duration > ability.durations.max) throw new Error('Runway の解像度・縦横比・尺を選び直してください。');
        if (!project || !this.operations) throw new Error('Runway に渡す作品とセッションの情報がありません。');
        const { session } = await this.operations.readSession(project.id, project.sessionID);
        if (session.runway?.pendingTakeID && session.runway.pendingTakeID !== take.id) throw new Error('このセッションには受付結果を確認中の投入があります。Runway の履歴を照合してから再開してください。');
        setStep('login');
        await page.goto('https://app.runwayml.com/', { waitUntil: 'domcontentloaded' });
        const home = page.getByRole('link', { name: 'Home', exact: true });
        try { await home.waitFor({ timeout: 30000 }); }
        catch (error) {
            // 読み込みの失敗とログイン切れを区別し、認証画面を検出した場合だけログインを求める
            if (/auth|login|sign[-_]?in/i.test(page.url()) || await page.getByRole('button', { name: /^(Log in|Sign in|Continue with Google)$/i }).count() > 0) throw new Error('Runway にログインしてください。');
            throw error;
        }
        const homeUrl = await home.getAttribute('href');
        if (!homeUrl) throw new Error('Runway の生成画面へのリンクが見つかりません。');
        const url = new URL(homeUrl, page.url());
        setStep('references');
        await this.uploadReferences(page, take, project, url, signal);
        const previous = await this.readJob(take.id);
        const sessionUrl = session.runway?.sessionUrl ?? previous?.sessionUrl;
        url.search = `?newSession=true&mode=tools&tool=${isImage ? 'image' : 'video'}`;
        setStep('session');
        await page.goto(sessionUrl ?? url.href, { waitUntil: 'domcontentloaded' });
        await this.requireEditor(page);
        // 保存したセッションが削除されていたら、空の画面から別のセッションを作らず確認を求める
        if (sessionUrl) {
            const expectedID = new URL(sessionUrl).searchParams.get('sessionId');
            // 入力欄はセッションの情報より先に現れるため、タイトルの読み込みも待つ
            await page.getByTestId('session-title-with-session').waitFor();
            if (new URL(page.url()).searchParams.get('sessionId') !== expectedID || await page.getByTestId('session-title-with-session').count() !== 1) {
                throw new Error('対応する Runway のセッションを開けません。Runway 側で削除されていないか確認してください。');
            }
        }
        // 新規セッションは名前の確定で保存され、入力欄が作り直されるため、設定と参照は保存後に入れる
        const title = page.getByTestId('session-title-with-session').or(page.getByTestId('session-title-without-session'));
        await title.getByRole('button').first().click();
        const name = title.getByRole('textbox');
        await name.fill(`${project.name} / ${session.name}`);
        await name.press('Enter');
        await page.waitForURL((current) => current.searchParams.has('sessionId'), { timeout: 30000 });
        await page.getByTestId('session-title-with-session').waitFor();
        await this.requireEditor(page);
        setStep('model');
        await page.getByRole('radiogroup', { name: 'Output mode', exact: true }).getByRole('radio', { name: isImage ? 'Image' : 'Video', exact: true }).press('Space');
        const modelControl = isImage ? 'Image models' : 'Video models';
        await page.getByRole('button', { name: modelControl, exact: true }).click();
        await page.getByRole('combobox', { name: isImage ? 'Search image models' : 'Search video models', exact: true }).fill(model);
        await page.getByRole('option', { name: model, exact: true }).click();
        await page.getByRole('dialog', { name: modelControl, exact: true }).waitFor({ state: 'hidden' });
        // プロファイルに残った Keyframe などの選択を使わず、参照を番号で指定するモードにする
        if (!isImage && engine.model !== 'h3') await page.getByRole('radiogroup', { name: 'Input mode', exact: true }).getByText('Reference', { exact: true }).click();
        // プロファイルに残った Draft の選択も解除し、通常の生成に揃える
        if (engine.model === 'seedance-2.5') {
            await page.getByRole('button', { name: 'Choose generation mode', exact: true }).click();
            await page.getByRole('menuitemradio', { name: 'Generate', exact: true }).click();
            await page.getByRole('dialog', { name: 'Choose generation mode', exact: true }).waitFor({ state: 'hidden' });
        }
        setStep('mode');
        await page.getByTestId('credit-info-button').click();
        await page.getByRole('radio', { name: engine.engineId === 'runway-unlimited' ? 'Unlimited' : 'Credits', exact: true }).check();
        // モード切り替えでポップアップが描き直されるため、新しいダイアログへ Escape を送る
        await page.getByRole('dialog').press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        setStep('settings');
        if (!isImage || engine.model !== 'gemini-3.1-flash-lite-image') await this.choose(page, 'Resolution', engine.resolution);
        await this.choose(page, 'Aspect ratio', engine.ratio);
        if (isImage) {
            await this.choose(page, 'Number of images', String(engine.imageCount ?? 1));
            if (engine.model.startsWith('gpt-')) {
                await page.getByRole('button', { name: 'Advanced Settings', exact: true }).click();
                await this.choose(page, 'Quality', { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' }[engine.quality ?? 'medium']);
                await page.getByRole('dialog', { name: 'Advanced Settings', exact: true }).press('Escape');
                await page.getByRole('dialog', { name: 'Advanced Settings', exact: true }).waitFor({ state: 'hidden' });
            }
        } else {
            await page.getByRole('button', { name: 'Duration', exact: true }).click();
            const duration = page.getByRole('spinbutton', { name: 'Duration in seconds', exact: true });
            await duration.fill(String(engine.duration));
            await duration.press('Tab');
            await page.getByRole('dialog', { name: 'Duration', exact: true }).press('Escape');
            await page.getByRole('dialog', { name: 'Duration', exact: true }).waitFor({ state: 'hidden' });
        }
        const audio = page.getByRole('toolbar', { name: 'Settings Toolbar' }).getByRole('button', { name: 'Audio', exact: true });
        setStep('references');
        // 前のテイクの参照を外し、同じ画面でも今回の参照だけを指定した順番で追加する
        const remove = page.getByRole('button', { name: /^Remove (Image|Video|Audio) \d+$/ });
        while (await remove.count() > 0) {
            const count = await remove.count();
            await remove.first().click();
            await page.waitForFunction((previousCount) => Array.from(document.querySelectorAll('button[aria-label]'))
                .filter((button) => /^Remove (Image|Video|Audio) \d+$/.test(button.getAttribute('aria-label') ?? '')).length < previousCount, count);
        }
        const inputReferences = await this.addReferences(page, take, signal);
        // 画像参照の追加で縦横比が自動変更されるため、参照を揃えてから指定値を適用する
        if (isImage) await this.choose(page, 'Aspect ratio', engine.ratio);
        // 音声参照の追加で音声生成がオンになるため、全参照を追加してから指定値を適用する
        if (!isImage && (await audio.getAttribute('aria-pressed') === 'true') !== engine.generateAudio) await audio.click();
        setStep('prompt');
        await page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ }).fill(take.sentPrompt ?? '');
        // 入力が保存されてセッションの URL が付くまで待ち、結果を別のセッションと取り違えない
        await page.waitForURL((current) => current.searchParams.has('sessionId'), { timeout: 30000 });
        const inputPrompt = await this.readPrompt(page);
        // テイクに記録した全文が画面にも入ったことを、投入前に確定する
        if (inputPrompt !== (take.sentPrompt ?? '')) throw new Error('Runway に入力したプロンプトが、テイクに記録した全文と一致しません。プロンプトを確認してください。');
        const media = await this.readReferenceMedia(page);
        const job: RunwayJob = { sessionUrl: page.url(), state: 'prepared', previousIndexes: [], projectID: project.id, sessionID: project.sessionID, expectedModel: model, inputPrompt, outputKind: isImage ? 'image' : 'video', imageCount: isImage ? engine.imageCount ?? 1 : undefined,
            inputReferences: inputReferences.map((reference) => {
                const source = media.find((item) => item.label === reference.label);
                if (!source) throw new Error('Runway に追加した参照の表示を確認できません。参照を確認してください。');
                return { ...reference, mediaPath: source.mediaPath };
            }),
        };
        await this.saveJob(take.id, job);
        await this.operations.changeSession(project.id, project.sessionID, (data) => { data.runway = { ...data.runway, sessionUrl: job.sessionUrl }; });
        setStep('ready');
        if (isImage && (await page.getByRole('button', { name: 'Number of images', exact: true }).innerText()).trim() !== String(engine.imageCount ?? 1)) throw new Error('Runway の画像枚数が指定値と一致しません。');
        if (!isImage && (await page.getByRole('button', { name: 'Duration', exact: true }).innerText()).trim() !== `${engine.duration}s`) throw new Error('Runway の尺が指定値と一致しません。');
        if (!isImage && (await audio.getAttribute('aria-pressed') === 'true') !== engine.generateAudio) throw new Error('Runway の音声設定が指定値と一致しません。');
        if ((await page.getByRole('button', { name: modelControl, exact: true }).innerText()).trim() !== model) throw new Error('Runway のモデルが指定値と一致しません。');
        if ((!isImage || engine.model !== 'gemini-3.1-flash-lite-image') && (await page.getByRole('button', { name: 'Resolution', exact: true }).innerText()).trim() !== engine.resolution) throw new Error('Runway の解像度が指定値と一致しません。');
        if ((await page.getByRole('button', { name: 'Aspect ratio', exact: true }).innerText()).trim() !== engine.ratio) throw new Error('Runway の縦横比が指定値と一致しません。');
        await page.getByTestId('credit-info-button').click();
        const isCorrectMode = await page.getByRole('radio', { name: engine.engineId === 'runway-unlimited' ? 'Unlimited' : 'Credits', exact: true }).isChecked();
        await page.getByRole('dialog').press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
        if (!isCorrectMode) throw new Error('Runway の生成モードが指定値と一致しません。');
        return job;
    }

    /** 投入直前の画面を用意し、検証用に保存する。
     * @param take 入力を固定したテイク
     * @param signal 終了通知
     * @param project 投入元の作品
     * @returns セッションの URL とスクリーンショット
     */
    async prepare(take: Take, signal: AbortSignal, project?: GenerationProject): Promise<{ sessionUrl: string; screenshot: string }> {
        return this.operate(signal, async (page, setStep) => {
            const existing = await this.readJob(take.id);
            if (existing && existing.state !== 'prepared') throw new Error('既に投入を試みたテイクです。Runway の履歴を確認してください。');
            const job = await this.prepareOnPage(page, take, signal, setStep, project);
            const screenshot = path.join(this.directory, 'prepared', `${take.id}.png`);
            await mkdir(path.dirname(screenshot), { recursive: true });
            await page.screenshot({ path: screenshot });
            return { sessionUrl: job.sessionUrl, screenshot };
        });
    }

    /** 承認済みのテイクを一度だけ投入する。受付不明時も再クリックしない。
     * @param take 入力を固定したテイク
     * @param signal 終了通知
     * @param project 投入元の作品
     * @returns ローカルの記録から結果を追える ID
     */
    async submit(take: Take, signal: AbortSignal, project?: GenerationProject): Promise<{ engineJobId: string }> {
        return this.operate(signal, async (page, setStep) => {
            const existing = await this.readJob(take.id);
            // サーバー再起動後や同じテイクの再呼び出しでは、履歴の照合だけを行う
            if (existing && existing.state !== 'prepared') {
                setStep('reconcile');
                try {
                    const result = await this.resultOnPage(page, existing);
                    if (!result) throw new Error('受付結果が画面に表示されませんでした。');
                    return await this.acceptResult(take.id, existing, result);
                } catch (error) {
                    throw new RunwayError('reconcile', `投入結果が未確定です。Runway の ${existing.sessionUrl} を確認してください。${error instanceof Error ? error.message : String(error)}`, undefined, true);
                }
            }
            const job = await this.prepareOnPage(page, take, signal, setStep, project);
            // 一覧の末尾まで読み、画面外にある既存結果も含めて投入前の行番号を固定する
            const lastIndex = await this.lastResultIndex(page);
            job.previousIndexes = Array.from({ length: lastIndex + 1 }, (_, index) => index);
            const generate = page.getByRole('button', { name: 'Generate', exact: true });
            // Runway 側で生成枠の待機が必要と表示されたら、クリックせず待ち行列へ返す
            if (take.engine?.engineId === 'runway-unlimited' && await generate.getAttribute('data-soft-disabled') === 'true') {
                await generate.focus();
                const limited = page.getByRole('tooltip').filter({ hasText: 'Please wait, or switch to' });
                try { await limited.waitFor({ timeout: 1500 }); }
                catch (error) { if (!(error instanceof errors.TimeoutError)) throw error; }
                if (await limited.isVisible()) {
                    setStep('capacity');
                    throw new Error('Runway Unlimited の生成枠が空くまで、投入前の待ち行列で待機します。');
                }
            }
            if (await generate.isDisabled() || await generate.getAttribute('data-soft-disabled') === 'true') throw new Error('Runway の生成ボタンを押せません。Runway 側の処理状況と入力を確認してください。');
            setStep('submit');
            // クリックより先に記録し、応答やプロセスを失っても二重投入を防ぐ
            job.state = 'attempted';
            await this.saveJob(take.id, job);
            if (job.projectID && job.sessionID && this.operations) await this.operations.changeSession(job.projectID, job.sessionID, (session) => {
                session.runway = { sessionUrl: job.sessionUrl, pendingTakeID: take.id };
            });
            try {
                signal.throwIfAborted();
                await generate.click();
                await this.requireFeedView(page);
                // 既存の行が表示済みでも、新しい番号の行が増えるまで受付済みと扱わない
                await page.locator(`[data-item-index="${lastIndex + 1}"]`).first().waitFor({ timeout: 60000 });
                const result = await this.resultOnPage(page, job);
                if (!result) throw new Error('受付結果が画面に表示されませんでした。');
                return await this.acceptResult(take.id, job, result);
            } catch (error) {
                throw new RunwayError('submit', `投入できたか確認できません。自動で再投入せず、Runway の履歴を確認してください。${error instanceof Error ? error.message : String(error)}`, undefined, true);
            }
        });
    }

    /** 結果の行を読めるように、生成画面の表示を一覧にする。
     * @param page 生成画面
     */
    private async requireFeedView(page: Page): Promise<void> {
        const feed = page.getByRole('button', { name: 'Feed view', exact: true });
        await feed.waitFor();
        // 表示の選択は Runway 側に保存されるため、格子が選ばれているときだけ切り替える
        if (await feed.getAttribute('aria-pressed') !== 'true') {
            await feed.click();
            await page.getByRole('button', { name: 'Feed view', exact: true, pressed: true }).waitFor();
        }
    }

    /** 動画の結果を含む一覧の行を取る。CSS のビルド時のクラス名には依存しない。
     * @param page 生成画面
     * @returns 結果の行
     */
    private resultRows(page: Page): Locator {
        return page.locator('[data-item-index]').filter({ has: page.locator('[data-output-mode="video"],[data-output-mode="image"]') });
    }

    /** 参照チップを送信用の表記へ戻し、プロンプト全文を読む。
     * @param page 生成画面
     * @returns 参照番号を含む全文
     */
    private async readPrompt(page: Page): Promise<string> {
        return page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ }).evaluate((node) => {
            const copy = node.cloneNode(true) as HTMLElement;
            copy.querySelectorAll('[data-reference]').forEach((chip) => chip.replaceWith(chip.getAttribute('data-reference')!));
            return copy.textContent ?? '';
        });
    }

    /** 参照の一覧から、番号と配信元ファイルのパスを読む。
     * @param page 生成画面
     * @returns 署名付き URL の有効期限に依存しない参照の対応
     */
    private async readReferenceMedia(page: Page): Promise<{ label: string; mediaPath: string }[]> {
        const items = await page.getByRole('button', { name: /^Remove (Image|Video|Audio) \d+$/ }).evaluateAll((buttons) => buttons.map((button) => {
            const media = button.parentElement!.querySelector<HTMLImageElement | HTMLVideoElement | HTMLAudioElement>('img,video,audio');
            return { label: `@${button.getAttribute('aria-label')!.replace('Remove ', '')}`, src: media?.src };
        }));
        const references = items.map((item) => {
            let url = item.src ? new URL(item.src) : undefined;
            // 画像プロキシの末尾には元の URL が Base64 URL 形式で入るため、署名を除いたパスで比較する
            if (url?.hostname === 'img.runwayml.com') url = new URL(Buffer.from(url.pathname.split('/').at(-1)!.replace(/\.[a-z]+$/, ''), 'base64url').toString());
            return { label: item.label, mediaPath: url?.pathname };
        });
        // 音声の一覧にはアイコンしかないため、プレビューの audio 要素から配信元を読む
        for (const reference of references) {
            if (reference.mediaPath) continue;
            const label = reference.label.slice(1);
            await page.getByRole('button', { name: `Remove ${label}`, exact: true }).locator('..').getByRole('button', { name: `View ${label} larger`, exact: true }).click();
            const dialog = page.getByRole('dialog', { name: label, exact: true });
            try {
                const audio = dialog.locator('audio[src]');
                await audio.waitFor({ state: 'attached' });
                reference.mediaPath = new URL((await audio.getAttribute('src'))!).pathname;
            } finally {
                await dialog.getByRole('button', { name: 'Close', exact: true }).click();
                await dialog.waitFor({ state: 'hidden' });
            }
        }
        return references.map((reference) => ({ label: reference.label, mediaPath: reference.mediaPath! }));
    }

    /** プロンプト本文に登場しない参照も、番号をチップに変換してアセット ID を読み取る。
     * @param page 入力を復元した生成画面
     * @returns 全参照の番号とアセット ID
     */
    private async readReferenceAssetIDs(page: Page): Promise<{ label: string; assetID: string }[]> {
        const labels = await page.getByRole('button', { name: /^Remove (Image|Video|Audio) \d+$/ }).evaluateAll((buttons) =>
            buttons.map((button) => `@${button.getAttribute('aria-label')!.replace('Remove ', '')}`));
        const references: { label: string; assetID: string }[] = [];
        if (labels.length === 0) return references;
        const prompt = await this.readPrompt(page);
        const textbox = page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ });
        const mentions = await textbox.locator('[data-reference][data-asset-id]').evaluateAll((chips) => chips.map((chip) => ({
            label: chip.getAttribute('data-reference'), assetID: chip.getAttribute('data-asset-id'),
        })));
        let hasEditedPrompt = false;
        try {
            // 復元済みのチップを優先し、本文にない参照だけ一時入力で ID を確認する
            for (const label of labels) {
                const mention = mentions.find((item) => item.label === label);
                if (mention) {
                    references.push({ label, assetID: z.string().uuid().parse(mention.assetID) });
                    continue;
                }
                hasEditedPrompt = true;
                // 同じ参照を続けて入力してもチップに変換されるよう、一度空にする
                await textbox.fill('');
                await textbox.fill(`${label} `);
                const chip = page.locator('[data-reference]').filter({ hasText: label.slice(1) });
                await chip.waitFor();
                references.push({ label, assetID: z.string().uuid().parse(await chip.getAttribute('data-asset-id')) });
            }
        } finally {
            // 照合が終わったら、復元されたプロンプトの全文を元に戻す
            if (hasEditedPrompt) await textbox.fill(prompt);
        }
        return references;
    }

    /** 一覧の末尾へ移動し、画面外も含む最後の行番号を読む。
     * @param page 生成画面
     * @returns 結果がなければ -1、それ以外は最後の行番号
     */
    private async lastResultIndex(page: Page): Promise<number> {
        await this.requireEditor(page);
        // 結果がない新規セッションには一覧自体がなく、投入前の行番号は -1 になる
        if (await page.getByTestId('virtuoso-scroller').count() === 0 && await page.locator('[data-item-index]').count() === 0) return -1;
        await this.requireFeedView(page);
        let list = page.getByTestId('virtuoso-scroller').filter({ has: page.locator('[data-item-index]'), hasNot: page.locator('[data-output-mode]') });
        // サムネイル一覧がない画面では、結果一覧から最後の行番号を読む
        if (await list.count() === 0) list = page.getByTestId('virtuoso-scroller').filter({ has: page.locator('[data-output-mode]') });
        if (await list.count() === 0) return -1;
        // 仮想化された一覧はスクロール後に描き直されるため、描画を待ってから番号を読む
        await list.evaluate(async (node) => {
            node.scrollTop = node.scrollHeight;
            await new Promise(requestAnimationFrame);
            await new Promise(requestAnimationFrame);
        });
        const indexes = await list.locator('[data-item-index]').evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute('data-item-index'))));
        return Math.max(-1, ...indexes);
    }

    /** テイクと結果の対応を保存してから、同じセッションの次の投入を許可する。
     * @param takeID テイクの識別子
     * @param job 投入前の記録
     * @param result 今回の結果の行
     * @returns 受付したジョブの ID
     */
    private async acceptResult(takeID: string, job: RunwayJob, result: Locator): Promise<{ engineJobId: string }> {
        job.resultIndex = Number(await result.getAttribute('data-item-index'));
        job.state = 'accepted';
        await this.saveJob(takeID, job);
        if (job.projectID && job.sessionID && this.operations) await this.operations.changeSession(job.projectID, job.sessionID, (session) => {
            if (session.runway?.pendingTakeID === takeID) delete session.runway.pendingTakeID;
        });
        return { engineJobId: takeID };
    }

    /** 記録したセッションと行だけを探し、古い結果を今回の結果として扱わない。
     * @param page 操作するページ
     * @param job 投入直前に残した記録
     * @returns 今回の結果の行 (未確認なら undefined)
     */
    private async resultOnPage(page: Page, job: RunwayJob): Promise<Locator | undefined> {
        if (new URL(page.url()).searchParams.get('sessionId') !== new URL(job.sessionUrl).searchParams.get('sessionId')) {
            await page.goto(job.sessionUrl, { waitUntil: 'domcontentloaded' });
            await this.requireEditor(page);
        }
        await this.requireFeedView(page);
        const rows = this.resultRows(page);
        await rows.first().waitFor({ timeout: 15000 });
        const lastIndex = await this.lastResultIndex(page);
        const previousLastIndex = Math.max(-1, ...job.previousIndexes);
        // 受付不明時も増分がちょうど1件のときだけ結び付け、複数件増えていたら人の確認を待つ
        if (job.resultIndex === undefined && lastIndex !== previousLastIndex + 1) return undefined;
        const resultIndex = job.resultIndex ?? lastIndex;
        if (resultIndex < 0 || resultIndex > lastIndex) return undefined;
        // フィードは画面外の行を DOM から外すため、記録した行の位置へ移動する
        if (await rows.and(page.locator(`[data-item-index="${resultIndex}"]`)).count() === 0) {
            let list = page.getByTestId('virtuoso-scroller').filter({ has: page.locator('[data-item-index]'), hasNot: page.locator('[data-output-mode]') });
            const hasThumbnails = await list.count() > 0;
            if (!hasThumbnails) list = page.getByTestId('virtuoso-scroller').filter({ has: page.locator('[data-output-mode]') });
            const rowHeight = Number(await list.locator('[data-item-index]').first().getAttribute('data-known-size'));
            await list.evaluate((node, position) => { node.scrollTop = position; }, resultIndex * rowHeight);
            // サムネイル一覧ではサムネイルを押すと、対応する結果の行が表示される
            if (hasThumbnails) await list.locator(`[data-item-index="${resultIndex}"]`).getByRole('button').click();
            await rows.and(page.locator(`[data-item-index="${resultIndex}"]`)).waitFor();
        }
        const result = rows.and(page.locator(`[data-item-index="${resultIndex}"]`));
        // 結果の情報が読み込まれるまで待ち、記録したモデルと照合する
        if (job.expectedModel) {
            try { await result.getByText(job.expectedModel, { exact: true }).waitFor(); }
            catch (error) {
                // 開き直した直後の待機表示が更新されるのを待ち、モデル名がまだない画像だけ次の確認へ回す
                if (error instanceof errors.TimeoutError && job.outputKind === 'image' && job.state !== 'accepted' && await result.locator('[data-image-placeholder]').count() > 0) return undefined;
                throw error;
            }
        }
        // 新しい行の入力を復元して照合し、手動投入などで増えた別の結果は受付不明のまま残す
        if (job.state !== 'accepted' && job.inputPrompt !== undefined && job.inputReferences) {
            // 画像にはラベルのないモデルもあるため、結果行の再利用アイコンから入力を復元する
            if (job.outputKind === 'image') await result.getByRole('button').filter({ has: page.locator('svg.lucide-refresh-cw') }).click();
            else await result.getByRole('button', { name: 'Reuse settings', exact: true }).click();
            const prompt = await this.readPrompt(page);
            if (prompt !== job.inputPrompt) throw new Error('Runway の結果に記録されたプロンプトが、送信した全文と一致しません。履歴を確認してください。');
            // プロンプト本文で使わなかった参照も含め、番号とアセット ID を照合する
            const references = await this.readReferenceAssetIDs(page);
            if (references.length !== job.inputReferences.length || job.inputReferences.some((reference) =>
                !references.some((item) => item.label === reference.label && item.assetID === reference.assetID))) {
                throw new Error('Runway の結果に記録された参照と順番が一致しません。履歴を確認してください。');
            }
        }
        const video = result.locator('video[data-in-feed="true"]');
        if (job.outputKind === 'image' && job.resultImagePaths) {
            // 行の再描画直後は画像がまだないため、保存済みの枚数が現れてから ID を照合する
            await result.locator('img[role="button"][aria-roledescription="draggable"]').nth(job.resultImagePaths.length - 1).waitFor({ state: 'attached' });
            const paths = await this.imageResultPaths(result);
            if (JSON.stringify(paths) !== JSON.stringify(job.resultImagePaths)) throw new Error('記録した結果と画像の ID が一致しません。Runway の履歴を確認してください。');
        }
        if (job.resultVideoPath && await video.count() > 0) {
            const source = await video.first().getAttribute('src');
            if (source && new URL(source).pathname !== job.resultVideoPath) throw new Error('記録した結果と動画の ID が一致しません。Runway の履歴を確認してください。');
        }
        return result;
    }

    /** 未確定の投入を再送せず、同じセッションに結果が現れた場合だけ再開する。
     * @param takeID テイクの識別子
     * @param signal 終了通知
     * @returns 受付を確認できた場合の ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal): Promise<{ engineJobId: string } | undefined> {
        const job = await this.readJob(takeID);
        if (!job) return undefined;
        // クリック前の記録だけなら未投入と確認できるため、待ち行列から準備を再開できる
        if (job.state === 'prepared') throw new RunwayError('ready', '生成ボタンを押す前に処理が中断されました。投入前の準備から再試行します。');
        return this.operate(signal, async (page, setStep) => {
            setStep('reconcile');
            const result = await this.resultOnPage(page, job);
            if (!result) return undefined;
            return this.acceptResult(takeID, job, result);
        });
    }

    /** 結果の行で完了・処理中・失敗を読み取る。
     * @param takeID テイクの識別子
     * @param signal 終了通知
     * @returns 生成状態と、ダウンロードする結果の ID
     */
    async poll(takeID: string, signal: AbortSignal): Promise<PollResult> {
        return this.operate(signal, async (page, setStep) => {
            setStep('poll');
            const job = await this.readJob(takeID);
            if (!job) throw new Error('Runway のジョブ記録が見つかりません。');
            // 取得不可の表示は再読み込みで消えることがあるため、同じ結果を1回だけ読み直す
            for (let attempt = 0; attempt < 2; attempt++) {
                const row = await this.resultOnPage(page, job);
                if (!row) throw new Error('記録した Runway の結果を見つけられません。セッションの履歴を確認してください。');
                if (job.outputKind === 'image') {
                    const output = row.locator('[data-output-mode="image"]');
                    const images = row.locator('img[role="button"][aria-roledescription="draggable"]');
                    const cancel = output.getByRole('button', { name: 'Cancel', exact: true });
                    const failure = output.getByText(/failed|error|rejected/i);
                    const pending = output.locator('[data-image-placeholder]');
                    await images.first().or(cancel).or(pending).or(failure).first().waitFor({ state: 'attached' });
                    if (await cancel.count() || await pending.count()) return this.readProgress(output);
                    if (await failure.count()) return { status: 'failed', error: await failure.first().innerText() };
                    const paths = await this.imageResultPaths(row);
                    if (paths.length !== job.imageCount) throw new TransientPollError('Runway の完成画像を読み込み中です。同じ結果を再確認します。');
                    if (!job.resultImagePaths && !await this.resultOnPage(page, { ...job, state: 'attempted' })) throw new Error('完成画像の入力を再確認できません。');
                    job.resultImagePaths = paths;
                    await this.saveJob(takeID, job);
                    return { status: 'succeeded', imageUrls: paths.map((_, index) => `runway:${takeID}:${index}`) };
                }
                const output = row.locator('[data-output-mode="video"]');
                const failure = output.getByRole('main').filter({ hasText: /error|failed|rejected|cancelled/i });
                const unavailable = output.getByText('This generation is no longer available.', { exact: true });
                // Unlimited の順番待ちの間は、生成中の Cancel も進み具合も出ない
                const queue = output.getByText('In queue', { exact: true });
                const progress = output.locator('[data-progress]');
                // 行の表示直後には video 要素がないため、状態を表す要素が現れるまで待つ
                await output.locator('video[src]').or(output.getByRole('button', { name: 'Cancel', exact: true }))
                    .or(queue).or(progress).or(failure).or(unavailable).first().waitFor({ state: 'attached' });
                const video = row.locator('video[data-in-feed="true"]');
                if (await video.count() > 0 && await video.first().getAttribute('src')) {
                    // 完了までに一覧の行が変わった場合も、入力を再照合してから動画の ID を固定する
                    if (!job.resultVideoPath && !await this.resultOnPage(page, { ...job, state: 'attempted' })) throw new Error('完了した Runway の結果を再確認できません。履歴を確認してください。');
                    const videoPath = new URL((await video.first().getAttribute('src'))!).pathname;
                    if (job.resultVideoPath && job.resultVideoPath !== videoPath) throw new Error('記録した結果と動画の ID が一致しません。Runway の履歴を確認してください。');
                    job.resultVideoPath = videoPath;
                    await this.saveJob(takeID, job);
                    return { status: 'succeeded', videoUrl: `runway:${takeID}` };
                }
                // 再試行中の表示にも failed が含まれ得るため、処理中の Cancel を先に判定する
                if (await row.getByRole('button', { name: 'Cancel', exact: true }).count() > 0 || await progress.count() > 0) return this.readProgress(output);
                if (await queue.count() > 0) return { status: 'queued' };
                if (await failure.count() > 0) throw new Error(await failure.innerText());
                if (await unavailable.count() === 0) break;
                if (attempt === 1) throw new Error('この生成結果は Runway で取得できなくなっています。Runway の履歴を確認してください。');
                await page.reload({ waitUntil: 'domcontentloaded' });
                await this.requireEditor(page);
            }
            throw new TransientPollError('Runway の結果の表示を切り替え中です。同じ結果を再確認します。');
        });
    }

    /** 対象の出力領域に表示された待ち状態とパーセンテージだけを読む。
     * @param output 入力を照合済みの結果行の出力領域
     * @returns 状態と、パーセンテージが表示されている場合の割合
     */
    private async readProgress(output: Locator): Promise<PollResult> {
        const text = await output.innerText();
        const status = /queued|waiting/i.test(text) ? 'queued' : 'running';
        // 同じ出力領域にパーセンテージが1つだけあるときに限り、表示値を採用する
        const percentages = [...text.matchAll(/(?<![\d.+-])\b(\d{1,3}(?:\.\d+)?)\s*%/g)];
        const percent = percentages.length === 1 ? Number(percentages[0][1]) : undefined;
        return { status, progress: status === 'running' && percent !== undefined && percent <= 100 ? percent / 100 : undefined };
    }

    /** Runway のダウンロードボタンから、同じ結果を一時ファイルへ保存する。
     * @param url poll() が返した結果の ID
     * @param destination 保存先
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> {
        await this.operate(signal, async (page, setStep) => {
            setStep('download');
            const [id, imageIndex] = url.replace(/^runway:/, '').split(':');
            const takeID = z.string().uuid().parse(id);
            const job = await this.readJob(takeID);
            if (!job) throw new Error('Runway のジョブ記録が見つかりません。');
            const row = await this.resultOnPage(page, job);
            if (!row) throw new Error('ダウンロードする結果が見つかりません。');
            if (job.outputKind === 'image') {
                const index = z.coerce.number().int().nonnegative().parse(imageIndex);
                if (!job.resultImagePaths?.[index]) throw new Error('ダウンロードする画像の対応がありません。');
                const image = row.locator('img[role="button"][aria-roledescription="draggable"]').nth(index);
                await image.hover();
                const download = image.locator('..').getByRole('button').filter({ has: page.locator('svg.lucide-download') });
                const downloads = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), download.click()]);
                await downloads[0].saveAs(destination);
                const failure = await downloads[0].failure();
                if (failure) throw new Error(failure);
                return;
            }
            await row.hover();
            const download = page.waitForEvent('download', { timeout: 60000 });
            // クリック失敗時にも待機の Promise を扱い、未処理の Promise rejection を防ぐ
            const results = await Promise.all([download, row.getByRole('button', { name: 'Download', exact: true }).click()]);
            await results[0].saveAs(destination);
            const failure = await results[0].failure();
            if (failure) throw new Error(`Runway の動画を保存できませんでした。${failure}`);
            signal.throwIfAborted();
        });
    }

    /** 結果行の画像を表示順で読み、期限つきの署名を除いた元のパスを返す。
     * @param row 画像の結果行
     * @returns 各画像のパス
     */
    private async imageResultPaths(row: Locator): Promise<string[]> {
        const sources = await row.locator('img[role="button"][aria-roledescription="draggable"]').evaluateAll((nodes) => nodes.map((node) => (node as HTMLImageElement).src));
        return sources.map((source) => {
            let url = new URL(source);
            // Base64 URL 形式の画像プロキシを展開し、元のファイルのパスを照合する
            if (url.hostname === 'img.runwayml.com') url = new URL(Buffer.from(url.pathname.split('/').at(-1)!.replace(/\.[a-z]+$/, ''), 'base64url').toString());
            return url.pathname;
        });
    }

    /** 未作成の記録は undefined を返し、記録が破損していたら停止する。
     * @param filePath 読み込む JSON
     * @param schema 検証用のスキーマ
     * @returns 保存済みの値
     */
    private async readOptional<T>(filePath: string, schema: z.ZodType<T>): Promise<T | undefined> {
        try { return await readJSON(filePath, schema); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }

    /** ジョブの対応を読み込む。
     * @param takeID テイクの識別子
     * @returns Runway のセッションの記録
     */
    private async readJob(takeID: string): Promise<RunwayJob | undefined> {
        return this.readOptional(path.join(this.directory, 'jobs', z.string().uuid().parse(takeID) + '.json'), jobSchema);
    }

    /** クリックの前後を、同じテイクの記録へ順番に書く。
     * @param takeID テイクの識別子
     * @param job 記録する状態
     */
    private async saveJob(takeID: string, job: RunwayJob): Promise<void> {
        const filePath = path.join(this.directory, 'jobs', z.string().uuid().parse(takeID) + '.json');
        await serialize(filePath, () => writeJSON(filePath, jobSchema, job));
    }

    /** 自分が起動した Chrome を閉じ、待機していた画面操作も終了させる。 */
    async close(): Promise<void> {
        this.isClosed = true;
        await this.context?.close();
        await this.pending.catch(() => undefined);
        await this.context?.close();
    }
}

/** Unlimited とクレジットの画面操作を共有し、生成エンジンのアダプタとして提供する。 */
export class RunwayAdapter implements EngineAdapter {
    readonly capabilities = capabilities;
    readonly formatReference = formatReference;
    readonly estimate = estimateCost;

    /**
     * @param id 料金と同時実行の規則を区別するエンジン ID
     * @param browser サーバーが所有する1つのブラウザ
     */
    constructor(readonly id: 'runway-unlimited' | 'runway-credits', private readonly browser: RunwayBrowser) {}

    /** 固定した入力を画面へ渡して投入する。
     * @param take 承認済みのテイク
     * @param references API 向けの参照 (Runway は元ファイルを使う)
     * @param draftTaskID 下書きの ID (Runway では使わない)
     * @param signal 終了通知
     * @param project 投入元の作品
     * @returns 受付したジョブの ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, project?: GenerationProject): Promise<{ engineJobId: string }> {
        if (draftTaskID) throw new Error('Runway では下書きモードを使えません。');
        return this.browser.submit(take, signal, project);
    }

    /** 同じセッションの受付を確認する。
     * @param takeID テイクの識別子
     * @param signal 終了通知
     * @returns 受付を確認できた ID
     */
    async recoverSubmission(takeID: string, signal: AbortSignal) { return this.browser.recoverSubmission(takeID, signal); }

    /** 生成状態を画面から取得する。
     * @param engineJobId ジョブの ID
     * @param signal 終了通知
     * @returns 正規化した生成状態
     */
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> { return this.browser.poll(engineJobId, signal); }

    /** 完了した結果を保存する。
     * @param url 結果を指す ID
     * @param destination 一時ファイルの保存先
     * @param signal 終了通知
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void> { await this.browser.download(url, destination, signal); }
}
