import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { errors, type Download, type Locator, type Page } from 'patchright';
import { z } from 'zod';

import { TransientPollError } from '~/.server/engines/adapter';
import { capabilities, isImageEngine } from '~/.server/engines/capabilities';
import { runwayModelLabel } from '~/.server/engines/providers/runway';
import { resolveSendFile } from '~/.server/engines/references';
import { identify, readJSON, sameFile, serialize, writeJSON } from '~/.server/fs';
import { identitySchema } from '~/.server/schema';

import type { Config } from '~/.server/config';
import type { EngineAdapter, GenerationProject, PollResult, PreparedReference, StartSubmission } from '~/.server/engines/adapter';
import type { HeadlessBrowser } from '~/.server/headless-browser';
import type { Operations } from '~/.server/operations';
import type { Take } from '~/.server/schema';

const stepNames: Record<string, string> = {
    browser: 'ブラウザの起動', login: 'ログインの確認', session: 'セッションの準備', model: 'モデルの選択',
    mode: '生成モードの選択', settings: '設定の指定', references: '参照の追加', prompt: 'プロンプトの入力',
    ready: '投入前の確認', submit: '投入', reconcile: '受付結果の照合', poll: '完了の確認', download: 'ダウンロード',
    capacity: '生成枠の確認', popover: '開いているパネルを閉じる操作',
};
const cancelGenerationName = /^Cancel(?: generation)?$/i;
const legacyFailureText = /^(?:Generation (?:failed|blocked|timed out)|Error\b|Failed\b|Cancelled\b|Canceled\b|Rejected\b|(?:Content|Provider) Policy\b|Policy Violation\b|Moderation\b)|(?:violates? our usage policy|content moderation|unable to generate|something went wrong)/i;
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
    previousGenerationKeys: z.array(z.string()).optional(), resultGenerationKey: z.string().optional(),
    recoveryId: z.string().uuid().optional(),
    resultAssetIDs: z.array(z.string().uuid()).optional(),
    projectID: z.string().uuid().optional(), sessionID: z.string().uuid().optional(), resultVideoPath: z.string().optional(),
    expectedModel: z.string().optional(),
    inputPrompt: z.string().optional(),
    inputReferences: z.array(z.object({ label: z.string(), assetID: z.string().uuid() })).optional(),
    outputKind: z.enum(['image', 'video']).optional(), imageCount: z.number().optional(),
    resultImagePaths: z.array(z.string()).optional(),
});
type RunwayJob = z.infer<typeof jobSchema>;
type SetStep = (step: string) => void;
type ColumnResultWait = { signal?: AbortSignal; timeoutMs?: number; canAcceptProvisionalKey?: boolean };

/** Runway で失敗した工程と、スクリーンショットの保存先を保持するエラー。 */
export class RunwayError extends Error {
    /**
     * @param step 失敗した画面操作の工程
     * @param message 利用者に返す理由
     * @param screenshot 保存できたスクリーンショットのパス
     * @param isSubmissionUnknown 生成ボタンの操作後で受付が未確定か
     * @param cause 元のエラー
     */
    constructor(readonly step: string, message: string, readonly screenshot?: string, readonly isSubmissionUnknown = false, cause?: unknown) {
        super(message, { cause });
    }
}

/** 共有の自動操作ブラウザで、Runway の画面操作・アップロード・ダウンロード・履歴の回収を行う。 */
export class RunwayBrowser {
    private readonly directory: string;

    /**
     * @param config 作品フォルダの設定
     * @param dataDirectory アセットの対応とジョブの保存先
     * @param browser server.js が所有する自動操作ブラウザ
     * @param operations Runway セッションの URL を保存する操作層
     */
    constructor(private readonly config: Config, private readonly dataDirectory: string, private readonly browser: HeadlessBrowser, private readonly operations?: Pick<Operations, 'readSession' | 'changeSession'>) {
        this.directory = path.join(dataDirectory, 'runway');
    }

    /** 共有ブラウザで画面操作を行い、失敗した工程とスクリーンショットを記録する。
     * @param signal サーバー終了時の中断通知
     * @param operation 画面を使う処理
     * @param pageRole 操作に使うタブ
     * @returns 操作の結果
     */
    private async operate<T>(signal: AbortSignal, operation: (page: Page, setStep: SetStep) => Promise<T>, pageRole?: 'status' | 'download'): Promise<T> {
        let step = 'browser';
        let hasStarted = false;
        try {
            return await this.browser.run(signal, async (page) => {
                hasStarted = true;
                try {
                    return await operation(page, (value) => { step = value; signal.throwIfAborted(); });
                } catch (error) {
                    // パネルが閉じるまでに時間がかかった場合も、失敗した画面と工程名を記録する
                    if (error instanceof RunwayError && error.step === 'popover') step = error.step;
                    // 生成枠の待機は正常な状態なので、エラー画像を作らず待ち行列へ返す
                    if (step === 'capacity') throw new RunwayError(step, error instanceof Error ? error.message : String(error), undefined, false, error);
                    // DOM の変更やログイン切れを、失敗した工程と実画面で追えるようにする (次の操作がページを使う前に撮る)
                    const screenshot = path.join(this.directory, 'errors', `${Date.now()}-${step}.png`);
                    let saved: string | undefined;
                    try {
                        await mkdir(path.dirname(screenshot), { recursive: true });
                        if (!page.isClosed()) { await page.screenshot({ path: screenshot, timeout: 5000 }); saved = screenshot; }
                    } catch (captureError) { console.error('Runway screenshot failed', captureError); }
                    const message = error instanceof Error ? error.message : String(error);
                    const isUnknown = error instanceof RunwayError && error.isSubmissionUnknown;
                    if (['poll', 'download'].includes(step) && error instanceof TransientPollError) {
                        throw new TransientPollError(`${message}${saved ? ` スクリーンショット: ${saved}` : ''}`, { cause: error });
                    }
                    // 完了確認中の接続エラーや読み込み待ちの時間切れは、同じジョブで再試行する
                    if (step === 'poll' && (error instanceof errors.TimeoutError || /page\.(goto|reload): net::ERR_/.test(message))) {
                        throw new TransientPollError(`Runway の完了状況を取得できませんでした。通信の回復を待って再試行します。${message}${saved ? ` スクリーンショット: ${saved}` : ''}`, { cause: error });
                    }
                    // Runway の再描画や仮想スクロールで操作中の要素が DOM から外れた場合も、次の確認で行を探し直す
                    // Playwright は scrollIntoViewIfNeeded などで要素を掴み直さずにこのエラーを投げる
                    if (step === 'poll' && /Element is not attached to the DOM/.test(message)) {
                        throw new TransientPollError(`Runway の画面が描き直されている間に完了状況を確認しようとしました。同じ結果を再確認します。${message}${saved ? ` スクリーンショット: ${saved}` : ''}`, { cause: error });
                    }
                    if (step === 'download') throw new TransientPollError(`Runway から取得できませんでした。${message}`, { cause: error });
                    throw new RunwayError(step, `Runway の${stepNames[step] ?? step}で失敗しました。${message}`, saved, isUnknown, error);
                }
            }, pageRole);
        } catch (error) {
            // 中断と終了の通知はそのまま返し、Chrome を起動できなかった場合だけ工程名を付ける
            if (hasStarted || signal.aborted || this.browser.isClosed) throw error;
            throw new RunwayError(step, `Runway の${stepNames[step]}で失敗しました。${error instanceof Error ? error.message : String(error)}`, undefined, false, error);
        }
    }

    /** 目的の画面が読み込まれるか、ログインが必要だと分かるまで待つ。
     * @param page 操作するページ
     * @param ready 目的の画面が読み込まれたことを示す要素
     */
    private async requireSignedIn(page: Page, ready: Locator): Promise<void> {
        const login = page.getByRole('link', { name: 'Login', exact: true })
            .or(page.getByRole('button', { name: /^(Log ?in|Sign in|Continue with Google)$/i })).filter({ visible: true });
        const message = 'タスクバーから R2VStation が開いた Chrome ウィンドウを表示し、Runway のタブでログインしてから、もう一度お試しください。';
        // ログイン専用ページに転送された場合は、生成画面の要素を待たずに案内する
        if (/\/(?:auth|login|sign[-_]?in)(?:\/|$)/i.test(new URL(page.url()).pathname)) throw new Error(message);
        await ready.or(login).first().waitFor({ timeout: 30000 });
        // ゲストにもホームと生成フォームが表示されるため、チームの URL とログイン導線を確認する
        if (/\/teams\/guest(?:\/|$)/i.test(new URL(page.url()).pathname) || await login.count() > 0) throw new Error(message);
    }

    /** ログイン済みの生成画面でプロンプト入力欄が表示されるまで待つ。
     * @param page 操作するページ
     */
    private async requireEditor(page: Page): Promise<void> {
        await this.requireSignedIn(page, page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ }));
    }

    /** 開いているポップオーバーを閉じ、次の操作に進める状態を確認する。
     * @param page 操作するページ
     * @param popover 閉じる対象の要素
     * @param trigger 開閉を切り替えるボタン (枠外クリックで閉じない場合に使う)
     */
    private async dismissPopover(page: Page, popover: Locator, trigger?: Locator): Promise<void> {
        /** 閉じる操作が画面に反映されるまで待つ。
         * @param timeout 反映を待つ時間 (ミリ秒)
         * @returns パネルが閉じていれば true
         */
        async function waitForClosed(timeout: number): Promise<boolean> {
            try {
                await popover.waitFor({ state: 'hidden', timeout });
                return true;
            } catch (error) {
                if (!(error instanceof errors.TimeoutError)) throw error;
                // 時間切れの判定と同時にパネルが閉じた場合も成功として扱う
                return !await popover.isVisible();
            }
        }

        if (!await popover.isVisible()) return;
        // React Aria の Dismiss ボタンはスクリーンリーダー用で、画面の座標に依存せず閉じられる
        const dismiss = popover.getByRole('button', { name: 'Dismiss', exact: true, includeHidden: true }).last();
        const hasDismissed = await dismiss.evaluateAll((buttons) => {
            const button = buttons[0] as HTMLButtonElement | undefined;
            button?.click();
            return button !== undefined;
        });
        // React の状態更新や閉じるアニメーションが終わるまで待ってから、次の操作を試す
        if (hasDismissed && await waitForClosed(2500)) return;
        if (!await popover.isVisible()) return;
        await page.keyboard.press('Escape');
        if (await waitForClosed(2500)) return;
        // 実際にクリックが届く枠外の要素を選び、リンクや生成ボタンを押さずに外側の操作を通知する
        const outside = await popover.evaluateAll(([panel]) => {
            if (!panel) return undefined;
            const bounds = panel.getBoundingClientRect();
            for (const y of [innerHeight / 2, innerHeight / 4, innerHeight * 3 / 4]) {
                for (const x of [innerWidth / 2, innerWidth / 4, innerWidth * 3 / 4]) {
                    if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) continue;
                    const target = document.elementFromPoint(x, y);
                    if (target && !target.closest('a,button,input,select,textarea,label,video,[contenteditable],[role="button"],[role="link"],[role="menuitem"],[data-react-aria-top-layer]')) {
                        return { x, y };
                    }
                }
            }
            return undefined;
        });
        if (outside && await popover.isVisible()) {
            await page.mouse.click(outside.x, outside.y);
            if (await waitForClosed(2500)) return;
        }
        // 明示的に展開中のボタンは、枠外クリックを受け付けない場合も開閉の操作を行える
        if (trigger && await popover.isVisible()) {
            await trigger.evaluateAll(([button]) => {
                if (button?.getAttribute('aria-expanded') === 'true') (button as HTMLButtonElement).click();
            });
        }
        if (await waitForClosed(5000)) return;
        throw new RunwayError('popover', 'Runway で開いたパネルが閉じません。画面でパネルを確認してください。');
    }

    /** 画面に表示されたクレジットまたは Unlimited の切替を開き、指定したモードを確認する。
     * @param page 生成画面
     * @param mode 指定する生成モード
     * @param shouldSelect モードを切り替えるか
     */
    private async requireGenerationMode(page: Page, mode: 'Unlimited' | 'Credits', shouldSelect: boolean): Promise<void> {
        const control = page.getByRole('button', { name: /^(?:Unlimited|[\d,]+ credits.*)$/i });
        await control.click();
        const dialog = page.getByRole('dialog').filter({ has: page.getByRole('radio', { name: 'Unlimited', exact: true }) });
        const target = dialog.getByRole('radio', { name: mode, exact: true });
        // メニューの名前は残高に応じて変わるため、ラジオボタンで選択状態を照合する
        if (shouldSelect && !await target.isChecked()) await target.click();
        await target.and(dialog.getByRole('radio', { checked: true })).waitFor();
        await this.dismissPopover(page, dialog, control);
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
        // アップロード途中の仮行 (0% uploaded 等) を除外し、完了済みの行だけを対象にする
        const rows = page.getByRole('button').filter({ has: page.getByRole('cell').filter({ hasText: name }), hasNotText: /\d+%\s*uploaded/i });
        const ids: string[] = [];
        for (let index = 0; index < await rows.count(); index++) {
            const folderURL = page.url();
            // 行全体の中央は狭い画面幅で Tag ボタンに当たるため、必ず NAME セルをダブルクリックする
            await rows.nth(index).getByRole('cell').filter({ hasText: name }).first().dblclick();
            const viewer = page.getByRole('dialog', { name: 'Asset viewer', exact: true });
            try {
                await viewer.waitFor({ timeout: 120000 });
                await page.waitForURL((url) => url.href !== folderURL && /\/assets\/[^/]+$/.test(url.pathname));
                ids.push(z.string().uuid().parse(new URL(page.url()).pathname.split('/').at(-1)));
            } finally {
                if (await viewer.isVisible()) {
                    await viewer.getByRole('button', { name: 'Close lightbox', exact: true }).click();
                    await viewer.waitFor({ state: 'hidden' });
                }
            }
        }
        return ids;
    }

    /** 新しい参照を作品のフォルダへアップロードし、指紋とアセット ID の対応を記録する。
     * @param page Assets を開くページ
     * @param take 固定した参照
     * @param project 投入元の作品
     * @param startSubmission 生成ボタンを押す直前に正本へ記録する処理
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
            // 名前は候補の検索に使い、アップロード完了済みの行の詳細画面から ID の増分で新しいアセットを確定する
            const rows = page.getByRole('button').filter({ has: page.getByRole('cell').filter({ hasText: name }), hasNotText: /\d+%\s*uploaded/i });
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
            if (added.length === 0) throw new Error(`参照「${source.base}」のアップロード結果を確認できません。Runway の Assets を確認してください。`);
            // 前回の失敗リトライで同名ファイルが複数上がっていても最新の先頭行を採用して復旧する
            const assetID = z.string().uuid().parse(added[0]);
            await rows.nth(ids.indexOf(assetID)).getByRole('cell').filter({ hasText: name }).first().dblclick();
            // アセットの詳細 URL で ID を照合し、Runway が調整した実際の表示名を記録する
            await page.getByRole('dialog', { name: 'Asset viewer', exact: true }).waitFor();
            await page.waitForURL((url) => url.pathname.endsWith(`/assets/${assetID}`));
            asset!.assetID = assetID;
            await page.getByRole('button', { name: 'Asset options', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
            const rename = page.getByRole('dialog', { name: 'Rename asset', exact: true });
            asset!.name = await rename.getByRole('textbox').inputValue();
            await rename.getByRole('button', { name: 'Cancel', exact: true }).click();
            const options = page.getByRole('dialog', { name: 'Asset options', exact: true });
            await this.dismissPopover(page, options);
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
        if (!take.sentReferences?.length) return [];
        const cachePath = path.join(this.directory, 'assets.json');
        const cache = await this.readOptional(cachePath, assetsSchema) ?? { assets: [], folders: [] };
        const numbers = { image: 0, video: 0, audio: 0 };
        const references: { label: string; assetID: string }[] = [];
        // 生成画面のメニューからアップロード済みの素材を開き、作品のフォルダへ保存したアセットを再利用する
        const add = page.getByRole('button', { name: 'Add reference', exact: true }).and(page.locator('button[aria-haspopup="true"]'));
        await add.click();
        await page.getByRole('menuitem', { name: 'Media or files', exact: true }).click();
        await page.getByRole('tab', { name: 'Uploads', exact: true }).click();
        const panel = page.getByRole('tabpanel', { name: 'Uploads', exact: true });
        const rows = panel.getByRole('row');
        // Runway は追加順に番号を付けるため、各素材が追加されたことを確認してから次へ進む
        for (const reference of take.sentReferences) {
            signal.throwIfAborted();
            const { filePath, identity } = await resolveSendFile(this.config, this.dataDirectory, reference, signal);
            const number = ++numbers[reference.kind];
            const label = `${{ image: 'Image', video: 'Video', audio: 'Audio' }[reference.kind]} ${number}`;
            // アップロードしたファイル (音声を外した複製を含む) の指紋でアセットを引く
            const known = cache.assets.find((asset) => asset.identity.fingerprint === identity.fingerprint);
            if (!known) throw new Error('Runway の参照の対応が記録されていません。');
            const attach = panel.getByRole('button', { name: `Attach ${known.name}`, exact: true });
            const candidate = known.assetID ? rows.and(panel.locator(`[data-key="${known.assetID}"]`)) : rows.filter({ has: attach });
            await rows.first().waitFor();
            if (!await this.findUpload(page, rows, candidate, signal)) {
                throw new Error(`参照「${path.basename(filePath)}」が Runway のアップロード一覧に見つかりません。`);
            }
            const assetID = z.string().uuid().parse(await candidate.getAttribute('data-key'));
            // アセット ID のない旧キャッシュでは、指紋を含む旧名から ID を補う
            if (!known.assetID) {
                if (!known.name.startsWith(`R2VStation_${reference.identity.fingerprint}.`)) throw new Error('Runway の参照のアセット ID を確認できません。');
                known.assetID = assetID;
                await serialize(cachePath, () => writeJSON(cachePath, assetsSchema, cache));
            }
            await candidate.hover();
            await candidate.getByRole('button', { name: /^Attach / }).click();
            await candidate.and(panel.locator('[data-attached="true"]')).waitFor();
            await page.getByRole('button', { name: `Remove ${label}`, exact: true }).waitFor({ timeout: 120000 });
            references.push({ label: `@${label}`, assetID });
        }
        await this.dismissPopover(page, panel, add);
        return references;
    }

    /** Uploads の表示範囲を順に送り、目的の行が表示された位置で止める。
     * @param page Runway の生成画面
     * @param rows アップロード一覧に表示されている行
     * @param candidate 探しているアセットの行
     * @param signal 終了通知
     * @returns 目的の行を表示できたか
     */
    private async findUpload(page: Page, rows: Locator, candidate: Locator, signal: AbortSignal): Promise<boolean> {
        if (await candidate.count() > 0) return true;
        const scrollArea = await rows.first().evaluateHandle((row) => {
            // Runway の一覧は画面外の行を DOM から外すため、行数の増加ではスクロールの進行を判定できない
            for (let element = row.parentElement; element && element !== document.body; element = element.parentElement) {
                if (['auto', 'scroll'].includes(getComputedStyle(element).overflowY)) return element;
            }
            return null;
        });
        try {
            if (!scrollArea.asElement()) return false;
            // 直前の素材を探した位置より上にも目的の行があり得るため、先頭から調べる
            let shouldReset = true;
            const deadline = Date.now() + 120000;
            while (Date.now() < deadline) {
                signal.throwIfAborted();
                const position = await scrollArea.evaluate((element, reset) => {
                    if (!element?.isConnected) throw new Error('Runway のアップロード一覧が閉じました。');
                    const keys = Array.from(element.querySelectorAll('[role="row"],tr'), (row) => row.getAttribute('data-key') ?? row.textContent);
                    const previous = element.scrollTop;
                    element.scrollTop = reset ? 0 : previous + Math.max(1, Math.floor(element.clientHeight / 2));
                    return { hasMoved: element.scrollTop !== previous, height: element.scrollHeight, keys };
                }, shouldReset);
                // スクロール後に行の入れ替わりを確認し、描画が遅い場合も同じ位置で待つ
                if (position.hasMoved) {
                    const rendered = await page.waitForFunction(({ element, previousKeys }) => {
                        if (!element?.isConnected) throw new Error('Runway のアップロード一覧が閉じました。');
                        const mounted = Array.from(element.querySelectorAll('[role="row"],tr'));
                        if (mounted.length === 0) return false;
                        const keys = mounted.map((row) => row.getAttribute('data-key') ?? row.textContent);
                        if (JSON.stringify(keys) !== JSON.stringify(previousKeys)) return true;
                        // 仮想リストが全列の表示範囲を用意済みなら、行の入れ替わりを伴わない移動も確認できる
                        const viewportTop = element.getBoundingClientRect().top + element.clientTop;
                        const viewportBottom = viewportTop + element.clientHeight;
                        const columns = new Map<number, { top: number; bottom: number }>();
                        for (const row of mounted) {
                            const bounds = row.getBoundingClientRect();
                            if (bounds.height === 0) continue;
                            const column = columns.get(bounds.left);
                            columns.set(bounds.left, {
                                top: Math.min(column?.top ?? bounds.top, bounds.top),
                                bottom: Math.max(column?.bottom ?? bounds.bottom, bounds.bottom),
                            });
                        }
                        return columns.size > 0 && Array.from(columns.values()).every(({ top, bottom }) => top <= viewportTop && bottom >= viewportBottom);
                    }, { element: scrollArea, previousKeys: position.keys }, { polling: 100, timeout: 5000 });
                    await rendered.dispose();
                }
                if (await candidate.count() > 0) return true;
                // 先頭を確認してから、次の範囲の探索または末尾での追加読み込みへ進む
                if (shouldReset || position.hasMoved) {
                    shouldReset = false;
                    continue;
                }
                // 末尾に着いたときは、後続ページの読み込みで一覧の高さが伸びるのを待つ
                try {
                    const expanded = await page.waitForFunction(({ element, height }) => element !== null && element.scrollHeight > height,
                        { element: scrollArea, height: position.height }, { polling: 100, timeout: 3000 });
                    await expanded.dispose();
                } catch (error) {
                    if (!(error instanceof errors.TimeoutError)) throw error;
                    return await candidate.count() > 0;
                }
            }
            throw new Error('Runway のアップロード一覧を確認するのに時間がかかっています。');
        } finally {
            await scrollArea.dispose();
        }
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
        const model = runwayModelLabel(engine);
        const isImage = isImageEngine(engine);
        const ability = capabilities(engine);
        if (isImage && !ability.imageCounts.includes(engine.imageCount ?? 1)) throw new Error('Runway の画像枚数は1枚か4枚にしてください。');
        if (engine.draft || take.draftOf) throw new Error('Runway では下書きモードを使えません。通常の生成を選んでください。');
        if (engine.generateAudio && !ability.supportsAudio) throw new Error('この Runway のモデルでは音声付きの生成を選べません。音声の設定をオフにしてください。');
        if (!ability.resolutions.includes(engine.resolution) || !ability.ratios.includes(engine.ratio) || !Number.isInteger(engine.duration) || engine.duration < ability.durations.min || engine.duration > ability.durations.max) throw new Error('Runway の解像度・縦横比・尺を選び直してください。');
        if (!project || !this.operations) throw new Error('Runway に渡す作品とセッションの情報がありません。');
        const { session } = await this.operations.readSession(project.id, project.sessionID);
        if (session.runway?.pendingTakeID && session.runway.pendingTakeID !== take.id) throw new Error('このセッションには受付結果を確認中の投入があります。Runway の履歴を照合してから再開してください。');
        // 同じモデルとプロンプトを続けて投入する場合は、前のテイクの生成 ID を確定してから新しい行を照合する
        for (const previous of session.takes.filter((item) => item.id !== take.id && item.status === 'generating' &&
            item.engine?.engineId.startsWith('runway-') && item.engine.model === engine.model && (item.sentPrompt ?? '') === (take.sentPrompt ?? ''))) {
            const previousJob = await this.readJob(previous.id);
            if (previousJob?.resultGenerationKey?.startsWith('client-')) {
                setStep('ready');
                throw new Error('同じプロンプトで先に投入した生成を Runway の履歴で確認中です。確認後に投入を再試行します。');
            }
        }
        setStep('login');
        await page.goto('https://app.runwayml.com/', { waitUntil: 'domcontentloaded' });
        const home = page.getByRole('link', { name: 'Home', exact: true });
        await this.requireSignedIn(page, home);
        const homeUrl = await home.getAttribute('href');
        if (!homeUrl) throw new Error('Runway の生成画面へのリンクが見つかりません。');
        const url = new URL(homeUrl, page.url());
        setStep('references');
        await this.uploadReferences(page, take, project, url, signal);
        const previous = await this.readJob(take.id);
        const sessionUrl = session.runway?.sessionUrl ?? previous?.sessionUrl;
        const editorURL = new URL(sessionUrl ?? url.href);
        // サイドバーの履歴は mode=create を使うため、セッション ID を保ったまま Tool モードを開く
        editorURL.searchParams.set('mode', 'tools');
        editorURL.searchParams.set('tool', isImage ? 'image' : 'video');
        if (!sessionUrl) editorURL.searchParams.set('newSession', 'true');
        setStep('session');
        await page.goto(editorURL.href, { waitUntil: 'domcontentloaded' });
        await this.requireEditor(page);
        const title = page.getByRole('list', { name: 'Breadcrumb', exact: true }).locator('[data-current]');
        // 保存したセッションが削除されていたら、空の画面から別のセッションを作らず確認を求める
        if (sessionUrl) {
            const expectedID = editorURL.searchParams.get('sessionId');
            const message = '対応する Runway のセッションを開けません。Runway 側で削除されていないか確認してください。';
            // 入力欄や仮のタイトルは先に表示されるため、セッションの操作が有効になってから対応を確認する
            try {
                await page.getByRole('button', { name: 'Session actions', exact: true, disabled: false }).waitFor({ timeout: 15000 });
            } catch (error) {
                if (!(error instanceof errors.TimeoutError)) throw error;
                throw new Error(message, { cause: error });
            }
            const current = new URL(page.url());
            if (!expectedID || current.origin !== editorURL.origin || current.searchParams.get('sessionId') !== expectedID) throw new Error(message);
        }
        // 新規セッションは名前の確定で保存され、入力欄が作り直されるため、設定と参照は保存後に入れる
        const sessionName = `${project.name} / ${session.name}`;
        if (await title.getByRole('button').innerText() !== sessionName) {
            await title.getByRole('button').click();
            const name = title.getByRole('textbox');
            await name.fill(sessionName);
            await name.press('Enter');
            await page.waitForURL((current) => current.searchParams.has('sessionId'), { timeout: 30000 });
            await title.getByRole('button', { name: sessionName, exact: true }).waitFor();
        }
        await this.requireEditor(page);
        const mode = engine.engineId === 'runway-unlimited' ? 'Unlimited' : 'Credits';
        setStep('mode');
        await this.requireGenerationMode(page, mode, true);
        setStep('model');
        const modelControl = isImage ? 'Image models' : 'Video models';
        await page.getByRole('button', { name: modelControl, exact: true }).click();
        const modelDialog = page.getByRole('dialog', { name: modelControl, exact: true });
        // 候補には名前の似た別モデルも含まれるため、選択したモデル名と完全一致する項目を選ぶ
        await modelDialog.getByRole('searchbox', { name: isImage ? 'Search image models' : 'Search video models', exact: true }).fill(model);
        await modelDialog.getByRole('option', { name: model, exact: true }).click();
        await modelDialog.waitFor({ state: 'hidden' });
        // プロファイルに残った Keyframe などの選択を使わず、参照を番号で指定するモードにする
        if (!isImage && engine.model !== 'h3') {
            const modelMode = page.getByRole('button', { name: /^Model mode:/ });
            if (await modelMode.getAttribute('aria-label') !== 'Model mode: References') {
                await modelMode.click();
                await page.getByRole('menuitemradio', { name: 'References', exact: true }).click();
            }
        }
        // プロファイルに残った Draft の選択も解除し、通常の生成に揃える
        if (engine.model === 'seedance-2.5') {
            const control = page.getByRole('button', { name: 'Generation quality', exact: true });
            await control.click();
            const quality = page.getByRole('dialog', { name: 'Generation quality', exact: true });
            const full = quality.getByRole('menuitemradio', { name: /^Full quality/ });
            if (await full.getAttribute('aria-checked') !== 'true') await full.click();
            await this.dismissPopover(page, quality, control);
        }
        setStep('settings');
        if (isImage) {
            await page.getByRole('button', { name: /^Number of images:/ }).click();
            await page.getByRole('menuitemradio', { name: String(engine.imageCount ?? 1), exact: true }).click();
            if (engine.model.startsWith('gpt-')) {
                const moreSettings = page.getByRole('button', { name: 'More settings', exact: true });
                await moreSettings.click();
                const settings = page.getByRole('dialog', { name: 'Generation settings', exact: true });
                const control = settings.getByRole('button', { name: 'Quality', exact: true });
                await control.click();
                const quality = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' }[engine.quality ?? 'medium'];
                const options = page.getByRole('dialog', { name: 'Quality', exact: true });
                await options.getByRole('option', { name: quality, exact: true }).click();
                await options.waitFor({ state: 'hidden' });
                if ((await control.innerText()).trim() !== quality) throw new Error('Runway の画像品質が指定値と一致しません。');
                await this.dismissPopover(page, settings, moreSettings);
            }
        } else {
            const control = page.getByRole('button', { name: /^Duration:/ });
            await control.click();
            const dialog = page.getByRole('dialog', { name: 'Duration', exact: true });
            const manual = dialog.getByRole('radio', { name: 'Manual', exact: true });
            if (await manual.isVisible() && !await manual.isChecked()) await manual.click();
            const duration = dialog.getByRole('slider', { name: 'Duration', exact: true });
            const current = Number(await duration.inputValue());
            const increment = engine.duration > current ? 'ArrowRight' : 'ArrowLeft';
            // 入力欄のスライダーを1秒ずつ動かし、Runway が受け付けた値を後で表示と照合する
            for (let offset = 0; offset < Math.abs(engine.duration - current); offset++) await duration.press(increment);
            await this.dismissPopover(page, dialog, control);
        }
        setStep('references');
        // 前のテイクの参照を外し、同じ画面でも今回の参照だけを指定した順番で追加する
        const remove = page.getByRole('button', { name: /^Remove (Image|Video|Audio) \d+$/ });
        while (await remove.count() > 0) {
            const count = await remove.count();
            await remove.first().click();
            await page.waitForFunction((previousCount) => Array.from(document.querySelectorAll('button[aria-label]'))
                .filter((button) => /^Remove (Image|Video|Audio) \d+$/.test(button.getAttribute('aria-label') ?? '')).length < previousCount, count, { polling: 100 });
        }
        const inputReferences = await this.addReferences(page, take, signal);
        setStep('settings');
        // 参照を追加すると縦横比や音声が自動で変わるため、参照が揃った後に指定値を適用する
        const sizeControl = page.getByRole('button', { name: 'Aspect ratio and resolution', exact: true });
        await sizeControl.click();
        const size = page.getByRole('dialog', { name: 'Aspect ratio and resolution', exact: true });
        const aspectRatio = size.getByRole('radiogroup', { name: 'Aspect ratio', exact: true });
        await aspectRatio.getByRole('radio', { name: engine.ratio, exact: true }).click();
        const resolution = size.getByRole('radiogroup', { name: 'Resolution', exact: true });
        if (engine.model !== 'gemini-3.1-flash-lite-image') {
            const option = resolution.getByRole('radio', { name: engine.resolution, exact: true });
            if (await option.isDisabled()) throw new Error(`解像度 ${engine.resolution} は、現在のモデルと生成モードでは選べません。`);
            await option.click();
            await resolution.getByRole('radio', { name: engine.resolution, exact: true, checked: true }).waitFor();
        }
        await aspectRatio.getByRole('radio', { name: engine.ratio, exact: true, checked: true }).waitFor();
        await this.dismissPopover(page, size, sizeControl);
        // 参照が揃った状態で、動画の音声と出力形式を確定する
        if (!isImage) await this.applyVideoSettings(page, engine.model, ability.supportsAudio ? !!engine.generateAudio : undefined);
        setStep('prompt');
        await this.writePrompt(page, take.sentPrompt ?? '', inputReferences.map((reference) => reference.label));
        // 入力が保存されてセッションの URL が付くまで待ち、結果を別のセッションと取り違えない
        await page.waitForURL((current) => current.searchParams.has('sessionId'), { timeout: 30000 });
        const inputPrompt = await this.readPrompt(page);
        // テイクに記録した全文が画面にも入ったことを、投入前に確定する
        if (inputPrompt !== (take.sentPrompt ?? '')) throw new Error('Runway に入力したプロンプトが、テイクに記録した全文と一致しません。プロンプトを確認してください。');
        const job: RunwayJob = { sessionUrl: page.url(), state: 'prepared', previousIndexes: [], projectID: project.id, sessionID: project.sessionID, expectedModel: model, inputPrompt, outputKind: isImage ? 'image' : 'video', imageCount: isImage ? engine.imageCount ?? 1 : undefined,
            inputReferences,
        };
        await this.saveJob(take.id, job);
        await this.operations.changeSession(project.id, project.sessionID, (data) => { data.runway = { ...data.runway, sessionUrl: job.sessionUrl }; });
        setStep('ready');
        if (isImage) await page.getByRole('button', { name: `Number of images: ${engine.imageCount ?? 1}`, exact: true }).waitFor();
        else await page.getByRole('button', { name: `Duration: ${engine.duration}s`, exact: true }).waitFor();
        if ((await page.getByRole('button', { name: modelControl, exact: true }).innerText()).trim() !== model) throw new Error('Runway のモデルが指定値と一致しません。');
        await this.requireGenerationMode(page, mode, false);
        return job;
    }

    /** 動画の音声を設定し、出力形式を選べる場合は MP4 に揃える。
     * @param page 生成画面
     * @param model 選択済みのモデル ID
     * @param hasAudio 音声のオン・オフ (音声を指定できないモデルでは undefined)
     */
    private async applyVideoSettings(page: Page, model: string, hasAudio: boolean | undefined): Promise<void> {
        const moreSettings = page.getByRole('button', { name: 'More settings', exact: true });
        const shouldRequireFormat = model === 'seedance-2.5' || model === 'seedance-2.5-flash';
        // 詳細設定がないモデルでは表示を待たず、音声や形式を確認すべきモデルでは設定を開く
        if (hasAudio === undefined && !shouldRequireFormat && !await moreSettings.isVisible()) return;
        await moreSettings.click();
        const settings = page.getByRole('dialog', { name: 'Generation settings', exact: true });
        await settings.waitFor();
        // 音声を指定できるモデルでは、選択状態を読み戻す
        if (hasAudio !== undefined) {
            const audio = settings.getByRole('radio', { name: hasAudio ? 'Audio on' : 'Audio off', exact: true });
            await audio.click();
            await audio.and(settings.getByRole('radio', { checked: true })).waitFor();
        }
        const format = settings.getByRole('button', { name: 'Output format', exact: true });
        const formatTimeoutMs = 1500;
        // Seedance 2.5 系では、設定ダイアログより遅れて表示される出力形式欄も確認する
        if (shouldRequireFormat) {
            try {
                await format.waitFor({ state: 'visible', timeout: formatTimeoutMs });
            } catch (error) {
                // 形式を確認できないまま投入すると MOV で生成される可能性がある
                if (!(error instanceof errors.TimeoutError)) throw error;
                throw new Error('Runway で出力形式を確認できません。生成設定を確認してください。', { cause: error });
            }
        }
        // 形式を選べるモデルでは、既定の MOV や前回の選択が残らないよう MP4 を確認する
        if (shouldRequireFormat || await format.isVisible()) {
            // すでに MP4 ならメニューを開く必要はない
            if ((await format.innerText()).trim() !== 'MP4') {
                await format.click();
                const options = page.getByRole('listbox', { name: 'Output format', exact: true });
                await options.getByRole('option', { name: 'MP4', exact: true }).click();
                await options.waitFor({ state: 'hidden', timeout: formatTimeoutMs });
                // メニューを閉じた後の表示で、選択が反映されたことを確認する
                try {
                    await format.filter({ hasText: /^\s*MP4\s*$/ }).waitFor({ state: 'visible', timeout: formatTimeoutMs });
                } catch (error) {
                    if (!(error instanceof errors.TimeoutError)) throw error;
                    throw new Error('Runway の出力形式を MP4 に設定できませんでした。', { cause: error });
                }
            }
        }
        await this.dismissPopover(page, settings, moreSettings);
    }

    /** 承認済みのテイクを一度だけ投入する。受付不明時も再クリックしない。
     * @param take 入力を固定したテイク
     * @param signal 終了通知
     * @param project 投入元の作品
     * @returns ローカルの記録から結果を追える ID
     */
    async submit(take: Take, signal: AbortSignal, project?: GenerationProject, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        return this.operate(signal, async (page, setStep) => {
            const existing = await this.readJob(take.id);
            // サーバー再起動後や同じテイクの再呼び出しでは、履歴の照合だけを行う
            if (existing?.state === 'accepted') return { engineJobId: take.id };
            if (existing && existing.state !== 'prepared') {
                setStep('reconcile');
                try {
                    const result = await this.findRecordedResult(page, existing, signal);
                    if (!result) throw new Error('受付結果が画面に表示されませんでした。');
                    return await this.acceptResult(take.id, existing, result);
                } catch (error) {
                    throw new RunwayError('reconcile', `投入結果が未確定です。Runway の ${existing.sessionUrl} を確認してください。${error instanceof Error ? error.message : String(error)}`, undefined, true);
                }
            }
            const job = await this.prepareOnPage(page, take, signal, setStep, project);
            // Column view では生成ごとの ID を読めるため、投入前に既存の結果を記録する
            let lastIndex = -1;
            if (await page.getByRole('button', { name: 'Feed view', exact: true }).isVisible()) {
                lastIndex = await this.lastResultIndex(page);
                job.previousIndexes = Array.from({ length: lastIndex + 1 }, (_, index) => index);
            } else {
                const column = page.getByRole('radio', { name: 'Column view', exact: true });
                if (await column.isVisible()) {
                    const hasGridResults = await page.getByTestId('virtuoso-item-list').locator('[data-index]').count() > 0;
                    await this.requireColumnView(page);
                    if (hasGridResults) await page.locator('section[data-generation-key]').first().waitFor();
                }
                job.previousGenerationKeys = await page.locator('section[data-generation-key]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-generation-key')!));
            }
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
            await startSubmission?.();
            // クリックより先に記録し、応答やプロセスを失っても二重投入を防ぐ
            job.state = 'attempted';
            await this.saveJob(take.id, job);
            if (job.projectID && job.sessionID && this.operations) await this.operations.changeSession(job.projectID, job.sessionID, (session) => {
                session.runway = { sessionUrl: job.sessionUrl, pendingTakeID: take.id };
            });
            try {
                signal.throwIfAborted();
                await generate.click();
                // 既存の行が表示済みでも、新しい結果が増えるまで受付済みと扱わない
                if (job.previousGenerationKeys) {
                    await this.requireColumnView(page);
                    const appeared = await page.waitForFunction((previous) => Array.from(document.querySelectorAll('section[data-generation-key]'))
                        .some((row) => !previous.includes(row.getAttribute('data-generation-key')!)), job.previousGenerationKeys, { polling: 100, timeout: 60000 });
                    await appeared.dispose();
                } else {
                    await this.requireFeedView(page);
                    await page.locator(`[data-item-index="${lastIndex + 1}"]`).first().waitFor({ timeout: 60000 });
                }
                // 投入タブで見えた新しい仮キーは、本キーへの差し替えを待ってから受付として記録する
                const result = await this.resultOnPage(page, job, { signal, timeoutMs: 5000, canAcceptProvisionalKey: true });
                if (!result) throw new Error('受付結果が画面に表示されませんでした。');
                return await this.acceptResult(take.id, job, result);
            } catch (error) {
                throw new RunwayError('submit', `投入できたか確認できません。自動で再投入せず、Runway の履歴を確認してください。${error instanceof Error ? error.message : String(error)}`, undefined, true);
            }
        });
    }

    /** 結果を生成ごとのグループで読めるように、Column view に切り替える。
     * @param page 生成画面
     */
    private async requireColumnView(page: Page): Promise<void> {
        const column = page.getByRole('radiogroup', { name: 'Layout', exact: true }).getByRole('radio', { name: 'Column view', exact: true });
        await column.waitFor();
        if (!await column.isChecked()) await column.click();
        await column.and(page.getByRole('radio', { checked: true })).waitFor();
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
            // 貼り付けた各行は段落になり、空行にはキャレットを置くための br だけが入る
            for (const paragraph of copy.querySelectorAll(':scope > p')) {
                if (paragraph.previousSibling) paragraph.before('\n');
                paragraph.querySelector(':scope > br:last-child')?.remove();
                paragraph.querySelectorAll('br').forEach((lineBreak) => lineBreak.replaceWith('\n'));
            }
            return copy.textContent ?? '';
        });
    }

    /** プロンプトを入力し、添付済みの参照番号は Runway の参照チップとして挿入する。
     * @param page 生成画面
     * @param prompt テイクに記録したプロンプト
     * @param labels 現在の入力欄に添付済みの参照番号
     */
    private async writePrompt(page: Page, prompt: string, labels: string[]): Promise<void> {
        const textbox = page.getByRole('textbox', { name: /^(Prompt|Text Prompt Input)$/ });
        // エディタの全選択で末尾のチップまで消す。選択範囲に直接貼ると参照番号が文字列として残ることがある
        // エディタが段落と参照チップをまとめて作るため、入力中のキャレット位置に依存しない
        await textbox.press('ControlOrMeta+a');
        await textbox.press('Backspace');
        if (!prompt) return;
        await textbox.evaluate((node, text) => {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', text);
            node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
        }, prompt);
        // 参照番号が素の文字列で残っていても全文は一致するため、重複を含めてチップの順番も確認する
        const expected = (prompt.match(/@(?:Image|Video|Audio) \d+/g) ?? []).filter((label) => labels.includes(label));
        const chips = await textbox.locator('[data-reference][data-asset-id]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-reference')));
        if (expected.length !== chips.length || expected.some((label, index) => label !== chips[index])) {
            throw new Error('Runway に入力した参照番号が添付素材のチップと一致しません。プロンプトと参照を確認してください。');
        }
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
                await this.writePrompt(page, label, labels);
                const chip = textbox.locator(`[data-reference="${label}"]`);
                references.push({ label, assetID: z.string().uuid().parse(await chip.getAttribute('data-asset-id')) });
            }
        } finally {
            // 照合が終わったら、復元されたプロンプトの全文を元に戻す
            if (hasEditedPrompt) await this.writePrompt(page, prompt, labels);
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
        // 仮想リストの末尾の余白がなくなるまで待ち、スクロール前の行を最新の結果として記録することを防ぐ
        const scroller = await list.elementHandle();
        try {
            const result = await page.waitForFunction((node) => {
                if (!node.isConnected) return false;
                if (node.scrollHeight - node.clientHeight - node.scrollTop > 1) {
                    node.scrollTop = node.scrollHeight;
                    return false;
                }
                const items = node.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
                if (items && Number.parseFloat(getComputedStyle(items).paddingBottom) > 1) return false;
                const indexes = Array.from(node.querySelectorAll('[data-item-index]'), (item) => Number(item.getAttribute('data-item-index')));
                return { index: Math.max(-1, ...indexes) };
            }, scroller, { polling: 100, timeout: 15000 });
            try { return (await result.jsonValue() as { index: number }).index; }
            finally { await result.dispose(); }
        } finally {
            await scroller.dispose();
        }
    }

    /** テイクと結果の対応を保存してから、同じセッションの次の投入を許可する。
     * @param takeID テイクの識別子
     * @param job 投入前の記録
     * @param result 今回の結果の行
     * @returns 受付したジョブの ID
     */
    private async acceptResult(takeID: string, job: RunwayJob, result: Locator): Promise<{ engineJobId: string }> {
        const generationKey = await result.getAttribute('data-generation-key');
        if (generationKey) job.resultGenerationKey = generationKey;
        else job.resultIndex = Number(await result.getAttribute('data-item-index'));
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
     * @param wait Column view の履歴の反映を待つ条件
     * @returns 今回の結果の行 (未確認なら undefined)
     */
    private async resultOnPage(page: Page, job: RunwayJob, wait?: ColumnResultWait): Promise<Locator | undefined> {
        const sessionURL = new URL(job.sessionUrl);
        if (sessionURL.hostname === 'app.runwayml.com') sessionURL.searchParams.set('mode', 'tools');
        const current = new URL(page.url());
        if (current.origin !== sessionURL.origin || current.pathname !== sessionURL.pathname ||
            ['sessionId', 'mode', 'tool'].some((parameter) => current.searchParams.get(parameter) !== sessionURL.searchParams.get(parameter))) {
            await page.goto(sessionURL.href, { waitUntil: 'domcontentloaded' });
            await this.requireEditor(page);
        }
        const column = page.getByRole('radio', { name: 'Column view', exact: true });
        const feed = page.getByRole('button', { name: 'Feed view', exact: true });
        await column.or(feed).first().waitFor();
        if (await column.isVisible()) {
            return this.columnResultOnPage(page, job, wait);
        }
        if (job.recoveryId) throw new Error('Runway で Column view を開き、同じセッションの生成 ID またはアセット ID を指定してください。');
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
            if (!this.matchesRecordedPrompt(prompt, job.inputPrompt)) throw new Error('Runway の結果に記録されたプロンプトが、送信した全文と一致しません。履歴を確認してください。');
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

    /** 確認用のタブで結果が見えないときは、別タブからの新しい投入を読み込んで再確認する。
     * @param page 操作するページ
     * @param job 照合する生成の記録
     * @param signal 終了通知
     * @returns 照合できた結果
     */
    private async findRecordedResult(page: Page, job: RunwayJob, signal: AbortSignal): Promise<Locator | undefined> {
        const wait = { signal, timeoutMs: 4000 };
        try {
            const result = await this.resultOnPage(page, job, wait);
            if (result) return result;
        } catch (error) {
            // そのタブの履歴にまだ行がない場合も、再読み込みして最新のセッションを開く
            if (!(error instanceof errors.TimeoutError) || !error.message.startsWith('locator.waitFor:')) throw error;
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await this.requireEditor(page);
        return this.resultOnPage(page, job, wait);
    }

    /** 生成 ID を使って履歴を照合し、旧記録はモデルとプロンプトが一致する1件に限って再開する。
     * @param page 操作するページ
     * @param job 投入直前に残した記録
     * @param wait 履歴の反映を待つ時間と仮キーを受付に使えるかどうか
     * @returns 一意に照合できた結果
     */
    private async columnResultOnPage(page: Page, job: RunwayJob, wait: ColumnResultWait = {}): Promise<Locator | undefined> {
        await this.requireColumnView(page);
        const rows = page.locator('section[data-generation-key]');
        const deadline = Date.now() + (wait.timeoutMs ?? 0);
        const recordedKey = job.resultGenerationKey;
        const hasConfirmedKey = recordedKey !== undefined && !recordedKey.startsWith('client-');
        const previousKeys = new Set(job.previousGenerationKeys);
        for (;;) {
            wait.signal?.throwIfAborted();
            const candidates = await rows.evaluateAll((nodes) => nodes.map((row) => ({
                key: row.getAttribute('data-generation-key')!,
                assets: [...row.querySelectorAll('[data-asset-id]')].map((asset) => asset.getAttribute('data-asset-id')),
                model: row.querySelector('header span[aria-label]')?.getAttribute('aria-label'),
                prompt: row.querySelector('header span[title]')?.getAttribute('title'),
            })));
            const matching = candidates.filter((row) => {
                // 確定した ID を持つテイクは、同じ入力の別の生成が表示されても元の ID で追跡する
                if (hasConfirmedKey) return row.key === recordedKey;
                if (job.recoveryId) return row.key === job.recoveryId || row.assets.includes(job.recoveryId);
                if (previousKeys.has(row.key) || (row.key.startsWith('client-') && !wait.canAcceptProvisionalKey)) return false;
                // 仮キーの照合や旧記録の回収では、モデルと全文の両方を確認して結果を取り違えないようにする
                if ((recordedKey || !job.previousGenerationKeys) && (!job.expectedModel || job.inputPrompt === undefined)) return false;
                if (job.expectedModel && row.model !== job.expectedModel) return false;
                return job.inputPrompt === undefined || (row.prompt != null && this.matchesRecordedPrompt(row.prompt, job.inputPrompt));
            });
            const confirmed = matching.filter((row) => !row.key.startsWith('client-'));
            const selectable = confirmed.length > 0 ? confirmed : matching;
            const remaining = deadline - Date.now();
            const candidate = selectable.length === 1 ? selectable[0] : undefined;
            // 履歴ヘッダは結果行の後に描画されることがあるので、記録と照合できる状態まで待つ
            if (candidate && (confirmed.length === 1 || remaining <= 0) &&
                (!job.expectedModel || candidate.model) && (job.inputPrompt === undefined || candidate.prompt != null)) {
                const matchesModel = !job.expectedModel || candidate.model === job.expectedModel;
                const matchesPrompt = job.inputPrompt === undefined || this.matchesRecordedPrompt(candidate.prompt!, job.inputPrompt);
                if (matchesModel && matchesPrompt) {
                    // 生成キーは UUID 形式に限らないため、セレクタに渡す前に引用符をエスケープする
                    const key = z.string().min(1).parse(candidate.key).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                    return rows.and(page.locator(`[data-generation-key="${key}"]`));
                }
                if (remaining <= 0) {
                    if (!matchesModel) throw new Error('Runway の結果のモデルが、記録したモデルと一致しません。');
                    throw new Error('Runway の結果のプロンプトが、記録した全文と一致しません。');
                }
            }
            if (remaining <= 0) return undefined;
            await delay(Math.min(remaining, 200), undefined, { signal: wait.signal });
        }
    }

    /** Runway の履歴に表示されたプロンプトと記録済みの全文を照合する。
     * @param actual Runway の画面から読み取ったプロンプト
     * @param expected 投入前に記録したプロンプト全文
     * @returns 本文が一致すれば true
     */
    private matchesRecordedPrompt(actual: string, expected: string): boolean {
        // 貼り付けた各行が段落になると、Runway 側の履歴文字列では段落区切りが改行2つとして保存される
        return actual === expected || actual === expected.replace(/\n/g, '\n\n');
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
        if (job.state === 'accepted') return { engineJobId: takeID };
        return this.operate(signal, async (page, setStep) => {
            setStep('reconcile');
            const result = await this.findRecordedResult(page, job, signal);
            if (!result) return undefined;
            return this.acceptResult(takeID, job, result);
        }, 'status');
    }

    /** 結果の行で完了・処理中・失敗を読み取る。
     * @param takeID テイクの識別子
     * @param signal 終了通知
     * @param recoveryId 人が履歴で照合した生成 ID またはアセット ID
     * @returns 生成状態と、ダウンロードする結果の ID
     */
    async poll(takeID: string, signal: AbortSignal, recoveryId?: string): Promise<PollResult> {
        return this.operate(signal, async (page, setStep) => {
            setStep('poll');
            const job = await this.readJob(takeID);
            if (!job) throw new Error('Runway のジョブ記録が見つかりません。');
            if (recoveryId && job.recoveryId !== recoveryId) {
                job.recoveryId = recoveryId;
                delete job.resultGenerationKey;
                delete job.resultIndex;
                delete job.resultAssetIDs;
                const row = await this.findRecordedResult(page, job, signal);
                if (!row) throw new Error('指定した生成 ID またはアセット ID が Runway のセッションにありません。');
                await this.acceptResult(takeID, job, row);
            }
            // 取得不可の表示は再読み込みで消えることがあるため、同じ結果を1回だけ読み直す
            for (let attempt = 0; attempt < 2; attempt++) {
                const row = await this.findRecordedResult(page, job, signal);
                if (!row) {
                    // 別タブの履歴に生成が反映されるまで、受付済みのテイクを既存の再試行に回す
                    if (job.resultGenerationKey || job.previousGenerationKeys) {
                        throw new TransientPollError('Runway の履歴で記録した生成をまだ確認できません。この状態が続く場合は、同じセッションの生成履歴を確認してください。');
                    }
                    throw new Error('記録した Runway の結果を見つけられません。セッションの履歴を確認してください。');
                }
                const generationKey = await row.getAttribute('data-generation-key');
                if (generationKey) {
                    const result = await this.pollColumnResult(page, row, takeID, job, generationKey);
                    if (result.status !== 'unknown') return result;
                    // 照合した行の表示だけが不明なときは、同じ履歴を1回読み直してから完了確認の再試行へ渡す
                    if (attempt === 1) break;
                    await page.reload({ waitUntil: 'domcontentloaded' });
                    await this.requireEditor(page);
                    continue;
                }
                if (job.outputKind === 'image') {
                    const output = row.locator('[data-output-mode="image"]');
                    const images = row.locator('img[role="button"][aria-roledescription="draggable"]');
                    const cancel = output.getByRole('button', { name: cancelGenerationName });
                    const pending = output.locator('[data-image-placeholder]');
                    await images.or(cancel).or(pending).or(output.locator('h3')).or(output.getByText(legacyFailureText)).first().waitFor({ state: 'attached' });
                    if (await cancel.count() || await pending.count()) return this.readProgress(output);
                    const failure = await this.readFailure(output);
                    if (failure) return { status: 'failed', error: failure };
                    const paths = await this.imageResultPaths(row);
                    if (paths.length !== job.imageCount) throw new TransientPollError('Runway の完成画像を読み込み中です。同じ結果を再確認します。');
                    if (!job.resultImagePaths && !await this.resultOnPage(page, { ...job, state: 'attempted' })) throw new Error('完成画像の入力を再確認できません。');
                    job.resultImagePaths = paths;
                    await this.saveJob(takeID, job);
                    return { status: 'succeeded', imageUrls: paths.map((_, index) => `runway:${takeID}:${index}`) };
                }
                const output = row.locator('[data-output-mode="video"]');
                const unavailable = output.getByText('This generation is no longer available.', { exact: true });
                const cancel = row.getByRole('button', { name: cancelGenerationName });
                // Unlimited の順番待ちの間は、生成中の Cancel も進み具合も出ない
                const queue = output.getByText('In queue', { exact: true });
                const progress = output.locator('[data-progress]');
                // 行の表示直後には video 要素がないため、状態を表す要素が現れるまで待つ
                await output.locator('video[src]').or(cancel).or(queue).or(progress).or(unavailable)
                    .or(output.locator('h3')).or(output.getByText(legacyFailureText)).first().waitFor({ state: 'attached' });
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
                if (await cancel.count() > 0 || await progress.count() > 0) return this.readProgress(output);
                if (await queue.count() > 0) return { status: 'queued' };
                const failure = await this.readFailure(output);
                if (failure) return { status: 'failed', error: failure };
                if (await unavailable.count() === 0) break;
                if (attempt === 1) throw new Error('この生成結果は Runway で取得できなくなっています。Runway の履歴を確認してください。');
                await page.reload({ waitUntil: 'domcontentloaded' });
                await this.requireEditor(page);
            }
            throw new TransientPollError('Runway の画面から生成結果の状態を確認できませんでした。状態の確認に失敗し続ける場合は、Runway の履歴を確認し、同じテイクの結果取得を再開してください。');
        }, 'status');
    }

    /** Column view の出力を調べ、完成したアセット ID を表示順に記録する。
     * @param page 生成画面
     * @param row 照合済みの生成グループ
     * @param takeID テイクの識別子
     * @param job 生成の記録
     * @param generationKey 照合した行の確定キー
     * @returns 進行状況または取り込む結果の ID
     */
    private async pollColumnResult(page: Page, row: Locator, takeID: string, job: RunwayJob, generationKey: string): Promise<PollResult> {
        // 生成中でも確定キーを保存し、次の確認からは同一入力の別の生成と区別する
        if (job.resultGenerationKey !== generationKey) {
            job.resultGenerationKey = generationKey;
            await this.saveJob(takeID, job);
        }
        // 画面外のグループは見出しだけを描画するため、出力を調べる前に行を表示する
        await row.scrollIntoViewIfNeeded();
        const assets = row.locator('[role="button"][data-asset-id]').filter({ has: page.locator(job.outputKind === 'image' ? 'img[src]' : 'video[src]') });
        const expectedCount = job.outputKind === 'image' ? job.imageCount ?? 1 : 1;
        const count = await assets.count();
        if (count === expectedCount) {
            // 出力を初めて記録するときは、生成された行から復元した参照も元の入力と照合する
            if (!job.resultAssetIDs && job.inputReferences?.length) {
                await row.getByRole('button', { name: 'Reuse settings', exact: true }).click();
                const references = await this.readReferenceAssetIDs(page);
                if (references.length !== job.inputReferences.length || job.inputReferences.some((reference) =>
                    !references.some((item) => item.label === reference.label && item.assetID === reference.assetID))) {
                    throw new Error('Runway の結果に記録された参照と順番が一致しません。履歴を確認してください。');
                }
            }
            const assetIDs = await assets.evaluateAll((items) => items.map((item) => item.getAttribute('data-asset-id')));
            const ids = z.array(z.string().uuid()).parse(assetIDs);
            if (job.resultAssetIDs && JSON.stringify(job.resultAssetIDs) !== JSON.stringify(ids)) throw new Error('Runway の結果のアセット ID が、記録した結果と一致しません。');
            // 旧記録に配信元のパスがある場合は、元ファイルのパスでも一致を確認する
            if (!job.resultAssetIDs && job.resultImagePaths) {
                const paths = await this.imageResultPaths(assets, 'img[src]');
                if (JSON.stringify(job.resultImagePaths) !== JSON.stringify(paths)) throw new Error('Runway の画像は、以前に記録した結果と一致しません。');
            }
            if (!job.resultAssetIDs && job.resultVideoPath) {
                const preview = assets.first().locator('video[src]');
                const previewPath = new URL((await preview.getAttribute('src'))!).pathname;
                if (previewPath !== job.resultVideoPath) {
                    await row.getByRole('button', { name: 'Open in lightbox', exact: true }).click();
                    const viewer = page.getByRole('dialog', { name: 'Asset viewer', exact: true });
                    try {
                        const video = viewer.locator('video[src]').first();
                        if (new URL((await video.getAttribute('src'))!).pathname !== job.resultVideoPath) throw new Error('Runway の動画は、以前に記録した結果と一致しません。');
                    } finally {
                        await viewer.getByRole('button', { name: 'Close lightbox', exact: true }).click();
                    }
                }
            }
            job.resultAssetIDs = ids;
            await this.saveJob(takeID, job);
            if (job.outputKind === 'image') return { status: 'succeeded', imageUrls: ids.map((_, index) => `runway:${takeID}:${index}`) };
            return { status: 'succeeded', videoUrl: `runway:${takeID}` };
        }
        const content = row.locator(':scope > :not(header)');
        if (await content.getByText(/^(?:In queue|Queued|Waiting)$/i).count()) return { status: 'queued' };
        const unavailable = content.getByText('This generation is no longer available.', { exact: true });
        if (await unavailable.count()) throw new Error('この生成結果は Runway で取得できなくなっています。Runway の履歴を確認してください。');
        // 進行中の表示やキャンセル操作がある間は、再試行などの文言を失敗と誤判定しない
        const progress = row.locator(':is([role="progressbar"], [data-progress], [role="status"][aria-label^="Generating " i]):visible');
        const cancel = content.getByRole('button', { name: cancelGenerationName });
        if (await progress.or(cancel).count() > 0) return this.readProgress(content);
        const failure = await this.readFailure(content);
        if (failure) return { status: 'failed', error: failure };
        // 行だけが見つかっても生成中とは限らないため、状態の判定を保留する
        return { status: 'unknown' };
    }

    /** 入力を照合済みの結果領域から、Runway が表示する失敗理由を読む。
     * @param output 照合した行の結果領域
     * @returns 失敗の理由 (失敗表示がなければ undefined)
     */
    private async readFailure(output: Locator): Promise<string | undefined> {
        const structured = await output.locator('h3').evaluateAll((headings) => {
            for (const element of headings) {
                // 失敗カードのタグは見出しを包む要素の隣にあり、通常のエラーでは neutral も使われる
                if (!(element instanceof HTMLElement) || !element.getClientRects().length) continue;
                const container = element.parentElement?.parentElement;
                const tag = container?.querySelector<HTMLElement>(':scope > [data-tone]');
                const tagText = tag?.innerText.replace(/\s+/g, ' ').trim();
                const fullHeading = element.querySelector<HTMLElement>('[data-heading="full"]');
                // 一覧では本文の隣にヘルプがあり、従来のフィードではカードの footer にある
                const hasInlineHelp = element.nextElementSibling?.hasAttribute('data-inline-help');
                const hasGenerationHelp = container?.parentElement?.querySelector(':scope > footer a[href^="https://help.runwayml.com/hc/en-us/articles/32880432736659"]');
                const failedTile = element.closest('[data-box-select-ignore]');
                const hasFailureAction = failedTile?.hasAttribute('data-dismissible') || failedTile?.querySelector('button[aria-label="Retry"]');
                const hasFailureTag = /^(?:.+ Error|Error|Content Policy|Provider Policy|Cancelled|Canceled|Plan Required|Model (?:Disabled|Unavailable)|High Demand)$/i.test(tagText ?? '');
                if (!hasInlineHelp && !hasGenerationHelp && !hasFailureAction && !hasFailureTag && !fullHeading) continue;

                // 短縮表示があっても理由の全文を読み、別段落にある詳細から返金案内だけを除く
                const heading = (fullHeading?.textContent ?? element.innerText).replace(/\s+/g, ' ').trim();
                const details = [];
                for (const paragraph of element.nextElementSibling?.querySelectorAll<HTMLElement>('p') ?? []) {
                    const detail = paragraph.innerText.replace(/\s+/g, ' ').trim()
                        .replace(/(?:^(?:Any used|Your) credits have been refunded(?: \([^)]*\))?\.|No credits were used(?: for this attempt)?\.)\s*/i, '').trim();
                    if (detail && detail !== heading) details.push(detail);
                }
                const reason = [heading, ...details].filter(Boolean).join('\n');
                return [tagText, reason].filter(Boolean).join(': ');
            }
            return undefined;
        });
        if (structured) return structured;
        // 旧画面など、失敗をカードで包まない結果表示も扱う
        return output.getByText(legacyFailureText).evaluateAll((nodes) => nodes.find((node): node is HTMLElement =>
            node instanceof HTMLElement && node.getClientRects().length > 0)?.innerText.replace(/\s+/g, ' ').trim());
    }

    /** 対象の出力領域に表示された待ち状態とパーセンテージだけを読む。
     * @param output 入力を照合済みの結果行の出力領域
     * @returns 状態と、パーセンテージが表示されている場合の割合
     */
    private async readProgress(output: Locator): Promise<PollResult> {
        const { text, values } = await output.evaluateAll((nodes) => {
            const visible = nodes.filter((node): node is HTMLElement => node instanceof HTMLElement && node.getClientRects().length > 0);
            const progress = visible.flatMap((node) => [node, ...node.querySelectorAll('[role="progressbar"][aria-valuenow]')]);
            return {
                text: visible.map((node) => node.innerText).join('\n'),
                values: progress.filter((node) => node.matches('[role="progressbar"][aria-valuenow]')).map((node) => {
                    const value = Number(node.getAttribute('aria-valuenow'));
                    const min = Number(node.getAttribute('aria-valuemin') ?? 0);
                    const max = Number(node.getAttribute('aria-valuemax') ?? 100);
                    return (value - min) * 100 / (max - min);
                }),
            };
        });
        if (/^(?:in queue|queued|waiting)(?:\s|$)/im.test(text)) return { status: 'queued' };
        // 同じ出力領域に表示された値が1種類のときに限り、その進捗率を採用する
        const percentages = new Set([...values, ...Array.from(text.matchAll(/(?<![\d.+-])\b(\d{1,3}(?:\.\d+)?)\s*%/g), (match) => Number(match[1]))]);
        const percent = percentages.size === 1 ? [...percentages][0] : undefined;
        return { status: 'running', progress: percent !== undefined && percent >= 0 && percent <= 100 ? percent / 100 : undefined };
    }

    /** Runway のダウンロードボタンから、同じ結果を一時ファイルへ保存する。
     * @param url poll() が返した結果の ID
     * @param destination 保存先
     * @param signal 終了通知
     * @returns 動画の場合はダウンロードしたファイルの拡張子
     */
    async download(url: string, destination: string, signal: AbortSignal): Promise<void | '.mp4' | '.mov'> {
        /** ブラウザがダウンロードを開始した後も、通信が止まれば中断して取得を再試行できる状態に戻す。
         * @param download Chrome が受け付けたダウンロード
         */
        async function save(download: Download): Promise<void> {
            const transfer = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
            const cancel = () => { void download.cancel().catch((error) => console.error('Runway download cancellation failed', error)); };
            transfer.addEventListener('abort', cancel, { once: true });
            try {
                if (transfer.aborted) cancel();
                await download.saveAs(destination);
                const failure = await download.failure();
                if (failure) throw new Error(`Runway の結果を保存できませんでした。${failure}`);
                transfer.throwIfAborted();
            } finally {
                transfer.removeEventListener('abort', cancel);
            }
        }

        return this.operate(signal, async (page, setStep) => {
            setStep('download');
            const [id, imageIndex] = url.replace(/^runway:/, '').split(':');
            const takeID = z.string().uuid().parse(id);
            const job = await this.readJob(takeID);
            if (!job) throw new Error('Runway のジョブ記録が見つかりません。');
            const row = await this.findRecordedResult(page, job, signal);
            if (!row) throw new Error('ダウンロードする結果が見つかりません。');
            if (await row.getAttribute('data-generation-key')) {
                const index = job.outputKind === 'image' ? z.coerce.number().int().nonnegative().parse(imageIndex) : 0;
                const assetID = job.resultAssetIDs?.[index];
                if (!assetID) throw new Error('ダウンロードする Runway のアセット ID が記録されていません。');
                await row.scrollIntoViewIfNeeded();
                const asset = row.locator(`[role="button"][data-asset-id="${assetID}"]`);
                await asset.waitFor();
                // 画像はタイルごと、動画は生成グループから元ファイルのビューワーを開く
                if (job.outputKind === 'image') await asset.click();
                else await row.getByRole('button', { name: 'Open in lightbox', exact: true }).click();
                const viewer = page.getByRole('dialog', { name: 'Asset viewer', exact: true });
                const button = viewer.getByRole('button', { name: job.outputKind === 'image' ? 'Download asset' : /^Download(?: MOV| MP4)?$/, exact: true });
                try {
                    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), button.click()]);
                    await save(download);
                    // Runway の元動画には MOV もあるので、ダウンロードした形式で取り込む
                    if (job.outputKind !== 'image') return z.enum(['.mp4', '.mov']).parse(path.extname(download.suggestedFilename()).toLowerCase());
                } finally {
                    await viewer.getByRole('button', { name: 'Close lightbox', exact: true }).click();
                }
                return;
            }
            if (job.outputKind === 'image') {
                const index = z.coerce.number().int().nonnegative().parse(imageIndex);
                if (!job.resultImagePaths?.[index]) throw new Error('ダウンロードする画像の対応がありません。');
                const image = row.locator('img[role="button"][aria-roledescription="draggable"]').nth(index);
                await image.hover();
                const download = image.locator('..').getByRole('button').filter({ has: page.locator('svg.lucide-download') });
                const downloads = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), download.click()]);
                await save(downloads[0]);
                return;
            }
            await row.hover();
            const download = page.waitForEvent('download', { timeout: 60000 });
            // クリック失敗時にも待機の Promise を扱い、未処理の Promise rejection を防ぐ
            const results = await Promise.all([download, row.getByRole('button', { name: 'Download', exact: true }).click()]);
            await save(results[0]);
            return z.enum(['.mp4', '.mov']).parse(path.extname(results[0].suggestedFilename()).toLowerCase());
        }, 'download');
    }

    /** 結果行の画像を表示順で読み、期限つきの署名を除いた元のパスを返す。
     * @param row 画像の結果行
     * @param imageSelector 結果の画像を指すセレクタ
     * @returns 各画像のパス
     */
    private async imageResultPaths(row: Locator, imageSelector = 'img[role="button"][aria-roledescription="draggable"]'): Promise<string[]> {
        const sources = await row.locator(imageSelector).evaluateAll((nodes) => nodes.map((node) => (node as HTMLImageElement).src));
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
}

/** Unlimited とクレジットの画面操作を共有し、生成エンジンのアダプタとして提供する。 */
export class RunwayAdapter implements EngineAdapter {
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
     * @param startSubmission 生成ボタンを押す直前に正本へ記録する処理
     * @returns 受付したジョブの ID
     */
    async submit(take: Take, references: PreparedReference[], draftTaskID: string | undefined, signal: AbortSignal, project?: GenerationProject, startSubmission?: StartSubmission): Promise<{ engineJobId: string }> {
        if (draftTaskID) throw new Error('Runway では下書きモードを使えません。');
        return this.browser.submit(take, signal, project, startSubmission);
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
    async poll(engineJobId: string, signal: AbortSignal): Promise<PollResult> {
        const [takeID, recoveryId] = engineJobId.split(':');
        return this.browser.poll(takeID, signal, recoveryId);
    }

    /** 完了した結果を保存する。
     * @param url 結果を指す ID
     * @param destination 一時ファイルの保存先
     * @param signal 終了通知
     * @returns 動画の場合はダウンロードしたファイルの拡張子
     */
    async download(url: string, destination: string, signal: AbortSignal) { return this.browser.download(url, destination, signal); }
}
