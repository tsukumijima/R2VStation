import { Button, ButtonGroup, Input, ModalBody, ModalContent, ModalFooter, ModalHeader } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import {
    LIBRARY_REFERENCE_KINDS,
    PROJECT_REFERENCE_KINDS,
    describeUploadDestination,
    lastUploadDestination,
} from '~/stores/uploadDestination';

import type { UploadDestination } from '~/stores/uploadDestination';


/** 種類ごとの短い説明 (どれを選べばよいか迷わないため) */
const KIND_HINTS: Record<string, string> = {
    Location: '場所・背景',
    Look: '画風・色・光',
    Motion: '動き・カメラ',
    Other: 'その他',
    Capture: '映像から切り出した画像',
    Face: '顔・表情',
    Outfit: '衣装',
    Sheet: '設定画',
};


interface UploadModalProps {
    /** アップロードするファイル (空なら閉じている) */
    files: File[];
    /** 作品の参照を選べるか (false ならライブラリだけ) */
    canUseProject: boolean;
    /** 既存のキャラクター名 (入力の候補) */
    characters: string[];
    /** 保存先を決めてアップロードする。終わるまでボタンを読み込み中にする */
    onUpload: (destination: UploadDestination) => Promise<void>;
    /** 選んだ保存先を次の既定として覚える (サーバーの UI ステートへの保存は呼び出し側) */
    onRemember: (destination: UploadDestination) => void;
    onClose: () => void;
    /** 面の題名 (省略時はアップロード) */
    title?: string;
}


/**
 * アップロードの保存先を選ぶ面
 *
 * 種類を選ぶと保存先のフォルダが決まる。直前の選択を既定にするので、多くの場合はそのまま保存を押すだけで済む。
 */
export function UploadModal({ files, canUseProject, characters, onUpload, onRemember, onClose, title = '保存先を選んでアップロード' }: UploadModalProps) {
    const destination = useSignal<UploadDestination>(lastUploadDestination.value);
    const isUploading = useSignal(false);

    // キャラクター名の一覧は親が描き直すたびに作り直されるので、最新の値だけを手元に持つ
    const charactersRef = useRef(characters);
    useEffect(() => {
        charactersRef.current = characters;
    }, [characters]);

    // 開いたとき (ファイルが渡されたとき) だけ直前の選択から始める (ライブラリだけの画面では作品の選択を使わない)
    // 開いている間に親が読み直されても、利用者が選んだ保存先を戻さない
    useEffect(() => {
        if (files.length === 0) {
            return;
        }
        const last = lastUploadDestination.peek();
        destination.value = canUseProject === false && last.scope === 'project'
            ? { scope: 'library', character: charactersRef.current[0] ?? '', kind: 'Sheet' }
            : last;
    }, [files, canUseProject, destination]);

    const current = destination.value;
    const canSubmit = current.scope === 'project' || current.character.trim() !== '';

    /**
     * 選んだ保存先へアップロードし、選択を次の既定として覚える
     */
    const submit = async () => {
        if (canSubmit === false || isUploading.value === true) {
            return;
        }
        const chosen = current.scope === 'library' ? { ...current, character: current.character.trim() } : current;
        onRemember(chosen);
        isUploading.value = true;
        try {
            await onUpload(chosen);
        } finally {
            isUploading.value = false;
        }
    };

    // まとめて選んだファイルは、何を保存するかが分かるように名前を並べる (多いときは先頭の5件と残りの件数)
    const shownFiles = files.slice(0, 5);
    const restCount = files.length - shownFiles.length;

    return (
        <AppModal
            isOpen={files.length > 0} isDismissable={isUploading.value === false} size="lg"
            onOpenChange={isOpen => isOpen === false && isUploading.value === false && onClose()}
        >
            <ModalContent>
                <ModalHeader className="flex items-center gap-2">
                    <Icon icon="solar:upload-linear" width="22" />
                    {title}
                </ModalHeader>
                <ModalBody>
                    <div className="text-sm text-app-light">
                        {files.length > 1 && <p className="font-bold">{files.length} 件のファイルを同じ保存先に保存します</p>}
                        <ul className={files.length > 1 ? 'mt-1' : undefined}>
                            {shownFiles.map((file, index) => <li key={`${file.name}-${index}`} className="truncate">{file.name}</li>)}
                            {restCount > 0 && <li className="text-app-placeholder">ほか {restCount} 件</li>}
                        </ul>
                    </div>
                    {canUseProject === true && (
                        <ButtonGroup size="sm" variant="flat" className="self-start">
                            <Button
                                color={current.scope === 'project' ? 'primary' : 'default'}
                                startContent={<Icon icon="solar:folder-linear" width="16" />}
                                onPress={() => {
                                    destination.value = { scope: 'project', kind: 'Other' };
                                }}
                            >
                                この作品の参照
                            </Button>
                            <Button
                                color={current.scope === 'library' ? 'primary' : 'default'}
                                startContent={<Icon icon="solar:library-linear" width="16" />}
                                onPress={() => {
                                    destination.value = { scope: 'library', character: characters[0] ?? '', kind: 'Sheet' };
                                }}
                            >
                                ライブラリのキャラクター
                            </Button>
                        </ButtonGroup>
                    )}
                    {current.scope === 'library' && (
                        <div>
                            <Input
                                size="sm"
                                label="キャラクター名"
                                placeholder="例: Character A"
                                value={current.character}
                                onValueChange={(character) => {
                                    destination.value = { ...current, character };
                                }}
                            />
                            {/* 既存のキャラクターは押すだけで選べるようにする */}
                            {characters.length > 0 && (
                                <div className="mt-2 flex flex-wrap gap-1">
                                    {characters.map(character => (
                                        <Button
                                            key={character}
                                            size="sm"
                                            variant={character === current.character ? 'solid' : 'flat'}
                                            color={character === current.character ? 'primary' : 'default'}
                                            startContent={<Icon icon="solar:user-linear" width="14" />}
                                            onPress={() => {
                                                destination.value = { ...current, character };
                                            }}
                                        >
                                            {character}
                                        </Button>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                        {(current.scope === 'project' ? PROJECT_REFERENCE_KINDS : LIBRARY_REFERENCE_KINDS).map(kind => (
                            <Button
                                key={kind}
                                variant={kind === current.kind ? 'solid' : 'flat'}
                                color={kind === current.kind ? 'primary' : 'default'}
                                className="h-auto flex-col items-start gap-0 py-2"
                                aria-pressed={kind === current.kind}
                                startContent={<Icon icon={kind === current.kind ? 'solar:check-circle-linear' : 'solar:folder-linear'} width="16" />}
                                onPress={() => {
                                    destination.value = { ...current, kind } as UploadDestination;
                                }}
                                onDoubleClick={() => void submit()}
                            >
                                <span className="font-bold">{kind}</span>
                                <span className="text-xs opacity-80">{KIND_HINTS[kind]}</span>
                            </Button>
                        ))}
                    </div>
                </ModalBody>
                <ModalFooter>
                    <Button variant="flat" isDisabled={isUploading.value} startContent={<Icon icon="solar:close-circle-linear" width="18" />} onPress={onClose}>
                        やめる
                    </Button>
                    <Button
                        color="primary"
                        autoFocus
                        isDisabled={canSubmit === false}
                        isLoading={isUploading.value}
                        startContent={isUploading.value === false ? <Icon icon="solar:upload-linear" width="18" /> : undefined}
                        onPress={() => void submit()}
                    >
                        <span className="truncate">{describeUploadDestination(current)} に保存</span>
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
