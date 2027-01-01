import { z } from 'zod';

const relativePathSchema = z.string().min(1).refine((value) =>
    !/^[\\/]|^[a-z]:/i.test(value) && !value.split(/[/\\]/).includes('..'),
'作品フォルダ内の相対パスを指定してください。');
export const identitySchema = z.object({
    ino: z.string(), dev: z.string(), size: z.number().nonnegative(), fingerprint: z.string(),
});
export const engineSchema = z.object({
    // エンジンとモデルの組は登録済みの提供元 (engines/providers) が投入と見積もりの時点で検証する
    // 提供を終えたモデルで保存した過去のテイクも読めるように、ここでは識別子の形だけを確かめる
    engineId: z.string().min(1),
    // 旧 GPT Image 2.5 で保存済みの履歴は上位互換の 2.6 へ正規化して読み出す
    model: z.preprocess(
        (value) => value === 'gpt-image-2.5-flare' ? 'gpt-image-2.6-flare' : value === 'gpt-image-2.5-sunburst' ? 'gpt-image-2.6-sunburst' : value,
        z.string().min(1),
    ),
    resolution: z.string(), ratio: z.string(), duration: z.number().default(0),
    generateAudio: z.boolean().default(false), draft: z.boolean().default(false),
    // 省略時は送信用の画像だけ余白を自動で切り抜く
    shouldTrimReferenceMargins: z.boolean().optional(),
    imageCount: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
    quality: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
});
export const referenceSchema = z.object({
    refId: z.string().uuid(), identity: identitySchema, path: relativePathSchema, kind: z.enum(['image', 'video', 'audio']),
    // 参照動画の音声をエンジンへ渡すか (省略時は渡す)。false のときは投入時に音声トラックを除いた複製を送る
    includeAudio: z.boolean().optional(),
});
export const inlineSchema = z.union([
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('ref'), refId: z.string().uuid() }),
    z.object({ type: z.literal('ref'), identity: identitySchema, path: relativePathSchema }),
]);
export const blockContentSchema = z.object({ paragraphs: z.array(z.array(inlineSchema)) });
/** 定型文ブロックの書き換えの段落の要素 (文字か、身元で指す参照) */
const blockInlineSchema = z.union([
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('ref'), identity: identitySchema, path: relativePathSchema }),
]);
export const compositionSchema = z.object({
    engine: engineSchema,
    references: z.array(referenceSchema),
    prompt: z.object({ segments: z.array(z.union([
        z.object({ type: z.literal('text'), paragraphs: z.array(z.array(inlineSchema)) }),
        // overrides は、このプロンプトだけ書き換えた段落 (元のブロックの段落とは位置で対応させる)
        // 書き換えの参照は定型文ブロックの中身と同じく身元で指す (画面は refId の参照をブロックの中で扱わない)
        z.object({ type: z.literal('block'), blockId: z.string().uuid(), overrides: z.array(z.object({ index: z.number().int().nonnegative(), paragraph: z.array(blockInlineSchema) })).optional() }),
    ])) }),
});
export const ratingsSchema = z.object({
    video: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.null()]),
    audio: z.union([z.literal(1), z.literal(2), z.literal(3), z.null()]),
});
export const ratingChangeSchema = ratingsSchema.partial().refine((value) => Object.keys(value).length > 0, '変更する評価を指定してください。');
/** 動画のカット単位の評価 (1: 不可・2: 消極的・3: 構成点はクリア・4: 本命、null は未評価) */
export const cutRatingSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.null()]);
const fileSchema = z.object({ name: relativePathSchema, identity: identitySchema, isIdentityPending: z.boolean().optional() });

/** セッションの事前検品ルーブリックの1版。版番号でテイクの生成・検品時点の要件を固定する */
export const sessionQcCriteriaVersionSchema = z.object({
    version: z.number().int().positive(),
    updatedAt: z.string(),
    // 凍結した版は以後の編集で書き換えず、変更するときは新しい版を作る
    isFrozen: z.boolean().default(false),
    mustHavePositive: z.array(z.string()),
    mustAvoidNegative: z.array(z.string()),
    niceToHavePositive: z.array(z.string()).default([]),
    niceToHaveNegative: z.array(z.string()).default([]),
    cutExpectations: z.array(z.object({
        cutNumber: z.number().int().positive(),
        summary: z.string(),
        // ファイルの改名や移動に追随できるよう、参照はファイルの身元とパスで指す
        references: z.array(z.object({ identity: identitySchema, path: relativePathSchema })).default([]),
    })).default([]),
});
export const sessionQcCriteriaSchema = z.object({
    currentVersion: z.number().int().positive(),
    versions: z.array(sessionQcCriteriaVersionSchema),
});

/** セッションの設計意図の1版。プロンプト本文に書かない意図 (感情の背景・所作の理由・参照を選んだ理由・あえて省いた要素など) を記録し、版番号でテイクの生成時点の意図を固定する */
export const sessionDesignIntentVersionSchema = z.object({
    version: z.number().int().positive(),
    updatedAt: z.string(),
    // 凍結した版は以後の編集で書き換えず、変更するときは新しい版を作る
    isFrozen: z.boolean().default(false),
    text: z.string(),
    // 最後に書き込んだのが画面 (人間) か MCP (AI エージェント) か。人間の評価との差分を分析するときに書き手を区別する
    updatedVia: z.enum(['ui', 'mcp']).optional(),
});
export const sessionDesignIntentSchema = z.object({
    currentVersion: z.number().int().positive(),
    versions: z.array(sessionDesignIntentVersionSchema),
});

/** AI レビュアー (Sol・Opus・Neon) ごとの1カットの採点と講評の記録 */
export const agentCutReviewEntrySchema = z.object({
    reviewer: z.enum(['sol', 'opus', 'neon']),
    model: z.string(),
    effort: z.string().optional(),
    // Sol の機械的な要件検査の結果。fatal は致命的な要件違反を表す
    gate: z.enum(['pass', 'fatal']).optional(),
    rating: cutRatingSchema.default(null),
    memo: z.string().default(''),
    // 事前検品ルーブリックのどのカットに対応すると判断したか (null は対応するカットがない)
    expectedCutNumber: z.number().int().positive().nullable().optional(),
    violations: z.array(z.object({
        criterion: z.string(),
        frames: z.array(z.number().int().nonnegative()).default([]),
        note: z.string().default(''),
    })).optional(),
    qcCriteriaVersion: z.number().int().positive().optional(),
    reviewedAt: z.string(),
});

/** テイク内の1カットの境界・人間の評価・AI の合議評価。フレーム番号は0始まりの半開区間 [startFrame, endFrame) */
export const takeCutSchema = z.object({
    id: z.string().min(1),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
    startSec: z.number().nonnegative(),
    endSec: z.number().positive(),
    // 人間のカット評価とメモ
    rating: cutRatingSchema.default(null),
    memo: z.string().default(''),
    // agentReviews から算出する AI の合議評価と、Opus と Neon の採点が割れているか
    agentRating: cutRatingSchema.default(null),
    hasAgentSplit: z.boolean().default(false),
    agentReviews: z.array(agentCutReviewEntrySchema).default([]),
});

/** カット解析のメタデータ。同じファイル名への別の動画の上書きの検知と、再解析の判定に使う */
export const takeCutsAnalysisSchema = z.object({
    contentFingerprint: z.string().min(1),
    analyzerVersion: z.number().int().positive(),
    totalFrames: z.number().int().positive(),
    timeBase: z.string(),
    // 独立して復号できる Closed GOP の IDR フレームの番号 (表示順)
    closedGopIdrFrames: z.array(z.number().int().nonnegative()),
    analyzedAt: z.string(),
});
/** Runway 履歴など外部から取り込んだ手動テイクの読み取り専用来歴メタ */
export const runwaySourceSchema = z.object({
    model: z.string(),
    resolution: z.string(),
    ratio: z.string(),
    duration: z.number().nonnegative(),
    hasAudio: z.boolean(),
    mode: z.enum(['runway-unlimited', 'runway-credits']).optional(),
    taskId: z.string(),
    assetId: z.string(),
    createdAt: z.string(),
    conversion: z.string().optional(),
});
export const takeSchema = z.object({
    id: z.string().uuid(), version: z.number().int().nonnegative(), number: z.number().int().positive(),
    groupID: z.string().uuid().optional(), groupIndex: z.number().int().min(1).max(4).optional(), groupSize: z.number().int().min(1).max(4).optional(),
    status: z.enum(['reserved', 'queued', 'preparing', 'submitting', 'generating', 'completed', 'failed', 'deleted']),
    clientRequestId: z.string().uuid().optional(), approvalRequestId: z.string().uuid().optional(),
    origin: z.enum(['generated', 'manual']), engine: engineSchema.optional(),
    runwaySource: runwaySourceSchema.optional(),
    sentPrompt: z.string().optional(), sentReferences: z.array(referenceSchema).optional(),
    file: fileSchema.optional(), tile: fileSchema.optional(),
    pendingImport: z.object({
        name: z.string().regex(/^Take\d+[^/\\]*\.(mp4|mov|png|jpg|webp)$/i),
        temporary: z.string().regex(/^\.r2vtmp-[0-9a-f-]{36}\.(mp4|image)$/i),
        sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive(),
    }).optional(),
    job: z.object({
        engineJobId: z.string().optional(), draftVideoID: z.string().optional(), draftExpiresAt: z.number().int().optional(), submittedAt: z.string().optional(), completedAt: z.string().optional(),
        providerCompletedAt: z.string().optional(), resultAvailableAt: z.string().optional(),
        connection: z.object({ baseUrl: z.string().url(), apiKeyFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).optional(),
        isChargeUncertain: z.boolean().optional(),
        engineStatus: z.enum(['queued', 'running']).optional(), queuePosition: z.number().int().nonnegative().optional(),
        progress: z.number().min(0).max(1).optional(),
        error: z.object({ step: z.string(), message: z.string(), screenshot: z.string().optional() }).optional(),
    }).optional(),
    queueKey: z.string().optional(),
    cost: z.object({
        billingID: z.string().optional(),
        estimatedJpy: z.number(), credits: z.number().optional(), usd: z.number().optional(), tokens: z.number().optional(),
        fxRate: z.number(), fxDate: z.string(), actualJpy: z.number().optional(),
        fxSource: z.enum(['api', 'cache', 'default']).optional(), fxFetchedOn: z.string().optional(), note: z.string().optional(),
        referenceVideoSeconds: z.number().optional(),
        usage: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
    // isAutoPolicy は、人の都度の承認ではなくセッションの自律生成ポリシーの枠内で投入したことを表す
    approval: z.object({ approvedAt: z.string(), estimateJpy: z.number(), via: z.enum(['ui', 'mcp']), isAutoPolicy: z.boolean().optional() }).optional(),
    // 生成完了後に画面で人間がまだ一度も確認していないテイクか (確認後に削除する)
    isUnviewed: z.boolean().optional(),
    draftOf: z.string().uuid().optional(), ratings: ratingsSchema, memo: z.string(), agentMemo: z.string().default(''), createdAt: z.string(),
    // カットの不変条件 (連続・重複なし) は手編集で作品を開けなくしないよう読み込み時には検査せず、ratings.ts の validateTakeCutsInvariants で書き込み前に検査する
    cuts: z.array(takeCutSchema).optional(),
    cutsAnalysis: takeCutsAnalysisSchema.optional(),
    // 動画の全体評価を人間が手動で固定したか。未記録 (undefined) を旧データの判別に使うため既定値を持たせない
    isVideoRatingManual: z.boolean().optional(),
    // 人間と AI が同じ欄へ書き込んでいた改修前の全体評価か。人間の教師データから除外する
    isLegacyRating: z.boolean().optional(),
    // AI の全体評価。人間の ratings とは別に記録し、video は cuts[].agentRating から算出する
    agentRatings: ratingsSchema.optional(),
    // このテイクに適用する事前検品ルーブリックの版 (sessionQcCriteriaVersionSchema の version)
    qcCriteriaVersion: z.number().int().positive().optional(),
    // このテイクを生成した時点の設計意図の版 (sessionDesignIntentVersionSchema の version)
    designIntentVersion: z.number().int().positive().optional(),
}).refine((take) => take.origin === 'manual' || take.engine !== undefined, '生成テイクのエンジン設定がありません。')
    .transform((take) => {
        // 手動追加には生成元がないため、既存の記録に混入した設定も読み出し時に外す
        if (take.origin === 'manual') delete take.engine;
        // 古い記録も含め、失敗が確定したテイクに生成中の状態や進捗を表示しない
        if (take.status === 'failed' && take.job) {
            delete take.job.engineStatus;
            delete take.job.queuePosition;
            delete take.job.progress;
        }
        return take;
    });
export const projectSchema = z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), description: z.string().optional(), createdAt: z.string(),
});
const undoSchema = z.object({
    id: z.string().uuid().optional(),
    // 誰の操作か。actor の記録より前の履歴は人間の操作として扱う
    actor: z.enum(['human', 'agent']).default('human'),
    // takes[].ratings は評価の取り消しの旧形式で、新しい評価の操作は takeRatingChanges に記録する
    takes: z.array(z.object({
        id: z.string().uuid(), ratings: ratingsSchema.partial().optional(),
        file: fileSchema.optional(), tile: fileSchema.optional(),
    })).default([]),
    cutChanges: z.array(z.object({
        takeId: z.string().uuid(),
        cutId: z.string().min(1),
        previousRating: cutRatingSchema,
        contentFingerprint: z.string().optional(),
    })).optional(),
    takeRatingChanges: z.array(z.object({
        takeId: z.string().uuid(),
        previousRatings: ratingsSchema.partial(),
        previousIsVideoRatingManual: z.boolean().optional(),
        previousIsLegacyRating: z.boolean().optional(),
        contentFingerprint: z.string().optional(),
    })).optional(),
});
export const blockSchema = z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), content: blockContentSchema, updatedAt: z.string(),
});
/** セッション単位の自律生成ポリシー。提供元 (エンジン ID) ごとに上限を宣言する */
export const autoPolicySchema = z.object({
    enabled: z.boolean(),
    providers: z.record(z.string(), z.object({
        enabled: z.boolean(),
        maxTakes: z.number().int().nonnegative().nullable(),
        maxCredits: z.number().nonnegative().nullable(),
        maxJpy: z.number().nonnegative().nullable(),
    })),
});
// 改修前の動画テイクの全体評価は、手動で固定した旧形式の評価として読み出す
// 改修前は MCP の評価操作が人間と AI の評価を同じ ratings.video へ書き込んでいたため、既存の星を消さずに残しつつ人間の教師データから区別する
export const sessionSchema = z.preprocess((value) => {
    if (typeof value !== 'object' || value === null || !('takes' in value) || !Array.isArray(value.takes)) return value;
    // 画像のセッションはテイク単位の評価のままなので移行しない (kind の省略は動画)
    if ('kind' in value && value.kind !== undefined && value.kind !== 'video') return value;
    return {
        ...value,
        takes: value.takes.map((take: unknown) => {
            // isVideoRatingManual を一度でも記録したテイクは改修後のデータなので触らない
            if (typeof take !== 'object' || take === null || 'isVideoRatingManual' in take && take.isVideoRatingManual !== undefined) return take;
            const ratings = 'ratings' in take ? take.ratings : undefined;
            const video = typeof ratings === 'object' && ratings !== null && 'video' in ratings ? ratings.video : null;
            return video === null || video === undefined ? take : { ...take, isVideoRatingManual: true, isLegacyRating: true };
        }),
    };
}, z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), createdAt: z.string(),
    kind: z.enum(['video', 'image']).default('video'),
    draft: compositionSchema,
    versions: z.array(z.object({ version: z.number().int().positive(), createdAt: z.string(), composition: compositionSchema, blocks: z.array(blockSchema).optional() })),
    takes: z.array(takeSchema),
    // Vコンテのどのカットのために作ったセッションか (VCon.json の cuts[].id)
    linkedCutIds: z.array(z.string().min(1)).optional(),
    // カットの範囲から作ったセッションで、参照動画の中での各カットの区間 (秒)。テイクをカットへ当て込むときに使う
    cutTimings: z.array(z.object({ cutId: z.string().min(1), inSec: z.number().nonnegative(), outSec: z.number().positive() })).optional(),
    autoPolicy: autoPolicySchema.optional(),
    runway: z.object({ sessionUrl: z.string().url(), pendingTakeID: z.string().uuid().optional() }).optional(),
    identityRepair: z.object({ previousID: z.string().uuid(), repairedAt: z.string(), reason: z.string() }).optional(),
    qcCriteria: sessionQcCriteriaSchema.optional(),
    designIntent: sessionDesignIntentSchema.optional(),
    // 取り消す前の値だけを残し、現在の採否はファイルの置き場所から求める
    undo: z.preprocess((value) => value && !Array.isArray(value) ? [value] : value, z.array(undoSchema).max(10).optional()),
}));
export const folderSchema = z.object({
    schemaVersion: z.literal(1), files: z.array(z.object({
        identity: identitySchema, name: z.string(), description: z.string().optional(),
        derivedFrom: z.object({
            identity: identitySchema, name: z.string(),
            // cut_export はテイクのカットの単体書き出し、previs は 3D プリビズのショットの描画
            tool: z.enum(['ben3-image', 'rmbg-image', 'anime-matte-image', 'color-deburn-image', 'anime-dehalo-image', 'ben3-video', 'rmbg-video', 'anime-dehalo-video', 'matanyone', 'sam-cutout', 'tile', 'grid', 'cut_export', 'previs']),
            settings: z.record(z.string(), z.unknown()), createdAt: z.string(),
        }).optional(),
    })),
});
export type FileIdentity = z.infer<typeof identitySchema>;
export type Composition = z.infer<typeof compositionSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type Take = z.infer<typeof takeSchema>;
export type Folder = z.infer<typeof folderSchema>;
export type PromptBlock = z.infer<typeof blockSchema>;
export type AutoPolicy = z.infer<typeof autoPolicySchema>;
export type Reference = z.infer<typeof referenceSchema>;
export type Ratings = z.infer<typeof ratingsSchema>;
export type CutRating = z.infer<typeof cutRatingSchema>;
export type TakeCut = z.infer<typeof takeCutSchema>;
export type TakeCutsAnalysis = z.infer<typeof takeCutsAnalysisSchema>;
export type AgentCutReviewEntry = z.infer<typeof agentCutReviewEntrySchema>;
export type SessionQcCriteriaVersion = z.infer<typeof sessionQcCriteriaVersionSchema>;
export type SessionDesignIntentVersion = z.infer<typeof sessionDesignIntentVersionSchema>;
export type UndoEntry = NonNullable<Session['undo']>[number];

/** 複製・削除をまたいで、同じ生成の課金を識別する。
 * @param take 計上するテイク
 * @returns 提供元とジョブ ID、受付前は元のテイク ID
 */
export function generationBillingID(take: Take): string {
    return take.cost?.billingID ?? JSON.stringify([take.engine?.engineId, take.job?.engineJobId ?? take.id]);
}

/** 同じ投入で作るテイクを返す。動画と手動追加は1件だけになる。
 * @param session テイクを含むセッション
 * @param take 起点のテイク
 * @returns 同じ組のテイク
 */
export function generationGroup(session: Pick<Session, 'takes'>, take: Take): Take[] {
    return take.groupID ? session.takes.filter((item) => item.groupID === take.groupID) : [take];
}

// ---- Vコンテ・3D ワールド・キャラクター (03_Previs と Library/Characters の正本) ----

const vector3Schema = z.tuple([z.number(), z.number(), z.number()]);
const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, '色は #RRGGBB で指定してください。');
const poseSchema = z.enum(['stand', 'sit', 'walk', 'wave', 'point']);
const transitionSchema = z.enum(['cut', 'fade', 'dissolve']);
/** 作品フォルダからの相対パス (例: 04_Media/Music/song.mp3) */
const projectFileSchema = relativePathSchema;

/** Library/Characters/<キャラクター>/Character.json */
export const characterSchema = z.object({
    schemaVersion: z.literal(1),
    name: z.string().min(1),
    heightCm: z.number().positive().max(400).default(160),
    headRatio: z.number().positive().max(20).default(6.5),
    color: hexColorSchema.default('#e2b857'),
    description: z.string().default(''),
});

/** キャラクターの部分更新用スキーマ (省略した項目を既定値で上書きしないため default を持たない) */
export const characterPatchSchema = z.object({
    heightCm: z.number().positive().max(400).optional(),
    headRatio: z.number().positive().max(20).optional(),
    color: hexColorSchema.optional(),
    description: z.string().optional(),
});

/** Vコンテのキーフレームと 3D プリビズのショットが共有するカメラの設定 */
const vconCameraSchema = z.object({
    position: vector3Schema,
    target: vector3Schema,
    // 35mm 判換算の焦点距離
    fovMm: z.number().min(10).max(300),
    fStop: z.number().min(1.4).max(22),
    focusDistance: z.number().nonnegative(),
    bokehStrength: z.number().nonnegative(),
    exposureEv: z.number(),
    lensShiftY: z.number(),
    panFocus: z.boolean(),
    roll: z.number().default(0),
    aspect: z.number().positive().default(16 / 9),
    verticalCorrection: z.boolean().default(false),
    clipNear: z.number().positive().default(0.05),
});
/** 3D プリビズのショットのカメラ。保存と読み込みで正確に再現できない内部値 (lensShiftY) は持たない */
export const previsCameraSchema = vconCameraSchema.omit({ lensShiftY: true });
/** ワールドの基本配置に対する姿勢の上書き。キーはワールドのオブジェクト ID かキャラクターの配置 ID */
const objectOverridesSchema = z.record(z.string(), z.object({
    position: vector3Schema,
    rotation: vector3Schema,
    scale: vector3Schema.optional(),
    headYaw: z.number().optional(),
    headPitch: z.number().optional(),
    pose: poseSchema.optional(),
}));

/** 03_Previs/Worlds/<ワールド>/World.json の1つのカメラアングル */
export const previsShotSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    camera: previsCameraSchema,
    objects: objectOverridesSchema.default({}),
    output: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
    // 深度画像はカメラからの距離 [nearMeters, farMeters] を線形に正規化する
    depth: z.object({
        nearMeters: z.number().nonnegative(),
        farMeters: z.number().positive(),
        // 床を深度画像から除くか
        excludeFloor: z.boolean().default(false),
    }).refine((depth) => depth.nearMeters < depth.farMeters, '深度の手前の距離は奥の距離より小さくしてください。'),
    // 最後に描画した結果。パスは作品フォルダからの相対パスで、signature は描画に使った設定の要約
    outputs: z.object({
        colorPath: relativePathSchema.optional(),
        depthPath: relativePathSchema.optional(),
        revision: z.number().int().positive(),
        signature: z.string(),
        renderedAt: z.string(),
    }).optional(),
    updatedAt: z.string(),
});

/** 03_Previs/Worlds/<ワールド>/World.json */
export const worldSchema = z.object({
    schemaVersion: z.literal(1),
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().default(''),
    ambientLight: z.object({ intensity: z.number().nonnegative(), color: hexColorSchema }).default({ intensity: 0.6, color: '#ffffff' }),
    sunDirection: vector3Schema.default([0.5, 1, 0.3]),
    defaultOverrideColor: hexColorSchema.default('#d4d7dc'),
    useFlatPrevisShading: z.boolean().default(true),
    objects: z.array(z.object({
        id: z.string().min(1),
        name: z.string(),
        kind: z.enum(['glb', 'box', 'cylinder', 'plane', 'sphere']),
        // ワールドのフォルダからの相対パス (例: Assets/chair.glb)
        assetPath: relativePathSchema.optional(),
        dimensions: vector3Schema.optional(),
        position: vector3Schema,
        rotation: vector3Schema,
        scale: vector3Schema,
        color: hexColorSchema.optional(),
        // 床として扱い、深度画像で床を除く指定のときに隠すか
        isFloor: z.boolean().optional(),
    }).refine((object) => object.kind !== 'glb' || object.assetPath !== undefined, '.glb のオブジェクトには assetPath を指定してください。')).default([]),
    characters: z.array(z.object({
        id: z.string().min(1),
        characterName: z.string().min(1),
        position: vector3Schema,
        rotationY: z.number(),
        headYaw: z.number().default(0),
        headPitch: z.number().default(0),
        pose: poseSchema.default('stand'),
    })).default([]),
    // 作品ごとのキャラクターの外観の上書き。VCon.json を使わずにワールドだけで同じ頭身で描画するために持つ
    characterOverrides: z.record(z.string(), characterPatchSchema).default({}),
    // ショットの ID の重複は、MCP の入力 (worldSchema.omit) を壊さないよう書き込み時に検査する
    shots: z.array(previsShotSchema).default([]),
});

/** カット内のキーフレーム (この時刻の状態を固定し、次のキーフレームまで補間または保持する) */
export const vconFrameSchema = z.object({
    id: z.string().min(1),
    offsetSec: z.number().nonnegative(),
    easing: z.enum(['linear', 'ease-in-out', 'ease-in', 'ease-out', 'quick']).default('linear'),
    camera: vconCameraSchema.optional(),
    // キーはワールドのオブジェクト ID かキャラクターの配置 ID
    objects: objectOverridesSchema.optional(),
    layers2d: z.array(z.object({
        id: z.string().min(1),
        filePath: projectFileSchema,
        identity: identitySchema.optional(),
        // キャンバス中央を原点とした画像中心の相対位置 (%)。y は下向きが正
        x: z.number(),
        y: z.number(),
        // キャンバス幅を基準にした表示倍率 (1.0 でキャンバス内に収まる基準サイズ)
        scale: z.number().positive(),
        rotationDeg: z.number(),
        opacity: z.number().min(0).max(1),
        zIndex: z.number().int(),
    })).optional(),
    canvasBg: z.enum(['black', 'white']).optional(),
});

/** カットの入力の形。既定値を持たない項目だけで組み、部分更新 (.partial()) で省略した項目が既定値に戻らないようにする
 * (Zod 4 では optional の内側の default も適用されるため、既定値は vconCutSchema の変換で補う)
 */
export const vconCutBaseSchema = z.object({
    id: z.string().min(1),
    title: z.string().optional(),
    durationSec: z.number().positive().max(600),
    sceneDescription: z.string().optional(),
    dialogues: z.array(z.object({
        id: z.string().min(1), speaker: z.string(), text: z.string(),
        offsetSec: z.number().nonnegative(), durationSec: z.number().positive(),
    })).optional(),
    transitionIn: transitionSchema.optional(),
    transitionOut: transitionSchema.optional(),
    transitionDurationSec: z.number().nonnegative().optional(),
    mode: z.enum(['blank', 'text', '2d', '3d', 'video']).optional(),
    worldId: z.string().optional(),
    frames: z.array(vconFrameSchema).optional(),
    videoSource: z.object({
        filePath: projectFileSchema,
        identity: identitySchema.optional(),
        inSec: z.number().nonnegative(),
        outSec: z.number().positive(),
        muted: z.boolean().default(false),
    }).refine((source) => source.outSec > source.inSec, '動画の終了位置は開始位置より後にしてください。').optional(),
    linkedSessionIds: z.array(z.string().uuid()).optional(),
    selectedTakeRef: z.object({ sessionId: z.string().uuid(), takeId: z.string().uuid() }).optional(),
});
export const vconCutSchema = vconCutBaseSchema.transform((cut) => {
    // 先頭の楔 (offsetSec = 0) は必須で、楔は時刻順に並べる
    const frames = [...cut.frames ?? []].sort((left, right) => left.offsetSec - right.offsetSec);
    if (frames[0]?.offsetSec !== 0) frames.unshift({ id: `${cut.id}-f0`, offsetSec: 0, easing: 'linear' });
    return {
        ...cut, frames,
        title: cut.title ?? '', sceneDescription: cut.sceneDescription ?? '', dialogues: cut.dialogues ?? [],
        transitionIn: cut.transitionIn ?? 'cut', transitionOut: cut.transitionOut ?? 'cut', transitionDurationSec: cut.transitionDurationSec ?? 0.5,
        mode: cut.mode ?? 'text', linkedSessionIds: cut.linkedSessionIds ?? [],
    };
});

/** カットへ紐づく独立した完成動画アイテム (キーフレームを持たず、切り出し区間とカット内配置位置を管理する) */
export const vconVideoItemSchema = z.object({
    id: z.string().min(1),
    cutId: z.string().min(1),
    // 所属カットの先頭からの配置開始オフセット (秒)
    offsetInCutSec: z.number().nonnegative().default(0),
    filePath: projectFileSchema,
    identity: identitySchema.optional(),
    // 元動画の切り出し開始・終了位置 (秒)
    inSec: z.number().nonnegative(),
    outSec: z.number().positive(),
    // 元動画の総尺 (秒)。タイムライン上の右トリム上限の判定に使う
    sourceDurationSec: z.number().positive().optional(),
    muted: z.boolean().default(false),
    // 音量 (%)。100 で元の音量
    volume: z.number().nonnegative().max(400).default(100),
    label: z.string().optional(),
    takeRef: z.object({ sessionId: z.string().uuid(), takeId: z.string().uuid() }).optional(),
}).refine((item) => item.outSec > item.inSec, '動画アイテムの終了位置は開始位置より後にしてください。');

export const vconSchema = z.object({
    schemaVersion: z.literal(1),
    fps: z.number().int().positive().max(120).default(24),
    resolution: z.object({
        width: z.number().int().positive().refine((value) => value % 2 === 0, '解像度の幅は偶数にしてください。'),
        height: z.number().int().positive().refine((value) => value % 2 === 0, '解像度の高さは偶数にしてください。'),
    }).default({ width: 1280, height: 720 }),
    bpm: z.number().positive().nullable().default(null),
    bpmOffsetSec: z.number().default(0),
    audioTracks: z.array(z.object({
        id: z.string().min(1),
        filePath: projectFileSchema,
        identity: identitySchema.optional(),
        label: z.string().default(''),
        // タイムライン上の開始位置と、素材の中の使う範囲
        startSec: z.number().nonnegative(),
        inSec: z.number().nonnegative(),
        outSec: z.number().positive(),
        // 音量 (%)。100 で元の音量
        volume: z.number().nonnegative().max(400).default(100),
        fadeInSec: z.number().nonnegative().default(0),
        fadeOutSec: z.number().nonnegative().default(0),
        muted: z.boolean().default(false),
    }).refine((track) => track.outSec > track.inSec, '音声の終了位置は開始位置より後にしてください。')).default([]),
    cuts: z.array(vconCutSchema).default([]),
    videoItems: z.array(vconVideoItemSchema).default([]),
    characterOverrides: z.record(z.string(), z.object({
        heightCm: z.number().positive().max(400).optional(),
        headRatio: z.number().positive().max(20).optional(),
        color: hexColorSchema.optional(),
        description: z.string().optional(),
    })).default({}),
}).refine((vcon) => new Set(vcon.cuts.map((cut) => cut.id)).size === vcon.cuts.length, 'カットの ID が重複しています。')
    .refine((vcon) => new Set(vcon.videoItems.map((item) => item.id)).size === vcon.videoItems.length, '動画アイテムの ID が重複しています。');

export type Character = z.infer<typeof characterSchema>;
export type World = z.infer<typeof worldSchema>;
export type PrevisCamera = z.infer<typeof previsCameraSchema>;
export type PrevisShot = z.infer<typeof previsShotSchema>;
export type VCon = z.infer<typeof vconSchema>;
export type VConCut = z.infer<typeof vconCutSchema>;
export type VConFrame = z.infer<typeof vconFrameSchema>;
export type VConVideoItem = z.infer<typeof vconVideoItemSchema>;
