import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { gridColumnsFor, MaterialGrid } from '~/components/MaterialGrid';
import { mediaUrl } from '~/components/screens/viewModels';

import type { MaterialEntry } from '~/components/MaterialFolderTree';


interface MaterialComposeModalProps {
    /** 並べる画像 (null なら閉じている)。並びの初期値は選んだ順 */
    entries: MaterialEntry[] | null;
    isDesktop: boolean;
    isSaving: boolean;
    /** いまの並びで1枚にして保存する */
    onSave: (paths: string[]) => void;
    onClose: () => void;
}


/**
 * 選んだ画像を格子に並べて1枚にするモーダル
 *
 * 一覧で2枚以上を選び、選択中のバーの「並べて1枚に」を押したときだけ開く。プレビューの画像をドラッグして並びを直してから保存する。
 */
export function MaterialComposeModal({ entries, isDesktop, isSaving, onSave, onClose }: MaterialComposeModalProps) {
    // 閉じるアニメーションの間も、閉じる直前の画像を出したままにする
    const lastEntriesRef = useRef<MaterialEntry[]>([]);
    if (entries !== null) {
        lastEntriesRef.current = entries;
    }
    const shownEntries = entries ?? lastEntriesRef.current;
    // プレビューの上で並べ替えた順 (開き直したら選んだ順から始める)
    const order = useSignal<string[]>([]);
    const openKey = entries?.map(entry => entry.path).join('\n') ?? null;
    useEffect(() => {
        if (openKey !== null) {
            order.value = openKey.split('\n');
        }
    }, [openKey, order]);

    const orderedEntries = order.value
        .map(path => shownEntries.find(entry => entry.path === path))
        .filter(entry => entry !== undefined);

    return (
        <AppModal
            isOpen={entries !== null}
            onOpenChange={(isOpen) => {
                if (isOpen === false) {
                    onClose();
                }
            }}
            size="5xl"
            sheetHeight="full"
            scrollBehavior="inside"
            isDismissable={isSaving === false}
            classNames={{ base: 'sm:h-[calc(100dvh_-_64px)]' }}
        >
            <ModalContent>
                <ModalHeader className="flex items-center gap-2">
                    <Icon icon="solar:widget-4-linear" width="22" />
                    {orderedEntries.length} 枚を並べて1枚に
                </ModalHeader>
                <ModalBody className="flex min-h-0 flex-col gap-2 px-2 pb-0">
                    <div className="flex min-h-[320px] flex-1 flex-col">
                        <MaterialGrid
                            items={orderedEntries.map(entry => ({ path: entry.path, name: entry.name, url: mediaUrl('files', entry.path) }))}
                            onReorder={(paths) => {
                                order.value = paths;
                            }}
                        />
                    </div>
                    <p className="px-2 text-xs leading-[1.6] text-app-light">
                        {gridColumnsFor(orderedEntries.length)} 列に並べ、余白は黒で埋めます。
                        {isDesktop === true ? '画像をドラッグすると並びを直せます。' : '画像を長押しして動かすと並びを直せます。'}
                        保存すると、左上の画像の隣に置きます。
                    </p>
                </ModalBody>
                <ModalFooter>
                    <Button variant="flat" isDisabled={isSaving} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={onClose}>
                        キャンセル
                    </Button>
                    <Button
                        color="primary"
                        className="font-bold"
                        isLoading={isSaving}
                        startContent={isSaving === false ? <Icon icon="solar:diskette-linear" width="18" /> : undefined}
                        onPress={() => onSave(orderedEntries.map(entry => entry.path))}
                    >
                        並べて保存
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
