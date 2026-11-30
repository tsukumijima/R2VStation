import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import { AppModal } from '~/components/AppModal';
import { IMAGE_QUALITY_LABELS, formatTakeName } from '~/components/GenerateViewModels';
import { takeDurationLabel } from '~/components/TakeMeta';
import { showSnackbar } from '~/contexts/snackbar';
import { formatFileSize, formatJstDateTime } from '~/utils/dateTime';
import { formatJpy, formatUsd } from '~/utils/PromptDoc';

import styles from './TakeInfoModal.module.scss';

import type { ReactNode } from 'react';
import type { SessionKind, TakeItem } from '~/components/GenerateViewModels';


/** 情報の1行 (値が null の行は出さない) */
interface InfoRow {
    label: string;
    value: ReactNode | null;
    /** コピーできる値 (ID やパス) */
    copyText?: string | null;
    /** 等幅で出す値か (ID・パス・日時) */
    isMono?: boolean;
}

/** テイクの状態の表示名 */
const STATUS_LABELS: Record<TakeItem['status'], string> = {
    reserved: '承認待ち',
    queued: '待ち行列',
    preparing: '投入準備中',
    submitting: '投入中',
    generating: '生成中',
    completed: '完了',
    failed: '失敗',
};

/** 相場の取得元の表示名 */
const FX_SOURCE_LABELS: Record<string, string> = {
    api: 'その日に取得した相場',
    cache: '保存済みの相場',
    default: '設定の既定値',
};


/**
 * クリップボードへ値をコピーして通知する
 *
 * @param label 項目名
 * @param text コピーする文字列
 */
async function copyText(label: string, text: string): Promise<void> {
    try {
        await navigator.clipboard.writeText(text);
        void showSnackbar('success', `${label}をコピーしました。`);
    } catch {
        void showSnackbar('error', `${label}をコピーできませんでした。ブラウザがクリップボードへの書き込みを許可していない可能性があります。`);
    }
}

/**
 * 日時の行を作る (日本時間の「2026/06/13 04:10:58」の形)
 *
 * @param label 項目名
 * @param value ISO 8601 の日時 (記録がなければ null)
 * @returns 情報の1行
 */
function dateRow(label: string, value: string | null): InfoRow {
    return { label, value: formatJstDateTime(value), isMono: true };
}

/**
 * ID やパスの行を作る (コピーボタン付き)
 *
 * @param label 項目名
 * @param value 値 (記録がなければ null)
 * @returns 情報の1行
 */
function idRow(label: string, value: string | null): InfoRow {
    return { label, value, copyText: value, isMono: true };
}


/**
 * テイクの内部の記録をすべて見せるダイアログ (縦三点・右クリック・長押しのメニューの「情報を表示」から開く)
 *
 * 日時はすべて日本時間で出し、ID とパスはコピーできる。
 */
export function TakeInfoModal({ take, kind, onClose }: { take: TakeItem | null; kind: SessionKind; onClose: () => void }) {
    return (
        <AppModal
            isOpen={take !== null}
            size="2xl"
            scrollBehavior="inside"
            sheetHeight="full"
            onOpenChange={(isOpen) => {
                if (isOpen === false) {
                    onClose();
                }
            }}
        >
            <ModalContent>
                {close => take !== null && (
                    <>
                        <ModalHeader className="flex items-center gap-2">
                            <Icon icon="solar:info-circle-linear" width="22" />
                            {formatTakeName(take)} の情報
                            <span className={styles['take-info__status']}>{STATUS_LABELS[take.status]}</span>
                        </ModalHeader>
                        <ModalBody className="scrollbar-thin pb-4">
                            <TakeInfoSections take={take} kind={kind} />
                        </ModalBody>
                        <ModalFooter>
                            <Button variant="flat" startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={close}>
                                閉じる
                            </Button>
                        </ModalFooter>
                    </>
                )}
            </ModalContent>
        </AppModal>
    );
}

/**
 * 情報のダイアログの中身 (日時・設定・料金・ファイル・識別子の節)
 */
function TakeInfoSections({ take, kind }: { take: TakeItem; kind: SessionKind }) {
    const details = take.details;
    const cost = details.cost;
    const duration = takeDurationLabel(take, Date.now());
    const sections: { title: string; icon: string; rows: InfoRow[] }[] = [
        {
            title: '日時と所要時間',
            icon: 'solar:clock-circle-linear',
            rows: [
                dateRow(take.isManual ? '追加した時刻' : '生成した時刻', take.timestamp),
                { label: duration?.isElapsed === true ? '経過時間' : '所要時間', value: duration?.label ?? null, isMono: true },
                dateRow('テイクを作った時刻', take.isManual ? null : details.createdAt),
                dateRow('承認した時刻', details.approvedAt),
                dateRow('投入した時刻', details.submittedAt),
                dateRow('提供元が生成を終えた時刻', details.providerCompletedAt),
                dateRow('結果を取得できるようになった時刻', details.resultAvailableAt),
                dateRow('取り込みを終えた時刻', details.completedAt),
            ],
        },
        {
            title: '生成エンジンと設定',
            icon: 'solar:tuning-2-linear',
            rows: [
                { label: 'モデル', value: take.modelLabel !== '' ? take.modelLabel : null },
                idRow('モデル ID', details.modelId),
                { label: '提供元', value: take.engineLabel },
                idRow('エンジン ID', details.engineId),
                { label: '作り方', value: details.origin === 'generated' ? 'R2VStation で生成' : details.runwaySource !== null ? 'Runway 履歴から取り込み' : '手動で追加' },
                { label: '解像度', value: take.resolution !== '' ? take.resolution : null },
                { label: '縦横比', value: take.ratio !== '' ? take.ratio : null },
                { label: '尺', value: kind === 'video' && take.duration > 0 ? `${take.duration}秒` : null },
                { label: '音声', value: kind === 'video' && take.hasAudio !== null && take.hasAudio !== undefined ? (take.hasAudio === true ? 'あり' : 'なし') : null },
                { label: '品質', value: take.quality !== null ? IMAGE_QUALITY_LABELS[take.quality] ?? take.quality : null },
                { label: 'Draft', value: take.isDraft === true ? 'Draft (下書き)' : null },
                { label: '本生成の元', value: take.draftOfNumber !== null ? `Take${String(take.draftOfNumber).padStart(2, '0')}` : null },
                { label: '変換', value: take.conversionLabel !== undefined && take.conversionLabel !== '' ? take.conversionLabel : null },
                { label: 'プロンプトの版', value: take.version > 0 ? `v${take.version}` : null },
                { label: '画像の組', value: take.groupSize !== null && take.groupIndex !== null ? `${take.groupSize}枚のうち ${take.groupIndex}枚目` : null },
                { label: '承認の経路', value: details.approvalVia !== null ? (details.approvalVia === 'mcp' ? 'AI (MCP) からの予約を承認' : '画面から投入') : null },
                { label: '自律生成ポリシー', value: details.isAutoPolicy === true ? 'セッションのポリシーの枠内で投入' : null },
            ],
        },
        {
            title: '料金とトークン',
            icon: 'solar:wallet-money-linear',
            rows: [
                { label: '見積もり', value: cost !== null ? `¥${formatJpy(cost.estimatedJpy)}` : details.approvalEstimateJpy !== null ? `¥${formatJpy(details.approvalEstimateJpy)}` : null, isMono: true },
                { label: '実績', value: cost?.actualJpy !== null && cost?.actualJpy !== undefined ? `¥${formatJpy(cost.actualJpy)}` : null, isMono: true },
                { label: 'ドル', value: cost?.usd !== null && cost?.usd !== undefined ? formatUsd(cost.usd) : null, isMono: true },
                { label: 'クレジット', value: cost?.credits !== null && cost?.credits !== undefined ? `${cost.credits}` : null, isMono: true },
                { label: 'トークン', value: cost?.tokens !== null && cost?.tokens !== undefined ? cost.tokens.toLocaleString('ja-JP') : null, isMono: true },
                { label: '為替レート', value: cost !== null ? `1 USD = ${cost.fxRate} 円 (${cost.fxDate})` : null, isMono: true },
                { label: '相場の取得元', value: cost?.fxSource !== null && cost?.fxSource !== undefined ? `${FX_SOURCE_LABELS[cost.fxSource] ?? cost.fxSource}${cost.fxFetchedOn !== null ? ` (${cost.fxFetchedOn} に取得)` : ''}` : null },
                { label: '参照動画の長さ', value: cost?.referenceVideoSeconds !== null && cost?.referenceVideoSeconds !== undefined ? `${cost.referenceVideoSeconds}秒` : null, isMono: true },
                { label: '注記', value: cost?.note ?? null },
                { label: '課金の確定', value: details.isChargeUncertain === true ? <span className={styles['take-info__warning']}>未確定 (提供元の課金を確認してください)</span> : null },
                idRow('課金の記録 ID', cost?.billingId ?? null),
            ],
        },
        {
            title: 'ファイルと参照',
            icon: 'solar:folder-with-files-linear',
            rows: [
                idRow('ファイル名', details.file?.name ?? null),
                idRow('パス', details.file?.path ?? null),
                { label: 'サイズ', value: details.file !== null ? `${formatFileSize(details.file.size)} (${details.file.size.toLocaleString('ja-JP')} バイト)` : null, isMono: true },
                idRow('身元の指紋', details.file?.identity.fingerprint ?? null),
                idRow('ファイル ID', details.file !== null ? `${details.file.identity.dev}:${details.file.identity.ino}` : null),
                { label: '身元の確定', value: details.file?.isIdentityPending === true ? '確定待ち' : null },
                idRow('タイル画像', details.tile?.path ?? details.tile?.name ?? null),
                { label: '不採用', value: take.isRejected === true ? 'Rejected フォルダにあります' : null },
                ...details.references.map((reference, index): InfoRow => ({
                    label: `参照 ${index + 1} (${{ image: '画像', video: '動画', audio: '音声' }[reference.kind]})`,
                    value: (
                        <>
                            {reference.currentPath ?? reference.path}
                            {reference.currentPath === null && <span className={styles['take-info__warning']}> (見つかりません)</span>}
                            {reference.kind === 'video' && reference.includeAudio === false && <span className={styles['take-info__note']}> (音声を除いて送信)</span>}
                        </>
                    ),
                    copyText: reference.currentPath ?? reference.path,
                    isMono: true,
                })),
            ],
        },
        {
            title: '内部の識別子とジョブ',
            icon: 'solar:code-square-linear',
            rows: [
                idRow('テイク ID', take.takeId),
                idRow('外部ジョブ ID', details.engineJobId),
                idRow('冪等 ID (投入の要求)', details.clientRequestId),
                idRow('承認の要求 ID', details.approvalRequestId),
                idRow('画像の組 ID', take.groupId),
                idRow('待ち行列のキー', details.queueKey),
                { label: 'エンジン側の状態', value: details.engineStatus !== null ? (details.engineStatus === 'queued' ? '順番待ち' : '生成中') : null },
                { label: '順番', value: details.queuePosition !== null ? `${details.queuePosition} 番目` : null, isMono: true },
                { label: '進み具合', value: details.progress !== null ? `${Math.round(details.progress * 100)}%` : null, isMono: true },
                { label: '投入の状態', value: take.isSubmissionUnknown === true ? <span className={styles['take-info__warning']}>投入できたか分かりません</span> : null },
                ...(details.runwaySource !== null ? [
                    { label: 'Runway のモード', value: details.runwaySource.mode },
                    idRow('Runway のタスク ID', details.runwaySource.taskId),
                    idRow('Runway のアセット ID', details.runwaySource.assetId),
                    dateRow('Runway で作った時刻', details.runwaySource.createdAt),
                ] : []),
                ...(details.error !== null ? [
                    { label: '失敗した工程', value: <span className={styles['take-info__warning']}>{details.error.step}</span> },
                    { label: '失敗の内容', value: <span className={styles['take-info__error']}>{details.error.message}</span>, copyText: details.error.message },
                    idRow('失敗時の画面の記録', details.error.screenshot),
                ] : []),
            ],
        },
    ];

    return (
        <div className={styles['take-info']}>
            {sections.map((section) => {
                const rows = section.rows.filter(row => row.value !== null && row.value !== undefined && row.value !== '');
                // 記録が1つもない節は出さない
                if (rows.length === 0) {
                    return null;
                }
                return (
                    <section key={section.title} className={styles['take-info__section']}>
                        <h3 className={styles['take-info__title']}>
                            <Icon icon={section.icon} width="16" />
                            {section.title}
                        </h3>
                        <dl className={styles['take-info__list']}>
                            {rows.map(row => (
                                <div key={row.label} className={styles['take-info__row']}>
                                    <dt>{row.label}</dt>
                                    <dd className={row.isMono === true ? styles['take-info__value--mono'] : ''}>
                                        <span className={styles['take-info__value']}>{row.value}</span>
                                        {row.copyText !== undefined && row.copyText !== null && (
                                            <Tooltip content={`${row.label}をコピー`} delay={300} closeDelay={0}>
                                                <Button
                                                    size="sm"
                                                    variant="light"
                                                    isIconOnly
                                                    className={styles['take-info__copy']}
                                                    aria-label={`${row.label}をコピー`}
                                                    onPress={() => void copyText(row.label, row.copyText!)}
                                                >
                                                    <Icon icon="solar:copy-linear" width="14" />
                                                </Button>
                                            </Tooltip>
                                        )}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </section>
                );
            })}
        </div>
    );
}
