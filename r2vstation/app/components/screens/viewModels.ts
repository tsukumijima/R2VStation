import { basename } from '~/utils/PromptDoc';

import type {
    ApprovalItem,
    CostEstimate,
    EngineId,
    EngineOption,
    ModelCapability,
    ModelId,
    MonthlyBudget,
    PromptBlockItem,
    ReferenceItem,
    ReferenceKind,
    SessionItem,
    TakeItem,
} from '~/components/GenerateViewModels';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';
import type { SessionLoaderData } from '~/routes/projects.$projectId.sessions.$sessionId';


/**
 * loader のデータ (正本の形) を、部品が受け取る形 (view model) へ詰め替える
 */

export type SessionView = ProjectLoaderData['sessions'][number];
export type TakeView = SessionView['takes'][number];
export type DraftReference = SessionView['draft']['references'][number];
export type ReferenceView = ProjectLoaderData['references'][number];
export type BlockView = ProjectLoaderData['blocks'][number];
export type GenerationData = SessionLoaderData['generation'];
export type GenerationEstimate = NonNullable<GenerationData['estimate']>;
type EstimateCost = GenerationEstimate['cost'];

/** エンジンの表示名 */
const ENGINE_LABELS: Record<EngineId, string> = {
    'modelark': 'ModelArk',
    'runway-unlimited': 'Runway Unlimited',
    'runway-credits': 'Runway クレジット',
};

/** 選択肢に並べるエンジンの順 */
const ENGINE_ORDER: EngineId[] = ['modelark', 'runway-unlimited', 'runway-credits'];


// ***** エンジンと見積もり *****

/**
 * サーバーの能力の表を、生成バーのエンジンの選択肢にまとめる
 *
 * @param capabilities loader が返すエンジンとモデルの組ごとの能力
 * @returns エンジンごとの選択肢 (Unlimited だけが追加の料金なし)
 */
export function toEngineOptions(capabilities: GenerationData['capabilities']): EngineOption[] {
    return ENGINE_ORDER
        .map(engineId => ({
            engineId,
            label: ENGINE_LABELS[engineId],
            isBillable: engineId !== 'runway-unlimited',
            models: capabilities.filter(entry => entry.engineId === engineId).map((entry): ModelCapability => ({
                model: entry.model,
                label: modelLabel(entry.model),
                resolutions: entry.resolutions,
                ratios: entry.ratios,
                durations: entry.durations,
                supportsAudio: entry.supportsAudio,
                supportsDraft: entry.supportsDraft,
                promptMaxChars: entry.promptMaxChars,
                referenceLimits: entry.referenceLimits,
            })),
        }))
        .filter(engine => engine.models.length > 0);
}

/**
 * サーバーの見積もりを、生成バーの見積もりの形にする
 *
 * @param cost テイクに保存する形の見積もり
 * @returns 生成バーの見積もり
 */
export function toCostEstimate(cost: EstimateCost): CostEstimate {
    return {
        credits: cost.credits ?? null,
        jpy: cost.estimatedJpy,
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
 * エンジンの表示名を返す
 *
 * @param engineId エンジン
 * @returns 表示名
 */
export function engineLabel(engineId: EngineId): string {
    return ENGINE_LABELS[engineId];
}

/**
 * モデルの表示名を返す
 *
 * @param model モデル
 * @returns 表示名
 */
export function modelLabel(model: ModelId): string {
    return { 'seedance-2.5': 'Seedance 2.5', 'seedance-2.0': 'Seedance 2.0', 'h3': 'H3' }[model];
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
 * @returns 参照欄の1件
 */
export function toReferenceItem(reference: DraftReference, catalog: readonly ReferenceView[]): ReferenceItem {
    const found = catalog.find(entry => entry.path === reference.path);
    // 音声は縮小画像を作れないので、アイコンで出す
    const thumbnailUrl = reference.kind === 'audio' ? null : mediaUrl('thumbnails', reference.path);
    return {
        refId: reference.refId,
        kind: reference.kind,
        identity: reference.identity,
        path: reference.path,
        name: basename(reference.path),
        thumbnailUrl,
        previewUrl: thumbnailUrl,
        durationSec: found?.duration ?? null,
        description: found?.description ?? '',
        // 作品と Library のファイルの一覧にない参照は、消されたか動かされたもの
        isMissing: found === undefined,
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
        previewUrl: thumbnailUrl,
        durationSec: reference.duration ?? null,
        description: reference.description,
    };
}

/**
 * 定型文ブロックを部品の形にする
 *
 * @param block loader のブロック
 * @returns 部品の形
 */
export function toBlockItem(block: BlockView): PromptBlockItem {
    return { blockId: block.id, name: block.name, content: block.content as PromptBlockItem['content'], usedSessionCount: block.usageCount };
}

/**
 * セッションに生成中・待ち行列・承認待ちのテイクがあるか
 *
 * @param session セッション
 * @returns あれば true
 */
function hasActiveTakes(session: SessionView): boolean {
    return session.takes.some(take => ['reserved', 'queued', 'submitting', 'generating'].includes(take.status));
}

/**
 * セッションを一覧の1行にする
 *
 * @param session セッション
 * @returns 一覧の1行
 */
export function toSessionItem(session: SessionView): SessionItem {
    return {
        sessionId: session.id,
        name: session.name,
        createdAt: session.createdAt,
        takeCount: session.takes.filter(take => take.status !== 'deleted').length,
        hasActiveTakes: hasActiveTakes(session),
    };
}

/**
 * テイクを部品の形にする
 *
 * @param take テイク
 * @param takes 同じセッションのテイク (本生成の元の番号を引くため)
 * @returns 部品の形
 */
export function toTakeItem(take: TakeView, takes: readonly TakeView[]): TakeItem {
    // 手で置いた動画のテイクはエンジン設定を持たないので、設定の項目は空にして「手動で追加」と出す
    const engine = take.engine as TakeView['engine'] | undefined;
    return {
        takeId: take.id,
        number: take.number,
        version: take.version,
        status: take.status === 'deleted' ? 'failed' : take.status,
        modelLabel: engine !== undefined ? modelLabel(engine.model) : '',
        engineLabel: engine !== undefined ? engineLabel(engine.engineId) : '手動で追加',
        resolution: engine?.resolution ?? '',
        ratio: engine?.ratio ?? '',
        duration: engine?.duration ?? 0,
        isDraft: engine?.draft ?? false,
        isManual: engine === undefined,
        isRejected: take.isRejected,
        videoUrl: take.path !== undefined ? mediaUrl('files', take.path) : null,
        thumbnailUrl: take.path !== undefined ? mediaUrl('thumbnails', take.path) : null,
        tileUrl: take.tilePath !== undefined ? mediaUrl('files', take.tilePath) : null,
        ratings: take.ratings,
        memo: take.memo,
        sentPrompt: take.sentPrompt ?? null,
        submittedAt: take.job?.submittedAt ?? null,
        createdAt: take.createdAt,
        error: take.job?.error ?? null,
        draftOfNumber: take.draftOf !== undefined ? takes.find(entry => entry.id === take.draftOf)?.number ?? null : null,
    };
}

/**
 * 承認待ちと待ち行列のテイクを一覧の1件にする
 *
 * @param take テイク
 * @param names 作品とセッションの名前 (分からなければ空)
 * @returns 一覧の1件
 */
export function toApprovalItem(take: TakeView | (Omit<TakeView, 'isRejected'> & { isRejected?: boolean }), names: { projectName: string; sessionName: string }): ApprovalItem {
    const engine = take.engine as TakeView['engine'] | undefined;
    return {
        takeId: take.id,
        status: take.status === 'queued' ? 'queued' : 'reserved',
        projectName: names.projectName,
        sessionName: names.sessionName,
        takeNumber: take.number,
        // 承認待ちと待ち行列は生成のテイクなので、エンジン設定がある前提で読む (ないときは空にする)
        engineLabel: engine !== undefined ? engineLabel(engine.engineId) : '手動で追加',
        modelLabel: engine !== undefined ? modelLabel(engine.model) : '',
        resolution: engine?.resolution ?? '',
        ratio: engine?.ratio ?? '',
        duration: engine?.duration ?? 0,
        isDraft: engine?.draft ?? false,
        promptExcerpt: take.sentPrompt ?? '',
        estimateJpy: take.cost?.estimatedJpy ?? take.approval?.estimateJpy ?? 0,
        // 画面からは予約を作らないので、承認待ちは AI (MCP) からの予約、待ち行列は承認の記録どおり (Unlimited は記録なしで画面から)
        via: take.status === 'reserved' ? 'mcp' : take.approval?.via ?? 'ui',
        createdAt: take.createdAt,
    };
}
