import type { AutoPolicy, Session, Take } from '~/.server/schema';

export type AutoPolicyUsage = {
    engineId: string;
    takes: number;
    credits: number;
    jpy: number;
};
export type AutoPolicyRemaining = { takes: number | null; credits: number | null; jpy: number | null };
export type AutoPolicyDecision =
    | { isAllowed: true; usage: AutoPolicyUsage; remaining: AutoPolicyRemaining }
    | { isAllowed: false; reason: string; usage: AutoPolicyUsage; remaining: AutoPolicyRemaining };

/** セッション未設定時の既定の自律生成ポリシー。Runway Unlimited のみ無制限で許可する。
 * @returns 既定の自律生成ポリシー
 */
export function defaultAutoPolicy(): AutoPolicy {
    return {
        enabled: true,
        providers: {
            'runway-unlimited': { enabled: true, maxTakes: null, maxCredits: null, maxJpy: null },
        },
    };
}

/** 生成として枠を消費したテイクか判定する。
 * 投入前の取り消しと承認待ちの予約は数えず、投入後に失敗・削除したテイクは課金済みの可能性があるので数える。
 * @param take 判定するテイク
 * @returns 枠を消費していれば true
 */
export function isPolicyCountedTake(take: Take): boolean {
    if (take.origin !== 'generated' || !take.engine) return false;
    // 参照のアップロード中も、待ち行列へ登録した時点で確保した枠を使い続ける
    if (['queued', 'preparing', 'submitting', 'generating', 'completed'].includes(take.status)) return true;
    return (take.status === 'failed' || take.status === 'deleted') && (take.job?.submittedAt !== undefined || take.job?.engineJobId !== undefined);
}

/** セッション内の、提供元ごとの消費量 (未完了分を含む) を集計する。
 * @param session セッションの正本
 * @param engineId 集計する提供元
 * @returns 生成本数・クレジット・円額
 */
export function autoPolicyUsage(session: Pick<Session, 'takes'>, engineId: string): AutoPolicyUsage {
    const usage: AutoPolicyUsage = { engineId, takes: 0, credits: 0, jpy: 0 };
    for (const take of session.takes) {
        if (take.engine?.engineId !== engineId || !isPolicyCountedTake(take)) continue;
        usage.takes++;
        // 画像の組は見積もりを先頭のテイクだけが持つので、金額は持っているテイクから足す
        if (take.cost) {
            usage.credits += take.cost.credits ?? 0;
            usage.jpy += take.cost.actualJpy ?? take.cost.estimatedJpy;
        }
    }
    return usage;
}

/** 上限から残りの枠を求める。上限なしの項目は null を返す。
 * @param limits 提供元の上限
 * @param usage 現在の消費量
 * @returns 残りの枠
 */
function remainingOf(limits: AutoPolicy['providers'][string] | undefined, usage: AutoPolicyUsage): AutoPolicyRemaining {
    return {
        takes: limits?.maxTakes == null ? null : Math.max(0, limits.maxTakes - usage.takes),
        credits: limits?.maxCredits == null ? null : Math.max(0, limits.maxCredits - usage.credits),
        jpy: limits?.maxJpy == null ? null : Math.max(0, limits.maxJpy - usage.jpy),
    };
}

/** 残りの枠を利用者が読める文にする。
 * @param remaining 残りの枠
 * @returns 「残り 2本・約 ¥340」のような文。上限がなければ「上限なし」
 */
export function describeRemaining(remaining: AutoPolicyRemaining): string {
    const parts = [
        remaining.takes === null ? undefined : `${remaining.takes}本`,
        remaining.credits === null ? undefined : `${Math.floor(remaining.credits)}クレジット`,
        remaining.jpy === null ? undefined : `約${Math.floor(remaining.jpy)}円`,
    ].filter((part) => part !== undefined);
    return parts.length ? `残りは${parts.join('・')}です。` : '上限は設定されていません。';
}

/** 今回の投入がセッションの自律生成ポリシーの枠に収まるか判定する。
 * @param session セッションの正本 (autoPolicy とテイク)
 * @param engineId 投入先の提供元
 * @param request 今回の投入で増える本数・クレジット・円額
 * @param providerLabel 理由の文に出す提供元の名前
 * @returns 投入できるか、できない理由と残りの枠
 */
export function evaluateAutoPolicy(session: Pick<Session, 'takes' | 'autoPolicy'>, engineId: string, request: { takes: number; credits: number; jpy: number }, providerLabel = engineId): AutoPolicyDecision {
    const policy = session.autoPolicy ?? defaultAutoPolicy();
    const usage = autoPolicyUsage(session, engineId);
    const limits = policy.providers[engineId];
    const remaining = remainingOf(limits, usage);
    // ポリシーがない・無効・提供元が許可されていないときは、人の承認を経る通常の生成を案内する
    if (!policy.enabled) return { isAllowed: false, reason: 'このセッションでは自律生成が有効になっていません。セッションの自律生成の設定を有効にするか、画面で見積もりを確認して生成してください。', usage, remaining };
    if (!limits?.enabled) return { isAllowed: false, reason: `このセッションの自律生成では ${providerLabel} が許可されていません。自律生成の設定で ${providerLabel} を有効にしてください。`, usage, remaining };
    const exceeded: string[] = [];
    if (limits.maxTakes !== null && usage.takes + request.takes > limits.maxTakes) exceeded.push(`生成本数 (上限${limits.maxTakes}本、使用済み${usage.takes}本、今回${request.takes}本)`);
    if (limits.maxCredits !== null && usage.credits + request.credits > limits.maxCredits) exceeded.push(`クレジット (上限${limits.maxCredits}、使用済み${usage.credits}、今回${request.credits})`);
    if (limits.maxJpy !== null && usage.jpy + request.jpy > limits.maxJpy) exceeded.push(`金額 (上限${limits.maxJpy}円、使用済み約${Math.ceil(usage.jpy)}円、今回約${Math.ceil(request.jpy)}円)`);
    if (exceeded.length) return { isAllowed: false, reason: `${providerLabel} の自律生成の上限を超えるため投入できません。超える項目: ${exceeded.join('・')}。${describeRemaining(remaining)}`, usage, remaining };
    return { isAllowed: true, usage, remaining };
}
