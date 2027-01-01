import { Button, ModalBody, ModalContent, ModalFooter, ModalHeader, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import { AppModal } from '~/components/AppModal';
import { AutoGrowTextarea } from '~/components/TakeCuts';
import { UNDO_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import { showSnackbar } from '~/contexts/snackbar';
import { formatJstDateTime } from '~/utils/dateTime';

import styles from './QcCriteriaDrawer.module.scss';

import type { QcCriteriaInput, QcCriteriaItem } from '~/components/GenerateViewModels';


/** 1行に1項目で書く要件の欄 */
type ListField = 'mustHavePositive' | 'mustAvoidNegative' | 'niceToHavePositive' | 'niceToHaveNegative';

/** 要件の欄の見出しと説明 (検品で照らし合わせる順に、必須・致命的な NG・加点・減点) */
const LIST_FIELDS: { key: ListField; label: string; placeholder: string; tone: 'positive' | 'negative' }[] = [
    { key: 'mustHavePositive', label: '必須要素', placeholder: '映っていなければ不合格にする要素 (1行に1つ)', tone: 'positive' },
    { key: 'mustAvoidNegative', label: '致命的な NG', placeholder: '1つでも出たら不合格にする破綻 (1行に1つ)', tone: 'negative' },
    { key: 'niceToHavePositive', label: '加点要素', placeholder: 'あれば評価を上げる要素 (1行に1つ)', tone: 'positive' },
    { key: 'niceToHaveNegative', label: '減点要素', placeholder: 'あれば評価を下げる要素 (1行に1つ)', tone: 'negative' },
];

interface QcCriteriaDrawerProps {
    isOpen: boolean;
    /** セッションの事前検品要件の現行版 */
    criteria: QcCriteriaItem;
    /** 要件を保存する (成功したら true)。成功の通知は呼び出し側が出す */
    onSave: (criteria: QcCriteriaInput) => Promise<boolean>;
    onClose: () => void;
}


/**
 * 要件の一覧を、1行に1項目の文字列にする
 *
 * @param items 要件の一覧
 * @returns 入力欄に出す文字列
 */
function toText(items: readonly string[]): string {
    return items.join('\n');
}

/**
 * 1行に1項目の文字列を、要件の一覧にする (前後の空白を除き、空の行は捨てる)
 *
 * @param text 入力欄の文字列
 * @returns 要件の一覧
 */
function toItems(text: string): string[] {
    return text.split('\n').map(line => line.trim()).filter(line => line !== '');
}

/**
 * 現行版から、画面で編集する項目だけを取り出す
 *
 * @param criteria 現行版
 * @returns 編集する項目
 */
function toInput(criteria: QcCriteriaItem): QcCriteriaInput {
    return {
        mustHavePositive: criteria.mustHavePositive,
        mustAvoidNegative: criteria.mustAvoidNegative,
        niceToHavePositive: criteria.niceToHavePositive,
        niceToHaveNegative: criteria.niceToHaveNegative,
        cutExpectations: criteria.cutExpectations,
    };
}

/** 保存の単位にする欄 (要件の4つの欄と、カットごとの期待内容の全体) */
type CriteriaField = ListField | 'cutExpectations';


/**
 * セッションの事前検品要件を編集する引き出し
 *
 * PC はフォームの上端 (セッションバーの直下)、スマホは結果の流れの上部の帯の直下で開閉し、開いている間も一覧の選別と再生を続けられる (一覧を塞ぐダイアログにはしない)。
 * 各欄はフォーカスを外したときに保存し、凍結した版を編集したときはサーバーが新しい版として保存する。
 * 保存は編集した欄だけを最新の要件へ重ねて送り、別の画面や AI が同時に変えたほかの欄を古い値で上書きしない。
 */
export function QcCriteriaDrawer({ isOpen, criteria, onSave, onClose }: QcCriteriaDrawerProps) {
    // 要件の欄は、打っている途中の改行や空行を保つため文字列のまま持つ
    const texts = useSignal<Record<ListField, string>>({
        mustHavePositive: toText(criteria.mustHavePositive),
        mustAvoidNegative: toText(criteria.mustAvoidNegative),
        niceToHavePositive: toText(criteria.niceToHavePositive),
        niceToHaveNegative: toText(criteria.niceToHaveNegative),
    });
    const cutExpectations = useSignal<QcCriteriaInput['cutExpectations']>(criteria.cutExpectations);
    // サーバーの最新の要件 (読み直しで届いた内容に、保存に成功した欄を重ねたもの)。保存はこれに編集した欄だけを重ねて送る
    const baseRef = useRef<QcCriteriaInput>(toInput(criteria));
    const lastServerKeyRef = useRef(JSON.stringify(toInput(criteria)));
    // 編集して、まだ保存に成功していない欄と、いまフォーカスのある欄
    const dirtyFieldsRef = useRef(new Set<CriteriaField>());
    const focusedFieldRef = useRef<CriteriaField | null>(null);
    // 保存は順に送る (続けてフォーカスを外したときに、前の保存を打ち切らないため)
    const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());

    // 読み直した要件が届いたら、編集中でない欄だけを取り込む (編集中の欄は保存するまで手元の内容を優先する)
    useEffect(() => {
        const server = toInput(criteria);
        const serverKey = JSON.stringify(server);
        if (serverKey === lastServerKeyRef.current) {
            return;
        }
        lastServerKeyRef.current = serverKey;
        baseRef.current = server;
        const isEditing = (field: CriteriaField) => dirtyFieldsRef.current.has(field) === true || focusedFieldRef.current === field;
        const nextTexts = { ...texts.peek() };
        for (const { key } of LIST_FIELDS) {
            if (isEditing(key) === false) {
                nextTexts[key] = toText(server[key]);
            }
        }
        texts.value = nextTexts;
        if (isEditing('cutExpectations') === false) {
            cutExpectations.value = server.cutExpectations;
        }
    }, [criteria, texts, cutExpectations]);

    /**
     * 欄のいまの入力を、保存する要件の値にする
     *
     * @param field 欄
     * @param rows カットごとの期待内容 (省略時はいまの入力)
     * @returns 保存する値
     */
    const fieldValue = (field: CriteriaField, rows = cutExpectations.peek()): QcCriteriaInput[CriteriaField] => field === 'cutExpectations'
        ? rows.map(row => ({ ...row, summary: row.summary.trim() }))
        : toItems(texts.peek()[field]);

    /**
     * 欄を編集したことを記録する
     *
     * @param field 欄
     */
    const markDirty = (field: CriteriaField) => {
        dirtyFieldsRef.current.add(field);
    };

    /**
     * 欄の内容が最新の要件と違えば、その欄だけを最新の要件へ重ねて保存する (保存は順に送る)
     *
     * 保存に成功したときだけ、その欄を保存済みにして最新の要件へ反映する。失敗したら編集中のまま残し、次のフォーカスの外れで送り直す。
     *
     * @param field 保存する欄
     * @param rows カットごとの期待内容 (行の削除や取り消しのように、入力欄を経ずに変えたときに渡す)
     * @returns 保存したか (変更がないか失敗したら false)
     */
    const save = (field: CriteriaField, rows?: QcCriteriaInput['cutExpectations']): Promise<boolean> => {
        const run = saveQueueRef.current.then(async () => {
            const value = fieldValue(field, rows);
            // 前の保存の結果を反映した最新の要件と比べ、変わっていなければ送らない
            if (JSON.stringify(value) === JSON.stringify(baseRef.current[field])) {
                dirtyFieldsRef.current.delete(field);
                return false;
            }
            const input = { ...baseRef.current, [field]: value };
            const isSaved = await onSave(input);
            if (isSaved === true) {
                baseRef.current = { ...baseRef.current, [field]: value };
                // 保存を送った後にさらに打っていなければ、その欄を保存済みにする
                if (JSON.stringify(fieldValue(field)) === JSON.stringify(value)) {
                    dirtyFieldsRef.current.delete(field);
                }
            }
            return isSaved;
        });
        saveQueueRef.current = run.catch(() => undefined);
        return run;
    };

    /**
     * カットごとの期待内容の1行を変える
     *
     * @param index 行の位置
     * @param patch 変える項目
     */
    const updateRow = (index: number, patch: Partial<QcCriteriaInput['cutExpectations'][number]>) => {
        markDirty('cutExpectations');
        cutExpectations.value = cutExpectations.value.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row);
    };

    /**
     * カットごとの期待内容の1行を削除して保存する (スナックバーから元に戻せる)
     *
     * @param index 行の位置
     */
    const removeRow = async (index: number) => {
        const previous = cutExpectations.value;
        const removed = previous[index];
        const next = previous.filter((_, rowIndex) => rowIndex !== index);
        markDirty('cutExpectations');
        cutExpectations.value = next;
        const isSaved = await save('cutExpectations', next);
        if (isSaved === false) {
            return;
        }
        void showSnackbar('success', `C${removed.cutNumber} の期待内容を削除しました。元に戻すこともできます。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            action: {
                label: '元に戻す',
                icon: 'solar:undo-left-linear',
                onPress: () => {
                    markDirty('cutExpectations');
                    cutExpectations.value = previous;
                    void save('cutExpectations', previous);
                },
            },
        });
    };

    const nextCutNumber = Math.max(0, ...cutExpectations.value.map(row => row.cutNumber)) + 1;

    return (
        <AppModal
            isOpen={isOpen}
            size="4xl"
            scrollBehavior="inside"
            onOpenChange={(open) => {
                if (open === false) {
                    onClose();
                }
            }}
        >
            <ModalContent>
                <ModalHeader className={styles['qc-drawer__header']}>
                    <Icon icon="solar:clipboard-check-linear" width="20" className="shrink-0 text-app-light" />
                    <span className={styles['qc-drawer__title']}>事前検品要件</span>
                    <span className={styles['qc-drawer__version']}>{criteria.version !== null ? `v${criteria.version}` : '未保存'}</span>
                    {criteria.isFrozen === true && (
                        <Tooltip content="検品に使った版なので書き換えません。編集すると新しい版として保存します" delay={300} closeDelay={0}>
                            <span className={styles['qc-drawer__frozen']} tabIndex={0}>
                                <Icon icon="solar:lock-keyhole-minimalistic-linear" width="13" />
                                凍結済み
                            </span>
                        </Tooltip>
                    )}
                    {formatJstDateTime(criteria.updatedAt) !== null && <span className={styles['qc-drawer__updated']}>{formatJstDateTime(criteria.updatedAt)} 更新</span>}
                </ModalHeader>
                <ModalBody className={`${styles['qc-drawer__body']} scrollbar-thin`}>
                    <div className={styles['qc-drawer__lists']}>
                        {LIST_FIELDS.map(field => (
                            <label key={field.key} className={styles['qc-field']}>
                                <span className={[styles['qc-field__label'], styles[`qc-field__label--${field.tone}`]].join(' ')}>
                                    {field.label}
                                    <span className={styles['qc-field__count']}>{toItems(texts.value[field.key]).length}</span>
                                </span>
                                <AutoGrowTextarea
                                    className={styles['qc-field__input']}
                                    placeholder={field.placeholder}
                                    value={texts.value[field.key]}
                                    onFocus={() => {
                                        focusedFieldRef.current = field.key;
                                    }}
                                    onChange={(event) => {
                                        markDirty(field.key);
                                        texts.value = { ...texts.value, [field.key]: event.currentTarget.value };
                                    }}
                                    onBlur={() => {
                                        focusedFieldRef.current = null;
                                        void save(field.key);
                                    }}
                                />
                            </label>
                        ))}
                    </div>
                    <div className={styles['qc-cuts']}>
                        <span className={styles['qc-field__label']}>カットごとの期待内容</span>
                        {cutExpectations.value.length === 0 && <p className={styles['qc-cuts__empty']}>カットごとに期待する内容を書くと、AI の検品がカットの対応を照らし合わせます。</p>}
                        {cutExpectations.value.map((row, index) => (
                            <div key={index} className={styles['qc-cuts__row']}>
                                <label className={styles['qc-cuts__number']}>
                                    C
                                    <input
                                        type="number"
                                        min={1}
                                        step={1}
                                        inputMode="numeric"
                                        aria-label="カット番号"
                                        value={row.cutNumber}
                                        onChange={(event) => {
                                            const cutNumber = Math.max(1, Math.floor(Number(event.currentTarget.value) || 1));
                                            updateRow(index, { cutNumber });
                                        }}
                                        onFocus={() => {
                                            focusedFieldRef.current = 'cutExpectations';
                                        }}
                                        onBlur={() => {
                                            focusedFieldRef.current = null;
                                            void save('cutExpectations');
                                        }}
                                    />
                                </label>
                                <AutoGrowTextarea
                                    className={styles['qc-field__input']}
                                    aria-label={`C${row.cutNumber} の期待内容`}
                                    placeholder="このカットで期待する芝居・構図・カメラの動き"
                                    value={row.summary}
                                    onChange={event => updateRow(index, { summary: event.currentTarget.value })}
                                    onFocus={() => {
                                        focusedFieldRef.current = 'cutExpectations';
                                    }}
                                    onBlur={() => {
                                        focusedFieldRef.current = null;
                                        void save('cutExpectations');
                                    }}
                                />
                                {row.references.length > 0 && (
                                    <Tooltip content={row.references.map(reference => reference.path).join('\n')} delay={300} closeDelay={0}>
                                        <span className={styles['qc-cuts__references']} tabIndex={0}>参照 {row.references.length}</span>
                                    </Tooltip>
                                )}
                                <Tooltip content={`C${row.cutNumber} の期待内容を削除します`} delay={300} closeDelay={0}>
                                    <Button size="sm" variant="light" isIconOnly className="shrink-0" aria-label={`C${row.cutNumber} の期待内容を削除する`} onPress={() => void removeRow(index)}>
                                        <Icon icon="solar:trash-bin-minimalistic-linear" width="16" />
                                    </Button>
                                </Tooltip>
                            </div>
                        ))}
                        <Button
                            size="sm"
                            variant="flat"
                            className="self-start"
                            startContent={<Icon icon="solar:add-circle-linear" width="16" />}
                            onPress={() => {
                                markDirty('cutExpectations');
                                cutExpectations.value = [...cutExpectations.value, { cutNumber: nextCutNumber, summary: '', references: [] }];
                            }}
                        >
                            C{nextCutNumber} の期待内容を追加
                        </Button>
                    </div>
                </ModalBody>
                <ModalFooter className="flex items-center justify-between gap-2">
                    <span className="text-xs text-app-placeholder">入力欄からフォーカスを外すと自動で保存します。</span>
                    <Button size="sm" variant="flat" startContent={<Icon icon="solar:check-circle-linear" width="16" />} onPress={onClose}>
                        閉じる
                    </Button>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
