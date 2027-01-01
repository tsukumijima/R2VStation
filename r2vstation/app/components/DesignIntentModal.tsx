import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { formatJstDateTime } from '~/utils/dateTime';

import styles from './DesignIntentModal.module.scss';

import type { DesignIntentItem } from '~/components/GenerateViewModels';


interface DesignIntentModalProps {
    isOpen: boolean;
    /** セッションの設計意図の現行版 */
    intent: DesignIntentItem;
    /** 本文を保存する (成功したら true)。成功の通知は呼び出し側が出す */
    onSave: (text: string) => Promise<boolean>;
    onClose: () => void;
}


/**
 * セッションの設計意図を閲覧・編集するダイアログ
 *
 * プロンプト本文には書かない意図 (感情の背景・所作や参照を選んだ理由・あえて省いた要素) を、人間と AI エージェントが同じ本文で引き継ぐ。
 * 本文はフォーカスを外したときと閉じたときに保存し、生成に使って凍結した版を編集したときはサーバーが新しい版として保存する。
 * 編集中に AI エージェントが本文を書き換えても、保存するまでは手元の入力を優先し、編集していない間に届いた内容だけを取り込む。
 */
export function DesignIntentModal({ isOpen, intent, onSave, onClose }: DesignIntentModalProps) {
    const text = useSignal(intent.text);
    // サーバーの最新の本文 (読み直しで届いた内容か、保存に成功した内容)。これと違うときだけ保存を送る
    const baseRef = useRef(intent.text);
    const isDirtyRef = useRef(false);
    const isFocusedRef = useRef(false);
    // 保存は順に送る (続けてフォーカスを外したときに、前の保存を打ち切らないため)
    const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());

    // 読み直した本文が届いたら、編集中でなければ取り込む
    useEffect(() => {
        if (intent.text === baseRef.current) {
            return;
        }
        baseRef.current = intent.text;
        if (isDirtyRef.current === false && isFocusedRef.current === false) {
            text.value = intent.text;
        }
    }, [intent.text, text]);

    /**
     * 入力が最新の本文と違えば保存する (保存は順に送る)
     *
     * 保存に失敗したら編集中のまま残し、次のフォーカスの外れで送り直す。
     *
     * @returns 保存したか (変更がないか失敗したら false)
     */
    const save = (): Promise<boolean> => {
        const run = saveQueueRef.current.then(async () => {
            const value = text.peek().trim();
            // 前の保存の結果を反映した最新の本文と比べ、変わっていなければ送らない
            if (value === baseRef.current) {
                isDirtyRef.current = false;
                return false;
            }
            const isSaved = await onSave(value);
            if (isSaved === true) {
                baseRef.current = value;
                // 保存を送った後にさらに打っていなければ、保存済みにする
                if (text.peek().trim() === value) {
                    isDirtyRef.current = false;
                }
            }
            return isSaved;
        });
        saveQueueRef.current = run.catch(() => undefined);
        return run;
    };

    /**
     * 未保存の入力を保存してから閉じる
     */
    const close = () => {
        if (isDirtyRef.current === true) {
            void save();
        }
        onClose();
    };

    const updatedAt = formatJstDateTime(intent.updatedAt);

    return (
        <AppModal
            isOpen={isOpen}
            size="3xl"
            scrollBehavior="inside"
            onOpenChange={(open) => {
                if (open === false) {
                    close();
                }
            }}
        >
            <ModalContent>
                <ModalHeader className={styles['design-intent__header']}>
                    <Icon icon="solar:lightbulb-linear" width="20" className="shrink-0 text-app-light" />
                    <span className={styles['design-intent__title']}>設計意図</span>
                    <span className={styles['design-intent__version']}>{intent.version !== null ? `v${intent.version}` : '未保存'}</span>
                    {intent.isFrozen === true && (
                        <Tooltip content="この版で生成したテイクがあるため書き換えません。編集すると新しい版として保存します" delay={300} closeDelay={0}>
                            <span className={styles['design-intent__frozen']} tabIndex={0}>
                                <Icon icon="solar:lock-keyhole-minimalistic-linear" width="13" />
                                凍結済み
                            </span>
                        </Tooltip>
                    )}
                    {updatedAt !== null && (
                        <span className={styles['design-intent__updated']}>
                            {updatedAt} 更新{intent.updatedVia === 'mcp' ? ' (AI エージェント)' : ''}
                        </span>
                    )}
                </ModalHeader>
                <ModalBody className={`${styles['design-intent__body']} scrollbar-thin`}>
                    <p className={styles['design-intent__lead']}>
                        プロンプトには書かない意図を残します。AI エージェントも生成と検品の前にこの内容を読みます。
                    </p>
                    {/* 中でスクロールしない AutoGrowTextarea では長文の下部が切れるので、内容に合わせて伸び、ダイアログに収まらない分は入力欄の中でスクロールする textarea を使う */}
                    <textarea
                        className={`${styles['design-intent__input']} scrollbar-thin`}
                        aria-label="設計意図"
                        placeholder={'例: 初めて海を見る場面なので、驚きより静かな感動を優先した\n例: 夕方の逆光を残したいので、この写真を背景の参照に選んだ\n例: 手元は崩れやすいので、あえて画面の外に置いた'}
                        value={text.value}
                        onFocus={() => {
                            isFocusedRef.current = true;
                        }}
                        onChange={(event) => {
                            isDirtyRef.current = true;
                            text.value = event.currentTarget.value;
                        }}
                        onBlur={() => {
                            isFocusedRef.current = false;
                            void save();
                        }}
                    />
                </ModalBody>
                <ModalFooter className="flex items-center justify-between gap-2">
                    <span className="text-xs text-app-placeholder">入力欄からフォーカスを外すか閉じると自動で保存します。</span>
                    <Button size="sm" variant="flat" startContent={<Icon icon="solar:check-circle-linear" width="16" />} onPress={close}>
                        閉じる
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
