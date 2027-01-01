import { ModalBody, ModalContent, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { Fragment } from 'react';

import { AppModal } from '~/components/AppModal';


/** ショートカットのキー (icon があればキーの名前の代わりにアイコンで出す) */
interface ShortcutKey {
    label: string;
    icon?: string;
}

/** ショートカット (同じ操作に割り当てた別のキーの組み合わせは alternatives に並べる) */
interface Shortcut {
    name: string;
    alternatives: ShortcutKey[][];
}

const ARROW_KEYS: ShortcutKey = { label: '矢印', icon: 'solar:move-linear' };
const LEFT_KEY: ShortcutKey = { label: '←', icon: 'solar:arrow-left-linear' };
const RIGHT_KEY: ShortcutKey = { label: '→', icon: 'solar:arrow-right-linear' };


interface MaterialShortcutModalProps {
    isOpen: boolean;
    onOpenChange: (isOpen: boolean) => void;
}


/**
 * 素材画面のキーボードショートカットの一覧
 */
export function MaterialShortcutModal({ isOpen, onOpenChange }: MaterialShortcutModalProps) {
    // Mac では Ctrl の代わりに Command を書く
    const ctrlOrCmd: ShortcutKey = { label: typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) === true ? 'Cmd' : 'Ctrl' };
    const groups: { name: string; icon: string; shortcuts: Shortcut[] }[] = [
        {
            name: '一覧で素材を選んでいるとき',
            icon: 'solar:check-square-linear',
            shortcuts: [
                { name: '選択を移動する', alternatives: [[ARROW_KEYS]] },
                { name: '選択する範囲を広げる', alternatives: [[{ label: 'Shift' }, ARROW_KEYS]] },
                { name: '選択を変えずにカーソルだけを移動する', alternatives: [[{ label: 'Ctrl' }, ARROW_KEYS]] },
                { name: 'カーソルの位置の素材を選択する / 外す', alternatives: [[{ label: 'Ctrl' }, { label: 'Space' }]] },
                { name: '選んでいる素材を拡大表示する', alternatives: [[{ label: 'Space' }], [{ label: 'Enter' }]] },
                { name: 'このフォルダの素材をすべて選択する', alternatives: [[ctrlOrCmd, { label: 'A' }]] },
                { name: '選んでいる素材をダウンロードする (50 件まで)', alternatives: [[{ label: 'D' }]] },
                { name: '選択を解除する', alternatives: [[{ label: 'Esc' }]] },
            ],
        },
        {
            name: '拡大表示しているとき',
            icon: 'solar:gallery-wide-linear',
            shortcuts: [
                { name: '前の素材を表示する', alternatives: [[LEFT_KEY]] },
                { name: '次の素材を表示する', alternatives: [[RIGHT_KEY]] },
                { name: '拡大する / 縮小する (画像のみ)', alternatives: [[{ label: '+' }], [{ label: '-' }]] },
                { name: '元の大きさに戻す (画像のみ)', alternatives: [[{ label: '0' }]] },
                { name: '情報の表示を切り替える', alternatives: [[{ label: 'I' }]] },
                { name: 'ダウンロードする', alternatives: [[{ label: 'D' }]] },
                { name: '拡大表示を閉じる', alternatives: [[{ label: 'Space' }], [{ label: 'Esc' }]] },
            ],
        },
        {
            name: '全般',
            icon: 'solar:keyboard-linear',
            shortcuts: [
                { name: 'キーボードショートカットの一覧を表示する', alternatives: [[{ label: '/' }], [{ label: '?' }]] },
            ],
        },
    ];

    return (
        <AppModal isOpen={isOpen} onOpenChange={onOpenChange} size="xl" scrollBehavior="inside">
            <ModalContent>
                <ModalHeader className="flex items-center gap-2.5">
                    <Icon icon="solar:keyboard-linear" width="24" />
                    キーボードショートカット
                </ModalHeader>
                <ModalBody className="pb-6">
                    {groups.map((group, groupIndex) => (
                        <section key={group.name} className={groupIndex > 0 ? 'mt-3' : undefined}>
                            <h3 className="flex items-center gap-2 text-sm font-bold text-app-primary-light">
                                <Icon icon={group.icon} width="18" />
                                {group.name}
                            </h3>
                            <ul className="mt-1.5 flex flex-col">
                                {group.shortcuts.map(shortcut => (
                                    <li key={shortcut.name} className="flex min-h-9 items-center gap-3 border-b border-app py-1 text-sm last:border-b-0">
                                        <span className="min-w-0 flex-1 leading-[1.6]">{shortcut.name}</span>
                                        <span className="flex shrink-0 items-center">
                                            {shortcut.alternatives.map((keys, alternativeIndex) => (
                                                <Fragment key={keys.map(key => key.label).join('+')}>
                                                    {alternativeIndex > 0 && <span className="mx-2 text-app-placeholder">/</span>}
                                                    {keys.map((key, keyIndex) => (
                                                        <Fragment key={key.label}>
                                                            {keyIndex > 0 && <span className="mx-1 text-app-placeholder">+</span>}
                                                            <kbd className="inline-flex h-7 min-w-8 items-center justify-center rounded-md border border-app-light bg-app-light px-2 font-sans text-[13px] tabular-nums" aria-label={key.label}>
                                                                {key.icon !== undefined ? <Icon icon={key.icon} width="16" /> : key.label}
                                                            </kbd>
                                                        </Fragment>
                                                    ))}
                                                </Fragment>
                                            ))}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </section>
                    ))}
                </ModalBody>
            </ModalContent>
        </AppModal>
    );
}
