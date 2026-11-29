import { Button, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Textarea } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData } from 'react-router';

import { ConfirmModal } from '~/components/ConfirmModal';
import { StandaloneBlockEditorModal } from '~/components/PromptEditor';
import { REFERENCE_KIND_ICONS } from '~/components/ReferencePanel';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { toBlockItem, toCatalogItem } from '~/components/screens/viewModels';
import { UploadModal } from '~/components/UploadModal';
import { CharacterSettingsModal } from '~/components/vcon/CharacterSettingsModal';
import { showSnackbar } from '~/contexts/snackbar';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { LIBRARY_REFERENCE_KINDS, adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import { expandBlockInlines } from '~/utils/PromptDoc';

import styles from './LibraryScreen.module.scss';

import type { PromptBlockItem, ReferenceItem } from '~/components/GenerateViewModels';
import type { OperationResult } from '~/hooks/useOperation';
import type { ResolvedCharacterConfig } from '~/previs/previs-engine';
import type { LibraryLoaderData } from '~/routes/library';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


/**
 * Library の参照をキャラクターと種類ごとに分ける
 *
 * @param references Library/Characters の下の参照
 * @returns キャラクター名ごとの、種類ごとの参照
 */
function groupByCharacter(references: ReferenceItem[]): { character: string; kinds: { kind: string; items: ReferenceItem[] }[] }[] {
    const characters = new Map<string, Map<string, ReferenceItem[]>>();
    for (const reference of references) {
        // Library/Characters/<キャラクター>/<種類>/<ファイル> の形だけを分け、それ以外は「その他」にまとめる
        const [, , character = 'その他', kind = 'その他'] = reference.path.split('/');
        const kinds = characters.get(character) ?? new Map<string, ReferenceItem[]>();
        kinds.set(kind, [...(kinds.get(kind) ?? []), reference]);
        characters.set(character, kinds);
    }
    const kindOrder = (kind: string) => {
        const index = (LIBRARY_REFERENCE_KINDS as readonly string[]).indexOf(kind);
        return index === -1 ? LIBRARY_REFERENCE_KINDS.length : index;
    };
    return [...characters.entries()]
        .sort(([left], [right]) => left.localeCompare(right, 'ja'))
        .map(([character, kinds]) => ({
            character,
            kinds: [...kinds.entries()].sort(([left], [right]) => kindOrder(left) - kindOrder(right)).map(([kind, items]) => ({ kind, items })),
        }));
}


/**
 * ライブラリ: 全作品で使う定型文ブロックと、キャラクターの参照
 */
export function LibraryScreen() {
    const data = useLoaderData() as LibraryLoaderData;
    const blockOperation = useOperation();
    const referenceOperation = useOperation();
    const editingBlock = useSignal<PromptBlockItem | null>(null);
    const deletingBlock = useSignal<PromptBlockItem | null>(null);
    const isDeleting = useSignal(false);
    const isNamingBlock = useSignal(false);
    const newBlockName = useSignal('');
    const isCreatingBlock = useSignal(false);
    const uploadFiles = useSignal<File[]>([]);
    const descriptionTarget = useSignal<ReferenceItem | null>(null);
    const descriptionDraft = useSignal('');
    const isCharModalOpen = useSignal(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    const blocks = data.blocks.map(toBlockItem).sort((left, right) => left.name.localeCompare(right.name, 'ja'));
    const references = (data.references as Parameters<typeof toCatalogItem>[0][]).map(toCatalogItem);
    const characters = groupByCharacter(references);
    const characterConfigs: ResolvedCharacterConfig[] = (data.characters ?? []).map(character => ({
        name: character.name,
        heightCm: character.heightCm,
        headRatio: character.headRatio,
        color: character.color,
        description: character.description,
    }));

    /**
     * 失敗した操作の理由を出す
     *
     * @param result action の結果
     * @returns 成功していれば true
     */
    const isSucceeded = (result: OperationResult): boolean => {
        if (result.ok === false) {
            void showSnackbar('error', result.error);
            return false;
        }
        return true;
    };

    /**
     * 名前を付けて空の定型文ブロックを作り、そのまま編集の面を開く
     */
    const createBlock = async () => {
        const name = newBlockName.value.trim();
        isCreatingBlock.value = true;
        try {
            const result = await blockOperation.run<{ id: string; name: string }>({ intent: 'createBlock', name, content: { paragraphs: [[]] } });
            if (isSucceeded(result) === false || result.ok === false) {
                return;
            }
            isNamingBlock.value = false;
            void showSnackbar('success', `定型文ブロック「${name}」を作りました。中身を書くと自動で保存します。`);
            editingBlock.value = { blockId: result.result.id, name, content: { paragraphs: [[]] }, usedSessionCount: 0 };
        } finally {
            isCreatingBlock.value = false;
        }
    };

    /**
     * 選んだ保存先へファイルを1件ずつアップロードする
     *
     * @param destination 保存先 (ライブラリのキャラクターと種類)
     */
    const upload = async (destination: UploadDestination) => {
        let count = 0;
        for (const file of uploadFiles.value) {
            const form = new FormData();
            form.set('intent', 'uploadReference');
            form.set('file', file);
            form.set('kind', destination.kind);
            form.set('character', destination.scope === 'library' ? destination.character : '');
            const result = await referenceOperation.run(form);
            if (result.ok === false) {
                void showSnackbar('error', `${file.name} を保存できませんでした。${result.error}`);
                continue;
            }
            count += 1;
        }
        uploadFiles.value = [];
        if (count > 0) {
            void showSnackbar('success', `${count} 件を ${describeUploadDestination(destination)} に保存しました。`);
        }
    };

    /**
     * 説明文の編集を閉じ、内容が変わっていれば保存する
     */
    const closeDescription = async () => {
        const target = descriptionTarget.value;
        descriptionTarget.value = null;
        if (target === null || descriptionDraft.value === (target.description ?? '')) {
            return;
        }
        const result = await referenceOperation.run({ intent: 'saveReferenceDescription', path: target.path, description: descriptionDraft.value });
        if (isSucceeded(result) === true) {
            void showSnackbar('success', `${target.name} の説明文を保存しました。`);
        }
    };

    return (
        <div className="flex h-full flex-col">
            <ScreenHeader icon="solar:library-linear" context="全作品で共有" title="ライブラリ" />
            <main className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
                <div className={styles['library']}>
                    <section className={styles['library__section']}>
                        <div className={styles['library__section-header']}>
                            <h2 className={styles['library__heading']}>
                                <Icon icon="solar:layers-linear" width="18" />
                                定型文ブロック
                            </h2>
                            <Button size="sm" variant="flat" color="primary" startContent={<Icon icon="solar:add-circle-linear" width="18" />} onPress={() => {
                                newBlockName.value = '';
                                isNamingBlock.value = true;
                            }}>
                                新しい定型文ブロック
                            </Button>
                        </div>
                        {blocks.length === 0 && (
                            <p className={styles['library__empty']}>まだ定型文ブロックはありません。プロンプトの文を選んで「ブロックにする」でも作れます。</p>
                        )}
                        <ul className="flex flex-col gap-2">
                            {blocks.map(block => (
                                <li key={block.blockId} className={styles['block-card']}>
                                    <div className={styles['block-card__header']}>
                                        <span className="min-w-0 flex-1 truncate font-bold">{block.name}</span>
                                        <span className="shrink-0 text-xs text-app-placeholder">{block.usedSessionCount} 個のセッションで使用中</span>
                                        <Button size="sm" variant="light" startContent={<Icon icon="solar:pen-linear" width="16" />} onPress={() => {
                                            editingBlock.value = block;
                                        }}>
                                            編集
                                        </Button>
                                        <Button size="sm" variant="light" isIconOnly aria-label={`${block.name} をごみ箱に移す`} className="text-danger" onPress={() => {
                                            deletingBlock.value = block;
                                        }}>
                                            <Icon icon="solar:trash-bin-trash-linear" width="18" />
                                        </Button>
                                    </div>
                                    <p className={styles['block-card__body']}>
                                        {block.content.paragraphs.map(paragraph => expandBlockInlines(paragraph, [])).join('\n') || '(中身はまだありません)'}
                                    </p>
                                </li>
                            ))}
                        </ul>
                    </section>

                    <section className={styles['library__section']}>
                        <div className={styles['library__section-header']}>
                            <h2 className={styles['library__heading']}>
                                <Icon icon="solar:users-group-rounded-linear" width="18" />
                                キャラクターの参照
                            </h2>
                            <Button size="sm" variant="flat" startContent={<Icon icon="solar:user-id-linear" width="18" />} onPress={() => {
                                isCharModalOpen.value = true;
                            }}>
                                キャラ設定 (身長・色)
                            </Button>
                            <Button size="sm" variant="flat" color="primary" startContent={<Icon icon="solar:upload-linear" width="18" />} onPress={() => fileInputRef.current?.click()}>
                                ファイルをアップロード
                            </Button>
                            <input
                                ref={fileInputRef}
                                type="file"
                                multiple
                                accept="image/*,video/*,audio/*"
                                className="hidden"
                                onChange={(event) => {
                                    const files = [...(event.target.files ?? [])];
                                    event.target.value = '';
                                    if (files.length > 0) {
                                        uploadFiles.value = files;
                                    }
                                }}
                            />
                        </div>
                        {characters.length === 0 && (
                            <p className={styles['library__empty']}>Library/Characters にファイルがありません。「ファイルをアップロード」でキャラクターと種類を選んで保存できます。</p>
                        )}
                        {characters.map(group => (
                            <div key={group.character} className="mt-3 first:mt-0">
                                <h3 className="flex items-center gap-1.5 text-sm font-bold">
                                    <Icon icon="solar:user-linear" width="16" />
                                    {group.character}
                                </h3>
                                {group.kinds.map(kindGroup => (
                                    <div key={kindGroup.kind} className="mt-1.5">
                                        <p className="text-xs text-app-placeholder">{kindGroup.kind}</p>
                                        <div className={styles['reference-grid']}>
                                            {kindGroup.items.map(reference => (
                                                <button
                                                    key={reference.path}
                                                    type="button"
                                                    className={styles['reference-grid__item']}
                                                    aria-label={`${reference.name} の説明文を編集`}
                                                    onClick={() => {
                                                        descriptionDraft.value = reference.description ?? '';
                                                        descriptionTarget.value = reference;
                                                    }}
                                                >
                                                    <span className={styles['reference-grid__media']}>
                                                        {reference.thumbnailUrl !== null
                                                            ? <img src={reference.thumbnailUrl} alt="" loading="lazy" className={styles['reference-grid__image']} />
                                                            : <Icon icon={REFERENCE_KIND_ICONS[reference.kind]} width="28" />}
                                                    </span>
                                                    <span className={styles['reference-grid__name']}>{reference.name}</span>
                                                    {reference.description !== undefined && reference.description !== '' && (
                                                        <span className={styles['reference-grid__description']}>{reference.description}</span>
                                                    )}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ))}
                    </section>
                </div>
            </main>

            <StandaloneBlockEditorModal
                block={editingBlock.value}
                references={references}
                onUpdate={async (blockId, block) => {
                    const result = await blockOperation.run({ intent: 'editBlock', blockID: blockId, name: block.name, content: block.content });
                    isSucceeded(result);
                }}
                onNotify={(level, text) => void showSnackbar(level, text)}
                onClose={() => {
                    editingBlock.value = null;
                }}
            />

            <Modal isOpen={isNamingBlock.value} onOpenChange={(isOpen) => {
                isNamingBlock.value = isOpen;
            }}>
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:layers-linear" width="22" />
                        新しい定型文ブロック
                    </ModalHeader>
                    <ModalBody>
                        <Input
                            autoFocus
                            label="ブロックの名前"
                            placeholder="例: 画風の指定"
                            value={newBlockName.value}
                            onValueChange={(value) => {
                                newBlockName.value = value;
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' && newBlockName.value.trim() !== '') {
                                    void createBlock();
                                    return;
                                }
                                // HeroUI の入力欄はキーの伝わりを止めるので、Esc などはモーダルへ渡す
                                if ('continuePropagation' in event) {
                                    event.continuePropagation();
                                }
                            }}
                        />
                    </ModalBody>
                    <ModalFooter>
                        <Button variant="flat" startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={() => {
                            isNamingBlock.value = false;
                        }}>
                            やめる
                        </Button>
                        <Button
                            color="primary"
                            isDisabled={newBlockName.value.trim() === ''}
                            isLoading={isCreatingBlock.value}
                            startContent={isCreatingBlock.value === false ? <Icon icon="solar:layers-linear" width="18" /> : undefined}
                            onPress={() => void createBlock()}
                        >
                            作って中身を書く
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </Modal>

            <ConfirmModal
                isOpen={deletingBlock.value !== null}
                title="定型文ブロックをごみ箱に移す"
                confirmLabel="ごみ箱に移す"
                isConfirming={isDeleting.value}
                onOpenChange={(isOpen) => {
                    if (isOpen === false) {
                        deletingBlock.value = null;
                    }
                }}
                onConfirm={async () => {
                    const block = deletingBlock.value;
                    if (block === null) {
                        return;
                    }
                    isDeleting.value = true;
                    try {
                        const result = await blockOperation.run({ intent: 'deleteBlock', blockID: block.blockId });
                        if (isSucceeded(result) === true) {
                            void showSnackbar('success', `「${block.name}」をごみ箱に移しました。OS のごみ箱から戻せます。`);
                            deletingBlock.value = null;
                        }
                    } finally {
                        isDeleting.value = false;
                    }
                }}
            >
                「{deletingBlock.value?.name}」は {deletingBlock.value?.usedSessionCount ?? 0} 個のセッションで使われています。
                ごみ箱に移すと、それらのプロンプトでは「見つからない定型文ブロック」として表示され、中身は送られません。
            </ConfirmModal>

            <UploadModal
                files={uploadFiles.value}
                canUseProject={false}
                characters={characters.map(group => group.character).filter(character => character !== 'その他')}
                onUpload={upload}
                onRemember={(destination) => {
                    const stored = rememberUploadDestination(destination, null);
                    // ライブラリの画面では作品の参照を選べないので、保存するのはキャラクターの保存先だけ
                    if (stored !== null) {
                        saveUIState({ lastUploadDestination: stored });
                    }
                }}
                onClose={() => {
                    uploadFiles.value = [];
                }}
            />

            <Modal isOpen={descriptionTarget.value !== null} onOpenChange={isOpen => isOpen === false && void closeDescription()} size="lg">
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:pen-linear" width="22" />
                        説明文を編集
                    </ModalHeader>
                    <ModalBody>
                        {descriptionTarget.value?.thumbnailUrl !== null && descriptionTarget.value?.thumbnailUrl !== undefined && (
                            <img src={descriptionTarget.value.thumbnailUrl} alt="" className="max-h-48 self-start rounded-lg object-contain" />
                        )}
                        <p className="truncate text-sm text-app-light">{descriptionTarget.value?.path}</p>
                        <Textarea
                            autoFocus
                            minRows={3}
                            placeholder="この参照に何が写っているか (例: Character A の正面の全身)"
                            value={descriptionDraft.value}
                            onValueChange={(value) => {
                                descriptionDraft.value = value;
                            }}
                        />
                        <p className="text-xs text-app-placeholder">閉じると保存します。AI が参照を選ぶときや、参照の役割を書くときに使います。</p>
                    </ModalBody>
                    <ModalFooter>
                        <Button color="primary" startContent={<Icon icon="solar:check-circle-linear" width="18" />} onPress={() => void closeDescription()}>
                            完了
                        </Button>
                    </ModalFooter>
                </ModalContent>
            </Modal>

            <CharacterSettingsModal
                isOpen={isCharModalOpen.value}
                characters={characterConfigs}
                allowProjectScope={false}
                onClose={() => {
                    isCharModalOpen.value = false;
                }}
                onSaveCharacter={async (config) => {
                    const result = await referenceOperation.run({
                        intent: 'saveCharacter',
                        name: config.name,
                        character: {
                            heightCm: config.heightCm,
                            headRatio: config.headRatio,
                            color: config.color,
                            description: config.description,
                        },
                    });
                    if (isSucceeded(result) === true) {
                        void showSnackbar('success', `「${config.name}」のキャラクター設定 (身長 ${config.heightCm}cm・${config.headRatio}頭身) を保存しました。`);
                    }
                }}
            />
        </div>
    );
}
