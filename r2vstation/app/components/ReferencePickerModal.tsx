import { Button, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import { REFERENCE_KIND_ICONS } from '~/components/ReferencePanel';

import styles from './ReferencePickerModal.module.scss';

import type { ReferenceItem } from '~/components/GenerateViewModels';


interface ReferencePickerModalProps {
    isOpen: boolean;
    /** 作品と Library にある参照 (refId はパス) */
    references: ReferenceItem[];
    /** いま参照欄にあるファイルのパス */
    selectedPaths: ReadonlySet<string>;
    /** 押した参照を参照欄へ足す・外す */
    onToggle: (reference: ReferenceItem) => void;
    onClose: () => void;
}


/**
 * 作品と Library のフォルダにあるファイルから参照を選ぶ面
 *
 * 押すたびに参照欄へ足す・外すを切り替え、何枚でも続けて選べる。名前と説明文で絞り込める。
 */
export function ReferencePickerModal({ isOpen, references, selectedPaths, onToggle, onClose }: ReferencePickerModalProps) {
    const query = useSignal('');
    const normalized = query.value.trim().toLowerCase();
    const filtered = normalized === ''
        ? references
        : references.filter(reference => `${reference.path}\n${reference.description ?? ''}`.toLowerCase().includes(normalized));

    return (
        <Modal isOpen={isOpen} onOpenChange={isOpenNext => isOpenNext === false && onClose()} size="4xl" scrollBehavior="inside">
            <ModalContent>
                <ModalHeader className="flex items-center gap-2">
                    <Icon icon="solar:folder-open-linear" width="22" />
                    フォルダから参照を選ぶ
                </ModalHeader>
                <ModalBody>
                    <Input
                        size="sm"
                        autoFocus
                        aria-label="名前と説明文で絞り込む"
                        placeholder="名前と説明文で絞り込む (例: Character A)"
                        startContent={<Icon icon="solar:magnifer-linear" width="16" className="text-app-placeholder" />}
                        value={query.value}
                        onValueChange={(value) => {
                            query.value = value;
                        }}
                    />
                    {filtered.length === 0 && (
                        <p className="py-6 text-center text-sm text-app-placeholder">
                            {references.length === 0
                                ? '作品の 02_Reference と Library/Characters にファイルがありません。「ファイルをアップロード」から追加できます。'
                                : '一致する参照がありません。別の言葉で絞り込んでください。'}
                        </p>
                    )}
                    <div className={styles['reference-picker']}>
                        {filtered.map((reference) => {
                            const isSelected = selectedPaths.has(reference.path);
                            return (
                                <button
                                    key={reference.path}
                                    type="button"
                                    className={[styles['reference-picker__item'], isSelected === true ? styles['reference-picker__item--selected'] : ''].join(' ')}
                                    aria-pressed={isSelected}
                                    onClick={() => onToggle(reference)}
                                >
                                    <span className={styles['reference-picker__media']}>
                                        {reference.thumbnailUrl !== null
                                            ? <img src={reference.thumbnailUrl} alt="" loading="lazy" className={styles['reference-picker__image']} />
                                            : <Icon icon={REFERENCE_KIND_ICONS[reference.kind]} width="28" />}
                                        {isSelected === true && (
                                            <span className={styles['reference-picker__check']}>
                                                <Icon icon="solar:check-circle-bold" width="22" />
                                            </span>
                                        )}
                                    </span>
                                    <span className={styles['reference-picker__name']}>{reference.name}</span>
                                    <span className={`${styles['reference-picker__folder']} truncate-start`}>
                                        <span dir="ltr">{reference.path.split('/').slice(0, -1).join('/')}</span>
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </ModalBody>
                <ModalFooter>
                    <Button color="primary" startContent={<Icon icon="solar:check-circle-linear" width="18" />} onPress={onClose}>
                        完了
                    </Button>
                </ModalFooter>
            </ModalContent>
        </Modal>
    );
}
