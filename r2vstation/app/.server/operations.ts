import { randomUUID } from 'node:crypto';
import { cp, mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import dayjs from 'dayjs';
import { z } from 'zod';

import { defaultAutoPolicy, evaluateAutoPolicy } from '~/.server/auto-policy';
import { generationBudgetEntry, readBudgetLedger, recordBudgetEntries } from '~/.server/budget';
import { listProjects, listSessions, projectFolders, projectSubfolders, type ProjectEntry, type SessionEntry } from '~/.server/catalog';
import { applyConfigInPlace, listPendingRestartFields, readRawConfig, resolveConfigPaths, saveConfigPatch, workerURLSchema, type Config } from '~/.server/config';
import { exportTakeCut, type CutExportResult } from '~/.server/cuts/export';
import { capabilities, engineCapabilities, isImageEngine, normalizeDraftEngine } from '~/.server/engines/capabilities';
import { estimateCost, readExchangeRate } from '~/.server/engines/pricing';
import { countPromptCharacters, expandPrompt, parsePromptText } from '~/.server/engines/prompt';
import { createAdapters, findProvider, providers, referenceFormatter, resolveModel } from '~/.server/engines/providers';
import { locateReference, referenceDuration, referenceMediaInfo, type ReferenceSearch } from '~/.server/engines/references';
import { audioExtensions, fileConcurrency, identify, imageExtensions, mapConcurrent, readJSON, recycle, resolveInside, sameFile, serialize, validateName, videoExtensions, walk, writeJSON, writeUniqueFile } from '~/.server/fs';
import { Materials } from '~/.server/materials';
import { captureFrame, MediaAccess, previewJpeg } from '~/.server/media';
import { applyRatingUndo, captureRatingUndo, recomputeDerivedRatings, validateTakeCutsInvariants } from '~/.server/ratings';
import { agentCutReviewEntrySchema, autoPolicySchema, compositionSchema, cutRatingSchema, engineSchema, folderSchema, generationGroup, projectSchema, ratingChangeSchema, ratingsSchema, sessionSchema, type AgentCutReviewEntry, type AutoPolicy, type Composition, type CutRating, type FileIdentity, type PromptBlock, type Ratings, type Session, type SessionQcCriteriaVersion, type Take, type UndoEntry } from '~/.server/schema';
import { assertAbsent, type FileSync } from '~/.server/sync';
import { readTileMetadata, tileMetadataPath, type TileMetadata } from '~/.server/tiles/metadata';
import { readUIState, saveUIState, uploadDestinationSchema, type uiStateChangeSchema } from '~/.server/ui-state';
import { VConStudio } from '~/.server/vcon';
import { WorkerClient } from '~/.server/worker';
import { normalizeDraftSettings } from '~/utils/EngineSettings';
import { isRetrievalFailure, isSubmissionUnknown, supportsManualReceipt } from '~/utils/takeStatus';

import type { EngineAdapter } from '~/.server/engines/adapter';
import type { ReferenceProbe } from '~/.server/engines/providers/types';

export type SessionView = Omit<Session, 'takes'> & {
    path: string;
    referenceAvailability: { refId: string; isMissing: boolean; path?: string; error?: string }[];
    takes: (Take & { isRejected: boolean; path?: string; tilePath?: string; tileMetadata?: TileMetadata; sentReferencePaths?: (string | null)[] })[];
    operationId?: string;
};
export type ReferenceView = {
    path: string; name: string; identity: Awaited<ReturnType<typeof identify>>; kind: 'image' | 'video' | 'audio'; description: string;
    // 置き場所の分類 (共有キャラクター・参照素材・3D プリビズの書き出し・作品のメディア)
    category: 'character' | 'reference' | 'previs' | 'media';
    // 以下は includeMediaDetails を指定した検索だけで返す
    duration?: number; durationError?: string;
    take?: { sessionId: string; sessionName: string; takeId: string; number: number };
};
/** 人間較正事例の分類 (ダメ出し・人間と AI の評価の乖離・人間が本命とした理由) */
export type HumanCalibrationCategory = 'human_rejection' | 'divergence' | 'human_favorite';
/** AI の検品ジャッジへ渡す人間較正事例の1件。cutId が null の事例はテイク全体の手動評価 */
export type HumanCalibrationExample = {
    sessionID: string; sessionName: string; takeID: string; takeNumber: number;
    cutId: string | null; cutNumber: number | null; startFrame: number | null; endFrame: number | null; startSec: number | null; endSec: number | null;
    humanRating: number; humanMemo: string; agentRating: number | null;
    agentReviewsSummary: Pick<AgentCutReviewEntry, 'reviewer' | 'model' | 'rating' | 'gate' | 'memo'>[];
    category: HumanCalibrationCategory;
};
/** AI レビュアーのメモの最大文字数 */
const agentMemoMaxLength = 2000;
/** 事前検品ルーブリックの入力。参照は作品ルートか作品フォルダからのパスで受け取る */
export const qcCriteriaInputSchema = z.object({
    mustHavePositive: z.array(z.string().trim().min(1)).default([]),
    mustAvoidNegative: z.array(z.string().trim().min(1)).default([]),
    niceToHavePositive: z.array(z.string().trim().min(1)).default([]),
    niceToHaveNegative: z.array(z.string().trim().min(1)).default([]),
    cutExpectations: z.array(z.object({
        cutNumber: z.number().int().positive(),
        summary: z.string(),
        references: z.array(z.string().min(1)).default([]),
    })).default([]),
});
/** 設計意図の最大文字数 (get_session のたびに返すため、応答が際限なく大きくならないよう上限を置く) */
const designIntentMaxLength = 20000;
/** 設計意図の入力。前後の空白を除いて保存し、空文字列は記録を消す意味で受け付ける */
export const designIntentInputSchema = z.object({
    text: z.string().trim().max(designIntentMaxLength, `設計意図は${designIntentMaxLength}文字以内にしてください。`),
    via: z.enum(['ui', 'mcp']),
});
/** AI レビュアー1人分の検品結果の入力 */
export const takeReviewInputSchema = z.object({
    // 検品したファイルの指紋とカット境界 (各カットの "id:startFrame-endFrame")。検品中の差し替えと再解析を検知する
    contentFingerprint: z.string().min(1),
    cutSignature: z.array(z.string().min(1)),
    qcCriteriaVersion: z.number().int().positive().optional(),
    reviewer: agentCutReviewEntrySchema.shape.reviewer,
    model: z.string().min(1),
    effort: z.string().optional(),
    cuts: z.array(z.object({
        cutId: z.string().min(1),
        gate: agentCutReviewEntrySchema.shape.gate,
        rating: cutRatingSchema.optional(),
        memo: z.string().max(agentMemoMaxLength, `メモは${agentMemoMaxLength}文字以内にしてください。`).optional(),
        expectedCutNumber: z.number().int().positive().nullable().optional(),
        violations: agentCutReviewEntrySchema.shape.violations,
    })).min(1),
    takeMemo: z.string().max(agentMemoMaxLength, `メモは${agentMemoMaxLength}文字以内にしてください。`).optional(),
    audio: ratingsSchema.shape.audio.optional(),
});
export interface WorkerHealthCheckResult {
    ok: boolean;
    url: string;
    latencyMs: number;
    version: string | null;
    hasGpu: boolean | null;
    loadedModels: string[];
    uptimeSeconds: number | null;
    error: string | null;
}
type GenerationOptions = { composition?: Composition; approvedEstimateJpy?: number; draftTakeID?: string; finalResolution?: string; shouldTrimReferenceMargins?: boolean; via?: 'ui' | 'mcp'; clientRequestId?: string };
const defaultComposition: Composition = {
    engine: { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: true },
    references: [], prompt: { segments: [] },
};
export const defaultImageComposition: Composition = {
    engine: { engineId: 'openai', model: 'gpt-image-2.6-flare', resolution: '2K', ratio: '16:9', imageCount: 1, quality: 'medium', duration: 0, generateAudio: false, draft: false },
    references: [], prompt: { segments: [] },
};

/** 画面と MCP が共有する、ファイルを正本とした操作。 */
export class Operations {
    isGenerationLeader = false;
    readonly media: MediaAccess;
    readonly materials: Materials;
    readonly vcon: VConStudio;
    readonly adapters: EngineAdapter[];
    /**
     * @param config 検証済みの設定
     * @param sync プロセスが所有する追随処理
     * @param dataDirectory 設定とキャッシュの保存先
     * @param appRoot 相対設定パスを解決するアプリのルート
     */
    constructor(readonly config: Config, readonly sync: FileSync, readonly dataDirectory = path.resolve('data'), readonly appRoot = path.resolve('.')) {
        this.media = new MediaAccess(config.projectsRoot);
        this.materials = new Materials(config, sync, this.media, dataDirectory);
        this.vcon = new VConStudio(this);
        this.adapters = createAdapters({ config, dataDirectory });
    }

    /** 設定画面で編集する設定内容を読み出す。
     * @returns 展開前の設定・設定ファイルパス・稼働中のパス/URL・再起動待ち項目
     */
    async readSettings() {
        const { config, filePath } = await readRawConfig(this.dataDirectory);
        const savedResolved = resolveConfigPaths(this.appRoot, config);
        return {
            config,
            filePath,
            resolvedProjectsRoot: this.config.projectsRoot,
            resolvedWorkerUrl: this.config.worker.url,
            pendingRestartFields: listPendingRestartFields(this.config, savedResolved),
            isGenerationLeader: this.isGenerationLeader,
        };
    }

    /** 設定画面で指定した接続先の稼働状況と応答時間を取得する。
     * @param url 確認する URL (空欄は既定の接続先、引数の省略は稼働中の接続先)
     * @returns GPU Worker の稼働状況と接続に失敗した理由
     */
    async checkWorkerHealth(url?: string): Promise<WorkerHealthCheckResult> {
        const validation = workerURLSchema.safeParse(url ?? this.config.worker.url);
        // 入力を直せるように、接続を試みる前に HTTP(S) の URL かを検証する
        if (!validation.success) {
            return {
                ok: false, url: url ?? this.config.worker.url, latencyMs: 0, version: null, hasGpu: null, loadedModels: [], uptimeSeconds: null,
                error: validation.error.issues[0].message,
            };
        }

        // ボタンを押すたびに通信し、そのリクエストの応答時間を測る
        const targetURL = validation.data;
        const startedAt = performance.now();
        const health = await new WorkerClient(targetURL).health();
        const latencyMs = Math.round(performance.now() - startedAt);
        // 接続できた場合だけ、Worker から返った情報を表示用の形式に変換する
        if (health.isOnline) {
            return {
                ok: true, url: targetURL, latencyMs, version: health.version, hasGpu: health.has_gpu,
                loadedModels: health.loaded_models, uptimeSeconds: health.uptime_seconds, error: null,
            };
        }
        return { ok: false, url: targetURL, latencyMs, version: null, hasGpu: null, loadedModels: [], uptimeSeconds: null, error: health.error };
    }

    /** 設定画面から受け取った部分変更を保存し、再起動なしで反映できる項目を即時適用する。
     * @param patchInput 変更された項目だけのパッチ
     * @returns 保存後の設定と再起動待ち項目
     */
    async updateSettings(patchInput: unknown) {
        const { raw, resolved } = await saveConfigPatch(this.appRoot, this.dataDirectory, patchInput);
        const { pendingRestartFields } = applyConfigInPlace(this.config, resolved);
        return {
            config: raw,
            filePath: path.join(this.dataDirectory, 'config.json'),
            resolvedProjectsRoot: this.config.projectsRoot,
            resolvedWorkerUrl: this.config.worker.url,
            pendingRestartFields,
            isGenerationLeader: this.isGenerationLeader,
        };
    }

    /** 環境ごとの列幅と直前の操作先を読み出す。
     * @returns UI ステート
     */
    async readUIState() { return readUIState(this.dataDirectory); }

    /** 環境ごとの列幅と直前の操作先を保存する。
     * @param change 更新する項目
     * @returns 更新した UI ステート
     */
    async saveUIState(change: z.infer<typeof uiStateChangeSchema>) { return saveUIState(this.dataDirectory, change); }

    /** 前回開いた作品とセッションが今も存在するか確かめ、復元先を返す。
     * @returns 復元する場所。作品が消えていれば null
     */
    async lastLocation(): Promise<{ projectID: string; sessionID: string | null } | null> {
        const state = await this.readUIState();
        const project = (await this.listProjects()).projects.find((entry) => entry.id === state.lastProjectID);
        if (!project) return null;
        const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false });
        return { projectID: project.id, sessionID: sessions.some((entry) => entry.data.id === state.lastSessionID) ? state.lastSessionID : null };
    }

    /** 指定した生成中テイクの所要時間の目安を、全作品の完了履歴の中央値から求める。
     * 生成中のテイクがなければ走査せず空のマップを返す。
     * @param durationTakes 所要時間の目安を求める生成中のテイク
     * @returns テイク ID ごとの目安の秒数
     */
    async estimateDurationSeconds(durationTakes: Take[]): Promise<Record<string, number | null>> {
        if (durationTakes.length === 0) return {};
        const { projects } = await this.listProjects();
        const durationSamples = new Map<string, number[]>();
        const seenJobs = new Set<string>();
        /** 実際の生成条件の集計キーを求める (条件が違う生成の所要時間は目安に混ぜない)。
         * @param engine 生成時の設定
         * @returns 条件のキー
         */
        const durationKey = (engine: NonNullable<Take['engine']>) => JSON.stringify([engine.engineId, engine.model,
            // Draft は設定の解像度に関係なく 480p で作るので、実際の解像度と下書きかどうかで分ける
            engine.draft ? '480p' : engine.resolution, engine.draft,
            ...(isImageEngine(engine) ? [engine.imageCount ?? 1, engine.quality ?? null] : [engine.duration])]);
        const requestedKeys = new Set(durationTakes.flatMap((take) => take.engine ? [durationKey(take.engine)] : []));
        if (requestedKeys.size > 0) {
            const sessionsByProject = await Promise.all(projects.map(async (project) =>
                listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false })));
            for (const sessions of sessionsByProject) {
                for (const session of sessions) {
                    // 複製されたテイクや同時に生成した画像の組は1件にまとめる
                    for (const take of session.data.takes) {
                        if (!take.engine || take.origin !== 'generated' || take.status !== 'completed' || !take.job?.submittedAt || !take.job.completedAt) continue;
                        const key = durationKey(take.engine);
                        if (!requestedKeys.has(key)) continue;
                        const seconds = dayjs(take.job.providerCompletedAt ?? take.job.completedAt).diff(dayjs(take.job.submittedAt), 'millisecond') / 1000;
                        if (!Number.isFinite(seconds) || seconds <= 0) continue;
                        const jobKey = JSON.stringify([take.engine.engineId, take.job.engineJobId ?? take.groupID ?? take.id]);
                        if (seenJobs.has(jobKey)) continue;
                        seenJobs.add(jobKey);
                        durationSamples.set(key, [...durationSamples.get(key) ?? [], seconds]);
                    }
                }
            }
        }
        const estimatedDurationSeconds: Record<string, number | null> = {};
        for (const take of durationTakes) {
            // 同じ条件の履歴がなければ目安を出さない (画面は動き続けるバーにする)
            const samples = take.engine ? durationSamples.get(durationKey(take.engine))?.sort((left, right) => left - right) : undefined;
            const middle = samples ? Math.floor(samples.length / 2) : 0;
            estimatedDurationSeconds[take.id] = samples ? (samples[middle] + samples[Math.floor((samples.length - 1) / 2)]) / 2 : null;
        }
        return estimatedDurationSeconds;
    }

    /** 全作品の一覧と承認待ちの総数、指定したテイクの所要時間の目安を返す。
     * @param durationTakes 所要時間の目安を求める生成中のテイク
     * @returns ナビゲーション用の一覧と件数、テイク ID ごとの目安の秒数
     */
    async navigation(durationTakes: Take[] = []) {
        const { projects } = await this.listProjects();
        const sessionsByProject = await Promise.all(projects.map(async (project) =>
            listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false })));
        let pendingApprovalCount = 0;
        for (const sessions of sessionsByProject) {
            for (const session of sessions) {
                pendingApprovalCount += session.data.takes.filter((take) => take.status === 'reserved' && (!take.groupIndex || take.groupIndex === 1)).length;
            }
        }
        const estimatedDurationSeconds = await this.estimateDurationSeconds(durationTakes);
        return { projects, pendingApprovalCount, estimatedDurationSeconds };
    }

    /** 全作品の承認待ちと待ち行列のテイクだけを正本から並列で集める (全セッションの参照照合やタイル読込は行わない)。
     * @returns 承認待ち・待ち行列のエントリ一覧
     */
    async listPendingApprovalEntries() {
        const { projects } = await this.listProjects();
        const referenceSearch = this.sync.referenceSearch();
        const perProject = await Promise.all(projects.map(async (project) => {
            await this.sync.scanProject(project.path);
            const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false });
            const projectEntries = [];
            for (const session of sessions) {
                const pendingTakes = session.data.takes.filter((take) =>
                    (take.status === 'reserved' || take.status === 'queued') && (take.groupIndex ?? 1) === 1);
                if (pendingTakes.length === 0) continue;
                const resolvedTakes = await Promise.all(pendingTakes.map(async (take) => ({
                    ...take,
                    isRejected: take.file?.name.startsWith('Rejected/') ?? false,
                    path: take.file ? this.relative(path.join(session.path, take.file.name)) : undefined,
                    tilePath: take.tile ? this.relative(path.join(session.path, take.tile.name)) : undefined,
                    sentReferencePaths: await this.sentReferencePaths(take, referenceSearch),
                })));
                for (const take of resolvedTakes) {
                    projectEntries.push({
                        projectID: project.id,
                        projectName: project.name,
                        sessionID: session.data.id,
                        sessionName: session.data.name,
                        sessionKind: session.data.kind,
                        take,
                    });
                }
            }
            return projectEntries;
        }));
        return perProject.flat();
    }

    /** 全作品からジョブを集める。待ち行列の正本も Session.json に置く。
     * @returns 作品・セッション ID とテイク
     */
    async listGenerationTakes() {
        const entries = [];
        for (const project of (await this.listProjects()).projects) {
            for (const session of await listSessions(await resolveInside(this.config.projectsRoot, project.path))) {
                for (const take of session.data.takes) entries.push({ projectID: project.id, sessionID: session.data.id, directory: session.path, take });
            }
        }
        return entries;
    }

    /** 今月の実績と、承認した投入のうち請求額が未確定の分を集計する。
     * @param excludedTakeID 承認し直す予約の ID
     * @returns 今月の利用額と上限
     */
    async monthlyUsage(excludedTakeID?: string) {
        let actualJpy = 0;
        let committedJpy = 0;
        for (const entry of await readBudgetLedger(this.dataDirectory)) {
            if (entry.submissionID === excludedTakeID) continue;
            const isCurrentMonth = dayjs(entry.providerCompletedAt ?? entry.resultAvailableAt ?? entry.completedAt ?? entry.submittedAt ?? entry.approvedAt).isSame(dayjs(), 'month');
            if (isCurrentMonth) actualJpy += entry.actualJpy ?? 0;
            // 月をまたいだ未完了分も、今後発生する支出として含める
            // 実績額を取得できない課金エンジンも、完了分は当月の見積もりとして予算に残す
            if (entry.isChargeUncertain) committedJpy += Math.max(0, entry.estimatedJpy - (entry.actualJpy ?? 0));
            else if ((entry.phase === 'pending' || (entry.phase === 'completed' && isCurrentMonth)) && entry.actualJpy === undefined) committedJpy += entry.estimatedJpy;
        }
        return { actualJpy, committedJpy, monthlyLimitJpy: this.config.budget.monthlyLimitJpy };
    }

    /** 起動時に、生成履歴を台帳と突き合わせて未反映分を更新する。 */
    async initializeBudget(): Promise<void> {
        const entries = (await this.listGenerationTakes()).flatMap(({ take }) => {
            const entry = generationBudgetEntry(take);
            return entry ? [entry] : [];
        });
        await recordBudgetEntries(this.dataDirectory, entries);
    }

    /** 入力と参照を検証し、画面が承認前に表示する見積もりを作る。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param composition 省略時は保存された編集内容
     * @param draftTakeID 本生成の元となる下書き
     * @param preloadedSession 呼び出し元で読み込み済みのセッション (省略時は読み直す)
     * @param options 本生成の解像度と、画面用の見積もりで参照の索引を使い回すかどうか
     * @returns 固定する入力、送信全文、文字数、能力と円見積もり
     */
    async estimateGeneration(projectID: string, sessionID: string, composition?: Composition, draftTakeID?: string, preloadedSession?: SessionView, options: { shouldReuseReferenceIndex?: boolean; finalResolution?: string; shouldTrimReferenceMargins?: boolean } = {}) {
        const session = preloadedSession ?? (await this.openProject(projectID, { includeTileMetadata: false })).sessions.find((item) => item.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。');
        let sourceDraft: Take | undefined;
        let input = compositionSchema.parse(composition ?? session.draft);
        // 明示された投入先を別の課金先へ振り替えず、保存済みの下書きだけを読み替える
        if (composition) capabilities(input.engine);
        input.engine = normalizeDraftEngine(session.kind, input.engine);
        if ((session.kind === 'image') !== isImageEngine(input.engine)) throw new Error('セッションの種類に合うモデルを選んでください。');
        // 本生成の指定を通常の生成と取り違えて課金してしまうのを防ぐ
        if (options.finalResolution && !draftTakeID) throw new Error('本生成する下書きのテイクを選んでください。');
        // 本生成は提供元に保存された下書きを使うため、参照画像を送り直せない
        if (options.shouldTrimReferenceMargins !== undefined) {
            if (draftTakeID) throw new Error('下書きの本生成では参照画像の余白を変更できません。');
            input.engine.shouldTrimReferenceMargins = options.shouldTrimReferenceMargins;
        }
        if (draftTakeID) {
            sourceDraft = this.selectTakes(session, [draftTakeID])[0];
            if (!sourceDraft.engine?.draft || sourceDraft.status !== 'completed' || !sourceDraft.job?.engineJobId) throw new Error('完了した下書きのテイクを選んでください。');
            const { draftExpiresAt, capabilities: draftCapabilities } = resolveModel(sourceDraft.engine).model;
            if (!draftCapabilities.supportsDraft) throw new Error('このモデルでは下書きから本生成できません。');
            const isFalDraft = sourceDraft.engine.engineId === 'fal';
            if (isFalDraft && !sourceDraft.job.draftVideoID) throw new Error('下書きの動画 ID がありません。');
            // 期限を保存していないテイクでは、fal.ai と Higgsfield は完了時刻、ModelArk は投入時刻を起点にする
            if (sourceDraft.job.draftExpiresAt !== undefined || draftExpiresAt !== undefined) {
                const startedAt = isFalDraft || sourceDraft.engine.engineId === 'higgsfield'
                    ? sourceDraft.job.providerCompletedAt ?? sourceDraft.job.resultAvailableAt ?? sourceDraft.job.completedAt
                    : sourceDraft.job.submittedAt;
                const expiresAt = sourceDraft.job.draftExpiresAt ?? draftExpiresAt?.(dayjs(startedAt).valueOf());
                if (expiresAt !== undefined && Date.now() >= expiresAt) throw new Error('下書きの有効期限を過ぎています。下書きを作り直してください。');
            }
            const version = session.versions.find((item) => item.version === sourceDraft!.version);
            if (!version) throw new Error('下書きの版が見つかりません。');
            input = structuredClone(version.composition);
            // 下書きの本生成は 1080p が既定。4K の対応状況は元のモデルの能力表で検証する
            const resolution = options.finalResolution ?? '1080p';
            if (resolution !== '1080p' && resolution !== '4K') throw new Error('本生成の解像度を選び直してください。');
            input.engine = { ...sourceDraft.engine, draft: false, resolution };
            input.references = sourceDraft.sentReferences ?? input.references;
        }
        const ability = this.engineAbility(input.engine);
        const { model } = resolveModel(input.engine);
        if (ability.kind === 'image') {
            if (input.references.some((reference) => reference.kind !== 'image') || input.engine.generateAudio) throw new Error('画像のセッションで使える参照は画像だけです。');
            // テイクには実際に使う枚数と品質を固定し、品質指定のないモデルはその項目を外す
            input.engine.imageCount ??= 1;
            if (ability.qualities.length) input.engine.quality ??= 'medium';
            else delete input.engine.quality;
        }
        // 下書きは API の固定解像度を記録し、指定値と実際の結果を揃える
        if (input.engine.draft) input.engine.resolution = '480p';
        // 補完した項目の追加順だけで新しい版ができないよう、保存済みの版と同じキー順に揃える
        input.engine = engineSchema.parse(input.engine);
        const counts = { image: 0, video: 0, audio: 0 };
        let videoSeconds = sourceDraft?.cost?.referenceVideoSeconds ?? 0;
        let audioSeconds = 0;
        const probes: ReferenceProbe[] = [];
        const referenceIDs = new Set<string>();
        // 投入に使う見積もりは、改名先の候補もそのたびに調べ直した索引で照合する
        const referenceSearch: ReferenceSearch = options.shouldReuseReferenceIndex === true ? this.sync.referenceSearch() : { paths: new Map() };
        const limits = ability.referenceLimits;
        // 参照動画・音声の1件ごとの上限はモデルごとの合計上限に合わせる
        const maxSingleVideoSec = limits.videoTotalSec > 0 ? limits.videoTotalSec : 15;
        const maxSingleAudioSec = limits.audioTotalSec > 0 ? limits.audioTotalSec : 15;
        for (const reference of input.references) {
            if (referenceIDs.has(reference.refId)) throw new Error('参照の識別子が重複しています。参照を選び直してください。');
            referenceIDs.add(reference.refId);
            if (limits[reference.kind] === 0) throw new Error(`${ability.modelLabel} ではこの種類の参照は使えません。`);
            counts[reference.kind]++;
            // 本生成は下書きの入力を再利用するため、既に送信した素材の再読込を必要としない
            if (sourceDraft) continue;
            const located = await locateReference(this.config.projectsRoot, reference, referenceSearch);
            Object.assign(reference, located.reference);
            if (reference.kind === 'image') probes.push({ kind: 'image', filePath: located.filePath });
            else {
                const media = await this.media.read(located.filePath, () => referenceMediaInfo(located.filePath, path.join(this.dataDirectory, 'cache/durations')));
                const duration = media.duration;
                const maxSingleSec = reference.kind === 'video' ? maxSingleVideoSec : maxSingleAudioSec;
                if (duration < 2 || duration > maxSingleSec) throw new Error(`参照動画・音声は1件2〜${maxSingleSec}秒にしてください。`);
                if (reference.kind === 'video') videoSeconds += duration;
                else audioSeconds += duration;
                probes.push({ kind: reference.kind, filePath: located.filePath, duration, frameRate: media.frameRate });
            }
        }
        if (counts.image > limits.image || counts.video > limits.video || counts.audio > limits.audio || input.references.length > limits.total || videoSeconds > limits.videoTotalSec || audioSeconds > limits.audioTotalSec) throw new Error(`参照は画像${limits.image}枚・動画${limits.video}本・音声${limits.audio}本・合計${limits.total}件まで、動画と音声はそれぞれ合計${limits.videoTotalSec}秒・${limits.audioTotalSec}秒までです。`);
        // 参照とプロンプトの必須条件は、モデルが宣言した能力で判定する
        if (ability.requiresReference && input.references.length === 0) throw new Error(`${ability.modelLabel} は参照を1件以上選んでください。`);
        if (!ability.allowsAudioOnlyReferences && counts.audio > 0 && counts.image + counts.video === 0) throw new Error('音声の参照には画像か動画も追加してください。');
        // 参照の形式の検証と課金上の参照トークンの計算はモデルが受け持つ (本生成は下書きの見積もりを引き継ぐ)
        const { referenceTokens } = !sourceDraft && model.inspectReferences ? await model.inspectReferences(probes, input.engine) : { referenceTokens: 0 };
        const format = model.formatReference ?? referenceFormatter(input.engine.engineId);
        const blocks: PromptBlock[] = sourceDraft ? session.versions.find((item) => item.version === sourceDraft!.version)?.blocks ?? [] : [];
        const sentPrompt = sourceDraft?.sentPrompt ?? expandPrompt(input, blocks, format);
        const characterCount = countPromptCharacters(sentPrompt);
        // 本生成は下書きで送った全文をそのまま使うため、提供元の API が求めるプロンプトの必須条件は新しい入力にだけ掛ける
        if (!sourceDraft && ability.requiresPrompt && !sentPrompt.trim()) throw new Error('プロンプトを入力してください。');
        if (!sourceDraft) await model.validatePrompt?.(sentPrompt, input.engine, input.references, { config: this.config, dataDirectory: this.dataDirectory });
        if (ability.promptMaxChars !== null && characterCount > ability.promptMaxChars) throw new Error(`プロンプトは展開後${ability.promptMaxChars}文字以内にしてください。現在は${characterCount}文字です。`);
        const fx = await readExchangeRate(this.dataDirectory, this.config.budget.defaultUsdJpy);
        return { composition: input, blocks, sentPrompt, characterCount, capabilities: ability, cost: estimateCost({ engine: input.engine, referenceVideoSeconds: videoSeconds, imageCount: counts.image, referenceTokens, promptCharacters: characterCount }, fx) };
    }

    /** エンジン・モデル・解像度・縦横比・尺・枚数・品質・下書き・音声の組み合わせが能力表で選べるか検証する。
     * @param engine 生成の設定
     * @returns 接続状態を含む能力
     */
    private engineAbility(engine: Composition['engine']) {
        capabilities(engine);
        const ability = this.generationCapabilities().find((item) => item.engineId === engine.engineId && item.model === engine.model)!;
        if (!ability.resolutions.includes(engine.resolution) || !ability.ratios.includes(engine.ratio) || !Number.isInteger(engine.duration) || engine.duration < ability.durations.min || engine.duration > ability.durations.max) throw new Error('解像度・縦横比・尺を選び直してください。');
        if (ability.kind === 'image') {
            if (!ability.imageCounts.includes(engine.imageCount ?? 1)) throw new Error('この提供元で選べる画像の枚数を指定してください。');
            if (ability.qualities.length && !ability.qualities.includes(engine.quality ?? 'medium')) throw new Error('画像の品質を選び直してください。');
        }
        if (engine.draft && !ability.supportsDraft) throw new Error('このモデルは下書きの生成に対応していません。');
        // 生成時に適用できない音声設定は、承認前の見積もりで案内する
        if (ability.kind === 'video' && engine.generateAudio && !ability.supportsAudio) throw new Error(`${ability.modelLabel} では音声生成を選べません。音声の設定をオフにしてください。`);
        // 音声が必須のモデルでは承認前に設定を確認する
        if (ability.isAudioAlwaysOn && !engine.generateAudio) throw new Error(`${ability.modelLabel} は音声付きで生成します。音声の設定をオンにしてください。`);
        return ability;
    }

    /** 人が画面で金額を確認した生成を待ち行列へ登録する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param options 入力、承認額、本生成の元
     * @returns 登録したテイク
     */
    async generate(projectID: string, sessionID: string, options: Omit<GenerationOptions, 'via'> = {}): Promise<Take> {
        return this.enqueueGeneration(projectID, sessionID, options, 'approved');
    }

    /** MCP が使う予約を作る。ここからは有料・無料とも投入しない。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param options 入力と本生成の元
     * @returns 承認待ちのテイク
     */
    async reserveGeneration(projectID: string, sessionID: string, options: Omit<GenerationOptions, 'via' | 'approvedEstimateJpy'> = {}): Promise<Take> {
        return this.enqueueGeneration(projectID, sessionID, options, 'reserved');
    }

    /** セッションの自律生成ポリシーの枠内なら、承認待ちに止めずに待ち行列へ入れる。
     * 枠を超えるとき・ポリシーが無効なときは、理由と残りの枠を添えて断る。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param options 入力・本生成の元・呼び出し元
     * @returns 待ち行列に入れたテイク
     */
    async submitAutonomousGeneration(projectID: string, sessionID: string, options: Omit<GenerationOptions, 'approvedEstimateJpy'> = {}): Promise<Take> {
        return this.enqueueGeneration(projectID, sessionID, options, 'policy');
    }

    /** セッションの自律生成ポリシーを保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param policy 新しいポリシー。null で設定を外す
     * @returns 更新したセッション
     */
    async updateSessionAutoPolicy(projectID: string, sessionID: string, policy: AutoPolicy | null): Promise<SessionView> {
        const valid = autoPolicySchema.nullable().parse(policy);
        // 提供元のキーは登録済みのエンジン ID に限り、打ち間違いで枠が効かない状態を防ぐ
        const engineIds = new Set(providers.map((provider) => provider.id));
        const unknown = Object.keys(valid?.providers ?? {}).filter((engineId) => !engineIds.has(engineId));
        if (unknown.length) throw new Error(`自律生成の提供元 ${unknown.join('・')} はありません。${[...engineIds].join('・')} から選んでください。`);
        return this.changeSession(projectID, sessionID, (session) => {
            if (valid) session.autoPolicy = valid;
            else delete session.autoPolicy;
        });
    }

    /** セッションの自律生成ポリシーと、提供元ごとの消費量・残りの枠を返す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @returns ポリシーと提供元ごとの集計
     */
    async readSessionAutoPolicy(projectID: string, sessionID: string) {
        const { session } = await this.readSession(projectID, sessionID);
        return { ...this.autoPolicyStatus(session), monthlyUsage: await this.monthlyUsage() };
    }

    /** 読み込み済みのセッションから、自律生成ポリシーの提供元ごとの消費量と残りの枠を求める。
     * @param session セッション
     * @returns ポリシーと、設定済みか使用済みの提供元ごとの集計
     */
    autoPolicyStatus(session: Pick<Session, 'takes' | 'autoPolicy'>) {
        const policy = session.autoPolicy ?? defaultAutoPolicy();
        const engineIds = [...new Set([...Object.keys(policy.providers), ...session.takes.flatMap((take) => take.engine ? [take.engine.engineId] : [])])];
        return {
            policy,
            providers: engineIds.filter((id) => findProvider(id)).map((engineId) => {
                const decision = evaluateAutoPolicy(session, engineId, { takes: 0, credits: 0, jpy: 0 });
                return { engineId, isEnabled: decision.isAllowed, usage: decision.usage, remaining: decision.remaining, limits: policy.providers[engineId] ?? null };
            }),
        };
    }

    /** 版・テイク・承認を1回の正本更新で記録する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param options 入力と承認内容
     * @param isReserved 予約だけで止めるか
     * @returns 作成したテイク
     */
    private async enqueueGeneration(projectID: string, sessionID: string, options: GenerationOptions, mode: 'approved' | 'reserved' | 'policy'): Promise<Take> {
        const isReserved = mode === 'reserved';
        return serialize(path.join(this.config.projectsRoot, '.generation-budget'), async () => {
            // 同じ承認の再送を、現在の見積もりや接続設定を確認する前に処理する
            if (options.clientRequestId) {
                const previous = (await this.listGenerationTakes()).find(({ take }) => take.clientRequestId === options.clientRequestId);
                if (previous) return previous.take;
            }
            const quote = await this.estimateGeneration(projectID, sessionID, options.composition, options.draftTakeID, undefined, {
                finalResolution: options.finalResolution, shouldTrimReferenceMargins: options.shouldTrimReferenceMargins,
            });
            if (!quote.capabilities.isConnected) throw new Error(quote.capabilities.unavailableReason);
            // 自律生成では見積もりそのものを承認額として扱い、月の上限だけを確かめる
            if (mode === 'approved') await this.checkGenerationBudget(quote.cost.estimatedJpy, options.approvedEstimateJpy, quote.capabilities.isBillable);
            if (mode === 'policy') await this.checkGenerationBudget(quote.cost.estimatedJpy, quote.cost.estimatedJpy, quote.capabilities.isBillable);
            const id = randomUUID();
            const updated = await this.changeSession(projectID, sessionID, (session) => {
                // ポリシーの判定はセッションのロック内で行い、同時の投入で枠を超えないようにする
                if (mode === 'policy') {
                    const size = session.kind === 'image' ? quote.composition.engine.imageCount ?? 1 : 1;
                    const decision = evaluateAutoPolicy(session, quote.composition.engine.engineId, { takes: size, credits: quote.cost.credits ?? 0, jpy: quote.cost.estimatedJpy }, quote.capabilities.engineLabel);
                    if (!decision.isAllowed) throw Object.assign(new Error(decision.reason), { remaining: decision.remaining });
                }
                const last = session.versions.at(-1);
                const previousTake = session.takes.filter((take) => take.version === last?.version && take.origin === 'generated').at(-1);
                // 定型文の元が編集された場合も、実際に送る全文が変われば新しい版にする
                if (!last || JSON.stringify(last.composition) !== JSON.stringify(quote.composition) || JSON.stringify(last.blocks) !== JSON.stringify(quote.blocks) || (previousTake && previousTake.sentPrompt !== quote.sentPrompt)) session.versions.push({ version: (last?.version ?? 0) + 1, composition: quote.composition, blocks: quote.blocks, createdAt: new Date().toISOString() });
                const now = new Date().toISOString();
                const size = session.kind === 'image' ? quote.composition.engine.imageCount ?? 1 : 1;
                const number = Math.max(0, ...session.takes.map((take) => take.number)) + 1;
                // 事前検品ルーブリックがあれば現行版を凍結し、生成時点の要件としてテイクに版番号を記録する
                const qcCriteria = session.qcCriteria?.versions.find((version) => version.version === session.qcCriteria?.currentVersion);
                if (qcCriteria !== undefined) qcCriteria.isFrozen = true;
                // 設計意図も同じく現行版を凍結し、どの意図で生成したテイクかを後から人間の評価と突き合わせられるようにする
                const designIntent = session.designIntent?.versions.find((version) => version.version === session.designIntent?.currentVersion);
                if (designIntent !== undefined) designIntent.isFrozen = true;
                for (let index = 1; index <= size; index++) session.takes.push({
                    id: index === 1 ? id : randomUUID(), version: session.versions.at(-1)!.version, number,
                    ...(session.kind === 'image' ? { groupID: id, groupIndex: index, groupSize: size } : {}),
                    status: isReserved ? 'reserved' : 'queued', origin: 'generated', engine: quote.composition.engine,
                    sentPrompt: quote.sentPrompt, sentReferences: quote.composition.references, cost: index === 1 ? quote.cost : undefined,
                    // 自律生成ポリシー経由の投入は、無料エンジンでも MCP から取り消せるよう承認記録を必ず残す
                    approval: !isReserved && (quote.capabilities.isBillable || mode === 'policy') ? { approvedAt: now, estimateJpy: quote.cost.estimatedJpy, via: options.via ?? 'ui', ...(mode === 'policy' ? { isAutoPolicy: true } : {}) } : undefined,
                    queueKey: now + ':' + id, draftOf: options.draftTakeID,
                    clientRequestId: index === 1 ? options.clientRequestId : undefined,
                    ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt: now,
                    ...(qcCriteria !== undefined ? { qcCriteriaVersion: qcCriteria.version } : {}),
                    ...(designIntent !== undefined ? { designIntentVersion: designIntent.version } : {}),
                });
            });
            return updated.takes.find((take) => take.id === id)!;
        });
    }

    /** 承認額と月の上限を確認する。複数の承認は呼び出し元で直列化する。
     * @param estimateJpy 今回の見積もり
     * @param approvedEstimateJpy 人が確認した金額
     * @param needsApproval 課金のあるエンジンか
     * @param excludedTakeID 承認する予約自身
     */
    private async checkGenerationBudget(estimateJpy: number, approvedEstimateJpy: number | undefined, needsApproval: boolean, excludedTakeID?: string): Promise<void> {
        if (needsApproval && approvedEstimateJpy !== estimateJpy) throw new Error(`見積もりは約${estimateJpy}円です。現在の金額を確認して、もう一度生成を押してください。`);
        const usage = await this.monthlyUsage(excludedTakeID);
        if (estimateJpy > 0 && usage.monthlyLimitJpy !== null && usage.actualJpy + usage.committedJpy + estimateJpy > usage.monthlyLimitJpy) throw new Error(`今月の上限${usage.monthlyLimitJpy}円を超えるため投入できません。実績は${Math.ceil(usage.actualJpy)}円、投入済みの見積もりは${usage.committedJpy}円です。`);
    }

    /** 人が予約時の内容と金額を確認して投入を承認する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID 予約の ID
     * @param approvedEstimateJpy 承認画面で確認した金額
     * @param clientRequestId 同じ承認の再送で使う ID
     * @returns 更新したセッション
     */
    async approveReservation(projectID: string, sessionID: string, takeID: string, approvedEstimateJpy: number, clientRequestId?: string): Promise<SessionView> {
        return serialize(path.join(this.config.projectsRoot, '.generation-budget'), async () => {
            const entries = await this.listGenerationTakes();
            let entry = entries.find((item) => item.projectID === projectID && item.sessionID === sessionID && item.take.id === takeID);
            // 組のどの画像を選んでも、見積もりを持つ先頭のテイクで組全体を承認する
            if (entry?.take.groupID) {
                const groupID = entry.take.groupID;
                entry = entries.find((item) => item.projectID === projectID && item.sessionID === sessionID && item.take.groupID === groupID && item.take.groupIndex === 1);
            }
            if (clientRequestId && entry?.take.approvalRequestId === clientRequestId) return (await this.readSession(projectID, sessionID)).session;
            if (!entry || entry.take.status !== 'reserved' || !entry.take.cost) throw new Error('承認待ちの予約を選んでください。');
            const approvalTakeID = entry.take.id;
            const selectedEngine = entry.take.engine;
            const ability = this.generationCapabilities().find((item) => item.engineId === selectedEngine?.engineId && item.model === selectedEngine?.model);
            if (!ability?.isConnected) throw new Error(ability?.unavailableReason ?? 'エンジンが接続されていません。');
            // 予約に固定した全文と参照を使い、料金と相場だけを承認時点で見積もり直す
            const quote = await this.estimateGeneration(projectID, sessionID, {
                engine: entry.take.engine!, references: entry.take.sentReferences ?? [],
                prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: entry.take.sentPrompt ?? '' }]] }] },
            }, entry.take.draftOf, undefined, { finalResolution: entry.take.draftOf ? selectedEngine?.resolution : undefined });
            const hasPriceChanged = entry.take.cost.estimatedJpy !== quote.cost.estimatedJpy;
            await this.changeSession(projectID, sessionID, (session) => {
                const take = this.selectTakes(session, [approvalTakeID])[0];
                if (take.status !== 'reserved') throw new Error('この予約は既に処理されています。');
                take.cost = quote.cost;
            });
            // 更新した額を次の承認画面へ渡し、再承認後に待ち行列へ入れる
            if (hasPriceChanged) throw Object.assign(new Error(`見積もりが約${quote.cost.estimatedJpy}円に変わりました。更新した金額を確認して、もう一度承認してください。`), { estimatedJpy: quote.cost.estimatedJpy });
            await this.checkGenerationBudget(quote.cost.estimatedJpy, approvedEstimateJpy, ability.isBillable, approvalTakeID);
            return this.changeSession(projectID, sessionID, (session) => {
                const take = this.selectTakes(session, [approvalTakeID])[0];
                if (take.status !== 'reserved') throw new Error('この予約は既に処理されています。');
                take.status = 'queued';
                take.approvalRequestId = clientRequestId;
                take.approval = { approvedAt: new Date().toISOString(), estimateJpy: approvedEstimateJpy, via: 'ui' };
                for (const member of generationGroup(session, take)) { member.status = take.status; member.approval = take.approval; }
            });
        });
    }

    /** まだ投入していない予約か待ち行列を取り消す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID 対象の ID
     * @param assertCancelable 呼び出し元が取り消してよいテイクを絞る検査 (MCP が人の承認した投入を取り消さないため、セッションのロック内で呼ぶ)
     * @returns 更新したセッション
     */
    async cancelGeneration(projectID: string, sessionID: string, takeID: string, assertCancelable?: (take: Take) => void): Promise<SessionView> {
        return this.changeSession(projectID, sessionID, (session) => {
            const take = this.selectTakes(session, [takeID])[0];
            if (!['reserved', 'queued'].includes(take.status)) throw new Error('取り消せるのは承認待ちか投入前のテイクです。');
            assertCancelable?.(take);
            for (const member of generationGroup(session, take)) { member.status = 'deleted'; delete member.queueKey; }
        });
    }

    /** 元のテイクを取得待ちに戻す。受付不明の場合は履歴で確認した ID を紐付ける。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID 対象のテイク
     * @param providerJobId 提供元で確認した ID
     * @returns 更新したセッション
     */
    async resumeGeneration(projectID: string, sessionID: string, takeID: string, providerJobId?: string): Promise<SessionView> {
        return this.changeSession(projectID, sessionID, (session) => {
            const take = this.selectTakes(session, [takeID])[0];
            const members = generationGroup(session, take);
            const leader = members.find((member) => (member.groupIndex ?? 1) === 1)!;
            const engine = leader.engine;
            if (!engine || !findProvider(engine.engineId)) throw new Error('提供を終了したエンジンの結果は取得できません。');
            let engineJobId = leader.job?.engineJobId;
            if (providerJobId !== undefined) {
                if (!supportsManualReceipt(engine.engineId) || !isSubmissionUnknown(leader)) {
                    throw new Error('提供元のジョブ ID を指定できるテイクを選んでください。');
                }
                const id = z.string().trim().regex(/^[\w-]{1,200}$/, '提供元の履歴に表示される ID を入力してください。').parse(providerJobId);
                if (engine.engineId === 'fal') engineJobId = engine.model.split('/').slice(0, 2).join('/') + '/requests/' + id;
                else engineJobId = id;
                if (session.takes.some((member) => !members.includes(member) && member.engine?.engineId === engine.engineId && member.job?.engineJobId === engineJobId)) {
                    throw new Error('このジョブ ID は別のテイクに紐付いています。提供元の履歴を確認してください。');
                }
            } else if (!isRetrievalFailure(take) || !engineJobId) {
                throw new Error('取得に失敗したテイクを選んでください。');
            }
            for (const member of members) {
                if (member.file) continue;
                member.status = 'generating';
                member.job = { ...member.job, engineJobId, error: undefined };
            }
        });
    }

    /** 全作品の待ち行列を指定した順に並べる。
     * @param takeIDs 待ち行列の全 ID を並べたもの
     */
    async reorderQueue(takeIDs: string[]): Promise<void> {
        z.array(z.string().uuid()).parse(takeIDs);
        await serialize(path.join(this.config.projectsRoot, '.generation-queue'), async () => {
            const queued = (await this.listGenerationTakes()).filter(({ take }) => take.status === 'queued' && (!take.groupIndex || take.groupIndex === 1));
            if (new Set(takeIDs).size !== queued.length || takeIDs.length !== queued.length || queued.some(({ take }) => !takeIDs.includes(take.id))) throw new Error('待ち行列が変わりました。一覧を読み直して並べ替えてください。');
            for (const [index, id] of takeIDs.entries()) {
                const entry = queued.find(({ take }) => take.id === id)!;
                await this.changeSession(entry.projectID, entry.sessionID, (session) => {
                    const take = this.selectTakes(session, [id])[0];
                    if (take.status === 'queued') take.queueKey = String(index).padStart(12, '0');
                });
            }
        });
    }

    /** 画面で選べるエンジンとモデルの能力を返す。
     * @param kind セッションの種類。省略時は全種類
     * @returns 能力の表
     */
    generationCapabilities(kind?: Session['kind']) {
        return engineCapabilities.filter((ability) => !kind || ability.kind === kind).map((ability) => {
            const isConnected = this.adapters.some((adapter) => adapter.id === ability.engineId);
            return { ...ability, isConnected, unavailableReason: isConnected ? undefined : `${ability.engineLabel} はまだつながっていないため、投入できません。` };
        });
    }

    /** 作品と作品として開ける既存フォルダを返す。
     * @returns 作品と候補の一覧
     */
    async listProjects() { return listProjects(this.config.projectsRoot); }

    /** 6フォルダを備えた作品を作る。
     * @param name 作品名
     * @returns 作った作品
     */
    async createProject(name: string): Promise<ProjectEntry> {
        const validName = validateName(name);
        const relative = `${dayjs().format('YYYYMM')}_${validName}`;
        const directory = await resolveInside(this.config.projectsRoot, relative);
        await serialize(directory, async () => {
            await mkdir(directory);
            await writeJSON(path.join(directory, 'R2VStation.json'), projectSchema, {
                schemaVersion: 1, id: randomUUID(), name: validName, createdAt: new Date().toISOString(),
            });
            await this.makeFolders(directory);
            await this.ensureProjectAgentsFile(directory, validName);
        });
        this.sync.notify();
        return (await this.listProjects()).projects.find((project) => project.path === relative)!;
    }

    /** 作品フォルダに AGENTS.md がまだない場合だけ、作品固有の制作ルールを書くためのひな形を配置する。
     * @param directory 作品フォルダの絶対パス
     * @param projectName 作品名
     */
    private async ensureProjectAgentsFile(directory: string, projectName: string): Promise<void> {
        const agentsPath = path.join(directory, 'AGENTS.md');
        const template = [
            `# ${projectName} — 制作ルールと構成`,
            '',
            'このファイルには、この作品固有のフォルダ配置・設計ドキュメント・キャラクター設定・映像制作上の厳守ルールを記述します。',
            '全作品に共通するルールは親フォルダ (`../AGENTS.md`) に配置します。',
            '',
            '## フォルダ配置と正本ドキュメント',
            '',
            '- `01_Project/`: 編集ソフト (YMM4 等) のプロジェクトファイル',
            '- `02_Reference/`: 入力専用の参照素材 (`Location`・`Look`・`Motion`・`Other`)',
            '- `03_Previs/`: Vコンテ・3D ワールド・プリビズ出力',
            '- `04_Media/Generated/`: 生成セッションとテイク',
            '- `05_Export/`: 書き出し済み完成品',
            '- `06_Document/`: 企画・リファレンス設計・検証ログ・ノウハウ集',
            '',
            '## キャラクターと参照の基準',
            '',
            '- 登場人物ごとの特徴・体格比・使用する統合シートや NG 参照をここへ追記する',
            '',
            '## この作品の映像表現ルール・厳守事項',
            '',
            '- 実写背景の保持条件・地理や乗り物の制約・避けるべき表情や演出をここへ追記する',
            '',
        ].join('\n');
        try {
            // 既に人が配置した AGENTS.md は上書きしない
            await writeFile(agentsPath, template, { encoding: 'utf8', flag: 'wx' });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
    }

    /** 作品置き場ルートと指定作品の AGENTS.md の実在パスを返す。
     * @param projectID 作品 ID (省略時はルートのみ調べる)
     * @returns 存在する AGENTS.md の絶対パスとルートパス
     */
    async agentsGuidancePaths(projectID?: string): Promise<{ projectsRoot: string; rootAgentsMdPath: string | null; projectDirectory: string | null; projectAgentsMdPath: string | null }> {
        const existingPath = async (target: string): Promise<string | null> => {
            try {
                const info = await stat(target);
                return info.isFile() ? target : null;
            } catch {
                return null;
            }
        };
        const rootAgentsMdPath = await existingPath(path.join(this.config.projectsRoot, 'AGENTS.md'));
        if (!projectID) {
            return { projectsRoot: this.config.projectsRoot, rootAgentsMdPath, projectDirectory: null, projectAgentsMdPath: null };
        }
        const project = (await this.listProjects()).projects.find((entry) => entry.id === projectID);
        if (!project) {
            return { projectsRoot: this.config.projectsRoot, rootAgentsMdPath, projectDirectory: null, projectAgentsMdPath: null };
        }
        const projectDirectory = await resolveInside(this.config.projectsRoot, project.path);
        const projectAgentsMdPath = await existingPath(path.join(projectDirectory, 'AGENTS.md'));
        return { projectsRoot: this.config.projectsRoot, rootAgentsMdPath, projectDirectory, projectAgentsMdPath };
    }

    /** 既存フォルダを移動せず、作品の識別情報だけを追加する。
     * @param relativePath 作品として開く候補のパス
     * @returns 足りないフォルダを含む作品情報
     */
    async openProjectFolder(relativePath: string): Promise<ProjectEntry> {
        const candidates = (await this.listProjects()).candidates;
        if (!candidates.includes(relativePath)) throw new Error('作品として開けるフォルダを選んでください。');
        const directory = await resolveInside(this.config.projectsRoot, relativePath);
        await serialize(directory, async () => {
            const filePath = path.join(directory, 'R2VStation.json');
            await assertAbsent(filePath);
            await writeJSON(filePath, projectSchema, {
                schemaVersion: 1, id: randomUUID(), name: relativePath.replace(/^\d{6}_/, ''), createdAt: new Date().toISOString(),
            });
        });
        this.sync.notify();
        return (await this.listProjects()).projects.find((project) => project.path === relativePath)!;
    }

    /** 作品の名前と説明を R2VStation.json へ保存する (フォルダ名は変更せず参照パスを保つ)。
     * @param projectID 作品 ID
     * @param patch 変更する名前と説明
     * @returns 更新後の作品情報
     */
    async updateProject(projectID: string, patch: { name: string; description?: string }): Promise<ProjectEntry> {
        const project = await this.findProject(projectID);
        const validName = validateName(patch.name);
        const trimmedDescription = patch.description?.trim() ?? '';
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        const filePath = path.join(directory, 'R2VStation.json');
        await serialize(filePath, async () => {
            const current = await readJSON(filePath, projectSchema);
            const next = {
                ...current,
                name: validName,
                ...(trimmedDescription !== '' ? { description: trimmedDescription } : { description: undefined }),
            };
            await writeJSON(filePath, projectSchema, next);
        });
        this.sync.notify();
        return (await this.listProjects()).projects.find((entry) => entry.id === projectID)!;
    }

    /** 作品を開き、手動操作に追随してから情報を返す。
     * @param projectID 作品 ID
     * @param options 読み出しオプション (タイルのフレーム情報が必要ない画面では省略して高速化する)
     * @returns 作品とセッション一覧
     */
    /** 作品のメタデータと配下のセッション正本一覧だけを返す (各セッションの参照照合やタイル情報読込を行わない)。
     * @param projectID 作品 ID
     * @returns 作品とセッション正本の一覧
     */
    async listProjectSessions(projectID: string): Promise<{ project: ProjectEntry; sessions: SessionEntry[] }> {
        const project = await this.findProject(projectID);
        await this.sync.scanProject(project.path);
        const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false });
        return { project, sessions };
    }

    /** 作品内の1セッションだけを表示用に構築し、他のセッションは軽量な正本一覧のまま返す。
     * @param projectID 作品 ID
     * @param sessionID 開くセッション ID
     * @param options 読み出しオプション (タイルのフレーム情報が必要ない画面では省略して高速化する)
     * @returns 作品・全セッション正本一覧・開くセッションの表示データ
     */
    async openProjectSession(projectID: string, sessionID: string, options: { includeTileMetadata?: boolean } = {}): Promise<{ project: ProjectEntry; sessions: SessionEntry[]; session: SessionView }> {
        const { project, sessions } = await this.listProjectSessions(projectID);
        const target = sessions.find((entry) => entry.data.id === sessionID);
        if (!target) throw new Error('セッションが見つかりません。');
        const referenceSearch = this.sync.referenceSearch();
        const session = await this.sessionView(target, referenceSearch, options.includeTileMetadata !== false);
        return { project, sessions, session };
    }

    /** 作品と配下のセッションをすべて表示用に読み込む。
     * @param projectID 作品 ID
     * @param options 読み出しオプション (タイルのフレーム情報が必要ない画面では省略して高速化する)
     * @returns 作品とセッション一覧
     */
    async openProject(projectID: string, options: { includeTileMetadata?: boolean } = {}): Promise<{ project: ProjectEntry; sessions: SessionView[] }> {
        const { project, sessions } = await this.listProjectSessions(projectID);
        // 表示用の参照の現在地は、変更通知が来るまで使い回す索引で調べる (作品ルート全体の stat を毎回繰り返さない)
        const referenceSearch = this.sync.referenceSearch();
        const includeTileMetadata = options.includeTileMetadata !== false;
        // 参照の身元を調べた結果を loader と MCP に共通で返す (セッション単位で並列構築する)
        const views = await Promise.all(sessions.map((entry) => this.sessionView(entry, referenceSearch, includeTileMetadata)));
        return { project, sessions: views };
    }

    /** セッションの現在の入力内容と展開後のプロンプトを返す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @returns セッションと展開後のプロンプト、展開できない場合の理由
     */
    async readSession(projectID: string, sessionID: string) {
        const session = (await this.openProject(projectID)).sessions.find((entry) => entry.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。');
        const blocks: PromptBlock[] = [];
        // 編集途中でも内容を取得できるよう、展開の失敗は理由を添えて返す
        try { return { session, blocks, expandedPrompt: expandPrompt(session.draft, blocks), promptError: undefined }; }
        catch (error) { return { session, blocks, expandedPrompt: undefined, promptError: error instanceof Error ? error.message : String(error) }; }
    }

    /** テイクを確認する画像を、縦横1600ピクセル以内の JPEG に縮小して読み込む。
     * 動画のテイクはタイル画像とそのフレームの時刻を、画像のテイクは画像そのものを返す。
     * @param session 読み込み済みのセッション (タイルのフレーム情報を含む)
     * @param takeID テイク ID
     * @returns 画像の種類、JPEG のバイト列、タイルの各フレームの時刻 (秒)
     */
    async readTakePreview(session: SessionView, takeID: string): Promise<{ source: 'tile' | 'image'; data: Buffer; frameTimes?: number[] }> {
        const take = session.takes.find((entry) => entry.id === z.string().uuid().parse(takeID));
        if (!take || take.status === 'deleted') throw new Error('テイクが見つかりません。一覧を読み直してください。');
        const isImage = take.file !== undefined && imageExtensions.has(path.extname(take.file.name).toLowerCase());
        const target = isImage ? take.file : take.tile;
        if (!target) throw new Error(take.file ? `テイク ${take.number} のタイル画像がありません。画面でタイルの生成完了を確認してください。` : `テイク ${take.number} にはまだファイルがありません。生成の完了を待ってください。`);
        const filePath = await resolveInside(this.config.projectsRoot, path.join(session.path, target.name));
        const data = await this.media.read(filePath, async () => {
            if (!sameFile(await identify(filePath), target.identity)) throw new Error('テイクのファイルが変わりました。セッションを読み直してください。');
            return previewJpeg(filePath);
        });
        return { source: isImage ? 'image' : 'tile', data, frameTimes: isImage ? undefined : take.tileMetadata?.frames.map((frame) => frame.time) };
    }

    /** 作品か Library の画像を、縦横1600ピクセル以内の JPEG に縮小して読み込む。
     * @param rootPath 作品ルートからの相対パス
     * @returns JPEG のバイト列
     */
    async readImagePreview(rootPath: string): Promise<Buffer> {
        const filePath = await resolveInside(this.config.projectsRoot, rootPath);
        if (this.mediaKind(filePath) !== 'image') throw new Error('画像のファイルを指定してください。動画は extract_frame でフレームを画像にしてから確認してください。');
        return this.media.read(filePath, () => previewJpeg(filePath));
    }

    /** MCP から渡されたパスを、作品ルートからの相対パスにそろえる。
     * 作品ルートからのパス (作品フォルダ名か Library/ から始まる) と、作品フォルダからのパス (02_Reference/... など) の両方を受け付ける。
     * @param projectID 作品 ID
     * @param inputPath 指定されたパス
     * @returns 作品ルートからの相対パスと、作品フォルダ内なら作品フォルダからの相対パス
     */
    async resolveProjectPath(projectID: string, inputPath: string): Promise<{ rootPath: string; projectPath?: string }> {
        const project = await this.findProject(projectID);
        const normalized = inputPath.replaceAll('\\', '/').replace(/^\.\//, '');
        let rootPath = normalized;
        // 作品フォルダ名か Library で始まらないパスは、作品フォルダ内に実在すれば作品フォルダからのパスとして読む
        if (!normalized.startsWith(`${project.path}/`) && !normalized.startsWith('Library/')) {
            const candidate = `${project.path}/${normalized}`;
            try { await stat(await resolveInside(this.config.projectsRoot, candidate)); rootPath = candidate; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        await resolveInside(this.config.projectsRoot, rootPath);
        return { rootPath, projectPath: rootPath.startsWith(`${project.path}/`) ? rootPath.slice(project.path.length + 1) : undefined };
    }

    /** 利用者の操作で足りない標準フォルダを追加する。
     * @param projectID 作品 ID
     */
    async createMissingFolders(projectID: string): Promise<void> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        await serialize(directory, () => this.makeFolders(directory));
        this.sync.notify();
    }

    /** 標準フォルダを作成する。
     * @param directory 作品の絶対パス
     */
    private async makeFolders(directory: string): Promise<void> {
        for (const folder of [...projectFolders, ...projectSubfolders]) {
            const target = await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, path.join(directory, folder)));
            await mkdir(target, { recursive: true });
        }
    }

    /** セッションを日時付きフォルダに作成する。
     * @param projectID 作品 ID
     * @param name セッション名 (省略時は日時のみ)
     * @param draft 初期の編集内容
     * @param kind 作成するセッションの種類
     * @param promptText 初期の下書きに入れるプロンプトの全文 (save_prompt_draft と同じ書式で、作成前に検証する)
     * @returns セッションの表示用データ
     */
    async createSession(projectID: string, name = '', draft?: Composition, kind: Session['kind'] = 'video', promptText?: string): Promise<SessionView> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        const validName = name ? validateName(name) : '';
        // プロンプトの全文は作成前に解析し、書式の誤りで空のセッションだけが残らないようにする
        if (promptText !== undefined) {
            const base = draft ?? (kind === 'image' ? defaultImageComposition : defaultComposition);
            draft = { ...base, prompt: { segments: parsePromptText(promptText, base.references, [], base.prompt.segments) } };
        }
        // 種類に合わないエンジンの下書きは、作った後に生成できないので先に断る
        if (draft && (kind === 'image') !== isImageEngine(draft.engine)) throw new Error('セッションの種類に合うモデルを選んでください。');
        return serialize(directory, async () => {
            const baseName = dayjs().format('YYYYMMDD-HHmm') + (validName ? `_${validName}` : '');
            let sessionPath = '';
            // 同じ分の作成と外部からの追加が重なっても、既存フォルダを使い回さない
            for (let number = 1; ; number++) {
                sessionPath = await resolveInside(this.config.projectsRoot, path.join(project.path, `04_Media/Generated/${kind === 'image' ? 'Images' : 'Videos'}`, baseName + (number === 1 ? '' : `-${String(number).padStart(2, '0')}`)));
                await mkdir(path.dirname(sessionPath), { recursive: true });
                try { await mkdir(sessionPath); break; }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
            }
            const data = sessionSchema.parse({
                schemaVersion: 1, id: randomUUID(), name: validName || dayjs().format('YYYYMMDD-HHmm'),
                kind, createdAt: new Date().toISOString(), draft: compositionSchema.parse(draft ?? (kind === 'image' ? defaultImageComposition : defaultComposition)), versions: [], takes: [],
            });
            await serialize(path.join(sessionPath, 'Session.json'), () => writeJSON(path.join(sessionPath, 'Session.json'), sessionSchema, data));
            this.sync.notify();
            return this.sessionView({ path: sessionPath, data });
        });
    }

    /** セッションの表示名とフォルダ名を変更する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param name 新しい名前
     * @returns 更新したセッション
     */
    async renameSession(projectID: string, sessionID: string, name: string): Promise<SessionView> {
        const validName = validateName(name);
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        return serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            const target = path.join(path.dirname(entry.path), validName);
            if (target !== entry.path) {
                await assertAbsent(target);
                await this.media.release(entry.path);
                try { await rename(entry.path, target); }
                catch (error) {
                    if (['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                        throw new Error('セッション内のファイルが別のアプリで使用中か、フォルダの変更が許可されていません。動画を再生・編集中のアプリを閉じ、フォルダの書き込み権限を確認してから、もう一度名前を変更してください。');
                    }
                    throw error;
                }
            }
            entry.path = target;
            entry.data.name = validName;
            await serialize(path.join(target, 'Session.json'), () => writeJSON(path.join(target, 'Session.json'), sessionSchema, entry.data));
            this.sync.notify();
            return this.sessionView(entry);
        });
    }

    /** セッションのフォルダを複製し、追随処理で複製先の身元を確定する。
     * @param projectID 作品 ID
     * @param sessionID 元のセッション ID
     * @param name 複製先の名前
     * @returns 複製したセッション
     */
    async duplicateSession(projectID: string, sessionID: string, name: string): Promise<SessionView> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        const destination = await serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            const target = path.join(path.dirname(entry.path), validateName(name));
            await assertAbsent(target);
            await cp(entry.path, target, { recursive: true, errorOnExist: true, force: false });
            return target;
        });
        await this.sync.scanProject(project.path, true);
        const entry = (await listSessions(directory)).find((session) => session.path === destination)!;
        this.sync.notify();
        return this.sessionView(entry);
    }

    /** セッションのフォルダを、ごみ箱へ送る。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     */
    async deleteSession(projectID: string, sessionID: string): Promise<void> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        await serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            // 投入済みの履歴と予算は、完了か受付の確認が済むまで保持する
            if (entry.data.takes.some((take) => ['submitting', 'generating'].includes(take.status))) throw new Error('生成中か受付を確認中です。処理が終わってからセッションを削除してください。');
            await this.media.release(entry.path);
            await recycle([entry.path]);
            // セッションを削除できたら、未投入のテイクの計上を解除する
            const entries = entry.data.takes.flatMap((take) => {
                const record = take.status === 'queued' && !take.job?.engineJobId && !take.job?.submittedAt ? generationBudgetEntry(take) : undefined;
                return record ? [{ ...record, phase: 'released' as const }] : [];
            });
            await recordBudgetEntries(this.dataDirectory, entries);
        });
        this.sync.notify();
    }

    /** 編集中の内容を自動保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param draft 編集内容
     * @returns 更新したセッション
     */
    async saveDraft(projectID: string, sessionID: string, draft: Composition): Promise<SessionView> {
        const validDraft = compositionSchema.parse(draft);
        validDraft.engine = normalizeDraftSettings(validDraft.engine);
        return this.changeSession(projectID, sessionID, (session) => {
            // 明示された保存では廃止・未知の提供元を別の課金先へ読み替えず拒否する
            if ((session.kind === 'image') !== isImageEngine(validDraft.engine)) throw new Error('セッションの種類に合うモデルを選んでください。');
            this.engineAbility(validDraft.engine);
            session.draft = validDraft;
        });
    }

    /** プロンプト・参照の並び・生成の設定のうち、指定したものだけを下書きへ保存する。番号表記は参照の並びへ結び付ける。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param prompt PromptDoc、または @Image 1 / @Video 1 / @Audio 1 と {{block:名前}} を含む全文。省略時は現在のプロンプト
     * @param references 省略時は現在の参照の並び
     * @param engine 省略時は現在の生成の設定
     * @returns 更新したセッション
     */
    async savePromptDraft(projectID: string, sessionID: string, prompt?: Composition['prompt'] | string, references?: Composition['references'], engine?: Composition['engine']): Promise<SessionView> {
        return this.changeSession(projectID, sessionID, (session) => {
            const draft = structuredClone(session.draft);
            if (references) draft.references = compositionSchema.shape.references.parse(references);
            if (engine) {
                draft.engine = normalizeDraftSettings(compositionSchema.shape.engine.parse(engine));
                // 新しく指定した設定は別の提供元へ読み替えず、そのまま能力表で検証する
                if ((session.kind === 'image') !== isImageEngine(draft.engine)) throw new Error('セッションの種類に合うモデルを選んでください。');
                this.engineAbility(draft.engine);
            } else {
                draft.engine = normalizeDraftEngine(session.kind, draft.engine);
                if ((session.kind === 'image') !== isImageEngine(draft.engine)) throw new Error('セッションの種類に合うモデルを選んでください。');
            }
            // 番号は種類ごとに数え、保存後の並べ替えにも追随する refId に変換する
            if (typeof prompt === 'string') draft.prompt = { segments: parsePromptText(prompt, draft.references, [], session.draft.prompt.segments) };
            else if (prompt) draft.prompt = compositionSchema.shape.prompt.parse(prompt);
            session.draft = compositionSchema.parse(draft);
        });
    }

    /** 保存済みの素材を身元で重複排除し、下書きの参照一覧の末尾へ追加する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param paths 作品ルートからの相対パス。配列の順に追加する
     * @returns 更新したセッション
     */
    async appendReferences(projectID: string, sessionID: string, paths: string[]): Promise<SessionView> {
        z.array(z.string()).min(1).parse(paths);
        return this.editReferences(projectID, sessionID, { appendPaths: paths });
    }

    /** 下書きの参照の並びを、1回の書き込みで外す・並べ替える・追加する・音声の扱いを変える。
     * 外す → 並べ替える → 末尾へ追加する → 音声の扱いを変える、の順に適用し、件数と合計尺の上限を検証する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param change appendPaths は作品ルートか作品フォルダからのパス、order は外した後に残る全参照の refId、includeAudio のキーは refId かパス
     * @returns 更新したセッション
     */
    async editReferences(projectID: string, sessionID: string, change: { appendPaths?: string[]; removeRefIds?: string[]; order?: string[]; includeAudio?: Record<string, boolean> }): Promise<SessionView> {
        const valid = z.object({
            appendPaths: z.array(z.string().min(1)).optional(), removeRefIds: z.array(z.string().uuid()).optional(),
            order: z.array(z.string().uuid()).optional(), includeAudio: z.record(z.string(), z.boolean()).optional(),
        }).parse(change);
        const project = await this.findProject(projectID);
        const appendPaths = await Promise.all((valid.appendPaths ?? []).map(async (inputPath) => (await this.resolveProjectPath(projectID, inputPath)).rootPath));
        return this.changeSession(projectID, sessionID, async (session) => {
            let references = structuredClone(session.draft.references);
            const removed = references.filter((reference) => valid.removeRefIds?.includes(reference.refId));
            const unknown = (valid.removeRefIds ?? []).filter((refId) => !references.some((reference) => reference.refId === refId));
            if (unknown.length) throw new Error('外す参照が参照欄にありません。get_session で参照の並びを読み直してください。');
            // プロンプトの本文から使われている参照を外すと、送信全文を作れなくなる
            const inlines = session.draft.prompt.segments.flatMap((segment) => segment.type === 'text' ? segment.paragraphs.flat()
                : (segment.overrides ?? []).flatMap((override) => override.paragraph));
            const used = removed.filter((reference) => inlines.some((inline) => inline.type === 'ref' && ('refId' in inline ? inline.refId === reference.refId : sameFile(inline.identity, reference.identity))));
            if (used.length) throw new Error(`プロンプトで使っている参照 (${used.map((reference) => path.posix.basename(reference.path)).join('・')}) は外せません。先にプロンプトからその参照を消してください。`);
            references = references.filter((reference) => !removed.includes(reference));
            // 並べ替えは外した後に残るすべての参照を、重複なく並べたものだけを受け付ける
            if (valid.order) {
                if (valid.order.length !== references.length || new Set(valid.order).size !== references.length || references.some((reference) => !valid.order!.includes(reference.refId))) throw new Error('order には、外した後に残るすべての参照の refId を1回ずつ並べてください。');
                references = valid.order.map((refId) => references.find((reference) => reference.refId === refId)!);
            }
            // ファイル名や内容が同じでも、実体が違う複製は別の参照として扱う
            for (const relativePath of appendPaths) {
                const filePath = await resolveInside(this.config.projectsRoot, relativePath);
                const kind = this.mediaKind(filePath);
                if (!kind || (session.kind === 'image' && kind !== 'image')) throw new Error('このセッションで使える参照素材を選んでください。');
                const identity = await identify(filePath);
                if (references.some((reference) => sameFile(reference.identity, identity))) continue;
                references.push({ refId: randomUUID(), path: this.relative(filePath), identity, kind });
            }
            // 音声の扱いは、refId か参照のパス (作品ルートか作品フォルダから) で指定した参照動画に設定する
            for (const [key, includeAudio] of Object.entries(valid.includeAudio ?? {})) {
                const normalized = key.replaceAll('\\', '/');
                const target = references.find((reference) => reference.refId === key || reference.path === normalized || reference.path === `${project.path}/${normalized}`);
                if (!target) throw new Error(`音声の扱いを変える参照 ${key} が参照欄にありません。`);
                if (target.kind !== 'video') throw new Error('参照の音声を渡すかどうかは、参照動画にだけ設定できます。');
                target.includeAudio = includeAudio;
            }
            // 件数と合計尺が増えるのは追加のときだけなので、見つからない参照を外す・並べ替える操作は上限の検証で止めない
            if (appendPaths.length === 0) {
                session.draft.references = compositionSchema.shape.references.parse(references);
                return;
            }
            const limits = capabilities(normalizeDraftEngine(session.kind, session.draft.engine)).referenceLimits;
            const counts = { image: 0, video: 0, audio: 0 };
            let videoSeconds = 0;
            let audioSeconds = 0;
            // 件数と合計尺の上限を、選択中のモデルの能力表に合わせる
            for (const reference of references) {
                counts[reference.kind]++;
                if (reference.kind === 'image') continue;
                const located = await locateReference(this.config.projectsRoot, reference);
                const seconds = await referenceDuration(located.filePath, path.join(this.dataDirectory, 'cache/durations'));
                if (reference.kind === 'video') videoSeconds += seconds;
                else audioSeconds += seconds;
            }
            if (counts.image > limits.image || counts.video > limits.video || counts.audio > limits.audio || references.length > limits.total || videoSeconds > limits.videoTotalSec || audioSeconds > limits.audioTotalSec) {
                throw new Error(`参照は画像${limits.image}枚・動画${limits.video}本・音声${limits.audio}本・合計${limits.total}件まで、動画と音声はそれぞれ合計${limits.videoTotalSec}秒・${limits.audioTotalSec}秒までです。`);
            }
            session.draft.references = references;
        });
    }

    /** テイクの指定時刻を切り出し、選んだ参照フォルダへ保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID テイク ID
     * @param seconds 切り出す時刻
     * @param destination アップロードと共通の置き場所
     * @returns 保存した画像の相対パスと名前
     */
    async captureFrame(projectID: string, sessionID: string, takeID: string, seconds: number, destination: z.infer<typeof uploadDestinationSchema>) {
        z.number().nonnegative().parse(seconds);
        const validDestination = uploadDestinationSchema.parse(destination);
        let image!: Buffer;
        let name = '';
        await this.changeSession(projectID, sessionID, async (session, directory) => {
            const take = this.selectTakes(session, [takeID])[0];
            if (!take.file || take.status === 'deleted' || !videoExtensions.has(path.extname(take.file.name).toLowerCase())) throw new Error('動画ファイルのあるテイクを選んでください。');
            const filePath = await resolveInside(this.config.projectsRoot, path.join(this.relative(directory), take.file.name));
            const identity = await identify(filePath);
            if (!sameFile(identity, take.file.identity) || identity.fingerprint !== take.file.identity.fingerprint) throw new Error('テイクが変わりました。セッションを読み直してください。');
            image = await captureFrame(filePath, seconds);
            name = validateName(`${session.name}_Take${String(take.number).padStart(2, '0')}_${seconds.toFixed(2)}s.png`);
            return false as const;
        });
        const directory = await this.referenceDirectory(validDestination);
        const metadataPath = path.join(directory, 'R2VStation.Folder.json');
        const filePath = await serialize(path.join(this.config.projectsRoot, this.relative(directory).split('/')[0]), () => serialize(metadataPath, async () => {
            let folder;
            // 保存と身元の登録を同じフォルダの書き込みとして直列に行う
            try { folder = await readJSON(metadataPath, folderSchema); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; folder = folderSchema.parse({ schemaVersion: 1, files: [] }); }
            const saved = await writeUniqueFile(path.join(directory, name), image);
            try {
                folder.files.push({ name: path.basename(saved), identity: await identify(saved) });
                await writeJSON(metadataPath, folderSchema, folder);
            } catch (error) {
                // 登録できなかった出力はごみ箱へ送り、保存をやり直せる状態へ戻す
                await recycle([saved]);
                throw error;
            }
            return saved;
        }));
        await this.saveUIState({ lastUploadDestination: validDestination });
        this.sync.notify();
        return { path: this.relative(filePath), name: path.basename(filePath) };
    }

    /** 投入する内容の版を記録する。同じ内容なら最後の版を返す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param composition 投入内容
     * @returns 版番号
     */
    async recordVersion(projectID: string, sessionID: string, composition: Composition): Promise<number> {
        const valid = compositionSchema.parse(composition);
        const blocks: PromptBlock[] = [];
        // 版を記録する前に、使用する参照を展開して確かめる
        expandPrompt(valid, blocks);
        const result = await this.changeSession(projectID, sessionID, (session) => {
            const last = session.versions.at(-1);
            if (last && JSON.stringify(last.composition) === JSON.stringify(valid) && JSON.stringify(last.blocks) === JSON.stringify(blocks)) return;
            session.versions.push({ version: (last?.version ?? 0) + 1, createdAt: new Date().toISOString(), composition: valid, blocks });
        });
        return result.versions.at(-1)!.version;
    }

    /** 人間が複数テイクの全体評価を1回の書き込みで更新する。
     * 動画テイクの映像評価を指定すると手動の固定になり、null を指定すると固定を外してカット評価からの算出へ戻す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeIDs 対象の ID 一覧
     * @param ratings 映像・音声の評価
     * @param options 画面からの人間操作時に未確認状態を解除するか
     * @returns 更新したセッション
     */
    async rateTakes(projectID: string, sessionID: string, takeIDs: string[], ratings: Partial<Take['ratings']>, options?: { markViewed?: boolean }): Promise<SessionView> {
        const valid = ratingChangeSchema.parse(ratings);
        const operationId = randomUUID();
        const result = await this.changeSession(projectID, sessionID, (session) => {
            const takes = this.selectTakes(session, takeIDs);
            captureRatingUndo(session, { id: operationId, actor: 'human', takes: takes.map((take) => ({ takeId: take.id, ratingKeys: Object.keys(valid) as (keyof Ratings)[] })) });
            for (const take of takes) {
                take.ratings = { ...take.ratings, ...valid };
                // 画像テイクはテイク単位の評価だけを持つので、手動の固定と旧形式の印は動画テイクにだけ付ける
                if (session.kind === 'video' && valid.video !== undefined) {
                    // 人間が新たに評価したので、改修前の評価ではなく確定した人間の評価として扱う
                    take.isLegacyRating = false;
                    take.isVideoRatingManual = valid.video !== null;
                    recomputeDerivedRatings(take, session.kind);
                }
                if (options?.markViewed) delete take.isUnviewed;
            }
        });
        return { ...result, operationId };
    }

    /** 人間が複数カットの評価を1回の書き込みで更新し、人間の全体評価を算出し直す。
     * 改修前の評価のままのテイクは、手動の固定を外してカット評価からの算出へ切り替える (1回の取り消しで戻せる)。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param targets 評価するカット (テイク ID とカット ID の組)
     * @param rating カットの評価 (null は未評価に戻す)
     * @param options 画面からの人間操作時に未確認状態を解除するか
     * @returns 更新したセッションと取り消し用の操作 ID
     */
    async rateCuts(projectID: string, sessionID: string, targets: { takeId: string; cutId: string }[], rating: CutRating, options?: { markViewed?: boolean }): Promise<SessionView> {
        const validTargets = z.array(z.object({ takeId: z.string().uuid(), cutId: z.string().min(1) })).min(1).parse(targets);
        const validRating = cutRatingSchema.parse(rating);
        // 同じカットを重複して指定しても1回の変更として扱う
        const uniqueTargets = [...new Map(validTargets.map((target) => [`${target.takeId}/${target.cutId}`, target])).values()];
        const operationId = randomUUID();
        const result = await this.changeSession(projectID, sessionID, (session) => {
            const cuts = uniqueTargets.map(({ takeId, cutId }) => {
                const take = this.selectTakes(session, [takeId])[0];
                const cut = take.cuts?.find((item) => item.id === cutId);
                if (cut === undefined) throw new Error(`テイク ${take.number} に指定したカットがありません。カット解析の結果が変わった可能性があるため、テイクを読み直してください。`);
                return { take, cut };
            });
            captureRatingUndo(session, { id: operationId, actor: 'human', cuts: uniqueTargets });
            for (const { cut } of cuts) cut.rating = validRating;
            for (const take of new Set(cuts.map(({ take }) => take))) {
                // 改修前の評価は人間が新たにカットを評価した時点で外し、以後はカット評価から算出する
                if (take.isLegacyRating === true) {
                    take.isLegacyRating = false;
                    take.isVideoRatingManual = false;
                }
                recomputeDerivedRatings(take, session.kind);
                if (options?.markViewed) delete take.isUnviewed;
            }
        });
        return { ...result, operationId };
    }

    /** カットを作品の 05_Export/Cuts/ へ単体の MP4 として書き出す。
     * ffmpeg の負荷を抑え、同じ書き出し先の連番の採番が競合しないよう、カットは1件ずつ書き出す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param targets 書き出すカット (テイク ID とカット ID の組)
     * @param options force は既存の書き出しを作り直すか
     * @returns カットごとの書き出したファイルと方式 (既存の書き出しを返したかを含む)
     */
    async exportCuts(projectID: string, sessionID: string, targets: { takeId: string; cutId: string }[], options?: { force?: boolean }): Promise<{ exports: (CutExportResult & { takeId: string; cutId: string })[] }> {
        const validTargets = z.array(z.object({ takeId: z.string().uuid(), cutId: z.string().min(1) })).min(1).parse(targets);
        const exports: (CutExportResult & { takeId: string; cutId: string })[] = [];
        for (const target of validTargets) {
            exports.push({ ...target, ...await exportTakeCut(this, { projectID, sessionID, takeID: target.takeId, cutId: target.cutId, force: options?.force }) });
        }
        return { exports };
    }

    /** 人間のカットのメモを保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID テイク ID
     * @param cutID カット ID
     * @param memo メモ
     * @param options 画面からの人間操作時に未確認状態を解除するか
     * @returns 更新したセッション
     */
    async saveCutMemo(projectID: string, sessionID: string, takeID: string, cutID: string, memo: string, options?: { markViewed?: boolean }): Promise<SessionView> {
        z.string().parse(memo);
        return this.changeSession(projectID, sessionID, (session) => {
            const take = this.selectTakes(session, [takeID])[0];
            const cut = take.cuts?.find((item) => item.id === cutID);
            if (cut === undefined) throw new Error(`テイク ${take.number} に指定したカットがありません。カット解析の結果が変わった可能性があるため、テイクを読み直してください。`);
            cut.memo = memo;
            if (options?.markViewed) delete take.isUnviewed;
        });
    }

    /** セッションの事前検品ルーブリックを保存する。
     * 現行版がまだ生成や検品に使われていなければその版を書き換え、使われて凍結済みなら次の版を作る。内容が現行版と同じなら書き込まない。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param input ルーブリックの内容 (カット別の参照は作品ルートか作品フォルダからのパス)
     * @returns 更新したセッション
     */
    async saveSessionQcCriteria(projectID: string, sessionID: string, input: z.input<typeof qcCriteriaInputSchema>): Promise<SessionView> {
        const valid = qcCriteriaInputSchema.parse(input);
        // 既存のルーブリックに記録された参照の身元を引き継ぎ、改名・移動された参照でも再保存時に現在地へ追随できるようにする
        const existingSession = (await this.readSession(projectID, sessionID)).session;
        const knownReferencesByPath = new Map<string, { identity: FileIdentity; path: string }>();
        for (const version of existingSession.qcCriteria?.versions ?? []) {
            for (const expectation of version.cutExpectations) {
                for (const reference of expectation.references) knownReferencesByPath.set(reference.path, reference);
            }
        }
        const referenceSearch = this.sync.referenceSearch();
        // 参照はファイルの改名や移動に追随できるよう、ロックの外で身元を調べてパスと組で記録する
        const cutExpectations = await Promise.all(valid.cutExpectations.map(async (expectation) => ({
            cutNumber: expectation.cutNumber,
            summary: expectation.summary,
            references: await Promise.all(expectation.references.map(async (inputPath) => {
                const { rootPath } = await this.resolveProjectPath(projectID, inputPath);
                const filePath = await resolveInside(this.config.projectsRoot, rootPath);
                try {
                    const kind = this.mediaKind(filePath);
                    if (kind === undefined) throw new Error(`カット別の参照 ${inputPath} は画像・動画・音声のファイルを指定してください。`);
                    return { identity: await identify(filePath), path: rootPath };
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    const known = knownReferencesByPath.get(rootPath);
                    const knownKind = known ? this.mediaKind(known.path) : undefined;
                    if (known === undefined || knownKind === undefined) throw error;
                    const located = await locateReference(this.config.projectsRoot, { refId: randomUUID(), identity: known.identity, path: known.path, kind: knownKind }, referenceSearch);
                    return { identity: located.reference.identity, path: located.reference.path };
                }
            })),
        })));
        if (new Set(cutExpectations.map((expectation) => expectation.cutNumber)).size !== cutExpectations.length) throw new Error('カット別の期待内容で、同じカット番号が重複しています。');

        /** 版番号・更新日時・凍結の印を除いた、比較と保存に使う内容を同じキーの順にそろえる。
         * @param version 事前検品ルーブリックの版、または入力から作った内容
         * @returns ルーブリックの内容
         */
        const contentOf = (version: Omit<SessionQcCriteriaVersion, 'version' | 'updatedAt' | 'isFrozen'>) => ({
            mustHavePositive: version.mustHavePositive, mustAvoidNegative: version.mustAvoidNegative,
            niceToHavePositive: version.niceToHavePositive, niceToHaveNegative: version.niceToHaveNegative,
            cutExpectations: version.cutExpectations.map((expectation) => ({
                cutNumber: expectation.cutNumber, summary: expectation.summary,
                references: expectation.references.map((reference) => ({ identity: reference.identity, path: reference.path })),
            })),
        });
        const content = contentOf({ ...valid, cutExpectations });
        return this.changeSession(projectID, sessionID, (session) => {
            const current = session.qcCriteria?.versions.find((version) => version.version === session.qcCriteria?.currentVersion);
            // 同じ内容の再保存は版を上げずにそのまま返す
            if (current !== undefined && JSON.stringify(contentOf(current)) === JSON.stringify(content)) return false;
            const updatedAt = new Date().toISOString();
            // 凍結していない現行版は、まだどのテイクにも使われていないので上書きする
            if (current !== undefined && current.isFrozen !== true) {
                Object.assign(current, content, { updatedAt });
                return;
            }
            const version = Math.max(0, ...session.qcCriteria?.versions.map((item) => item.version) ?? []) + 1;
            session.qcCriteria = {
                currentVersion: version,
                versions: [...session.qcCriteria?.versions ?? [], { version, updatedAt, isFrozen: false, ...content }],
            };
        });
    }

    /** セッションの設計意図を保存する。
     * 事前検品ルーブリックと同じく、現行版がまだ生成に使われていなければその版を書き換え、使われて凍結済みなら次の版を作る。内容が現行版と同じなら書き込まない。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param input 設計意図の本文と、書き込んだのが画面か MCP か
     * @returns 更新したセッション
     */
    async saveSessionDesignIntent(projectID: string, sessionID: string, input: z.input<typeof designIntentInputSchema>): Promise<SessionView> {
        const valid = designIntentInputSchema.parse(input);
        return this.changeSession(projectID, sessionID, (session) => {
            const current = session.designIntent?.versions.find((version) => version.version === session.designIntent?.currentVersion);
            // 同じ内容の再保存と、まだ記録のないセッションへの空の保存は書き込まない
            if (current === undefined ? valid.text === '' : current.text === valid.text) return false;
            const updatedAt = new Date().toISOString();
            // 凍結していない現行版は、まだどのテイクにも使われていないので上書きする
            if (current !== undefined && current.isFrozen !== true) {
                Object.assign(current, { text: valid.text, updatedAt, updatedVia: valid.via });
                return;
            }
            const version = Math.max(0, ...session.designIntent?.versions.map((item) => item.version) ?? []) + 1;
            session.designIntent = {
                currentVersion: version,
                versions: [...session.designIntent?.versions ?? [], { version, updatedAt, isFrozen: false, text: valid.text, updatedVia: valid.via }],
            };
        });
    }

    /** AI レビュアー1人分のカットの検品結果を記録し、AI の合議評価を算出し直す。
     * 人間の評価とメモには触れず、人間の取り消しの枠を押し出さないよう取り消し履歴にも積まない。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID テイク ID
     * @param review 検品したファイルの指紋とカット境界・レビュアー・カットごとの採点
     * @returns 更新したセッション
     */
    async reviewTake(projectID: string, sessionID: string, takeID: string, review: z.input<typeof takeReviewInputSchema>): Promise<SessionView> {
        const valid = takeReviewInputSchema.parse(review);
        // 音声を視聴できるのは Neon だけで、機械的な要件検査の結果は Sol だけが記録する
        if (valid.audio !== undefined && valid.reviewer !== 'neon') throw new Error('音声の評価 (audio) は、動画の音声を視聴できる neon だけが記録できます。');
        if (valid.reviewer !== 'sol' && valid.cuts.some((cut) => cut.gate !== undefined || cut.violations !== undefined)) throw new Error('要件検査の結果 (gate・violations) は、機械的な要件検査を担う sol だけが記録できます。');
        if (new Set(valid.cuts.map((cut) => cut.cutId)).size !== valid.cuts.length) throw new Error('同じカットの採点が重複しています。カットごとに1件ずつ指定してください。');
        return this.changeSession(projectID, sessionID, (session) => {
            const take = this.selectTakes(session, [takeID])[0];
            if (take.status === 'deleted' || take.file === undefined) throw new Error(`テイク ${take.number} にはファイルがありません。一覧を読み直してください。`);
            // 検品中に同じパスへ別の動画が上書きされていたら、別の映像の採点を記録しない
            if (take.file.identity.fingerprint !== valid.contentFingerprint) throw new Error(`テイク ${take.number} のファイルが検品の後に差し替えられました。get_session でテイクを読み直してから検品し直してください。`);
            const cuts = take.cuts ?? [];
            if (cuts.length === 0 || take.cutsAnalysis?.contentFingerprint !== valid.contentFingerprint) throw new Error(`テイク ${take.number} のカット解析が終わっていません。解析の完了後にテイクを読み直してから検品してください。`);
            // 検品中に再解析でカット境界が変わっていたら、採点を別のカットへ誤って当てない
            const cutSignature = cuts.map((cut) => `${cut.id}:${cut.startFrame}-${cut.endFrame}`);
            if (JSON.stringify(cutSignature) !== JSON.stringify(valid.cutSignature)) throw new Error(`テイク ${take.number} のカット境界が検品の後に変わりました。get_session でカットを読み直してから検品し直してください。`);
            // ルーブリックがあるセッションでは版を必須にし、検品に使った版を凍結して後から中身が書き換わらないようにする
            if (session.qcCriteria !== undefined && valid.qcCriteriaVersion === undefined) throw new Error(`このセッションには事前検品ルーブリックがあるため、検品に使った版 (qcCriteriaVersion) を指定してください。現行の版は ${session.qcCriteria.currentVersion} です。`);
            if (valid.qcCriteriaVersion !== undefined) {
                const criteria = session.qcCriteria?.versions.find((version) => version.version === valid.qcCriteriaVersion);
                if (criteria === undefined) throw new Error(`事前検品ルーブリックの版 ${valid.qcCriteriaVersion} はありません。get_session で現行の版を確認してください。`);
                // 検品に使った版は以後書き換えず、変更するときは新しい版にする
                criteria.isFrozen = true;
            }
            const reviewedAt = new Date().toISOString();
            for (const input of valid.cuts) {
                const cut = cuts.find((item) => item.id === input.cutId);
                if (cut === undefined) throw new Error(`テイク ${take.number} にカット ${input.cutId} がありません。get_session でカットを読み直してください。`);
                // 新しい版で検品し直した記録を、遅れて届いた古い版の採点で上書きしない
                const newerVersion = cut.agentReviews.find((item) => item.reviewer === valid.reviewer && (item.qcCriteriaVersion ?? 0) > (valid.qcCriteriaVersion ?? 0))?.qcCriteriaVersion;
                if (newerVersion !== undefined) throw new Error(`テイク ${take.number} のカット ${input.cutId} には、${valid.reviewer} が新しい版 ${newerVersion} で記録した採点があるため、版 ${valid.qcCriteriaVersion ?? 'なし'} の採点では上書きしません。`);
                const entry: AgentCutReviewEntry = {
                    reviewer: valid.reviewer, model: valid.model, rating: input.rating ?? null, memo: input.memo ?? '', reviewedAt,
                    ...(valid.effort !== undefined ? { effort: valid.effort } : {}),
                    ...(input.gate !== undefined ? { gate: input.gate } : {}),
                    ...(input.expectedCutNumber !== undefined ? { expectedCutNumber: input.expectedCutNumber } : {}),
                    ...(input.violations !== undefined ? { violations: input.violations } : {}),
                    ...(valid.qcCriteriaVersion !== undefined ? { qcCriteriaVersion: valid.qcCriteriaVersion } : {}),
                };
                // 同じレビュアーの記録は検品し直した最新の1件だけを残す
                cut.agentReviews = [...cut.agentReviews.filter((item) => item.reviewer !== valid.reviewer), entry];
            }
            // 並列で検品する Sol・Opus・Neon の総評が後勝ちで消えないよう、レビュアーごとの見出しの段落だけを差し替える
            if (valid.takeMemo !== undefined) {
                const labels = { sol: 'Sol', opus: 'Opus', neon: 'Neon' } as const;
                const headers = [...take.agentMemo.matchAll(/^\[(Sol|Opus|Neon)\] /gm)];
                // 見出しより前の文 (改修前の総評など) はそのまま残す
                const preamble = take.agentMemo.slice(0, headers[0]?.index ?? take.agentMemo.length).trim();
                const sections = new Map(headers.map((header, index) => [header[1], take.agentMemo.slice(header.index + header[0].length, headers[index + 1]?.index).trim()]));
                if (valid.takeMemo.trim() === '') sections.delete(labels[valid.reviewer]);
                else sections.set(labels[valid.reviewer], valid.takeMemo.trim());
                take.agentMemo = [preamble, ...Object.values(labels).filter((label) => sections.has(label)).map((label) => `[${label}] ${sections.get(label)}`)].filter((part) => part !== '').join('\n\n');
            }
            recomputeDerivedRatings(take, session.kind);
            // 音声の AI 評価はカットから算出しないので、Neon の採点をそのまま記録する
            if (valid.audio !== undefined) take.agentRatings = { video: take.agentRatings?.video ?? null, audio: valid.audio };
        });
    }

    /** AI の検品ジャッジが評価の目線を合わせるための、人間が付けた評価とメモの事例を抽出する。
     * 改修前の評価 (人間と AI が同じ欄へ書き込んでいた) は人間の教師データとして使わない。
     * ダメ出し → 人間と AI の評価の乖離 → 人間が本命としたメモ付きの評価の順に、1テイク2件まで、同じセッションと新しいテイクを優先して返す。
     * @param projectID 作品 ID
     * @param options sessionID は優先するセッション、excludeTakeIds は除外するテイク (検品対象のテイク)、limit は最大件数 (既定 8)
     * @returns 人間較正事例
     */
    async getHumanCalibrationExamples(projectID: string, options: { sessionID?: string; excludeTakeIds?: string[]; limit?: number } = {}): Promise<HumanCalibrationExample[]> {
        const valid = z.object({
            sessionID: z.string().uuid().optional(),
            excludeTakeIds: z.array(z.string().uuid()).default([]),
            limit: z.number().int().positive().max(50).default(8),
        }).parse(options);
        const project = await this.findProject(projectID);
        await this.sync.scanProject(project.path);
        const sessions = await listSessions(await resolveInside(this.config.projectsRoot, project.path), { clone: false });
        const excluded = new Set(valid.excludeTakeIds);
        const priorities: Record<HumanCalibrationCategory, number> = { human_rejection: 0, divergence: 1, human_favorite: 2 };

        /** 人間の評価とメモ、AI の評価から事例の分類を決める。
         * @param humanRating 人間の評価
         * @param humanMemo 人間のメモ
         * @param agentRating AI の評価 (未評価は null)
         * @param favoriteRating 本命とみなす人間の評価 (カットは4、テイク全体は4以上)
         * @param rejectionRating ダメ出しとみなす人間の評価の上限 (カットもテイク全体も2以下)
         * @returns 事例の分類 (事例にしないときは undefined)
         */
        const categorize = (humanRating: number, humanMemo: string, agentRating: number | null, favoriteRating: number, rejectionRating: number): HumanCalibrationCategory | undefined => {
            const hasMemo = humanMemo.trim() !== '';
            if (hasMemo && humanRating <= rejectionRating) return 'human_rejection';
            if (agentRating !== null && Math.abs(humanRating - agentRating) >= 2) return 'divergence';
            if (hasMemo && humanRating >= favoriteRating) return 'human_favorite';
            return undefined;
        };
        const candidates: (HumanCalibrationExample & { createdAt: string })[] = [];
        for (const { data: session } of sessions) {
            // カット単位の検品の目線合わせなので、テイク単位の評価だけを持つ画像のセッションは対象にしない
            if (session.kind !== 'video') continue;
            for (const take of session.takes) {
                if (take.status === 'deleted' || take.isLegacyRating === true || excluded.has(take.id)) continue;
                const base = { sessionID: session.id, sessionName: session.name, takeID: take.id, takeNumber: take.number, createdAt: take.createdAt };
                for (const [index, cut] of (take.cuts ?? []).entries()) {
                    if (cut.rating === null) continue;
                    const category = categorize(cut.rating, cut.memo, cut.agentRating, 4, 2);
                    if (category === undefined) continue;
                    candidates.push({
                        ...base, cutId: cut.id, cutNumber: index + 1, startFrame: cut.startFrame, endFrame: cut.endFrame, startSec: cut.startSec, endSec: cut.endSec,
                        humanRating: cut.rating, humanMemo: cut.memo, agentRating: cut.agentRating,
                        agentReviewsSummary: cut.agentReviews.map((item) => ({ reviewer: item.reviewer, model: item.model, rating: item.rating, ...(item.gate !== undefined ? { gate: item.gate } : {}), memo: item.memo })),
                        category,
                    });
                }
                // 人間が全体評価を手動で固定したテイクは、テイク全体の事例としても扱う
                if (take.isVideoRatingManual === true && take.ratings.video !== null) {
                    const category = categorize(take.ratings.video, take.memo, take.agentRatings?.video ?? null, 4, 2);
                    if (category === undefined) continue;
                    candidates.push({
                        ...base, cutId: null, cutNumber: null, startFrame: null, endFrame: null, startSec: null, endSec: null,
                        humanRating: take.ratings.video, humanMemo: take.memo, agentRating: take.agentRatings?.video ?? null, agentReviewsSummary: [], category,
                    });
                }
            }
        }
        candidates.sort((left, right) => priorities[left.category] - priorities[right.category]
            || Number(right.sessionID === valid.sessionID) - Number(left.sessionID === valid.sessionID)
            || right.createdAt.localeCompare(left.createdAt));
        // 同じテイクの事例に偏らないよう、1テイク2件までにする
        const countByTake = new Map<string, number>();
        const examples: HumanCalibrationExample[] = [];
        for (const candidate of candidates) {
            if (examples.length >= valid.limit) break;
            const count = countByTake.get(candidate.takeID) ?? 0;
            if (count >= 2) continue;
            countByTake.set(candidate.takeID, count + 1);
            // 並べ替えにだけ使ったテイクの作成日時は返さない
            const example: Partial<typeof candidate> = { ...candidate };
            delete example.createdAt;
            examples.push(example as HumanCalibrationExample);
        }
        return examples;
    }

    /** テイクのメモを保存する。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID テイク ID
     * @param memo メモ
     * @param field 保存する感想欄
     * @param options 画面からの人間操作時に未確認状態を解除するか
     * @returns 更新したセッション
     */
    async saveTakeMemo(projectID: string, sessionID: string, takeID: string, memo: string, field: 'memo' | 'agentMemo' = 'memo', options?: { markViewed?: boolean }): Promise<SessionView> {
        z.string().parse(memo);
        return this.changeSession(projectID, sessionID, (session) => {
            const takes = this.selectTakes(session, [takeID]);
            takes[0][field] = memo;
            if (options?.markViewed && field === 'memo') delete takes[0].isUnviewed;
        });
    }

    /** テイクとタイルを採用・不採用の置き場所へ移す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeIDs 対象の ID 一覧
     * @param isRejected 不採用にするか
     * @param options markViewed は画面からの人間操作時に未確認状態を解除するか、actor は取り消し履歴に記録する操作の主体 (既定は人間)
     * @returns 更新したセッション
     */
    async setRejected(projectID: string, sessionID: string, takeIDs: string[], isRejected: boolean, options?: { markViewed?: boolean; actor?: UndoEntry['actor'] }): Promise<SessionView> {
        z.boolean().parse(isRejected);
        const operationId = randomUUID();
        const result = await this.changeSession(projectID, sessionID, async (session, directory) => {
            const takes = this.selectTakes(session, takeIDs);
            const moves: { source: string; target: string; identity: FileIdentity }[] = [];
            for (const take of takes) {
                if (!take.file || take.status === 'deleted') throw new Error('ファイルのあるテイクを選んでください。');
                for (const file of [take.file, take.tile]) {
                    if (!file) continue;
                    const target = (isRejected ? 'Rejected/' : '') + path.basename(file.name);
                    if (file.name !== target) moves.push({ source: path.join(directory, file.name), target: path.join(directory, target), identity: file.identity });
                }
            }
            await this.moveFiles(moves);
            this.captureFileUndo(session, takes, operationId, options?.actor ?? 'human');
            for (const take of takes) {
                for (const file of [take.file, take.tile]) {
                    if (file) file.name = (isRejected ? 'Rejected/' : '') + path.basename(file.name);
                }
                if (options?.markViewed) delete take.isUnviewed;
            }
        });
        return { ...result, operationId };
    }

    /** 人間が画面で確認したテイクの未確認フラグを外す。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeIDs 確認したテイク ID の一覧
     * @returns 更新したセッション
     */
    async markTakesViewed(projectID: string, sessionID: string, takeIDs: string[]): Promise<SessionView> {
        const ids = z.array(z.string().uuid()).min(1).parse(takeIDs);
        const current = await this.readSession(projectID, sessionID);
        // すでに確認済みのテイクだけなら書き込まずに返し、不要なファイル更新と通知を防ぐ
        const hasUnviewed = ids.some((id) => current.session.takes.some((take) => take.id === id && take.isUnviewed === true));
        if (!hasUnviewed) return current.session;
        return this.changeSession(projectID, sessionID, (session) => {
            for (const id of ids) {
                const take = session.takes.find((item) => item.id === id);
                if (take?.isUnviewed) delete take.isUnviewed;
            }
        });
    }

    /** 指定した評価・採否を取り消す。省略時は直前の操作を対象にする。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param operationId 操作 ID
     * @param options allowedActor に agent を指定すると、操作 ID を指定した AI の操作だけを取り消せる (AI が人間の操作を巻き戻さないため)
     * @returns 更新したセッション
     */
    async undoTakeOperation(projectID: string, sessionID: string, operationId?: string, options?: { allowedActor?: UndoEntry['actor'] }): Promise<SessionView> {
        z.string().uuid().optional().parse(operationId);
        // 直前の操作は人間の操作の可能性があるため、AI からの取り消しでは操作 ID を必ず指定させる
        if (options?.allowedActor === 'agent' && operationId === undefined) throw new Error('AI から取り消せるのは、operationId を指定した AI 自身の操作だけです。取り消す操作の operationId を指定してください。');
        return this.changeSession(projectID, sessionID, async (session, directory) => {
            const index = operationId ? session.undo?.findIndex((entry) => entry.id === operationId) ?? -1 : (session.undo?.length ?? 0) - 1;
            const undo = session.undo?.[index];
            if (!undo) throw new Error('指定した操作は取り消し済みか、直近10操作の範囲外です。');
            // 人間の取り消しは AI の操作も対象にできるが、AI の取り消しは AI 自身の操作に限る
            if (options?.allowedActor === 'agent' && undo.actor !== 'agent') throw new Error('この操作は人間が画面で行ったものなので、AI からは取り消せません。取り消しが必要なら、画面の「元に戻す」で人間が取り消してください。');
            // ファイルの移動は、後から同じテイクを移動した操作があれば現在の場所を保持し、その操作を取り消したときに戻す場所を更新する
            // 評価の値の取り消しは applyRatingUndo が同じ規則で連鎖させる
            const snapshots = structuredClone(undo.takes).filter((snapshot) => snapshot.file !== undefined || snapshot.tile !== undefined);
            for (const snapshot of snapshots) {
                const later = session.undo!.slice(index + 1).flatMap((entry) => entry.takes).filter((entry) => entry.id === snapshot.id);
                for (const key of ['file', 'tile'] as const) {
                    const next = later.find((entry) => entry[key]);
                    if (next && snapshot[key]) { next[key] = snapshot[key]; delete snapshot[key]; }
                }
            }
            const moves: { source: string; target: string; identity: FileIdentity }[] = [];
            const entries = snapshots.map((snapshot) => ({ snapshot, take: this.selectTakes(session, [snapshot.id])[0] }));
            for (const { snapshot, take } of entries) {
                for (const key of ['file', 'tile'] as const) {
                    const current = take[key];
                    const previous = snapshot[key];
                    if (current && previous && sameFile(current.identity, previous.identity) && current.name !== previous.name) {
                        moves.push({ source: path.join(directory, current.name), target: path.join(directory, previous.name), identity: current.identity });
                    }
                }
            }
            await this.moveFiles(moves);
            // カット評価・全体評価・手動の固定と旧形式の印を、ファイルの差し替えの検知を含めて操作前へ戻す
            applyRatingUndo(session, index);
            for (const { snapshot, take } of entries) {
                for (const key of ['file', 'tile'] as const) {
                    if (take[key] && snapshot[key] && sameFile(take[key]!.identity, snapshot[key]!.identity)) take[key]!.name = snapshot[key]!.name;
                }
            }
            session.undo!.splice(index, 1);
            if (session.undo!.length === 0) delete session.undo;
        });
    }

    /** 手作業で変わったファイルを同期してから、セッションを読み書きする。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param change 更新処理 (false を返すと保存と通知を省く)
     * @returns 更新後の表示用データ
     */
    async changeSession(projectID: string, sessionID: string, change: (session: Session, directory: string) => void | false | Promise<void | false>): Promise<SessionView> {
        const project = await this.findProject(projectID);
        const directory = await resolveInside(this.config.projectsRoot, project.path);
        // 走査による ID の修復前に、曖昧な ID を使った編集を拒否する
        await serialize(directory, () => this.findSession(directory, sessionID));
        // 監視の稼働中は変更通知のあった作品だけを走査し、監視していなければ毎回走査する (判定は scanProject が行う)
        await this.sync.scanProject(project.path);
        return serialize(directory, async () => {
            const entry = await this.findSession(directory, sessionID);
            const filePath = path.join(entry.path, 'Session.json');
            let hasChanged = false;
            await serialize(filePath, async () => {
                entry.data = await readJSON(filePath, sessionSchema);
                const before = new Map(entry.data.takes.map((take) => [take.id, JSON.stringify(generationBudgetEntry(take))]));
                const cutsBefore = new Map(entry.data.takes.map((take) => [take.id, JSON.stringify([take.cuts, take.cutsAnalysis])]));
                if (await change(entry.data, entry.path) === false) return;
                // 今回の変更でカットが変わったテイクだけ、不変条件を満たさない保存を断る
                // 手編集で壊れた別のテイクがあっても、ほかの操作でセッション全体を保存できなくならないようにする
                for (const take of entry.data.takes) {
                    if (cutsBefore.get(take.id) === JSON.stringify([take.cuts, take.cutsAnalysis])) continue;
                    const problems = validateTakeCutsInvariants(take);
                    if (problems.length > 0) throw new Error(`テイク ${take.number} のカットの記録が不整合なため保存できません。${problems.join('')}`);
                }
                // Session.json の保存が成功した後に、課金の変化を台帳へ反映する
                const entries = entry.data.takes.flatMap((take) => {
                    const record = generationBudgetEntry(take);
                    return record && JSON.stringify(record) !== before.get(take.id) ? [record] : [];
                });
                await writeJSON(filePath, sessionSchema, entry.data);
                hasChanged = true;
                await recordBudgetEntries(this.dataDirectory, entries);
            });
            if (hasChanged) this.sync.notify();
            return this.sessionView(entry);
        });
    }

    /** 指定したテイクを検証して取り出す。
     * @param session セッションの正本
     * @param takeIDs テイク ID 一覧
     * @returns 重複を除いたテイク
     */
    private selectTakes(session: Session, takeIDs: string[]): Take[] {
        z.array(z.string().uuid()).min(1).parse(takeIDs);
        return [...new Set(takeIDs)].map((id) => {
            const take = session.takes.find((entry) => entry.id === id);
            if (!take) throw new Error('テイクが見つかりません。一覧を読み直してください。');
            return take;
        });
    }

    /** 採否の取り消しに必要な、操作前のファイルとタイルの場所をセッションへ記録する。
     * 評価の取り消しは ratings.ts の captureRatingUndo で記録する。
     * @param session セッションの正本
     * @param takes 操作対象
     * @param operationId 操作 ID
     * @param actor 操作した主体
     */
    private captureFileUndo(session: Session, takes: Take[], operationId: string, actor: UndoEntry['actor']): void {
        session.undo = [...(session.undo ?? []), { id: operationId, actor, takes: takes.map((take) => structuredClone({ id: take.id, file: take.file, tile: take.tile })) }].slice(-10);
    }

    /** 衝突を先に確認してファイルを移す。途中の失敗時は移動済みの分を戻す。
     * @param moves 移動元と移動先
     */
    private async moveFiles(moves: { source: string; target: string; identity: FileIdentity }[]): Promise<void> {
        // タイルにフレーム情報があれば、同じ移動と取り消しの対象に含める
        for (const move of [...moves]) {
            if (!move.source.endsWith('_tile.jpg') || !await readTileMetadata(move.source)) continue;
            const source = tileMetadataPath(move.source);
            moves.push({ source, target: tileMetadataPath(move.target), identity: await identify(source) });
        }
        for (const move of moves) {
            await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, move.source));
            await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, move.target));
            await assertAbsent(move.target);
        }
        const completed: typeof moves = [];
        try {
            for (const move of moves) {
                // 走査後に差し替えられたファイルは利用者へ知らせ、記録と一致する実体だけを移す
                if (!sameFile(move.identity, await identify(move.source))) throw new Error('移動するファイルが変わりました。一覧を読み直してください。');
                await mkdir(path.dirname(move.target), { recursive: true });
                await rename(move.source, move.target);
                completed.push(move);
            }
        } catch (error) {
            for (const move of completed.reverse()) await rename(move.target, move.source);
            throw error;
        }
    }

    /** 指定した種類の参照フォルダへアップロードする。
     * @param destination 作品 ID と種類、またはキャラクター名と種類
     * @param name ファイル名
     * @param bytes アップロード内容
     * @returns 保存した参照
     */
    async uploadReference(destination: { projectID: string; kind: string } | { character: string; kind: string }, name: string, bytes: Uint8Array): Promise<ReferenceView> {
        const directory = await this.referenceDirectory(destination);
        const filePath = await resolveInside(this.config.projectsRoot, path.join(this.relative(directory), validateName(name)));
        const kind = this.mediaKind(filePath);
        if (!kind) throw new Error('画像・動画・音声のファイルを選んでください。');
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(filePath, bytes, { flag: 'wx' });
        await this.saveUIState({ lastUploadDestination: uploadDestinationSchema.parse(destination) });
        this.sync.notify();
        const duration = kind === 'image' ? undefined : await this.media.read(filePath, () => referenceDuration(filePath, path.join(this.dataDirectory, 'cache/durations')));
        return { path: this.relative(filePath), name: path.basename(filePath), identity: await identify(filePath), kind, description: '', category: 'projectID' in destination ? 'reference' : 'character', duration };
    }

    /** 参照のアップロードとフレームの切り出しで共通の保存先を解決する。
     * @param destination 作品 ID と種類、またはキャラクター名と種類
     * @returns 保存先の絶対パス
     */
    private async referenceDirectory(destination: { projectID: string; kind: string } | { character: string; kind: string }): Promise<string> {
        let relative: string;
        if ('projectID' in destination) {
            const project = await this.findProject(destination.projectID);
            const kind = z.enum(['Location', 'Look', 'Motion', 'Other']).parse(destination.kind);
            relative = path.join(project.path, '02_Reference', kind);
        } else {
            const kind = z.enum(['Capture', 'Face', 'Outfit', 'Sheet', 'Look']).parse(destination.kind);
            relative = path.join('Library/Characters', validateName(destination.character), kind);
        }
        return resolveInside(this.config.projectsRoot, relative);
    }

    /** 参照ファイルの説明を保存する。
     * @param relativePath 参照の相対パス
     * @param description 説明文
     */
    async saveReferenceDescription(relativePath: string, description: string): Promise<void> {
        z.string().parse(description);
        const filePath = await resolveInside(this.config.projectsRoot, relativePath);
        if (!this.mediaKind(filePath)) throw new Error('説明を付ける画像・動画・音声を選んでください。');
        const identity = await identify(filePath);
        const metadataPath = path.join(path.dirname(filePath), 'R2VStation.Folder.json');
        const ownerPath = path.join(this.config.projectsRoot, relativePath.split(/[/\\]/)[0]);
        await serialize(ownerPath, () => serialize(metadataPath, async () => {
            let folder;
            try { folder = await readJSON(metadataPath, folderSchema); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                folder = folderSchema.parse({ schemaVersion: 1, files: [] });
            }
            let entry = folder.files.find((file) => sameFile(file.identity, identity));
            if (!entry) { entry = { name: path.basename(filePath), identity }; folder.files.push(entry); }
            entry.description = description;
            await writeJSON(metadataPath, folderSchema, folder);
        }));
        this.sync.notify();
    }

    /** 名前と説明文で作品・共有ライブラリの参照と素材を検索する。
     * 共有キャラクター・02_Reference・03_Previs/Exports・04_Media (タイル画像と生成テイクの不採用を除く) を対象にする。
     * 動画と音声の尺の取得は素材が多いと重いため、includeMediaDetails を指定したときだけ行う。
     * @param query 部分一致する文字列
     * @param projectID 作品 ID。省略時は共有ライブラリのみ
     * @param options kind は絞り込むメディアの種類、includeMediaDetails は尺と所属するテイクも返すか
     * @returns 一致した参照
     */
    async searchReferences(
        query = '', projectID?: string,
        options: { kind?: ReferenceView['kind']; includeMediaDetails?: boolean; includeRejected?: boolean } = {},
    ): Promise<ReferenceView[]> {
        const roots: { directory: string; category: ReferenceView['category'] }[] = [{ directory: path.join(this.config.projectsRoot, 'Library/Characters'), category: 'character' }];
        let generatedRoot: string | undefined;
        // 所属するテイクは、生成テイクの配信パス (作品ルートからのパス) から引けるようにする
        const takesByPath = new Map<string, NonNullable<ReferenceView['take']>>();
        if (projectID) {
            const project = await this.findProject(projectID);
            const directory = await resolveInside(this.config.projectsRoot, project.path);
            roots.push(
                { directory: await resolveInside(this.config.projectsRoot, path.join(project.path, '02_Reference')), category: 'reference' },
                { directory: await resolveInside(this.config.projectsRoot, path.join(project.path, '03_Previs/Exports')), category: 'previs' },
                { directory: await resolveInside(this.config.projectsRoot, path.join(project.path, '04_Media')), category: 'media' },
            );
            generatedRoot = await resolveInside(this.config.projectsRoot, path.join(project.path, '04_Media/Generated'));
            if (options.includeMediaDetails === true) {
                for (const session of await listSessions(directory, { clone: false })) {
                    for (const take of session.data.takes) {
                        if (take.file === undefined || take.status === 'deleted') continue;
                        takesByPath.set(this.relative(path.join(session.path, take.file.name)), { sessionId: session.data.id, sessionName: session.data.name, takeId: take.id, number: take.number });
                    }
                }
            }
        }
        const queryLower = query.toLocaleLowerCase();
        const durationCacheDirectory = path.join(this.dataDirectory, 'cache/durations');
        const rootResults = await Promise.all(roots.map(async ({ directory: root, category }) => {
            const paths = await walk(root);
            const folders = new Map<string, z.infer<typeof folderSchema>>();
            await Promise.all(paths.filter((entry) => path.basename(entry) === 'R2VStation.Folder.json').map(async (filePath) => {
                folders.set(path.dirname(filePath), await readJSON(filePath, folderSchema));
            }));
            // 参照の候補が多くてもファイルを同時に開きすぎないよう、身元と尺の取得は同時実行数を絞る
            const matched = await mapConcurrent(paths, fileConcurrency, async (filePath): Promise<ReferenceView | null> => {
                const kind = this.mediaKind(filePath);
                if (!kind || (options.kind !== undefined && kind !== options.kind)) return null;
                const name = path.basename(filePath);
                // 取り込み途中の一時ファイルと、テイクから作るタイル画像は素材ではないので外す
                if (name.startsWith('.') || /_tile\.jpg$/i.test(name)) return null;
                // 生成テイクは、既定でセッション内の Rejected フォルダの外にあるものを候補にする (includeRejected 指定時は含める)
                const isRejectedTake = generatedRoot !== undefined && filePath.startsWith(generatedRoot + path.sep) && path.relative(generatedRoot, filePath).split(path.sep).slice(2, -1).includes('Rejected');
                if (isRejectedTake && options.includeRejected !== true) return null;
                const identity = await identify(filePath);
                const metadata = folders.get(path.dirname(filePath))?.files.find((file) => sameFile(file.identity, identity));
                const description = metadata?.description ?? '';
                const relativePath = this.relative(filePath);
                if (!`${name}\n${relativePath}\n${description}`.toLocaleLowerCase().includes(queryLower)) return null;
                const result: ReferenceView = { path: relativePath, name, identity, kind, description, category };
                if (options.includeMediaDetails !== true) return result;
                const take = takesByPath.get(relativePath);
                if (take !== undefined) result.take = take;
                if (kind === 'image') return result;
                // 壊れた動画が1本あっても検索結果全体は返し、その素材に尺を取得できなかった理由を添える
                try { result.duration = await this.media.read(filePath, () => referenceDuration(filePath, durationCacheDirectory)); }
                catch (error) { result.durationError = error instanceof Error ? error.message : String(error); }
                return result;
            });
            return matched.filter((item): item is ReferenceView => item !== null);
        }));
        return rootResults.flat();
    }

    /** 参照の検索結果のうち、指定したパスの動画と音声にだけ尺を添える。
     * searchReferences は素材が多いと重いため既定で尺を取得しないので、画面が尺を必要とする参照 (セッションで選んでいる参照など) だけをここで補う。
     * @param references searchReferences の結果
     * @param paths 尺を添える参照の作品ルートからのパス
     * @returns 尺を添えた検索結果 (指定外の参照はそのまま)
     */
    async withReferenceDurations(references: ReferenceView[], paths: ReadonlySet<string>): Promise<ReferenceView[]> {
        const durationCacheDirectory = path.join(this.dataDirectory, 'cache/durations');
        return mapConcurrent(references, fileConcurrency, async (reference) => {
            // 画像と、既に尺のある参照・指定外の参照は ffprobe を呼ばない
            if (reference.kind === 'image' || reference.duration !== undefined || !paths.has(reference.path)) return reference;
            const filePath = await resolveInside(this.config.projectsRoot, reference.path);
            // 壊れた動画が1本あっても画面全体は返し、その参照に尺を取得できなかった理由を添える
            try { return { ...reference, duration: await this.media.read(filePath, () => referenceDuration(filePath, durationCacheDirectory)) }; }
            catch (error) { return { ...reference, durationError: error instanceof Error ? error.message : String(error) }; }
        });
    }

    /** 共有ライブラリのキャラクターフォルダ名一覧を返す (ファイル走査をせず直下ディレクトリ名だけを読む)。
     * @returns キャラクター名の一覧
     */
    async listCharacterNames(): Promise<string[]> {
        try {
            const entries = await readdir(path.join(this.config.projectsRoot, 'Library/Characters'), { withFileTypes: true });
            return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.')).map((entry) => entry.name).sort();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
    }

    /** 指定したセッションの下書きと版で使われている参照だけのメタデータを返す (全参照のフル走査を避ける)。
     * @param projectPath 作品のルートからの相対パス
     * @param session 開いているセッション
     * @returns 参照されているファイルだけの ReferenceView 一覧
     */
    async resolveReferencesForSession(projectPath: string, session: SessionView): Promise<ReferenceView[]> {
        const paths = new Set<string>();
        for (const entry of session.referenceAvailability) {
            if (!entry.isMissing && entry.path !== undefined) paths.add(entry.path);
        }
        for (const ref of session.draft.references) paths.add(ref.path);
        for (const version of session.versions) {
            for (const ref of version.composition.references) paths.add(ref.path);
        }
        if (paths.size === 0) return [];
        const folderCache = new Map<string, Promise<z.infer<typeof folderSchema> | null>>();
        /** 親フォルダの R2VStation.Folder.json を1回だけ読み込む。
         * @param directory 親フォルダの絶対パス
         * @returns フォルダのメタデータ (存在しなければ null)
         */
        const readFolderOnce = (directory: string) => {
            let task = folderCache.get(directory);
            if (task === undefined) {
                task = readJSON(path.join(directory, 'R2VStation.Folder.json'), folderSchema).catch((error) => {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                    throw error;
                });
                folderCache.set(directory, task);
            }
            return task;
        };
        const categoryOf = (relativePath: string): ReferenceView['category'] => {
            if (relativePath.startsWith('Library/Characters/')) return 'character';
            if (relativePath.startsWith(`${projectPath}/02_Reference/`)) return 'reference';
            if (relativePath.startsWith(`${projectPath}/03_Previs/Exports/`)) return 'previs';
            return 'media';
        };
        const resolved = await mapConcurrent([...paths], fileConcurrency, async (relativePath): Promise<ReferenceView | null> => {
            try {
                const filePath = await resolveInside(this.config.projectsRoot, relativePath);
                const kind = this.mediaKind(filePath);
                if (!kind) return null;
                const [identity, folder] = await Promise.all([identify(filePath), readFolderOnce(path.dirname(filePath))]);
                const metadata = folder?.files.find((file) => sameFile(file.identity, identity));
                return {
                    path: relativePath,
                    name: path.basename(filePath),
                    identity,
                    kind,
                    description: metadata?.description ?? '',
                    category: categoryOf(relativePath),
                };
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
                throw error;
            }
        });
        return resolved.filter((entry): entry is ReferenceView => entry !== null);
    }

    /** 作品 ID を正本から解決する。
     * @param projectID 作品 ID
     * @returns 作品の情報
     */
    private async findProject(projectID: string): Promise<ProjectEntry> {
        const project = (await this.listProjects()).projects.find((entry) => entry.id === projectID);
        if (!project) throw new Error('作品が見つかりません。');
        return project;
    }

    /** セッション ID を正本から解決する。
     * @param directory 作品の絶対パス
     * @param sessionID セッション ID
     * @returns セッションと現在のパス
     */
    private async findSession(directory: string, sessionID: string): Promise<SessionEntry> {
        const matches = (await listSessions(directory)).filter((entry) => entry.data.id === sessionID);
        if (matches.length > 1) throw new Error('セッションの ID が重複しています。一覧を読み直してから操作してください。');
        const session = matches[0];
        if (!session) throw new Error('セッションが見つかりません。');
        return session;
    }

    /** 正本から表示用の採否と配信パスを求める。
     * @param entry セッションとパス
     * @param referenceSearch 同じ作品の読み出しで共有する参照の索引
     * @param includeTileMetadata タイル画像のフレーム情報を読み込むか
     * @returns loader で返すセッション
     */
    private async sessionView(entry: SessionEntry, referenceSearch: ReferenceSearch = { paths: new Map() }, includeTileMetadata = true): Promise<SessionView> {
        const referenceAvailability: SessionView['referenceAvailability'] = [];
        // ファイルの改名・移動・内容の変更を、生成時と同じ身元の判定で調べる
        for (const reference of entry.data.draft.references) {
            try {
                const located = await locateReference(this.config.projectsRoot, reference, referenceSearch);
                referenceAvailability.push({ refId: reference.refId, isMissing: false, path: located.reference.path });
            } catch (error) {
                referenceAvailability.push({ refId: reference.refId, isMissing: true, error: error instanceof Error ? error.message : String(error) });
            }
        }
        // 廃止した提供元の枠は画面や MCP に渡さず、別の提供元の枠を保存し直せるようにする
        const autoPolicy = entry.data.autoPolicy ? {
            ...entry.data.autoPolicy,
            providers: Object.fromEntries(Object.entries(entry.data.autoPolicy.providers).filter(([id]) => findProvider(id))),
        } : undefined;
        // 読み出し時には保存済みの下書きや生成時の版を変更せず、編集用のコピーにだけ適用する
        const draft = { ...entry.data.draft, engine: normalizeDraftEngine(entry.data.kind, entry.data.draft.engine) };
        return { ...entry.data, draft, autoPolicy, referenceAvailability, path: this.relative(entry.path), takes: await Promise.all(entry.data.takes.map(async (take) => ({
            ...take, isRejected: take.file?.name.startsWith('Rejected/') ?? false,
            path: take.file ? this.relative(path.join(entry.path, take.file.name)) : undefined,
            tilePath: take.tile ? this.relative(path.join(entry.path, take.tile.name)) : undefined,
            tileMetadata: includeTileMetadata && take.tile ? await readTileMetadata(await resolveInside(this.config.projectsRoot, path.relative(this.config.projectsRoot, path.join(entry.path, take.tile.name)))) : undefined,
            sentReferencePaths: await this.sentReferencePaths(take, referenceSearch),
        }))) };
    }

    /** 承認待ちと待ち行列のテイクの参照を、投入のときと同じ身元の判定で今の場所から求める。
     * 承認する人が見る画像を、記録したパスに別のファイルが置かれても取り違えずに実際に送るものとそろえるため。
     * @param take テイク
     * @param referenceSearch 同じ作品の読み出しで共有する参照の索引
     * @returns 参照ごとの今のパス (見つからなければ null。投入前のテイクでなければ undefined)
     */
    private async sentReferencePaths(take: Take, referenceSearch: ReferenceSearch): Promise<(string | null)[] | undefined> {
        if ((take.status !== 'reserved' && take.status !== 'queued') || (take.groupIndex ?? 1) !== 1) return undefined;
        const paths: (string | null)[] = [];
        for (const reference of take.sentReferences ?? []) {
            try {
                const located = await locateReference(this.config.projectsRoot, reference, referenceSearch);
                paths.push(located.reference.path);
            } catch {
                paths.push(null);
            }
        }
        return paths;
    }

    /** projectsRoot 基準の相対パスにそろえる。
     * @param filePath 絶対パス
     * @returns URL と正本で使う相対パス
     */
    private relative(filePath: string): string { return path.relative(this.config.projectsRoot, filePath).split(path.sep).join('/'); }

    /** 拡張子から参照の種類を判定する。
     * @param filePath ファイルのパス
     * @returns 対応するメディアの種類
     */
    private mediaKind(filePath: string): ReferenceView['kind'] | undefined {
        const extension = path.extname(filePath).toLowerCase();
        if (imageExtensions.has(extension)) return 'image';
        if (videoExtensions.has(extension)) return 'video';
        if (audioExtensions.has(extension)) return 'audio';
        return undefined;
    }
}
