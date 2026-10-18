import { useLoaderData, useNavigate } from 'react-router';

import { ApprovalList } from '~/components/ApprovalList';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { engineUnavailableReasons, toApprovalItem, toMonthlyBudget } from '~/components/screens/viewModels';
import { showSnackbar } from '~/contexts/snackbar';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';

import type { ApprovalsLoaderData } from '~/routes/approvals';


/**
 * テイク番号を「Take03」の形にする
 *
 * @param number テイク番号
 * @returns 表示名
 */
function takeName(number: number): string {
    return `Take${String(number).padStart(2, '0')}`;
}


/**
 * 全作品の承認待ちの予約と待ち行列
 *
 * 予約は内容と見積もりを見て投入し、待ち行列はドラッグで並べ替え、どちらも投入前なら取り消せる。
 * 今月の利用状況 (実績・投入済み・上限) を上端に出す。
 */
export function ApprovalsScreen() {
    const data = useLoaderData() as ApprovalsLoaderData;
    const navigate = useNavigate();
    const operation = useOperation();
    useRevalidateOnChanges();

    const entries = [...data.reserved, ...data.queued];
    // 承認待ちの loader は能力の表を返さないので、返すようになるまでは投入の処理があるエンジンの前提で理由を決める
    const capabilities = (data as { capabilities?: Parameters<typeof engineUnavailableReasons>[0] }).capabilities ?? null;
    const unavailableReasons = engineUnavailableReasons(capabilities);
    const items = entries.map(entry => toApprovalItem(entry.take, { projectName: entry.projectName, sessionName: entry.sessionName }, unavailableReasons));

    /**
     * 失敗した操作の理由を出す
     *
     * @param result action の結果
     * @returns 成功していれば true
     */
    const isSucceeded = (result: Awaited<ReturnType<typeof operation.run>>): boolean => {
        if (result.ok === false) {
            void showSnackbar('error', result.error);
            return false;
        }
        return true;
    };

    return (
        <div className="flex h-dvh flex-col">
            <ScreenHeader icon="solar:checklist-minimalistic-linear" title="承認待ちと待ち行列" onBack={() => navigate(-1)} />
            <main className="mx-auto min-h-0 w-full max-w-3xl flex-1">
                <ApprovalList
                    items={items}
                    budget={toMonthlyBudget(data.monthlyUsage)}
                    onApprove={async (takeId) => {
                        const entry = entries.find(item => item.take.id === takeId);
                        if (entry === undefined) {
                            return;
                        }
                        // 予約したときの見積もりで承認する (金額が変わっていればサーバーが理由付きで断る)
                        const result = await operation.run({
                            intent: 'approveReservation',
                            projectID: entry.projectID,
                            sessionID: entry.sessionID,
                            takeID: takeId,
                            approvedEstimateJpy: entry.take.cost?.estimatedJpy ?? 0,
                        });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', `${takeName(entry.take.number)} の投入を承認しました。待ち行列で順番が来たら投入します。`);
                        }
                    }}
                    onCancel={async (takeId) => {
                        const entry = entries.find(item => item.take.id === takeId);
                        if (entry === undefined) {
                            return;
                        }
                        const result = await operation.run({ intent: 'cancelGeneration', projectID: entry.projectID, sessionID: entry.sessionID, takeID: takeId });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', `${takeName(entry.take.number)} を取り消しました。生成はされず、料金もかかりません。`);
                        }
                    }}
                    onReorderQueue={async (takeIds) => {
                        const result = await operation.run({ intent: 'reorderQueue', takeIDs: takeIds });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', '待ち行列の順番を変えました。上から順に投入します。');
                        }
                    }}
                />
            </main>
        </div>
    );
}
