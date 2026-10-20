import { z } from 'zod';

const relativePathSchema = z.string().min(1).refine((value) =>
    !/^[\\/]|^[a-z]:/i.test(value) && !value.split(/[/\\]/).includes('..'),
'作品フォルダ内の相対パスを指定してください。');
export const identitySchema = z.object({
    ino: z.string(), dev: z.string(), size: z.number().nonnegative(), fingerprint: z.string(),
});
export const engineSchema = z.object({
    engineId: z.enum(['modelark', 'runway-unlimited', 'runway-credits', 'fal', 'openai', 'google']),
    model: z.enum(['seedance-2.5', 'seedance-2.0', 'h3', 'minimax/h3/reference-to-video', 'minimax/h3-max/reference-to-video', 'minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-lite-image']),
    resolution: z.string(), ratio: z.string(), duration: z.number().default(0),
    generateAudio: z.boolean().default(false), draft: z.boolean().default(false),
    imageCount: z.union([z.literal(1), z.literal(2), z.literal(4)]).optional(),
    quality: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
});
export const referenceSchema = z.object({
    refId: z.string().uuid(), identity: identitySchema, path: relativePathSchema, kind: z.enum(['image', 'video', 'audio']),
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
    video: z.union([z.literal(1), z.literal(2), z.literal(3), z.null()]),
    audio: z.union([z.literal(1), z.literal(2), z.literal(3), z.null()]),
});
export const ratingChangeSchema = ratingsSchema.partial().refine((value) => Object.keys(value).length > 0, '変更する評価を指定してください。');
const fileSchema = z.object({ name: relativePathSchema, identity: identitySchema, isIdentityPending: z.boolean().optional() });
export const takeSchema = z.object({
    id: z.string().uuid(), version: z.number().int().nonnegative(), number: z.number().int().positive(),
    groupID: z.string().uuid().optional(), groupIndex: z.number().int().min(1).max(4).optional(), groupSize: z.number().int().min(1).max(4).optional(),
    status: z.enum(['reserved', 'queued', 'submitting', 'generating', 'completed', 'failed', 'deleted']),
    origin: z.enum(['generated', 'manual']), engine: engineSchema.optional(),
    sentPrompt: z.string().optional(), sentReferences: z.array(referenceSchema).optional(),
    file: fileSchema.optional(), tile: fileSchema.optional(),
    job: z.object({
        engineJobId: z.string().optional(), submittedAt: z.string().optional(), completedAt: z.string().optional(),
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
    approval: z.object({ approvedAt: z.string(), estimateJpy: z.number(), via: z.enum(['ui', 'mcp']) }).optional(),
    draftOf: z.string().uuid().optional(), ratings: ratingsSchema, memo: z.string(), createdAt: z.string(),
}).refine((take) => take.origin === 'manual' || take.engine !== undefined, '生成テイクのエンジン設定がありません。')
    .transform((take) => {
        // 手動追加には生成元がないため、既存の記録に混入した設定も読み出し時に外す
        if (take.origin === 'manual') delete take.engine;
        return take;
    });
export const projectSchema = z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), createdAt: z.string(),
});
const undoSchema = z.object({ id: z.string().uuid().optional(), takes: z.array(z.object({
    id: z.string().uuid(), ratings: ratingsSchema.partial().optional(),
    file: fileSchema.optional(), tile: fileSchema.optional(),
})) });
export const blockSchema = z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), content: blockContentSchema, updatedAt: z.string(),
});
export const sessionSchema = z.object({
    schemaVersion: z.literal(1), id: z.string().uuid(), name: z.string(), createdAt: z.string(),
    kind: z.enum(['video', 'image']).default('video'),
    draft: compositionSchema,
    versions: z.array(z.object({ version: z.number().int().positive(), createdAt: z.string(), composition: compositionSchema, blocks: z.array(blockSchema).optional() })),
    takes: z.array(takeSchema),
    runway: z.object({ sessionUrl: z.string().url(), pendingTakeID: z.string().uuid().optional() }).optional(),
    identityRepair: z.object({ previousID: z.string().uuid(), repairedAt: z.string(), reason: z.string() }).optional(),
    // 取り消す前の値だけを残し、現在の採否はファイルの置き場所から求める
    undo: z.preprocess((value) => value && !Array.isArray(value) ? [value] : value, z.array(undoSchema).max(10).optional()),
});
export const folderSchema = z.object({
    schemaVersion: z.literal(1), files: z.array(z.object({
        identity: identitySchema, name: z.string(), description: z.string().optional(),
        derivedFrom: z.object({
            identity: identitySchema, name: z.string(),
            tool: z.enum(['rmbg-image', 'rmbg-video', 'matanyone', 'sam-cutout', 'tile', 'grid']),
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
