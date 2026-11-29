import { mergeBlockParagraphs } from '~/utils/blockOverrides';
import { basename, isSameIdentity } from '~/utils/PromptDoc';
import { stableStringify } from '~/utils/stableStringify';

import type {
    ApprovalItem,
    BlockInline,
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
type CapabilityEntry = GenerationData['capabilities'][number];
export type ReferenceAvailability = SessionView['referenceAvailability'][number];
export type GenerationEstimate = NonNullable<GenerationData['estimate']>;
type EstimateCost = GenerationEstimate['cost'];

/** 作り方の表示名と説明 (モデルの識別子の末尾の xxx-to-video) */
const MODEL_MODES: Partial<Record<string, { label: string; description: string }>> = {
    'reference-to-video': { label: 'R2V', description: '参照の画像・動画・音声から作ります' },
    'text-to-video': { label: 'T2V', description: 'プロンプトの文だけから作ります。参照は使いません' },
    'image-to-video': { label: 'I2V', description: '1枚の画像を動かして作ります' },
};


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
                    ...describeModel(entry.model, entry.modelLabel),
                    resolutions: entry.resolutions,
                    ratios: entry.ratios,
                    durations: entry.durations,
                    supportsAudio: entry.supportsAudio,
                    isAudioAlwaysOn: entry.isAudioAlwaysOn,
                    supportsDraft: entry.supportsDraft,
                    promptMaxChars: entry.promptMaxChars,
                    referenceLimits: entry.referenceLimits,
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
export function engineUnavailableReasons(capabilities: readonly CapabilityEntry[]): Map<EngineId, string> {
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
 * テイクのエンジン設定に対応する、能力の表の1件を探す
 *
 * @param capabilities サーバーの能力の表
 * @param engine テイクのエンジン設定
 * @returns 能力の表の1件 (表にない組み合わせは undefined)
 */
export function findCapabilityEntry(capabilities: readonly CapabilityEntry[], engine: Pick<CapabilityEntry, 'engineId' | 'model'>): CapabilityEntry | undefined {
    return capabilities.find(entry => entry.engineId === engine.engineId && entry.model === engine.model);
}

/**
 * モデルの識別子を、モデルの名前と作り方に分ける
 *
 * fal のモデルは minimax/h3-max/text-to-video のように、末尾に作り方 (xxx-to-video) を持つ。
 * サーバーの表示名は「H3 Max T2V」のように作り方を含むので、末尾の作り方を外した部分をモデルの名前にする。
 *
 * @param model モデル
 * @param label サーバーが返すモデルの表示名
 * @returns モデルの名前・表示名と、作り方 (作り方が分かれないモデルは null)
 */
function describeModel(model: ModelId, label: string): Pick<ModelCapability, 'family' | 'familyLabel' | 'mode'> {
    const match = /^(.+)\/([a-z]+-to-video)$/.exec(model);
    if (match === null) {
        return { family: model, familyLabel: label, mode: null };
    }
    const mode = MODEL_MODES[match[2]];
    const modeLabel = mode?.label ?? match[2];
    const familyLabel = label.endsWith(` ${modeLabel}`) === true ? label.slice(0, -modeLabel.length - 1) : label;
    return { family: match[1], familyLabel, mode: { id: match[2], label: modeLabel, description: mode?.description ?? '' } };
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
    // 投入できたか分からずに止まっているテイクは、もう動いていないので「生成中」に数えない
    return session.takes.some(take => ['reserved', 'queued', 'submitting', 'generating'].includes(take.status) && isSubmissionUnknown(take) === false);
}

/**
 * 投入の応答が失われ、エンジンが受け付けたか分からないまま止まっているテイクか
 *
 * サーバーは二重課金を避けるため、このテイクを自動では投入し直さず、投入中のまま止める。
 *
 * @param take テイク
 * @returns 止まっていれば true
 */
export function isSubmissionUnknown(take: Pick<TakeView, 'status' | 'job'>): boolean {
    return take.status === 'submitting' && take.job?.error?.step === 'submit-unknown';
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
        kind: session.kind,
        name: session.name,
        createdAt: session.createdAt,
        // 画像のセッションは、1回の生成 (組) を1テイクとして数える
        takeCount: new Set(session.takes.filter(take => take.status !== 'deleted').map(take => take.groupID ?? take.id)).size,
        hasActiveTakes: hasActiveTakes(session),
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
    const engine = take.engine as TakeView['engine'] | undefined;
    const runwaySource = take.runwaySource;
    // いまの能力の表にない組み合わせ (以前のモデルなど) は、識別子をそのまま出す
    const entry = engine !== undefined ? findCapabilityEntry(capabilities, engine) : undefined;
    const runwayEngineLabel = runwaySource?.mode === 'runway-unlimited'
        ? 'Runway Unlimited'
        : runwaySource?.mode === 'runway-credits'
            ? 'Runway クレジット'
            : 'Runway 履歴';
    return {
        takeId: take.id,
        number: take.number,
        version: take.version,
        status: take.status === 'deleted' ? 'failed' : take.status,
        modelLabel: engine !== undefined ? entry?.modelLabel ?? engine.model : runwaySource?.model ?? '',
        engineLabel: engine !== undefined ? entry?.engineLabel ?? engine.engineId : runwaySource !== undefined ? runwayEngineLabel : '手動で追加',
        resolution: engine?.resolution ?? runwaySource?.resolution ?? '',
        ratio: engine?.ratio ?? runwaySource?.ratio ?? '',
        duration: engine?.duration ?? runwaySource?.duration ?? 0,
        hasAudio: engine !== undefined ? engine.generateAudio : runwaySource !== undefined ? runwaySource.hasAudio : null,
        conversionLabel: runwaySource?.conversion ?? null,
        isDraft: engine?.draft ?? false,
        isManual: engine === undefined && runwaySource === undefined,
        isSubmissionUnknown: isSubmissionUnknown(take),
        isRejected: take.isRejected,
        fileUrl: take.path !== undefined ? mediaUrl('files', take.path) : null,
        thumbnailUrl: take.path !== undefined ? mediaUrl('thumbnails', take.path) : null,
        // 元のタイル画像は 7680px 幅まであり重いので、コマの記録があるものはカードの幅の縮小版を出す (記録のない古いタイルは、格子を寸法から割り出すため元の画像)
        tile: take.tilePath === undefined ? null : take.tileMetadata !== undefined
            ? { url: `${mediaUrl('thumbnails', take.tilePath)}?size=1600`, frames: take.tileMetadata }
            : { url: mediaUrl('files', take.tilePath), frames: null },
        ratings: take.ratings,
        memo: take.memo,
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
    take: TakeView | (Omit<TakeView, 'isRejected'> & { isRejected?: boolean }),
    names: { projectName: string; sessionName: string; takePath?: string; referencePaths?: (string | null)[] },
    capabilities: readonly CapabilityEntry[],
): ApprovalItem {
    const engine = take.engine as TakeView['engine'] | undefined;
    const entry = engine !== undefined ? findCapabilityEntry(capabilities, engine) : undefined;
    return {
        unavailableReason: engine !== undefined ? engineUnavailableReasons(capabilities).get(engine.engineId) ?? null : null,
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
                // 画像は身元から求めた今の場所で出す (場所を渡されないときは記録したパス、見つからないときは null)
                const currentPath = names.referencePaths === undefined ? reference.path : names.referencePaths[index] ?? null;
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
        // 画面からは予約を作らないので、承認待ちは AI (MCP) からの予約、待ち行列は承認の記録どおり (Unlimited は記録なしで画面から)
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
function readBlockSnapshots(version: SessionView['versions'][number]): Map<string, BlockSnapshot> | null {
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
export function restoreVersionComposition(version: SessionView['versions'][number], currentBlocks: readonly BlockView[]) {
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
        const current = segment.type === 'block' ? currentBlocks.find(block => block.id === segment.blockId) : undefined;
        // 写しがないブロックと、いまも当時と同じ中身のブロックはそのまま残す
        if (segment.type !== 'block' || snapshot === undefined || (current !== undefined && stableStringify(current.content) === stableStringify(snapshot.content))) {
            segments.push(segment);
            continue;
        }
        inlinedNames.push(snapshot.name !== '' ? snapshot.name : current?.name ?? '定型文ブロック');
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
