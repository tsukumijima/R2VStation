/**
 * 投入の応答が失われ、エンジンが受け付けたか分からないまま止まっているテイクか
 *
 * サーバーは二重課金を避けるため、このテイクを自動では投入し直さず、投入中のまま止める。
 * セッション一覧の「生成中」の判定 (サーバー) と、テイクの表示 (画面) の両方で使う。
 *
 * @param take テイクの状態とジョブ
 * @returns 止まっていれば true
 */
export function isSubmissionUnknown(take: { status: string; job?: { error?: { step?: string } } }): boolean {
    return take.status === 'submitting' && take.job?.error?.step === 'submit-unknown';
}

/** 受付済みの結果だけを取得し直せるかを判定する。
 * @param take テイクの状態とジョブ
 * @returns 生成を追加せず取得を再開できる場合は true
 */
export function isRetrievalFailure(take: { status: string; job?: { engineJobId?: string; error?: { step?: string } } }): boolean {
    return take.status === 'failed' && Boolean(take.job?.engineJobId) && ['poll', 'download', 'import', 'retrieve'].includes(take.job?.error?.step ?? '');
}

/** 提供元で確認した ID を使って受付不明から回収できるかを判定する。
 * @param engineId 生成に使ったエンジン
 * @returns 履歴から取得を再開できる場合は true
 */
export function supportsManualReceipt(engineId?: string): boolean {
    return ['modelark', 'fal', 'runway-unlimited', 'runway-credits'].includes(engineId ?? '');
}
