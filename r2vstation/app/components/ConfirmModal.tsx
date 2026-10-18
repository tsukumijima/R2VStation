import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import type { ReactNode } from 'react';


interface ConfirmModalProps {
    /** モーダルが開いているかどうか */
    isOpen: boolean;
    /** 見出し (何に対する操作かを短く) */
    title: string;
    /** 見出しのアイコン */
    icon?: string;
    /** 本文 (何が消え、元に戻せるかどうか) */
    children: ReactNode;
    /** 実行ボタンの文言 */
    confirmLabel: string;
    /** 実行ボタンのアイコン */
    confirmIcon?: string;
    /** 実行中かどうか (ボタンをスピナーにし、二重実行を防ぐ) */
    isConfirming?: boolean;
    /** 実行ボタンを押したときの処理 (閉じるのは呼び出し側が行う) */
    onConfirm: () => void | Promise<void>;
    /** モーダルの開閉を反映するコールバック */
    onOpenChange: (isOpen: boolean) => void;
}


/**
 * 元に戻せない操作 (削除・片付け) の前に挟む確認モーダル
 *
 * 破壊的な操作だけに使い、取り消せる操作はスナックバーの「元に戻す」で済ませる。
 * 実行ボタンは常に危険色で、キャンセルが既定の選択になる。
 */
export function ConfirmModal({
    isOpen,
    title,
    icon = 'solar:danger-triangle-linear',
    children,
    confirmLabel,
    confirmIcon = 'solar:trash-bin-trash-linear',
    isConfirming = false,
    onConfirm,
    onOpenChange,
}: ConfirmModalProps) {
    return (
        <Modal
            isOpen={isOpen}
            onOpenChange={onOpenChange}
            size="lg"
            isDismissable={isConfirming === false}
            isKeyboardDismissDisabled={isConfirming}
        >
            <ModalContent>
                <ModalHeader className="flex items-center gap-2 text-danger">
                    <Icon icon={icon} width="24" />
                    {title}
                </ModalHeader>
                <ModalBody>
                    <div className="text-sm leading-[1.6]">{children}</div>
                </ModalBody>
                <ModalFooter>
                    <Button variant="flat" isDisabled={isConfirming} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={() => onOpenChange(false)}>
                        キャンセル
                    </Button>
                    <Button
                        color="danger"
                        isLoading={isConfirming}
                        startContent={isConfirming === false ? <Icon icon={confirmIcon} width="18" /> : undefined}
                        onPress={() => void onConfirm()}
                    >
                        {confirmLabel}
                    </Button>
                </ModalFooter>
            </ModalContent>
        </Modal>
    );
}
