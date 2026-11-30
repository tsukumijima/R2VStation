import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import { AppModal } from '~/components/AppModal';

import styles from './VConProjectSettingsModal.module.scss';


/** Vコンテで選べるアスペクト比プリセット (出力解像度は書き出し時に決定するため、ここでは比率と基準サイズのみ扱う) */
type VConAspectPresetId = '16:9' | '3:4' | '9:16';

export interface VConAspectPreset {
    id: VConAspectPresetId;
    label: string;
    description: string;
    width: number;
    height: number;
    ratio: number;
}

const VCON_ASPECT_PRESETS: VConAspectPreset[] = [
    { id: '16:9', label: '16:9 (横長・標準)', description: 'YouTube・MV・通常の映像作品向け', width: 1280, height: 720, ratio: 16 / 9 },
    { id: '3:4', label: '3:4 (縦寄り・シネマ)', description: 'ポートレート構図・SNS フィード向け', width: 960, height: 1280, ratio: 3 / 4 },
    { id: '9:16', label: '9:16 (縦長・ショート)', description: 'TikTok・YouTube Shorts・リール向け', width: 720, height: 1280, ratio: 9 / 16 },
];

/**
 * 解像度から最も近いアスペクト比プリセットを判定する
 *
 * @param resolution VCon の解像度設定
 * @returns プリセット ID
 */
export function resolveAspectPresetId(resolution: { width: number; height: number }): VConAspectPresetId {
    const ratio = resolution.width / Math.max(resolution.height, 1);
    let best = VCON_ASPECT_PRESETS[0];
    let bestDiff = Math.abs(ratio - best.ratio);
    for (const preset of VCON_ASPECT_PRESETS.slice(1)) {
        const diff = Math.abs(ratio - preset.ratio);
        if (diff < bestDiff) {
            best = preset;
            bestDiff = diff;
        }
    }
    return best.id;
}


interface VConProjectSettingsModalProps {
    isOpen: boolean;
    resolution: { width: number; height: number };
    onSelectAspect: (preset: VConAspectPreset) => void;
    onClose: () => void;
}


/**
 * Vコンテのプロジェクト設定モーダル (アスペクト比の選択と 24fps 固定の明示)
 *
 * 出力解像度は書き出し時に決める前提とし、プロジェクト設定では構図の基準になるアスペクト比のみを管理する。
 */
export function VConProjectSettingsModal({
    isOpen,
    resolution,
    onSelectAspect,
    onClose,
}: VConProjectSettingsModalProps) {
    const currentId = resolveAspectPresetId(resolution);

    return (
        <AppModal
            isOpen={isOpen}
            onOpenChange={(open) => {
                if (open === false) {
                    onClose();
                }
            }}
            size="lg"
            backdrop="blur"
        >
            <ModalContent>
                <ModalHeader className="flex items-center gap-2">
                    <Icon icon="solar:settings-linear" width="22" className="text-primary" />
                    <span>Vコンテ プロジェクト設定</span>
                </ModalHeader>
                <ModalBody className={styles['project-settings']}>
                    <section className={styles['project-settings__section']}>
                        <h3 className={styles['project-settings__label']}>アスペクト比</h3>
                        <p className={styles['project-settings__hint']}>
                            プレビュー枠・3D カメラの画角・2D キャンバスに即時反映されます。出力解像度は書き出し時に指定します。
                        </p>
                        <div className={styles['project-settings__grid']} role="radiogroup" aria-label="アスペクト比">
                            {VCON_ASPECT_PRESETS.map((preset) => {
                                const isSelected = preset.id === currentId;
                                return (
                                    <button
                                        key={preset.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={isSelected}
                                        className={[
                                            styles['project-settings__card'],
                                            isSelected === true ? styles['project-settings__card--active'] : '',
                                        ].join(' ')}
                                        onClick={() => onSelectAspect(preset)}
                                    >
                                        <span className={styles['project-settings__frame-wrap']}>
                                            <span
                                                className={styles['project-settings__frame']}
                                                style={{ aspectRatio: `${preset.width} / ${preset.height}` }}
                                            />
                                        </span>
                                        <strong className={styles['project-settings__card-title']}>{preset.id}</strong>
                                        <span className={styles['project-settings__card-desc']}>{preset.description}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </section>

                    <section className={styles['project-settings__fps']}>
                        <div className="flex items-center gap-2">
                            <Icon icon="solar:clapperboard-play-linear" width="18" className="text-primary" />
                            <span className="text-sm font-bold">フレームレート</span>
                        </div>
                        <span className={styles['project-settings__fps-badge']}>24 fps (固定)</span>
                    </section>
                </ModalBody>
                <ModalFooter>
                    <Button
                        color="primary"
                        startContent={<Icon icon="solar:check-circle-linear" width="18" />}
                        onPress={onClose}
                    >
                        閉じる
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
