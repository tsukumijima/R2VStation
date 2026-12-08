import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect } from 'react';

import { AppModal } from '~/components/AppModal';

import styles from './CharacterSettingsModal.module.scss';

import type { ResolvedCharacterConfig } from '~/previs/previs-engine';

const COLOR_PRESETS = ['#e2b857', '#63a4ff', '#f086a0', '#6fd09d', '#b88cff', '#f2995c', '#8ecae6', '#d8dee9'];

interface CharacterSettingsModalProps {
    isOpen: boolean;
    characters: ResolvedCharacterConfig[];
    /** 開いたときに最初に選択するキャラクター名 (空文字なら新規追加フォームで開く) */
    initialCharacterName?: string;
    /** 作品ごとの上書き保存を許可するか (ライブラリ画面では false にして正本のみ更新する) */
    allowProjectScope?: boolean;
    onClose: () => void;
    onSaveCharacter: (config: ResolvedCharacterConfig, scope: 'library' | 'project') => void | Promise<void>;
}

/**
 * キャラクター定義 (身長・頭身・積み木識別色) の設定モーダル
 *
 * Library/Characters/<キャラ名>/Character.json を正本として更新するか、この作品だけの上書きとして保存するかを選べる。
 */
export function CharacterSettingsModal({
    isOpen,
    characters,
    initialCharacterName,
    allowProjectScope = true,
    onClose,
    onSaveCharacter,
}: CharacterSettingsModalProps) {
    const selectedName = useSignal<string>(characters[0]?.name ?? '');
    const draftName = useSignal('');
    const draftHeight = useSignal(160);
    const draftHeadRatio = useSignal(6.5);
    const draftColor = useSignal('#e2b857');
    const draftDesc = useSignal('');
    const saveScope = useSignal<'library' | 'project'>('library');
    const isSaving = useSignal(false);

    /**
     * 指定キャラの値をフォームへ読み込む
     *
     * @param character キャラクター設定
     */
    const loadIntoDraft = (character: ResolvedCharacterConfig) => {
        selectedName.value = character.name;
        draftName.value = character.name;
        draftHeight.value = character.heightCm;
        draftHeadRatio.value = character.headRatio;
        draftColor.value = character.color;
        draftDesc.value = character.description;
    };

    useEffect(() => {
        if (isOpen === false) return;
        if (initialCharacterName === '') {
            selectedName.value = '';
            draftName.value = `Character ${characters.length + 1}`;
            draftHeight.value = 158;
            draftHeadRatio.value = 6.5;
            draftColor.value = COLOR_PRESETS[characters.length % COLOR_PRESETS.length];
            draftDesc.value = '';
            return;
        }
        const preferredName = initialCharacterName ?? selectedName.peek();
        const target = characters.find((c) => c.name === preferredName) ?? characters[0];
        if (target) {
            selectedName.value = target.name;
            draftName.value = target.name;
            draftHeight.value = target.heightCm;
            draftHeadRatio.value = target.headRatio;
            draftColor.value = target.color;
            draftDesc.value = target.description;
        } else {
            selectedName.value = '';
            draftName.value = 'Character A';
            draftHeight.value = 160;
            draftHeadRatio.value = 6.5;
            draftColor.value = '#e2b857';
            draftDesc.value = '';
        }
    }, [isOpen, initialCharacterName, characters, selectedName, draftName, draftHeight, draftHeadRatio, draftColor, draftDesc]);

    return (
        <AppModal
            isOpen={isOpen} isDismissable={isSaving.value === false} size="2xl" backdrop="blur"
            onOpenChange={(open) => { if (open === false && isSaving.value === false) onClose(); }}
        >
            <ModalContent>
                <ModalHeader className={styles['char-modal__header']}>
                    <Icon icon="solar:user-id-linear" width={20} className="shrink-0" />
                    <span className="min-w-0 truncate">キャラクター設定 (積み木棒人間の身長・頭身・色)</span>
                </ModalHeader>
                <ModalBody>
                    <div className={styles['char-modal__layout']}>
                        <div className={styles['char-modal__list']}>
                            {characters.map((ch) => (
                                <button
                                    key={ch.name}
                                    type="button"
                                    className={[styles['char-modal__item'], selectedName.value === ch.name ? styles['char-modal__item--active'] : ''].join(' ')}
                                    onClick={() => loadIntoDraft(ch)}
                                >
                                    <span className={styles['char-modal__swatch']} style={{ background: ch.color }} />
                                    <span className={styles['char-modal__item-name']}>{ch.name}</span>
                                    <span className={styles['char-modal__item-meta']}>{ch.heightCm}cm</span>
                                </button>
                            ))}
                            <button
                                type="button"
                                className={styles['char-modal__add']}
                                onClick={() => {
                                    selectedName.value = '';
                                    draftName.value = `Character ${characters.length + 1}`;
                                    draftHeight.value = 158;
                                    draftHeadRatio.value = 6.5;
                                    draftColor.value = COLOR_PRESETS[characters.length % COLOR_PRESETS.length];
                                    draftDesc.value = '';
                                }}
                            >
                                <Icon icon="material-symbols:add" width={16} />
                                <span>新しいキャラを追加</span>
                            </button>
                        </div>

                        <div className={styles['char-modal__form']}>
                            <label className={styles['char-modal__field']}>
                                <span>キャラクター名</span>
                                <input
                                    type="text"
                                    value={draftName.value}
                                    onChange={(e) => { draftName.value = e.target.value; }}
                                />
                            </label>
                            <div className={styles['char-modal__row']}>
                                <label className={styles['char-modal__field']}>
                                    <span>身長 (cm)</span>
                                    <input
                                        type="number"
                                        min={80}
                                        max={230}
                                        step={1}
                                        value={draftHeight.value}
                                        onChange={(e) => { draftHeight.value = Number(e.target.value) || 160; }}
                                    />
                                </label>
                                <label className={styles['char-modal__field']}>
                                    <span>頭身</span>
                                    <input
                                        type="number"
                                        min={3}
                                        max={9}
                                        step={0.1}
                                        value={draftHeadRatio.value}
                                        onChange={(e) => { draftHeadRatio.value = Number(e.target.value) || 6.5; }}
                                    />
                                </label>
                            </div>
                            <div className={styles['char-modal__field']}>
                                <span>積み木棒人間の識別カラー</span>
                                <div className={styles['char-modal__colors']}>
                                    {COLOR_PRESETS.map((hex) => (
                                        <button
                                            key={hex}
                                            type="button"
                                            className={[styles['char-modal__color-btn'], draftColor.value === hex ? styles['char-modal__color-btn--on'] : ''].join(' ')}
                                            style={{ background: hex }}
                                            aria-label={`色 ${hex}`}
                                            onClick={() => { draftColor.value = hex; }}
                                        />
                                    ))}
                                    <input
                                        type="color"
                                        value={draftColor.value}
                                        onChange={(e) => { draftColor.value = e.target.value; }}
                                    />
                                </div>
                            </div>
                            <label className={styles['char-modal__field']}>
                                <span>特徴メモ (プロンプト生成時の参照用)</span>
                                <textarea
                                    rows={2}
                                    value={draftDesc.value}
                                    onChange={(e) => { draftDesc.value = e.target.value; }}
                                />
                            </label>
                            {allowProjectScope === true && (
                                <div className={styles['char-modal__scope']}>
                                    <button
                                        type="button"
                                        className={[styles['char-modal__scope-btn'], saveScope.value === 'library' ? styles['char-modal__scope-btn--on'] : ''].join(' ')}
                                        onClick={() => { saveScope.value = 'library'; }}
                                    >
                                        <Icon icon="solar:library-linear" width={15} />
                                        <span>ライブラリに保存</span>
                                    </button>
                                    <button
                                        type="button"
                                        className={[styles['char-modal__scope-btn'], saveScope.value === 'project' ? styles['char-modal__scope-btn--on'] : ''].join(' ')}
                                        onClick={() => { saveScope.value = 'project'; }}
                                    >
                                        <Icon icon="solar:folder-with-files-linear" width={15} />
                                        <span>この作品だけ上書き</span>
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                </ModalBody>
                <ModalFooter>
                    <Button variant="flat" isDisabled={isSaving.value} startContent={<Icon icon="material-symbols:close" width={18} />} onPress={onClose}>
                        閉じる
                    </Button>
                    <Button
                        color="primary"
                        isLoading={isSaving.value}
                        startContent={isSaving.value === false ? <Icon icon="material-symbols:check" width={18} /> : undefined}
                        isDisabled={draftName.value.trim() === ''}
                        onPress={async () => {
                            if (isSaving.value === true) return;
                            isSaving.value = true;
                            try {
                                await onSaveCharacter(
                                    {
                                        name: draftName.value.trim(),
                                        heightCm: draftHeight.value,
                                        headRatio: draftHeadRatio.value,
                                        color: draftColor.value,
                                        description: draftDesc.value,
                                    },
                                    allowProjectScope === true ? saveScope.value : 'library',
                                );
                            } finally {
                                isSaving.value = false;
                            }
                        }}
                    >
                        {allowProjectScope === true ? '保存して3Dへ反映' : 'ライブラリに保存'}
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
