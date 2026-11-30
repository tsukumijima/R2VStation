import { useLoaderData } from 'react-router';

import { ApprovalList } from '~/components/ApprovalList';
import { formatTakeName } from '~/components/GenerateViewModels';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { toApprovalItem, toMonthlyBudget } from '~/components/screens/viewModels';
import { showSnackbar } from '~/contexts/snackbar';
import { useGenerationApproval } from '~/hooks/useGenerationApproval';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';

import type { ApprovalsLoaderData } from '~/routes/approvals';


/**
 * 全作品の承認待ちの予約と待ち行列
 *
 * 予約は内容と見積もりを見て投入し、待ち行列はドラッグで並べ替え、どちらも投入前なら取り消せる。
 * 今月の利用状況 (実績・投入済み・上限) を上端に出す。
 */
export function ApprovalsScreen() {
    const data = useLoaderData() as ApprovalsLoaderData;
    const operation = useOperation();
    const approveGeneration = useGenerationApproval();
    useRevalidateOnChanges();

    // 画像の組の2枚目以降は、サーバーが一覧から外して返す
    const entries = [...data.reserved, ...data.queued];
    // 表示名と、つながっていないエンジンの予約を承認できない理由は、サーバーの能力の表から引く
    const items = entries.map(entry => toApprovalItem(entry.take, {
        projectName: entry.projectName,
        sessionName: entry.sessionName,
        takePath: `/projects/${entry.projectID}/sessions/${entry.sessionID}/takes/${entry.take.id}`,
    }, data.capabilities));

    return (
        <div className="flex h-full flex-col">
            <ScreenHeader icon="solar:checklist-minimalistic-linear" context="全作品" title="承認待ちと待ち行列" />
            <main className="mx-auto min-h-0 w-full max-w-5xl flex-1">
                <ApprovalList
                    items={items}
                    budget={toMonthlyBudget(data.monthlyUsage)}
                    onApprove={async (takeId) => {
                        const entry = entries.find(item => item.take.id === takeId);
                        if (entry === undefined) {
                            return;
                        }
                        // 予約したときの見積もりで承認する (金額が変わっていればサーバーが理由付きで断る)
                        const result = await approveGeneration({
                            intent: 'approveReservation',
                            projectID: entry.projectID,
                            sessionID: entry.sessionID,
                            takeID: takeId,
                            approvedEstimateJpy: entry.take.cost?.estimatedJpy ?? 0,
                        });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', `${formatTakeName({ number: entry.take.number })} の投入を承認しました。待ち行列で順番が来たら投入します。`);
                        }
                    }}
                    onCancel={async (takeId) => {
                        const entry = entries.find(item => item.take.id === takeId);
                        if (entry === undefined) {
                            return;
                        }
                        const result = await operation.run({ intent: 'cancelGeneration', projectID: entry.projectID, sessionID: entry.sessionID, takeID: takeId });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', `${formatTakeName({ number: entry.take.number })} を取り消しました。生成はされず、料金もかかりません。`);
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
