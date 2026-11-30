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
