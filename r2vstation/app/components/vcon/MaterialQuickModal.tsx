import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect } from 'react';
import { useNavigate } from 'react-router';

import styles from './MaterialQuickModal.module.scss';

interface MaterialQuickModalProps {
    isOpen: boolean;
    projectId: string;
    projectFolderPath?: string;
    sourceFilePath: string | null;
    initialSec: number;
    onClose: () => void;
    onRunExtractAndProcess: (payload: {
        filePath: string;
        timeSec: number;
        tool: 'frame-only' | 'rmbg-image' | 'sam3-video';
        prompt?: string;
        destinationKind: 'Location' | 'Look' | 'Motion' | 'Other';
    }) => Promise<boolean>;
}

/**
 * テイクや Vコンテのプレビューからページ遷移なしで素材下ごしらえを行うクイックモーダル
 *
 * フレーム切り出し → 背景除去 (RMBG 2.0) / 動画切り抜き (SAM 3.1) を行い、そのまま 02_Reference へ保存する。
 * 詳細な比較や並べて1枚ツールを使いたいときは1クリックで素材タブへ渡せる。
 */
export function MaterialQuickModal({
    isOpen,
    projectId,
    projectFolderPath,
    sourceFilePath,
    initialSec,
    onClose,
    onRunExtractAndProcess,
}: MaterialQuickModalProps) {
    const navigate = useNavigate();
    const timeSec = useSignal(initialSec);
    const tool = useSignal<'frame-only' | 'rmbg-image' | 'sam3-video'>('rmbg-image');
    const destinationKind = useSignal<'Location' | 'Look' | 'Motion' | 'Other'>('Look');
    const samPrompt = useSignal('');
    const isSubmitting = useSignal(false);

    useEffect(() => {
        if (isOpen === true) {
            timeSec.value = Math.round(initialSec * 100) / 100;
            isSubmitting.value = false;
        }
    }, [isOpen, initialSec, timeSec, isSubmitting]);

    const handleRun = async () => {
        if (sourceFilePath === null) return;
        isSubmitting.value = true;
        try {
            const isSuccess = await onRunExtractAndProcess({
                filePath: sourceFilePath,
                timeSec: timeSec.value,
                tool: tool.value,
                prompt: samPrompt.value.trim() || undefined,
                destinationKind: destinationKind.value,
            });
            // 失敗時は時刻や対象説明をそのまま直せるようモーダルを閉じない
            if (isSuccess === true) {
                onClose();
            }
        } finally {
            isSubmitting.value = false;
        }
    };

    return (
        <Modal isOpen={isOpen} onOpenChange={(open) => { if (open === false && isSubmitting.value === false) onClose(); }} size="lg" backdrop="blur">
            <ModalContent>
                <ModalHeader className={styles['quick-mat__header']}>
                    <Icon icon="solar:magic-stick-3-linear" width={20} />
                    <span>フレーム切り出し・素材クイック加工</span>
                </ModalHeader>
                <ModalBody>
                    <p className={styles['quick-mat__path']}>
                        対象ファイル: <code>{sourceFilePath ?? '未選択'}</code>
                    </p>
                    <div className={styles['quick-mat__tools']}>
                        <button
                            type="button"
                            className={[styles['quick-mat__tool'], tool.value === 'rmbg-image' ? styles['quick-mat__tool--on'] : ''].join(' ')}
                            onClick={() => { tool.value = 'rmbg-image'; }}
                        >
                            <Icon icon="solar:scissors-square-linear" width={20} />
                            <strong>背景除去 (透過)</strong>
                            <span>RMBG 2.0 でフレーム切り出し＋透過 PNG</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['quick-mat__tool'], tool.value === 'frame-only' ? styles['quick-mat__tool--on'] : ''].join(' ')}
                            onClick={() => { tool.value = 'frame-only'; }}
                        >
                            <Icon icon="material-symbols:photo-camera" width={20} />
                            <strong>原寸フレームのみ切り出し</strong>
                            <span>現在時刻の PNG をそのまま保存</span>
                        </button>
                        <button
                            type="button"
                            className={[styles['quick-mat__tool'], tool.value === 'sam3-video' ? styles['quick-mat__tool--on'] : ''].join(' ')}
                            onClick={() => { tool.value = 'sam3-video'; }}
                        >
                            <Icon icon="solar:videocamera-record-linear" width={20} />
                            <strong>動画ごと対象切り抜き</strong>
                            <span>SAM 3.1 で動画マスクを作成</span>
                        </button>
                    </div>

                    <div className={styles['quick-mat__row']}>
                        <label className={styles['quick-mat__field']}>
                            <span>切り出し時刻 (秒)</span>
                            <input
                                type="number"
                                min={0}
                                step={0.04}
                                value={timeSec.value}
                                disabled={tool.value === 'sam3-video'}
                                onChange={(e) => { timeSec.value = Math.max(0, Number(e.target.value) || 0); }}
                            />
                        </label>
                        <label className={styles['quick-mat__field']}>
                            <span>保存先 (02_Reference/)</span>
                            <select
                                value={destinationKind.value}
                                onChange={(e) => { destinationKind.value = e.target.value as 'Location' | 'Look' | 'Motion' | 'Other'; }}
                            >
                                <option value="Look">Look (キャラ・衣装)</option>
                                <option value="Location">Location (背景・場所)</option>
                                <option value="Motion">Motion (動き・プリビズ)</option>
                                <option value="Other">Other (その他)</option>
                            </select>
                        </label>
                    </div>

                    {tool.value === 'sam3-video' && (
                        <label className={styles['quick-mat__field']}>
                            <span>切り抜く対象の説明 (英語または日本語)</span>
                            <input
                                type="text"
                                value={samPrompt.value}
                                placeholder="例: dancing girl in kimono"
                                onChange={(e) => { samPrompt.value = e.target.value; }}
                            />
                        </label>
                    )}
                </ModalBody>
                <ModalFooter className={styles['quick-mat__footer']}>
                    <Button
                        variant="light"
                        startContent={<Icon icon="material-symbols:open-in-new" width={16} />}
                        onPress={() => {
                            onClose();
                            const targetPath = sourceFilePath !== null
                                ? (projectFolderPath !== undefined && sourceFilePath.startsWith(`${projectFolderPath}/`) === false
                                    ? `${projectFolderPath}/${sourceFilePath}`
                                    : sourceFilePath)
                                : null;
                            const query = targetPath !== null ? `?path=${encodeURIComponent(targetPath)}` : '';
                            navigate(`/projects/${encodeURIComponent(projectId)}/materials${query}`);
                        }}
                    >
                        素材タブで詳しく開く
                    </Button>
                    <div className={styles['quick-mat__footer-right']}>
                        <Button variant="flat" isDisabled={isSubmitting.value === true} startContent={<Icon icon="material-symbols:close" width={16} />} onPress={onClose}>
                            閉じる
                        </Button>
                        <Button
                            color="primary"
                            isLoading={isSubmitting.value === true}
                            isDisabled={sourceFilePath === null}
                            startContent={isSubmitting.value === false ? <Icon icon="solar:magic-stick-3-linear" width={17} /> : undefined}
                            onPress={() => { void handleRun(); }}
                        >
                            実行して保存
                        </Button>
                    </div>
                </ModalFooter>
            </ModalContent>
        </Modal>
    );
}
