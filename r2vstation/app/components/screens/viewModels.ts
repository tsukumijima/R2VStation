import { basename } from '~/utils/PromptDoc';

import type {
    ApprovalItem,
    EngineId,
    EngineOption,
    ModelCapability,
    ModelId,
    PromptBlockItem,
    ReferenceItem,
    ReferenceKind,
    SessionItem,
    TakeItem,
} from '~/components/GenerateViewModels';
import type { ProjectLoaderData } from '~/routes/projects.$projectId._index';


/**
 * loader のデータ (正本の形) を、部品が受け取る形 (view model) へ詰め替える
 */

export type SessionView = ProjectLoaderData['sessions'][number];
export type TakeView = SessionView['takes'][number];
export type DraftReference = SessionView['draft']['references'][number];
export type ReferenceView = ProjectLoaderData['references'][number];
export type BlockView = ProjectLoaderData['blocks'][number];

/** 生成をまだサーバーへつないでいない間に、生成ボタンの下に出す理由 */
export const GENERATION_NOT_CONNECTED_REASON = '生成の機能はまだつながっていません';

/** 承認と待ち行列の操作をまだサーバーへつないでいない間の理由 */
export const APPROVAL_NOT_CONNECTED_REASON = '承認と待ち行列の操作はまだつながっていません';


// ***** エンジンとモデル *****

/** 2.0 互換に絞った参照の上限 (追補のメンテナの決定) */
const REFERENCE_LIMITS = { image: 9, video: 3, audio: 3, total: 15, videoTotalSec: 15, audioTotalSec: 15 };

/**
 * モデルの能力を作る
 *
 * @param model モデル
 * @param label 表示名
 * @param resolutions 選べる解像度
 * @param supportsDraft Draft に対応するか
 * @returns 能力
 */
function capability(model: ModelId, label: string, resolutions: string[], supportsDraft: boolean): ModelCapability {
    return {
        model,
        label,
        resolutions,
        ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
        durations: { min: 4, max: 15 },
        supportsAudio: model !== 'h3',
        supportsDraft,
        promptMaxChars: 3500,
        referenceLimits: REFERENCE_LIMITS,
    };
}

/**
 * エンジンとモデルの選択肢と能力
 *
 * 生成エンジンのサーバー側 (アダプタの capabilities) ができたら、loader から受け取る値に置き換える差し込み口。
 * それまでは追補の料金表と枠の規則から作った値を画面側で持つ。
 */
export const ENGINE_OPTIONS: EngineOption[] = [
    {
        engineId: 'modelark',
        label: 'ModelArk',
        isBillable: true,
        models: [capability('seedance-2.5', 'Seedance 2.5', ['480p', '720p', '1080p'], true), capability('seedance-2.0', 'Seedance 2.0', ['480p', '720p', '1080p'], false)],
    },
    {
        engineId: 'runway-unlimited',
        label: 'Runway Unlimited',
        isBillable: false,
        // Unlimited の枠では 2.0 の 1080p を使えない
        models: [capability('seedance-2.5', 'Seedance 2.5', ['480p', '720p', '1080p'], true), capability('seedance-2.0', 'Seedance 2.0', ['480p', '720p'], false)],
    },
    {
        engineId: 'runway-credits',
        label: 'Runway クレジット',
        isBillable: true,
        models: [
            capability('seedance-2.5', 'Seedance 2.5', ['480p', '720p', '1080p'], true),
            capability('seedance-2.0', 'Seedance 2.0', ['480p', '720p', '1080p'], false),
            capability('h3', 'H3', ['768p', '2K'], false),
        ],
    },
];

/**
 * エンジンの表示名を返す
 *
 * @param engineId エンジン
 * @returns 表示名
 */
export function engineLabel(engineId: EngineId): string {
    return ENGINE_OPTIONS.find(engine => engine.engineId === engineId)?.label ?? engineId;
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
        durationSec: null,
        description: found?.description ?? '',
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
        durationSec: null,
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
    return {
        takeId: take.id,
        number: take.number,
        version: take.version,
        status: take.status === 'deleted' ? 'failed' : take.status,
        modelLabel: modelLabel(take.engine.model),
        engineLabel: engineLabel(take.engine.engineId),
        resolution: take.engine.resolution,
        ratio: take.engine.ratio,
        duration: take.engine.duration,
        isDraft: take.engine.draft,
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
    return {
        takeId: take.id,
        status: take.status === 'queued' ? 'queued' : 'reserved',
        projectName: names.projectName,
        sessionName: names.sessionName,
        takeNumber: take.number,
        engineLabel: engineLabel(take.engine.engineId),
        modelLabel: modelLabel(take.engine.model),
        resolution: take.engine.resolution,
        ratio: take.engine.ratio,
        duration: take.engine.duration,
        isDraft: take.engine.draft,
        promptExcerpt: take.sentPrompt ?? '',
        estimateJpy: take.cost?.estimatedJpy ?? take.approval?.estimateJpy ?? 0,
        via: take.approval?.via ?? 'mcp',
        createdAt: take.createdAt,
    };
}
