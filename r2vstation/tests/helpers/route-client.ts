import { UNSAFE_decodeViaTurboStream as decode } from 'react-router';


/** 画面のパスと、その loader を持つ route の ID (app/routes のファイル名) の対応 */
const routeIDs: [RegExp, string][] = [
    [/^\/$/, 'routes/_index'],
    [/^\/approvals$/, 'routes/approvals'],
    [/^\/library$/, 'routes/library'],
    [/^\/settings$/, 'routes/settings'],
    [/^\/projects\/[^/]+$/, 'routes/projects.$projectId._index'],
    [/^\/projects\/[^/]+\/materials$/, 'routes/projects.$projectId.materials'],
    [/^\/projects\/[^/]+\/vcon$/, 'routes/projects.$projectId.vcon'],
    [/^\/projects\/[^/]+\/sessions\/[^/]+$/, 'routes/projects.$projectId.sessions.$sessionId'],
    [/^\/projects\/[^/]+\/sessions\/[^/]+\/takes\/[^/]+$/, 'routes/projects.$projectId.sessions.$sessionId_.takes.$takeId'],
];

/** 画面のパスから、loader の結果を読む route の ID を求める。
 * @param pathname 画面のパス
 * @returns route の ID
 */
export function routeID(pathname: string): string {
    const entry = routeIDs.find(([pattern]) => pattern.test(pathname));
    if (!entry) throw new Error(`No route for ${pathname}`);
    return entry[1];
}

/** 画面のパスから、React Router のデータ要求の URL を作る。
 * index route への action は ?index を付けて、親の route ではなく画面の route へ届ける。
 * @param pathname 画面のパス
 * @param isAction action への要求か
 * @returns データ要求のパス
 */
function dataPath(pathname: string, isAction: boolean): string {
    const base = pathname === '/' ? '/_root.data' : pathname.replace(/\/$/, '') + '.data';
    return base + (isAction && routeID(pathname).endsWith('_index') ? '?index' : '');
}

/** action の失敗として返された応答 */
export class ActionError extends Error {
    /**
     * @param status HTTP ステータス
     * @param body 展開した応答
     */
    constructor(readonly status: number, readonly body: unknown) {
        super(`Action failed with ${status}: ${JSON.stringify(body)}`);
    }
}

/** 画面と同じデータ要求 (single fetch) で、実際のサーバーの loader と action を呼ぶ。 */
export class RouteClient {
    /**
     * @param base `http://127.0.0.1:<port>` の形の接続先
     */
    constructor(readonly base: string) {}

    /** 画面の route の loader の結果を読む。
     * 応答には親の route (root など) の結果も並ぶため、画面のパスに対応する route の ID で取り出す。
     * @param pathname 画面のパス
     * @returns loader の結果
     */
    async loader<T = any>(pathname: string): Promise<T> {
        const response = await fetch(this.base + dataPath(pathname, false));
        const decoded = (await decode(response.body!, globalThis)).value as Record<string, { data?: T; error?: unknown }>;
        if (response.status !== 200) throw new Error(`Loader ${pathname} failed with ${response.status}: ${JSON.stringify(decoded)}`);
        const entry = decoded[routeID(pathname)];
        if (!entry || entry.error !== undefined || entry.data === undefined) throw new Error(`Loader ${pathname} returned no data: ${JSON.stringify(decoded)}`);
        return entry.data;
    }

    /** 画面の応答に含まれる root loader の結果を読む。
     * @param pathname 画面のパス
     * @returns root loader の結果
     */
    async rootLoader<T = any>(pathname = '/'): Promise<T> {
        const response = await fetch(this.base + dataPath(pathname, false));
        const decoded = (await decode(response.body!, globalThis)).value as Record<string, { data?: T; error?: unknown }>;
        if (response.status !== 200) throw new Error(`Root loader ${pathname} failed with ${response.status}: ${JSON.stringify(decoded)}`);
        const entry = decoded.root;
        if (!entry || entry.error !== undefined || entry.data === undefined) throw new Error(`Root loader ${pathname} returned no data: ${JSON.stringify(decoded)}`);
        return entry.data;
    }

    /** JSON の入力で action を呼び、成功した結果を返す。
     * @param pathname 画面のパス
     * @param body action の入力
     * @returns 操作の結果
     */
    async action<T = any>(pathname: string, body: unknown): Promise<T> {
        return this.send<T>(pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }

    /** アップロード用の FormData で action を呼び、成功した結果を返す。
     * @param pathname 画面のパス
     * @param form action の入力
     * @returns 操作の結果
     */
    async formAction<T = any>(pathname: string, form: FormData): Promise<T> {
        return this.send<T>(pathname, { method: 'POST', body: form });
    }

    /** action が失敗の応答を返すことを確認し、展開した応答を返す。
     * @param pathname 画面のパス
     * @param body action の入力
     * @param status 期待する HTTP ステータス
     * @returns 展開した応答 (失敗の理由を含む)
     */
    async rejectedAction(pathname: string, body: unknown, status = 400): Promise<unknown> {
        try {
            await this.action(pathname, body);
        } catch (error) {
            if (error instanceof ActionError && error.status === status) return error.body;
            throw error;
        }
        throw new Error(`Action ${pathname} unexpectedly succeeded`);
    }

    /** action を呼び、成功した結果を取り出す。
     * @param pathname 画面のパス
     * @param init 要求の内容
     * @returns 操作の結果
     */
    private async send<T>(pathname: string, init: RequestInit): Promise<T> {
        const response = await fetch(this.base + dataPath(pathname, true), init);
        const decoded = (await decode(response.body!, globalThis)).value as { data?: { ok?: boolean; result?: T } };
        if (response.status !== 200 || decoded.data?.ok !== true) throw new ActionError(response.status, decoded);
        return decoded.data.result as T;
    }
}
