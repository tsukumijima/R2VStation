import { activeCutReviews } from '~/utils/activeCutReviews';
import { mergeBlockParagraphs } from '~/utils/blockOverrides';
import { computeGenerationDurationSeconds } from '~/utils/dateTime';
import { basename, isSameIdentity } from '~/utils/PromptDoc';
import { isRetrievalFailure, isSubmissionUnknown, supportsManualReceipt } from '~/utils/takeStatus';

import type {
    ApprovalItem,
    BlockInline,
    CostEstimate,
    DesignIntentItem,
    EngineId,
    EngineOption,
    ModelCapability,
    MonthlyBudget,
    QcCriteriaItem,
    ReferenceItem,
    ReferenceKind,
    TakeCutItem,
    TakeDetails,
    TakeItem,
} from '~/components/GenerateViewModels';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';
import type { SessionLoaderData } from '~/routes/projects.$projectId.sessions.$sessionId';


/**
 * loader のデータ (正本の形) を、部品が受け取る形 (view model) へ詰め替える
 */

/** セッション一覧の1行 (名前・種類・作成日時・テイクの件数・生成中かどうかだけを持つ) */
export type SessionListItemView = ProjectLoaderData['sessions'][number];
/** 開いているセッションの全項目 (下書き・版の履歴・テイクの中身を含む) */
export type SessionDetailView = SessionLoaderData['session'];
export type TakeView = SessionDetailView['takes'][number];
export type DraftReference = SessionDetailView['draft']['references'][number];
export type ReferenceView = ProjectLoaderData['references'][number];
export type GenerationData = SessionLoaderData['generation'];
type CapabilityEntry = GenerationData['capabilities'][number];
type ReferenceAvailability = SessionDetailView['referenceAvailability'][number];
export type GenerationEstimate = NonNullable<GenerationData['estimate']>;
type EstimateCost = GenerationEstimate['cost'];

// ***** エンジンと見積もり *****

/**
 * サーバーの能力の表を、生成バーのエンジンの選択肢にまとめる
 *
 * @param capabilities loader が返すエンジンとモデルの組ごとの能力
 * @returns エンジンごとの選択肢
 */
export function toEngineOptions(capabilities: GenerationData['capabilities']): EngineOption[] {
    const reasons = engineUnavailableReasons(capabilities);
    // エンジンは能力の表に出てくる順に並べる
    return [...new Set(capabilities.map(entry => entry.engineId))]
        .map((engineId) => {
            const entries = capabilities.filter(entry => entry.engineId === engineId);
            return {
                engineId,
                label: entries[0].engineLabel,
                isBillable: entries[0].isBillable,
                unavailableReason: reasons.get(engineId) ?? null,
                models: entries.map((entry): ModelCapability => ({
                    model: entry.model,
                    label: entry.modelLabel,
                    resolutions: entry.resolutions,
                    ratios: entry.ratios,
                    durations: entry.durations,
                    supportsAudio: entry.supportsAudio,
                    isAudioAlwaysOn: entry.isAudioAlwaysOn,
                    supportsDraft: entry.supportsDraft,
                    promptMaxChars: entry.promptMaxChars,
                    referenceLimits: entry.referenceLimits,
                    isPromptOptional: entry.isPromptOptional,
                    requiresReference: entry.requiresReference,
                    imageCounts: entry.imageCounts,
                    qualities: entry.qualities,
                })),
            };
        });
}

/**
 * エンジンごとの、投入できない理由を求める
 *
 * サーバーの能力の表で、そのエンジンのモデルがどれも未接続のときだけ理由を付ける。
 *
 * @param capabilities サーバーの能力の表
 * @returns エンジンから理由への対応 (投入できるエンジンは含まない)
 */
function engineUnavailableReasons(capabilities: readonly CapabilityEntry[]): Map<EngineId, string> {
    const reasons = new Map<EngineId, string>();
    for (const engineId of new Set(capabilities.map(entry => entry.engineId))) {
        const entries = capabilities.filter(entry => entry.engineId === engineId);
        if (entries.every(entry => entry.isConnected === false)) {
            reasons.set(engineId, entries.find(entry => entry.unavailableReason !== undefined)?.unavailableReason ?? `${entries[0].engineLabel} はまだつながっていないため、投入できません。`);
        }
    }
    return reasons;
}

/**
 * サーバーの見積もりを、生成バーの見積もりの形にする
 *
 * @param cost テイクに保存する形の見積もり
 * @returns 生成バーの見積もり
 */
export function toCostEstimate(cost: EstimateCost): CostEstimate {
    return {
        jpy: cost.estimatedJpy,
        usd: cost.usd ?? null,
        fxRate: cost.fxRate,
        fxDate: cost.fxDate,
        fxSource: cost.fxSource ?? null,
        fxFetchedOn: cost.fxFetchedOn ?? null,
        note: cost.note ?? null,
    };
}

/**
 * 月の利用状況を部品の形にする
 *
 * @param usage loader の月の利用状況
 * @returns 部品の形
 */
export function toMonthlyBudget(usage: GenerationData['monthlyUsage']): MonthlyBudget {
    return { limitJpy: usage.monthlyLimitJpy, usedJpy: usage.actualJpy, committedJpy: usage.committedJpy };
}

/**
 * テイクのエンジン設定に対応する、能力の表の1件を探す
 *
 * @param capabilities サーバーの能力の表
 * @param engine テイクのエンジン設定
 * @returns 能力の表の1件 (表にない組み合わせは undefined)
 */
export function findCapabilityEntry(capabilities: readonly CapabilityEntry[], engine: Pick<CapabilityEntry, 'engineId' | 'model'>): CapabilityEntry | undefined {
    return capabilities.find(entry => entry.engineId === engine.engineId && entry.model === engine.model);
}

// ***** ファイルの URL *****

/**
 * 作品の置き場からの相対パスを、配信の URL にする
 *
 * @param api ファイルそのもの ('files') か、縮小画像 ('thumbnails') か
 * @param path 作品の置き場からの相対パス
 * @returns URL
 */
export function mediaUrl(api: 'files' | 'thumbnails', path: string): string {
    return `/api/${api}/${path.split('/').map(segment => encodeURIComponent(segment)).join('/')}`;
}


// ***** 詰め替え *****

/**
 * セッションの参照 (下書きに記録した参照) を、参照欄の1件にする
 *
 * @param reference 下書きの参照
 * @param catalog 作品と Library の参照の一覧 (説明文を引くため)
 * @param availability 保存済みの参照について、サーバーが身元から求めた現在地
 * @returns 参照欄の1件
 */
export function toReferenceItem(reference: DraftReference, catalog: readonly ReferenceView[], availability: readonly ReferenceAvailability[]): ReferenceItem {
    // 参照はパスではなくファイルの身元で引き当てる (改名の後に旧パスへ別のファイルが置かれても、送るファイルと同じものを出すため)
    // 保存済みの参照はサーバーが身元から求めた現在地を使い、保存前の参照は作品と Library の一覧から身元で探す
    const located = availability.find(entry => entry.refId === reference.refId);
    const byIdentity = catalog.find(entry => isSameIdentity(entry.identity, reference.identity));
    const currentPath = located !== undefined
        ? (located.isMissing === false ? located.path ?? null : null)
        : byIdentity?.path ?? null;
    const found = currentPath !== null ? catalog.find(entry => entry.path === currentPath) : undefined;
    const isMissing = currentPath === null;
    // 音声は縮小画像を作れないので、アイコンで出す。見つからない参照は縮小画像を取りに行かない
    const thumbnailUrl = reference.kind === 'audio' || currentPath === null ? null : mediaUrl('thumbnails', currentPath);
    const previewUrl = currentPath === null ? null : mediaUrl('files', currentPath);
    return {
        refId: reference.refId,
        kind: reference.kind,
        identity: reference.identity,
        path: currentPath ?? reference.path,
        name: basename(currentPath ?? reference.path),
        thumbnailUrl,
        previewUrl,
        durationSec: found?.duration ?? null,
        description: found?.description ?? '',
        includeAudio: reference.includeAudio,
        isMissing,
    };
}

/**
 * Library と作品の参照の1件を、参照欄の1件の形にする (選ぶ面とライブラリの表示に使う)
 *
 * @param reference 参照の一覧の1件
 * @returns 参照欄の1件 (refId はパスで代用する)
 */
export function toCatalogItem(reference: ReferenceView): ReferenceItem {
    const thumbnailUrl = reference.kind === 'audio' ? null : mediaUrl('thumbnails', reference.path);
    return {
        refId: reference.path,
        kind: reference.kind as ReferenceKind,
        identity: reference.identity,
        path: reference.path,
        name: reference.name,
        thumbnailUrl,
        previewUrl: mediaUrl('files', reference.path),
        durationSec: reference.duration ?? null,
        description: reference.description,
    };
}

/**
 * テイクを部品の形にする
 *
 * @param take テイク
 * @param takes 同じセッションのテイク (本生成の元の番号を引くため)
 * @param capabilities サーバーの能力の表 (エンジンとモデルの表示名を引くため)
 * @param expectedSeconds 同じ条件の過去のテイクの所要時間の目安 (秒。なければ null)
 * @returns 部品の形
 */
export function toTakeItem(take: TakeView, takes: readonly TakeView[], capabilities: readonly CapabilityEntry[], expectedSeconds: number | null = null): TakeItem {
    // 手で置いた動画でも Runway 履歴から取り込んだ runwaySource があれば、当時のモデル・解像度・尺を表示する
    const engine = take.engine;
    const runwaySource = take.runwaySource;
    const isManual = take.origin === 'manual' && runwaySource === undefined;
    // 提供元の廃止後も生成元は当時のまま表示し、モデル名だけを同じ ID の定義から補う
    const entry = engine !== undefined ? findCapabilityEntry(capabilities, engine) : undefined;
    const runwayEngineLabel = (runwaySource?.mode ?? engine?.engineId) === 'runway-unlimited'
        ? 'Runway Unlimited'
        : (runwaySource?.mode ?? engine?.engineId) === 'runway-credits'
            ? 'Runway クレジット'
            : 'Runway 履歴';
    return {
        takeId: take.id,
        number: take.number,
        version: take.version,
        status: take.status === 'deleted' ? 'failed' : take.status,
        modelLabel: engine !== undefined
            ? entry?.modelLabel ?? capabilities.find((item) => item.model === engine.model)?.modelLabel ?? engine.model
            : runwaySource?.model ?? '',
        engineLabel: engine !== undefined ? entry?.engineLabel ?? (engine.engineId.startsWith('runway-') ? runwayEngineLabel : engine.engineId) : runwaySource !== undefined ? runwayEngineLabel : '手動で追加',
        resolution: engine?.resolution ?? runwaySource?.resolution ?? '',
        ratio: engine?.ratio ?? runwaySource?.ratio ?? '',
        duration: engine?.duration ?? runwaySource?.duration ?? 0,
        hasAudio: engine !== undefined ? engine.generateAudio : runwaySource !== undefined ? runwaySource.hasAudio : null,
        conversionLabel: runwaySource?.conversion ?? null,
        isDraft: engine?.draft ?? false,
        isManual,
        isSubmissionUnknown: isSubmissionUnknown(take),
        recovery: isSubmissionUnknown(take) && supportsManualReceipt(engine?.engineId)
            ? 'attach' : !engine?.engineId.startsWith('runway-') && isRetrievalFailure(take) ? 'resume' : undefined,
        isRejected: take.isRejected,
        isUnviewed: take.isUnviewed === true,
        fileUrl: take.path !== undefined ? mediaUrl('files', take.path) : null,
        thumbnailUrl: take.path !== undefined ? mediaUrl('thumbnails', take.path) : null,
        // 元のタイル画像は 7680px 幅まであり重いので、フレームの記録があるものはカードの幅の縮小版を出す (記録のない古いタイルは、格子を寸法から割り出すため元の画像)
        tile: take.tilePath === undefined ? null : take.tileMetadata !== undefined
            ? { url: `${mediaUrl('thumbnails', take.tilePath)}?size=1600`, frames: take.tileMetadata }
            : { url: mediaUrl('files', take.tilePath), frames: null },
        ratings: take.ratings,
        cuts: take.cuts !== undefined && take.cuts.length > 0 ? take.cuts.map(toTakeCutItem) : null,
        agentRatings: take.agentRatings ?? null,
        isVideoRatingManual: take.isVideoRatingManual === true,
        isLegacyRating: take.isLegacyRating === true,
        memo: take.memo,
        agentMemo: take.agentMemo,
        sentPrompt: take.sentPrompt ?? null,
        submittedAt: take.job?.submittedAt ?? null,
        engineState: take.job?.engineStatus ?? null,
        queuePosition: take.job?.queuePosition ?? null,
        engineProgress: take.job?.progress ?? null,
        expectedSeconds,
        createdAt: take.createdAt,
        error: take.job?.error ?? null,
        draftOfNumber: take.draftOf !== undefined ? takes.find(entry => entry.id === take.draftOf)?.number ?? null : null,
        groupId: take.groupID ?? null,
        groupIndex: take.groupIndex ?? null,
        groupSize: take.groupSize ?? null,
        quality: engine?.quality ?? null,
        timestamp: isManual ? take.createdAt : take.job?.submittedAt ?? runwaySource?.createdAt ?? take.createdAt,
        completedAt: take.job?.providerCompletedAt ?? take.job?.completedAt ?? null,
        generationDurationSeconds: computeGenerationDurationSeconds({
            origin: take.origin,
            createdAt: take.createdAt,
            submittedAt: take.job?.submittedAt ?? null,
            providerCompletedAt: take.job?.providerCompletedAt ?? null,
            completedAt: take.job?.completedAt ?? null,
        }),
        details: toTakeDetails(take),
    };
}

/**
 * テイクのカットを部品の形にする
 *
 * @param cut 正本のカット
 * @param index 配列の中の位置 (表示上のカット番号は位置から求める)
 * @returns 部品の形
 */
function toTakeCutItem(cut: NonNullable<TakeView['cuts']>[number], index: number): TakeCutItem {
    return {
        cutId: cut.id,
        number: index + 1,
        startFrame: cut.startFrame,
        endFrame: cut.endFrame,
        startSec: cut.startSec,
        endSec: cut.endSec,
        rating: cut.rating,
        memo: cut.memo,
        agentRating: cut.agentRating,
        hasAgentSplit: cut.hasAgentSplit,
        agentReviews: activeCutReviews(cut.agentReviews).map(review => ({
            brand: review.brand,
            model: review.model,
            effort: review.effort ?? null,
            gate: review.gate ?? null,
            rating: review.rating,
            memo: review.memo,
            violations: review.violations ?? [],
            reviewedAt: review.reviewedAt,
        })),
    };
}

/**
 * セッションの事前検品要件の現行版を部品の形にする
 *
 * @param qcCriteria セッションの正本の事前検品要件 (まだ一度も保存していなければ undefined)
 * @returns 部品の形 (未保存なら空の要件)
 */
export function toQcCriteriaItem(qcCriteria: SessionDetailView['qcCriteria']): QcCriteriaItem {
    const current = qcCriteria?.versions.find(version => version.version === qcCriteria.currentVersion) ?? qcCriteria?.versions.at(-1);
    if (current === undefined) {
        return { version: null, isFrozen: false, updatedAt: null, mustHavePositive: [], mustAvoidNegative: [], niceToHavePositive: [], niceToHaveNegative: [], cutExpectations: [] };
    }
    return {
        version: current.version,
        isFrozen: current.isFrozen,
        updatedAt: current.updatedAt,
        mustHavePositive: current.mustHavePositive,
        mustAvoidNegative: current.mustAvoidNegative,
        niceToHavePositive: current.niceToHavePositive,
        niceToHaveNegative: current.niceToHaveNegative,
        cutExpectations: current.cutExpectations,
    };
}

/**
 * セッションの設計意図の現行版を部品の形にする
 *
 * @param designIntent セッションの正本の設計意図 (まだ一度も保存していなければ undefined)
 * @returns 部品の形 (未保存なら空の本文)
 */
export function toDesignIntentItem(designIntent: SessionDetailView['designIntent']): DesignIntentItem {
    const current = designIntent?.versions.find(version => version.version === designIntent.currentVersion) ?? designIntent?.versions.at(-1);
    if (current === undefined) {
        return { version: null, isFrozen: false, updatedAt: null, updatedVia: null, text: '' };
    }
    return { version: current.version, isFrozen: current.isFrozen, updatedAt: current.updatedAt, updatedVia: current.updatedVia ?? null, text: current.text };
}

/**
 * テイクの正本の内部の記録を、情報のダイアログの形にする
 *
 * @param take テイク
 * @returns 内部の記録
 */
function toTakeDetails(take: TakeView): TakeDetails {
    const cost = take.cost;
    const runwaySource = take.runwaySource;
    return {
        origin: take.origin,
        createdAt: take.createdAt,
        approvedAt: take.approval?.approvedAt ?? null,
        approvalVia: take.approval?.via ?? null,
        isAutoPolicy: take.approval?.isAutoPolicy === true,
        approvalEstimateJpy: take.approval?.estimateJpy ?? null,
        submittedAt: take.job?.submittedAt ?? null,
        providerCompletedAt: take.job?.providerCompletedAt ?? null,
        resultAvailableAt: take.job?.resultAvailableAt ?? null,
        completedAt: take.job?.completedAt ?? null,
        engineId: take.engine?.engineId ?? null,
        modelId: take.engine?.model ?? runwaySource?.model ?? null,
        engineJobId: take.job?.engineJobId ?? null,
        clientRequestId: take.clientRequestId ?? null,
        approvalRequestId: take.approvalRequestId ?? null,
        queueKey: take.queueKey ?? null,
        engineStatus: take.job?.engineStatus ?? null,
        queuePosition: take.job?.queuePosition ?? null,
        progress: take.job?.progress ?? null,
        cost: cost === undefined ? null : {
            billingId: cost.billingID ?? null,
            estimatedJpy: cost.estimatedJpy,
            actualJpy: cost.actualJpy ?? null,
            usd: cost.usd ?? null,
            credits: cost.credits ?? null,
            tokens: cost.tokens ?? null,
            fxRate: cost.fxRate,
            fxDate: cost.fxDate,
            fxSource: cost.fxSource ?? null,
            fxFetchedOn: cost.fxFetchedOn ?? null,
            note: cost.note ?? null,
            referenceVideoSeconds: cost.referenceVideoSeconds ?? null,
        },
        isChargeUncertain: take.job?.isChargeUncertain === true,
        file: take.file === undefined ? null : {
            name: take.file.name,
            path: take.path ?? null,
            size: take.file.identity.size,
            identity: take.file.identity,
            isIdentityPending: take.file.isIdentityPending === true,
        },
        tile: take.tile === undefined ? null : { name: take.tile.name, path: take.tilePath ?? null },
        references: (take.sentReferences ?? []).map((reference, index) => ({
            kind: reference.kind,
            path: reference.path,
            currentPath: take.sentReferencePaths?.[index] ?? null,
            includeAudio: reference.includeAudio !== false,
        })),
        runwaySource: runwaySource === undefined ? null : {
            model: runwaySource.model,
            mode: runwaySource.mode ?? null,
            taskId: runwaySource.taskId,
            assetId: runwaySource.assetId,
            createdAt: runwaySource.createdAt,
            conversion: runwaySource.conversion ?? null,
        },
        error: take.job?.error === undefined ? null : {
            step: take.job.error.step,
            message: take.job.error.message,
            screenshot: take.job.error.screenshot ?? null,
        },
    };
}

/**
 * 承認待ちと待ち行列のテイクを一覧の1件にする
 *
 * @param take テイク
 * @param names 作品とセッションの名前 (分からなければ空)
 * @param capabilities サーバーの能力の表 (表示名と、投入できない理由を引くため)
 * @returns 一覧の1件
 */
export function toApprovalItem(
    take: TakeView,
    names: { projectName: string; sessionName: string; takePath?: string },
    capabilities: readonly CapabilityEntry[],
): ApprovalItem {
    const engine = take.engine;
    const entry = engine !== undefined ? findCapabilityEntry(capabilities, engine) : undefined;
    return {
        unavailableReason: engine !== undefined ? entry === undefined ? 'このモデルは提供を終了しました。' : engineUnavailableReasons(capabilities).get(engine.engineId) ?? null : null,
        takeId: take.id,
        status: take.status === 'queued' ? 'queued' : 'reserved',
        projectName: names.projectName,
        sessionName: names.sessionName,
        takeNumber: take.number,
        // 承認待ちと待ち行列は生成のテイクなので、エンジン設定がある前提で読む (ないときは空にする)
        engineLabel: engine !== undefined ? entry?.engineLabel ?? engine.engineId : '手動で追加',
        modelLabel: engine !== undefined ? entry?.modelLabel ?? engine.model : '',
        resolution: engine?.resolution ?? '',
        ratio: engine?.ratio ?? '',
        duration: engine?.duration ?? 0,
        imageCount: engine?.imageCount ?? null,
        isDraft: engine?.draft ?? false,
        prompt: take.sentPrompt ?? '',
        // 予約のときに固定した参照を、送る順と種類ごとの番号で並べる (プロンプトの @Image 1 などと対応する)
        references: (() => {
            const numbers = { image: 0, video: 0, audio: 0 };
            return (take.sentReferences ?? []).map((reference, index) => {
                // 参照の画像は、記録したパスではなく実際に送るファイル (サーバーが身元で求めた今の場所) で出す。見つからないときは null
                const currentPath = take.sentReferencePaths?.[index] ?? null;
                return {
                    label: `${{ image: 'Image', video: 'Video', audio: 'Audio' }[reference.kind]} ${++numbers[reference.kind]}`,
                    kind: reference.kind,
                    name: (currentPath ?? reference.path).split('/').pop() ?? reference.path,
                    thumbnailUrl: reference.kind === 'audio' || currentPath === null ? null : mediaUrl('thumbnails', currentPath),
                    isMissing: currentPath === null,
                };
            });
        })(),
        takePath: names.takePath ?? null,
        estimateJpy: take.cost?.estimatedJpy ?? take.approval?.estimateJpy ?? 0,
        estimateUsd: take.cost?.usd ?? null,
        // 画面からは予約を作らないので、承認待ちは AI (MCP) からの予約、待ち行列は承認の記録どおり
        via: take.status === 'reserved' ? 'mcp' : take.approval?.via ?? 'ui',
        createdAt: take.createdAt,
    };
}


// ***** 版の復元 *****

/** 版に記録された定型文ブロックの写し (生成した当時の中身) */
interface BlockSnapshot {
    blockId: string;
    name: string;
    content: { paragraphs: BlockInline[][] };
}

/**
 * 版に記録された定型文ブロックの写しを読む
 *
 * 写しの記録を始める前に作った版には写しがないので、そのときは null を返す。
 *
 * @param version 版
 * @returns ブロックの識別子から写しへの対応 (写しがない版は null)
 */
function readBlockSnapshots(version: SessionDetailView['versions'][number]): Map<string, BlockSnapshot> | null {
    if (version.blocks === undefined) {
        return null;
    }
    return new Map(version.blocks.map(block => [block.id, { blockId: block.id, name: block.name, content: block.content as BlockSnapshot['content'] }]));
}

/**
 * テイクを送ったときの版の内容を、いまの下書きとして戻せる形にする
 *
 * 定型文ブロックは元が後から編集されていることがあるので、版に当時の写しがあれば写しの中身で戻す。
 * 当時の中身がいまの元と同じブロックは、ブロックのまま戻す (以後も元と連動する)。
 * 中身が変わっているブロックは、当時の中身を普通の文に戻して入れる (元とは連動しなくなる)。
 *
 * @param version 戻す版
 * @param currentBlocks いまの定型文ブロック
 * @returns 戻す下書きと、普通の文に戻したブロックの名前と、写しがあったか
 */
export function restoreVersionComposition(version: SessionDetailView['versions'][number]) {
    const composition = structuredClone(version.composition);
    const snapshots = readBlockSnapshots(version);
    const inlinedNames: string[] = [];
    const usesBlocks = composition.prompt.segments.some(segment => segment.type === 'block');
    if (snapshots === null) {
        return { composition, inlinedNames, hasSnapshots: false, usesBlocks };
    }
    const segments: typeof composition.prompt.segments = [];
    for (const segment of composition.prompt.segments) {
        const snapshot = segment.type === 'block' ? snapshots.get(segment.blockId) : undefined;
        if (segment.type !== 'block' || snapshot === undefined) {
            segments.push(segment);
            continue;
        }
        inlinedNames.push(snapshot.name !== '' ? snapshot.name : '定型文ブロック');
        // ブロックの参照 (身元) は、版の参照欄の refId に付け替える。版の参照欄にないものはファイル名の文字にする
        // このプロンプトだけ書き換えた段落は、当時の中身に重ねてから普通の文にする
        const paragraphs = mergeBlockParagraphs(snapshot.content.paragraphs, segment.overrides).map(paragraph => paragraph.map((inline) => {
            if (inline.type === 'text') {
                return inline;
            }
            const reference = composition.references.find(item => isSameIdentity(item.identity, inline.identity));
            return reference !== undefined ? { type: 'ref' as const, refId: reference.refId } : { type: 'text' as const, text: `@${basename(inline.path)}` };
        }));
        segments.push({ type: 'text', paragraphs });
    }
    composition.prompt = { segments };
    return { composition, inlinedNames, hasSnapshots: true, usesBlocks };
}
