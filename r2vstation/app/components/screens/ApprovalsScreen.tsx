import { useLoaderData, useNavigate } from 'react-router';

import { ApprovalList } from '~/components/ApprovalList';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { APPROVAL_NOT_CONNECTED_REASON, toApprovalItem } from '~/components/screens/viewModels';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';

import type { ApprovalsLoaderData } from '~/routes/approvals';


/**
 * 全作品の承認待ちの予約と待ち行列
 *
 * 投入・取り消し・並べ替えは、承認と待ち行列のサーバー側ができたらここでつなぐ。それまでは内容と見積もりの確認だけできる。
 */
export function ApprovalsScreen() {
    const data = useLoaderData() as ApprovalsLoaderData;
    const navigate = useNavigate();
    useRevalidateOnChanges();

    // loader は作品とセッションの名前を返さないので、名前は空のまま渡す (テイク番号を見出しにする)
    const items = [...data.reserved, ...data.queued].map(entry => toApprovalItem(entry.take, { projectName: '', sessionName: '' }));

    return (
        <div className="flex h-dvh flex-col">
            <ScreenHeader icon="solar:checklist-minimalistic-linear" title="承認待ちと待ち行列" onBack={() => navigate(-1)} />
            <main className="mx-auto min-h-0 w-full max-w-3xl flex-1">
                <ApprovalList
                    items={items}
                    budget={{ limitJpy: null, usedJpy: 0 }}
                    disabledReason={APPROVAL_NOT_CONNECTED_REASON}
                    onApprove={() => undefined}
                    onCancel={() => undefined}
                    onReorderQueue={() => undefined}
                />
            </main>
        </div>
    );
}
