import { Button, Input, ModalBody, ModalContent, ModalFooter, ModalHeader, Textarea, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { signal, useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData } from 'react-router';

import { AppModal } from '~/components/AppModal';
import { REFERENCE_KIND_ICONS } from '~/components/ReferencePanel';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { toCatalogItem } from '~/components/screens/viewModels';
import { UploadModal } from '~/components/UploadModal';
import { CharacterSettingsModal } from '~/components/vcon/CharacterSettingsModal';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { usePreservedScroll } from '~/hooks/usePreservedScroll';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { LIBRARY_REFERENCE_KINDS, adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';

import styles from './LibraryScreen.module.scss';

import type { ReferenceItem } from '~/components/GenerateViewModels';
import type { ResolvedCharacterConfig } from '~/previs/previs-engine';
import type { LibraryLoaderData } from '~/routes/library';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


/** ライブラリ画面で直近に選んでいたキャラクター名 (タブ往復でも維持する) */
const lastSelectedCharacterName = signal<string | null>(null);

/** 種別チップの並び順 (代表的な三面図・顔・衣装を前に置く) */
const KIND_DISPLAY_ORDER = ['Sheet', 'Face', 'Outfit', 'Look', 'Capture'] as const;

interface CharacterReferenceEntry {
    item: ReferenceItem;
    kind: string;
}

interface CharacterOverview {
    name: string;
    config: ResolvedCharacterConfig | null;
    items: CharacterReferenceEntry[];
    kindCounts: Map<string, number>;
    coverThumbnailUrl: string | null;
}

/**
 * キャラクター定義と参照ファイル一覧を、キャラクター単位のオブジェクトへ統合する
 *
 * @param references Library/Characters 配下の参照一覧
 * @param configs Character.json を持つキャラクター設定一覧
 * @returns キャラクターごとの統合一覧
 */
function buildCharacterOverviews(references: ReferenceItem[], configs: ResolvedCharacterConfig[]): CharacterOverview[] {
    const configByName = new Map(configs.map(config => [config.name, config]));
    const itemsByName = new Map<string, CharacterReferenceEntry[]>();

    for (const config of configs) {
        itemsByName.set(config.name, []);
    }
    for (const item of references) {
        // Library/Characters/<キャラクター>/<種類>/<ファイル> の構造から帰属先を抽出する
        const [, , character = 'その他', kind = 'その他'] = item.path.split('/');
        const list = itemsByName.get(character) ?? [];
        list.push({ item, kind });
        itemsByName.set(character, list);
    }

    const kindRank = (kind: string): number => {
        const index = (KIND_DISPLAY_ORDER as readonly string[]).indexOf(kind);
        if (index !== -1) return index;
        const fallback = (LIBRARY_REFERENCE_KINDS as readonly string[]).indexOf(kind);
        return fallback !== -1 ? KIND_DISPLAY_ORDER.length + fallback : KIND_DISPLAY_ORDER.length + LIBRARY_REFERENCE_KINDS.length;
    };

    return [...itemsByName.entries()]
        .sort(([left], [right]) => {
            if (left === 'その他') return 1;
            if (right === 'その他') return -1;
            return left.localeCompare(right, 'ja');
        })
        .map(([name, entries]) => {
            const sorted = [...entries].sort((left, right) => kindRank(left.kind) - kindRank(right.kind) || left.item.name.localeCompare(right.item.name, 'ja'));
            const kindCounts = new Map<string, number>();
            for (const entry of sorted) {
                kindCounts.set(entry.kind, (kindCounts.get(entry.kind) ?? 0) + 1);
            }
            const cover = sorted.find(entry => entry.item.thumbnailUrl !== null)?.item.thumbnailUrl ?? null;
            return {
                name,
                config: configByName.get(name) ?? null,
                items: sorted,
                kindCounts,
                coverThumbnailUrl: cover,
            };
        });
}


/**
 * ライブラリ: 全作品で共有するキャラクターと参照素材
 *
 * OOUI に従い、左の一覧 (スマホは上部チップバー) からキャラクターを選び、右ペインでそのキャラクターの属性 (身長・頭身・色) と
 * 種別ごとの参照素材・検索・アップロード・説明文編集を一貫して行う。
 */
export function LibraryScreen() {
    const data = useLoaderData() as LibraryLoaderData;
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const referenceOperation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    const uploadFiles = useSignal<File[]>([]);
    const descriptionTarget = useSignal<ReferenceItem | null>(null);
    const descriptionDraft = useSignal('');
    const activeKind = useSignal<string>('all');
    const searchQuery = useSignal('');
    const charModalInitialName = useSignal<string | undefined>(undefined);
    const isCharModalOpen = useSignal(false);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    const references = (data.references as Parameters<typeof toCatalogItem>[0][]).map(toCatalogItem);
    // Character.json が保存されているフォルダだけをキャラクター定義として扱う (リファレンス専用フォルダをキャラ扱いしない)
    const characterConfigs: ResolvedCharacterConfig[] = (data.characters ?? [])
        .filter(character => character.isSaved === true)
        .map(character => ({
            name: character.name,
            heightCm: character.heightCm,
            headRatio: character.headRatio,
            color: character.color,
            description: character.description,
        }));
    const characters = buildCharacterOverviews(references, characterConfigs);

    // 選択中のキャラクターを解決する (前回選んでいたキャラが存在すれば維持、なければ先頭)
    const selectedName = lastSelectedCharacterName.value !== null && characters.some(entry => entry.name === lastSelectedCharacterName.value)
        ? lastSelectedCharacterName.value
        : (characters[0]?.name ?? null);
    const activeCharacter = characters.find(entry => entry.name === selectedName) ?? null;

    // キャラクターを切り替えたときに存在しない種別フィルタが残らないようにする
    const availableKinds = activeCharacter !== null
        ? [...activeCharacter.kindCounts.keys()]
        : [];
    const effectiveKind = activeKind.value === 'all' || availableKinds.includes(activeKind.value)
        ? activeKind.value
        : 'all';

    const normalizedQuery = searchQuery.value.trim().toLowerCase();
    const visibleItems = (activeCharacter?.items ?? []).filter(({ item, kind }) => {
        if (effectiveKind !== 'all' && kind !== effectiveKind) {
            return false;
        }
        if (normalizedQuery === '') {
            return true;
        }
        return `${item.name}\n${item.description ?? ''}\n${kind}`.toLowerCase().includes(normalizedQuery);
    });

    const listScrollRef = usePreservedScroll<HTMLUListElement>('library-character-list');
    const gridScrollRef = usePreservedScroll<HTMLDivElement>(`library-grid:${selectedName ?? 'none'}:${effectiveKind}`);

    /**
     * キャラクターを選び、種別フィルタと検索をリセットする
     *
     * @param name 選択するキャラクター名
     */
    const selectCharacter = (name: string) => {
        lastSelectedCharacterName.value = name;
        activeKind.value = 'all';
        searchQuery.value = '';
    };

    /**
     * キャラクター設定モーダルを開く
     *
     * @param initialName 最初に開くキャラクター名 (空文字なら新規追加)
     */
    const openCharacterSettings = (initialName: string) => {
        charModalInitialName.value = initialName;
        isCharModalOpen.value = true;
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
            if (destination.scope === 'library' && destination.character !== '') {
                lastSelectedCharacterName.value = destination.character;
            }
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
            <ScreenHeader
                icon="solar:library-linear"
                context="全作品で共有"
                title="ライブラリ"
                actions={(
                    <>
                        <Button
                            size="sm"
                            variant="flat"
                            startContent={<Icon icon="solar:user-plus-linear" width="16" />}
                            onPress={() => openCharacterSettings('')}
                        >
                            キャラ追加
                        </Button>
                        <Button
                            size="sm"
                            variant="flat"
                            color="primary"
                            startContent={<Icon icon="solar:upload-linear" width="16" />}
                            onPress={() => fileInputRef.current?.click()}
                        >
                            アップロード
                        </Button>
                    </>
                )}
            />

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

            {characters.length === 0 ? (
                <main className="flex flex-1 items-center justify-center p-6">
                    <div className={styles['library-empty-state']}>
                        <Icon icon="solar:users-group-rounded-linear" width="40" className="text-app-placeholder" />
                        <p className="mt-3 text-sm font-bold text-app-normal">キャラクターがまだ登録されていません</p>
                        <p className="mt-1.5 text-xs leading-[1.6] text-app-light">
                            「キャラ追加」で身長や識別色を登録するか、「アップロード」から Library/Characters へ参照画像を保存できます。
                        </p>
                    </div>
                </main>
            ) : (
                <div className={styles['library-workspace']}>
                    {/* PC: 左ペインにキャラクター一覧 / スマホ: 上部に横スクロールのキャラクター切替バー */}
                    {isDesktop === true ? (
                        <aside className={styles['character-rail']} aria-label="キャラクター一覧">
                            <div className={styles['character-rail__header']}>
                                <span className={styles['character-rail__title']}>キャラクター ({characters.length})</span>
                                <Tooltip content="新しいキャラクターを追加" placement="right">
                                    <Button
                                        size="sm"
                                        variant="light"
                                        isIconOnly
                                        aria-label="新しいキャラクターを追加"
                                        onPress={() => openCharacterSettings('')}
                                    >
                                        <Icon icon="solar:user-plus-linear" width="17" />
                                    </Button>
                                </Tooltip>
                            </div>
                            <ul ref={listScrollRef} className={`${styles['character-rail__list']} scrollbar-thin`}>
                                {characters.map((entry) => {
                                    const isSelected = entry.name === selectedName;
                                    return (
                                        <li key={entry.name}>
                                            <button
                                                type="button"
                                                className={[
                                                    styles['character-rail__item'],
                                                    isSelected === true ? styles['character-rail__item--selected'] : '',
                                                ].join(' ')}
                                                aria-current={isSelected === true ? 'true' : undefined}
                                                onClick={() => selectCharacter(entry.name)}
                                            >
                                                <span className={styles['character-rail__avatar']}>
                                                    {entry.coverThumbnailUrl !== null ? (
                                                        <img src={entry.coverThumbnailUrl} alt="" loading="lazy" className={styles['character-rail__avatar-img']} />
                                                    ) : (
                                                        <Icon icon="solar:user-linear" width="20" style={entry.config !== null ? { color: entry.config.color } : undefined} />
                                                    )}
                                                </span>
                                                <span className={styles['character-rail__info']}>
                                                    <span className={styles['character-rail__name-row']}>
                                                        {entry.config !== null && (
                                                            <span className={styles['character-swatch']} style={{ background: entry.config.color }} />
                                                        )}
                                                        <span className="truncate font-bold">{entry.name}</span>
                                                    </span>
                                                    <span className={styles['character-rail__meta']}>
                                                        {entry.config !== null ? `${entry.config.heightCm}cm · ` : ''}
                                                        <span className="tabular-nums">{entry.items.length}</span> 件
                                                    </span>
                                                </span>
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        </aside>
                    ) : (
                        <nav className={`${styles['character-strip']} scrollbar-none`} aria-label="キャラクター切替">
                            {characters.map((entry) => {
                                const isSelected = entry.name === selectedName;
                                return (
                                    <button
                                        key={entry.name}
                                        type="button"
                                        className={[
                                            styles['character-strip__chip'],
                                            isSelected === true ? styles['character-strip__chip--selected'] : '',
                                        ].join(' ')}
                                        aria-current={isSelected === true ? 'true' : undefined}
                                        onClick={() => selectCharacter(entry.name)}
                                    >
                                        {entry.config !== null && (
                                            <span className={styles['character-swatch']} style={{ background: entry.config.color }} />
                                        )}
                                        <span className="max-w-[120px] truncate">{entry.name}</span>
                                        <span className="text-[11px] opacity-75 tabular-nums">{entry.items.length}</span>
                                    </button>
                                );
                            })}
                        </nav>
                    )}

                    {/* 右ペイン (スマホはメイン領域): 選択中キャラクターの属性と参照素材 */}
                    {activeCharacter !== null && (
                        <main className={styles['character-detail']}>
                            <header className={styles['character-detail__header']}>
                                <div className={styles['character-detail__identity']}>
                                    <div className="flex min-w-0 items-center gap-2">
                                        {activeCharacter.config !== null && (
                                            <span className={styles['character-swatch-lg']} style={{ background: activeCharacter.config.color }} />
                                        )}
                                        <h2 className="truncate text-base font-bold text-app-normal">{activeCharacter.name}</h2>
                                        {activeCharacter.config !== null && (
                                            <span className={styles['character-detail__spec']}>
                                                {activeCharacter.config.heightCm}cm · {activeCharacter.config.headRatio}頭身
                                            </span>
                                        )}
                                    </div>
                                    {activeCharacter.config !== null && activeCharacter.config.description !== '' && (
                                        <p className="mt-1 line-clamp-2 text-xs leading-[1.6] text-app-light">
                                            {activeCharacter.config.description}
                                        </p>
                                    )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                    {activeCharacter.name !== 'その他' && (
                                        <Button
                                            size="sm"
                                            variant="flat"
                                            startContent={<Icon icon={activeCharacter.config !== null ? 'solar:user-id-linear' : 'solar:user-plus-linear'} width="16" />}
                                            onPress={() => openCharacterSettings(activeCharacter.name)}
                                        >
                                            {activeCharacter.config !== null ? '属性を編集' : 'キャラとして登録'}
                                        </Button>
                                    )}
                                </div>
                            </header>

                            <div className={styles['character-detail__toolbar']}>
                                <div className={`${styles['character-detail__kinds']} scrollbar-none`} role="group" aria-label="参照の種類で絞り込み">
                                    <Button
                                        size="sm"
                                        variant={effectiveKind === 'all' ? 'solid' : 'flat'}
                                        color={effectiveKind === 'all' ? 'primary' : 'default'}
                                        startContent={<Icon icon="solar:folder-with-files-linear" width="14" />}
                                        onPress={() => { activeKind.value = 'all'; }}
                                    >
                                        すべて ({activeCharacter.items.length})
                                    </Button>
                                    {availableKinds.map(kind => (
                                        <Button
                                            key={kind}
                                            size="sm"
                                            variant={effectiveKind === kind ? 'solid' : 'flat'}
                                            color={effectiveKind === kind ? 'primary' : 'default'}
                                            startContent={<Icon icon="solar:folder-linear" width="14" />}
                                            onPress={() => { activeKind.value = kind; }}
                                        >
                                            {kind} ({activeCharacter.kindCounts.get(kind) ?? 0})
                                        </Button>
                                    ))}
                                </div>
                                <Input
                                    size="sm"
                                    className={styles['character-detail__search']}
                                    aria-label="名前や説明文で絞り込む"
                                    placeholder="名前・説明で絞り込み"
                                    startContent={<Icon icon="solar:magnifer-linear" width="16" className="text-app-placeholder" />}
                                    isClearable
                                    value={searchQuery.value}
                                    onValueChange={(value) => {
                                        searchQuery.value = value;
                                    }}
                                />
                            </div>

                            <div ref={gridScrollRef} className={`${styles['character-detail__body']} scrollbar-thin`}>
                                {visibleItems.length === 0 ? (
                                    <p className={styles['library__empty']}>
                                        {activeCharacter.items.length === 0
                                            ? 'このキャラクターにはまだ参照ファイルがありません。右上の「アップロード」から追加できます。'
                                            : '条件に一致する参照ファイルがありません。別の種類や言葉で絞り込んでください。'}
                                    </p>
                                ) : (
                                    <div className={styles['reference-grid']}>
                                        {visibleItems.map(({ item: reference, kind }) => (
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
                                                    {effectiveKind === 'all' && (
                                                        <span className={styles['reference-grid__badge']}>{kind}</span>
                                                    )}
                                                </span>
                                                <span className={styles['reference-grid__name']}>{reference.name}</span>
                                                {reference.description !== undefined && reference.description !== '' && (
                                                    <span className={styles['reference-grid__description']}>{reference.description}</span>
                                                )}
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>
                        </main>
                    )}
                </div>
            )}

            <UploadModal
                files={uploadFiles.value}
                canUseProject={false}
                characters={characters.map(group => group.name).filter(character => character !== 'その他')}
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

            <AppModal isOpen={descriptionTarget.value !== null} onOpenChange={isOpen => isOpen === false && void closeDescription()} size="lg">
                <ModalContent>
                    <ModalHeader className="flex items-center gap-2">
                        <Icon icon="solar:pen-linear" width="22" />
                        説明文を編集
                    </ModalHeader>
                    <ModalBody>
                        {descriptionTarget.value?.thumbnailUrl !== null && descriptionTarget.value?.thumbnailUrl !== undefined && (
                            <img src={descriptionTarget.value.thumbnailUrl} alt="" className="max-h-56 self-start rounded-lg object-contain" />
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
            </AppModal>

            <CharacterSettingsModal
                isOpen={isCharModalOpen.value}
                characters={characterConfigs}
                initialCharacterName={charModalInitialName.value}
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
                        lastSelectedCharacterName.value = config.name;
                        void showSnackbar('success', `「${config.name}」のキャラクター設定 (身長 ${config.heightCm}cm・${config.headRatio}頭身) を保存しました。`);
                    }
                }}
            />
        </div>
    );
}
