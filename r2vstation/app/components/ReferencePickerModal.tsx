import { Button, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Spinner } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import { AppModal, SHEET_MEDIA_QUERY } from '~/components/AppModal';
import { REFERENCE_KIND_ICONS } from '~/components/ReferencePanel';
import { useMediaQuery } from '~/hooks/useMediaQuery';

import styles from './ReferencePickerModal.module.scss';

import type { ReferenceItem } from '~/components/GenerateViewModels';


interface ReferencePickerModalProps {
    isOpen: boolean;
    /** 参照カタログを読み込み中か */
    isLoading?: boolean;
    /** 作品と Library にある参照 (refId はパス) */
    references: ReferenceItem[];
    /** いま参照欄にあるファイルのパス */
    selectedPaths: ReadonlySet<string>;
    /** 押した参照を参照欄へ足す・外す */
    onToggle: (reference: ReferenceItem) => void;
    onClose: () => void;
}


/**
 * 参照パスから絞り込みチップ用のフォルダカテゴリ名を抽出する
 *
 * @param filePath 作品ルートからの相対パス
 * @returns カテゴリラベル (Library / Location / Look / Motion / Other 等)
 */
function resolveFolderCategory(filePath: string): string {
    const parts = filePath.split('/');
    if (parts[0] === 'Library') return 'Library';
    if (parts[1] === '02_Reference' && parts[2] !== undefined) return parts[2];
    if (parts[1] === '04_Media' && parts[2] === 'Generated') return '生成画像';
    return parts[1] ?? 'その他';
}


/**
 * 作品と Library のフォルダにあるファイルから参照を選ぶ面
 *
 * 押すたびに参照欄へ足す・外すを切り替え、何枚でも続けて選べる。名前と説明文・フォルダ別チップで絞り込める。
 */
export function ReferencePickerModal({ isOpen, isLoading = false, references, selectedPaths, onToggle, onClose }: ReferencePickerModalProps) {
    const isSheet = useMediaQuery(SHEET_MEDIA_QUERY);
    const query = useSignal('');
    const activeCategory = useSignal<string>('all');

    // 実在するフォルダカテゴリだけを優先順 (Look・Location・Motion・Library・その他) でチップ化する
    const preferredOrder = ['Look', 'Location', 'Motion', 'Other', 'Library', '生成画像'];
    const categoryCounts = new Map<string, number>();
    for (const reference of references) {
        const cat = resolveFolderCategory(reference.path);
        categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
    }
    const categories = [...categoryCounts.keys()].sort((a, b) => {
        const ia = preferredOrder.indexOf(a);
        const ib = preferredOrder.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b, 'ja');
    });

    const normalized = query.value.trim().toLowerCase();
    const filtered = references.filter((reference) => {
        if (activeCategory.value !== 'all' && resolveFolderCategory(reference.path) !== activeCategory.value) {
            return false;
        }
        if (normalized === '') {
            return true;
        }
        return `${reference.path}\n${reference.description ?? ''}`.toLowerCase().includes(normalized);
    });

    return (
        <AppModal isOpen={isOpen} onOpenChange={isOpenNext => isOpenNext === false && onClose()} size="4xl" scrollBehavior="inside" sheetHeight="full">
            <ModalContent>
                <ModalHeader className="flex items-center gap-2">
                    <Icon icon="solar:folder-open-linear" width="22" />
                    フォルダから参照を選ぶ
                </ModalHeader>
                <ModalBody>
                    {/* スマホは絞り込みを一覧の上に貼り付け、フォルダの切り替えは横スクロールの1行にする */}
                    <div className="flex flex-col gap-3 max-md:sticky max-md:top-[-8px] max-md:z-10 max-md:-mx-4 max-md:gap-2 max-md:bg-content1 max-md:px-4 max-md:pb-2 max-md:pt-2">
                        <Input
                            size="sm"
                            // スマホで開いた直後にキーボードが一覧を隠さないよう、自動で入力欄に入るのは PC だけにする
                            autoFocus={isSheet === false}
                            aria-label="名前と説明文で絞り込む"
                            placeholder="名前と説明文で絞り込む (例: Character A)"
                            startContent={<Icon icon="solar:magnifer-linear" width="16" className="text-app-placeholder" />}
                            value={query.value}
                            onValueChange={(value) => {
                                query.value = value;
                            }}
                        />
                        {categories.length > 1 && (
                            <div className="scrollbar-none flex flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:overflow-x-auto [&>button]:shrink-0" role="group" aria-label="フォルダで絞り込み">
                                <Button
                                    size="sm"
                                    variant={activeCategory.value === 'all' ? 'solid' : 'flat'}
                                    color={activeCategory.value === 'all' ? 'primary' : 'default'}
                                    startContent={<Icon icon="solar:folder-with-files-linear" width="14" />}
                                    onPress={() => { activeCategory.value = 'all'; }}
                                >
                                すべて ({references.length})
                                </Button>
                                {categories.map((cat) => (
                                    <Button
                                        key={cat}
                                        size="sm"
                                        variant={activeCategory.value === cat ? 'solid' : 'flat'}
                                        color={activeCategory.value === cat ? 'primary' : 'default'}
                                        startContent={<Icon icon={cat === 'Library' ? 'solar:library-linear' : 'solar:folder-linear'} width="14" />}
                                        onPress={() => { activeCategory.value = cat; }}
                                    >
                                        {cat} ({categoryCounts.get(cat) ?? 0})
                                    </Button>
                                ))}
                            </div>
                        )}
                    </div>
                    {isLoading === true && references.length === 0 ? (
                        <div className="flex items-center justify-center gap-2 py-10 text-sm text-app-light">
                            <Spinner size="sm" />
                            <span>参照を読み込んでいます...</span>
                        </div>
                    ) : filtered.length === 0 && (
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
        </AppModal>
    );
}
