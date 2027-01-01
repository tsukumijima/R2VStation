import { Button, ModalBody, ModalContent, ModalHeader, Progress } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { MaterialCompare } from '~/components/MaterialCompare';
import { mediaUrl } from '~/components/screens/viewModels';
import { basename } from '~/utils/PromptDoc';

import type { MaterialsLoaderData } from '~/routes/projects.$projectId.materials';


export type MaterialJob = MaterialsLoaderData['jobs'][number];

/** ジョブの処理の表示名 (マスクの確認を含む) */
export const JOB_TOOL_LABELS: Record<MaterialJob['options']['tool'], string> = {
    'image-ben3': '画像の背景除去 (BEN3)',
    'image-rmbg': '画像の背景除去 (RMBG 2.0)',
    'image-anime-matte': '画像の背景除去 (アニメ)',
    'image-color-deburn': '画像の色ムラ除去',
    'image-anime-dehalo': '画像の撮影馴染み補正',
    'video-ben3': '動画の背景除去 (BEN3)',
    'video-rmbg': '動画の背景除去 (RMBG 2.0)',
    'video-anime-dehalo': '動画の撮影馴染み補正',
    'matanyone2': 'MatAnyone2',
    'sam3': 'SAM 3.1 の切り抜き',
    'sam3-preview': 'SAM 3.1 のマスクの確認',
};

/** ジョブの状態の表示名 */
export const JOB_STATUS_LABELS: Record<MaterialJob['worker']['status'], string> = {
    queued: '順番待ち',
    running: '処理中',
    cancelling: '取り消し中',
    cancelled: '取り消し済み',
    succeeded: '保存前',
    failed: '失敗',
};

/** 実行中の状態 */
export const RUNNING_STATUSES = new Set(['queued', 'running', 'cancelling']);


/** 結果の保存・破棄・取り消しの操作 (加工パネルと見比べのモーダルで共通) */
export interface JobActionHandlers {
    /** いま押されて処理中のボタンの識別子 */
    runningAction: string | null;
    onCancel: (job: MaterialJob) => void;
    onSave: (job: MaterialJob) => void;
    onDiscard: (job: MaterialJob) => void;
    /** マスクの確認の結果から、同じ説明文で切り抜く (Worker に届かないときは null) */
    onCutWithPrompt: ((job: MaterialJob) => void) | null;
}


interface JobActionsProps extends JobActionHandlers {
    job: MaterialJob;
    /** 見比べのモーダルを開く (モーダルの中では渡さない) */
    onCompare?: () => void;
}


/**
 * 結果の状態と操作 (進み具合・保存・破棄・取り消し)
 */
export function JobActions({ job, runningAction, onCancel, onSave, onDiscard, onCutWithPrompt, onCompare }: JobActionsProps) {
    const status = job.worker.status;
    const isRunning = RUNNING_STATUSES.has(status);
    const isPreview = job.options.tool === 'sam3-preview';
    return (
        <section className="flex flex-col gap-2 rounded-lg border border-app-light bg-app-dark/60 px-3 py-2.5">
            <p className="flex items-center gap-1.5 text-sm font-bold">
                <Icon icon={status === 'succeeded' ? 'solar:check-circle-linear' : status === 'failed' ? 'solar:danger-triangle-linear' : 'solar:hourglass-linear'} width="18" className="shrink-0" />
                <span className="min-w-0 truncate">{JOB_TOOL_LABELS[job.options.tool]} · {JOB_STATUS_LABELS[status]}</span>
            </p>
            {isRunning === true && (
                <Progress size="sm" aria-label="処理の進み具合" value={Math.round(job.worker.progress * 100)} showValueLabel label={job.worker.message !== status ? job.worker.message : undefined} />
            )}
            {status === 'failed' && <p className="text-xs leading-[1.6] text-danger">{job.worker.error ?? '失敗の理由は記録されていません。'}</p>}
            {/* マスクの確認は保存せず、良ければ同じ説明文で切り抜きに進む */}
            {status === 'succeeded' && isPreview === true && (
                <p className="text-xs leading-[1.6] text-app-light">マスクが対象を覆っていれば、同じ説明文で切り抜きます。ずれていれば説明文を変えて確かめ直します。</p>
            )}
            <div className="flex flex-wrap gap-2">
                {onCompare !== undefined && (
                    <Button size="sm" variant="flat" color="primary" startContent={<Icon icon="solar:posts-carousel-horizontal-linear" width="18" />} onPress={onCompare}>
                        見比べる
                    </Button>
                )}
                {isRunning === true && (
                    <Button
                        size="sm"
                        variant="flat"
                        isDisabled={status === 'cancelling'}
                        isLoading={runningAction === `cancel:${job.id}`}
                        startContent={runningAction !== `cancel:${job.id}` ? <Icon icon="solar:close-circle-linear" width="18" /> : undefined}
                        onPress={() => onCancel(job)}
                    >
                        取り消す
                    </Button>
                )}
                {status === 'succeeded' && isPreview === false && (
                    <Button
                        size="sm"
                        color="primary"
                        isLoading={runningAction === `save:${job.id}`}
                        startContent={runningAction !== `save:${job.id}` ? <Icon icon="solar:diskette-linear" width="18" /> : undefined}
                        onPress={() => onSave(job)}
                    >
                        入力の隣に保存
                    </Button>
                )}
                {status === 'succeeded' && isPreview === true && onCutWithPrompt !== null && (
                    <Button size="sm" color="primary" startContent={<Icon icon="solar:magic-stick-3-linear" width="18" />} onPress={() => onCutWithPrompt(job)}>
                        この説明文で切り抜く
                    </Button>
                )}
                {isRunning === false && (
                    <Button
                        size="sm"
                        variant="flat"
                        color="danger"
                        isLoading={runningAction === `discard:${job.id}`}
                        startContent={runningAction !== `discard:${job.id}` ? <Icon icon="solar:trash-bin-trash-linear" width="18" /> : undefined}
                        onPress={() => onDiscard(job)}
                    >
                        破棄
                    </Button>
                )}
            </div>
        </section>
    );
}


interface MaterialCompareModalProps extends JobActionHandlers {
    /** 見比べるジョブ (null なら閉じている) */
    job: MaterialJob | null;
    onClose: () => void;
}


/**
 * 加工の入力と結果を大きく見比べ、保存・破棄・取り消しまでを済ませるモーダル
 *
 * 一覧と加工パネルはそのまま残し、見比べたいときだけ上に重ねて開く。保存か破棄をするとジョブがなくなるので閉じる。
 */
export function MaterialCompareModal({ job, onClose, ...handlers }: MaterialCompareModalProps) {
    // 閉じるアニメーションの間も、閉じる直前のジョブを出したままにする
    const lastJobRef = useRef(job);
    if (job !== null) {
        lastJobRef.current = job;
    }
    const shownJob = job ?? lastJobRef.current;
    return (
        <AppModal
            isOpen={job !== null}
            onOpenChange={(isOpen) => {
                if (isOpen === false) {
                    onClose();
                }
            }}
            size="5xl"
            sheetHeight="full"
            scrollBehavior="inside"
            classNames={{ base: 'sm:max-w-[min(1400px,calc(100vw_-_48px))] sm:h-[calc(100dvh_-_48px)]' }}
        >
            <ModalContent>
                {shownJob !== null && (
                    <>
                        <ModalHeader className="flex min-w-0 items-center gap-2">
                            <Icon icon="solar:posts-carousel-horizontal-linear" width="22" className="shrink-0" />
                            <span className="min-w-0 truncate">{basename(shownJob.input.path)} の{JOB_TOOL_LABELS[shownJob.options.tool]}</span>
                        </ModalHeader>
                        <ModalBody className="flex min-h-0 flex-col gap-2 px-3 pb-3 sm:px-4 sm:pb-4">
                            <div className="flex min-h-[360px] flex-1 flex-col">
                                <MaterialCompare
                                    input={{ name: basename(shownJob.input.path), path: shownJob.input.path, url: mediaUrl('files', shownJob.input.path), kind: shownJob.input.kind }}
                                    resultState={shownJob.worker}
                                    resultFiles={shownJob.files}
                                    resultLabel={JOB_TOOL_LABELS[shownJob.options.tool]}
                                    showResultPane
                                />
                            </div>
                            <JobActions job={shownJob} {...handlers} />
                        </ModalBody>
                    </>
                )}
            </ModalContent>
        </AppModal>
    );
}
