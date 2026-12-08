import { z } from 'zod';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Operations, SessionView } from '~/.server/operations';

/**
 * UUID の文字列。
 * z.string().uuid() は JSON Schema に長い正規表現の pattern を展開し、MCP のツール定義のトークン数を押し上げるため、検証を refine に移して JSON Schema には出さない。
 * Antigravity の ACP はツール定義の合計が 20,000 トークンを超えると大きいツールから無効化する (google-antigravity/antigravity-cli#1530)。
 */
export const uuidString = z.string().refine((value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value), 'UUID の形式が正しくありません。');
/** 整数。z.number().int() は JSON Schema に安全な整数の範囲 (±9007199254740991) を展開するため、uuidString と同じく検証を refine に移す */
export const integerInput = z.number().refine(Number.isInteger, '整数で指定してください。');
export const sessionInput = { projectID: uuidString, sessionID: uuidString };
export const takeIDsInput = z.array(uuidString).min(1);
// 既定値は JSON Schema の default に出さず page() の既定値で補い、ツール定義を軽く保つ
export const pageInput = {
    offset: integerInput.min(0).optional(),
    limit: integerInput.min(1).max(50).optional(),
};
export const readOnly = { readOnlyHint: true };
export const pathNote = 'パスは作品フォルダからのパス (02_Reference/...) と、作品ルートからのパス (作品フォルダ名/... や Library/...) のどちらでも指定できます。';

/**
 * 知らない引数を黙って捨てずに断る入力スキーマを作る。
 * 廃止した引数 (composition など) を渡す古い手順のまま呼ばれたとき、その引数を無視して保存済みの下書きで課金のある投入へ進まないようにする。
 * JSON Schema には additionalProperties: false が1つ増えるだけなので、課金と下書きに関わるツールに使う。
 * @param shape 入力の各引数のスキーマ
 * @param hint 知らない引数を受け取ったときに添える次の一手
 * @returns 知らない引数を断る入力スキーマ
 */
export function strictInput<Shape extends z.ZodRawShape>(shape: Shape, hint: string) {
    return z.strictObject(shape, {
        error: (issue) => issue.code === 'unrecognized_keys' ? `${issue.keys.join('・')} は指定できません。${hint}` : undefined,
    });
}

/**
 * 値をスキーマに沿ってたどり、スキーマにないキーがあれば、そのパスと使えるキーを添えて断る。
 * Zod の object は既定で知らないキーを黙って捨てるため、camera.focalLength のような書き間違いが既定値のまま保存されるのを防ぐ。
 * @param schema 値の形を表すスキーマ
 * @param value 受け取った値
 * @param label 失敗の理由に添えるパスの先頭 (引数名)
 */
export function assertKnownKeys(schema: z.ZodType, value: unknown, label: string): void {
    // 省略可能・既定値・null 可・変換の前の形をたどり、中の object・配列・連想配列を調べる
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) return assertKnownKeys(schema.unwrap() as z.ZodType, value, label);
    if (schema instanceof z.ZodPipe) return assertKnownKeys(schema.in as z.ZodType, value, label);
    if (schema instanceof z.ZodArray && Array.isArray(value)) {
        value.forEach((item, index) => assertKnownKeys(schema.element as z.ZodType, item, `${label}[${index}]`));
        return;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    if (schema instanceof z.ZodRecord) {
        for (const [key, item] of Object.entries(value)) assertKnownKeys(schema.valueType as z.ZodType, item, `${label}.${key}`);
        return;
    }
    if (!(schema instanceof z.ZodObject)) return;
    const shape = schema.shape as Record<string, z.ZodType>;
    const unknownKeys = Object.keys(value).filter((key) => !(key in shape));
    if (unknownKeys.length > 0) throw new Error(`${unknownKeys.map((key) => `${label}.${key}`).join('・')} は指定できません。${label} に使えるキー: ${Object.keys(shape).join('・')}`);
    for (const [key, item] of Object.entries(value)) assertKnownKeys(shape[key], item, `${label}.${key}`);
}

/**
 * MCP の入力スキーマを軽くするために緩く受け取った値を、ツールの中で厳密なスキーマで検証する。
 * @param schema 厳密なスキーマ
 * @param value 受け取った値
 * @param label 失敗の理由に添える引数名
 * @returns 検証した値
 */
export function parseInput<Schema extends z.ZodType>(schema: Schema, value: unknown, label: string): z.output<Schema> {
    const result = schema.safeParse(value);
    if (!result.success) throw new Error(`${label} の指定が正しくありません。\n${z.prettifyError(result.error)}`);
    return result.data;
}

/** ツールの登録関数が共有する、1回の MCP リクエストの文脈 */
export type McpToolContext = {
    server: McpServer;
    operations: Operations;
    /** MCP の initialize で受け取ったクライアント名 (inspect_media の警告に添える) */
    clientName?: string;
    /** クライアントが動画と音声をモデルへ渡せるか (inspect_media の動画と review_take の音声の評価の可否に使う) */
    canViewVideo: boolean;
    /** 作品ルートからのパスに、作品フォルダからのパスを添える */
    pathsOf: (projectID: string, rootPath: string) => Promise<{ path: string; rootPath: string }>;
};

/** 一覧を指定範囲で切り出し、総件数と続きの取得位置を返す。
 * @param items 絞り込み済みの一覧
 * @param offset 取得開始位置 (既定は先頭)
 * @param limit 最大件数 (既定は20件)
 * @returns 総件数、次の取得位置、指定範囲の要素
 */
export function page<T>(items: T[], offset = 0, limit = 20) {
    const nextOffset = offset + limit < items.length ? offset + limit : null;
    return { total: items.length, returned: items.slice(offset, offset + limit).length, nextOffset, items: items.slice(offset, offset + limit) };
}

/** 操作結果を JSON 形式の MCP テキスト応答に変換する。
 * @param value 操作結果
 * @returns MCP のテキスト応答
 */
export function textResult(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

/** 参照の並びに、種類ごとの番号 (@Image 1 など) と現在の場所・見つからない理由を添える。
 * @param session セッション
 * @returns 番号付きの参照の並び
 */
export function numberedReferences(session: SessionView) {
    const numbers = { image: 0, video: 0, audio: 0 };
    return session.draft.references.map((reference) => {
        const number = ++numbers[reference.kind];
        const label = `@${{ image: 'Image', video: 'Video', audio: 'Audio' }[reference.kind]} ${number}`;
        return { ...reference, number, label, ...session.referenceAvailability.find((item) => item.refId === reference.refId) };
    });
}

/** テイクのカット境界のシグネチャ (各カットの "id:startFrame-endFrame") を作る。review_take の照合に使う。
 * @param cuts テイクのカット
 * @returns カット境界のシグネチャ
 */
export function cutSignatureOf(cuts: { id: string; startFrame: number; endFrame: number }[]): string[] {
    return cuts.map((cut) => `${cut.id}:${cut.startFrame}-${cut.endFrame}`);
}
