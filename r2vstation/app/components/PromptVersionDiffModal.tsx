import {
    Button,
    ModalBody,
    ModalContent,
    ModalFooter,
    ModalHeader,
    Select,
    SelectItem,
    Tooltip,
} from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useMemo } from 'react';

import { AppModal, SHEET_MEDIA_QUERY } from '~/components/AppModal';
import { useMediaQuery } from '~/hooks/useMediaQuery';
import { computePromptDiff } from '~/utils/promptDiff';

import styles from './PromptVersionDiffModal.module.scss';

import type { LineDiffRow } from '~/utils/promptDiff';

/** 履歴・差分比較モーダルへ渡す参照アセットの要約 */
export interface PromptVersionReferenceSummary {
    id: string;
    label: string;
    kind: 'image' | 'video' | 'audio';
    muted?: boolean;
}

/** 履歴・差分比較モーダルへ渡す1版 (または現在の下書き) の情報 */
export interface PromptVersionEntry {
    /** 保存済みの版は 1 以上の整数、現在編集中の下書きは 0 */
    version: number;
    createdAt: string;
    takeRangeLabel: string;
    takeCount: number;
    promptText: string;
    engineLabel: string;
    model: string;
    resolution: string;
    ratio: string;
    durationSec?: number;
    hasAudio?: boolean;
    references: PromptVersionReferenceSummary[];
}

interface PromptVersionDiffModalProps {
    isOpen: boolean;
    /** 新しい順に並んだ保存済みの版一覧 */
    versions: PromptVersionEntry[];
    /** 現在編集中の下書き (比較対象に含める場合) */
    currentDraft?: PromptVersionEntry | null;
    /** 開いたときに最初に選択する版番号 (未指定なら最新版) */
    initialTargetVersion?: number | null;
    /** 現在のフォーム下書きと完全一致する版番号の集合 (復元しても変化しない版を無効化する) */
    matchingVersionNumbers?: ReadonlySet<number>;
    onClose: () => void;
    onRestoreVersion: (versionNumber: number) => void;
}

/** 変更行のみ表示時の折り畳み行を含む表示アイテム */
type DisplayDiffItem =
    | { type: 'row'; row: LineDiffRow; key: string }
    | { type: 'skip'; count: number; key: string };

/**
 * プロンプト本文から見出し行を除いた短い冒頭プレビューを作る
 *
 * @param promptText プロンプト全文
 * @returns 1行のプレビュー文字列
 */
function summarizeFirstLine(promptText: string): string {
    const lines = promptText
        .split('\n')
        .map(line => line.trim())
        .filter(line => line !== '');
    const body = lines.find(line => /^【[^】]+】$/.test(line) === false && /^#{1,6}\s+/.test(line) === false)
        ?? lines[0]
        ?? '(空のプロンプト)';
    const cleaned = body.replace(/^【[^】]+】\s*/, '').trim() || body;
    return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned;
}

/**
 * 変更行の前後 2 行だけを残し、離れた共通行を省略マーカーへ畳む
 *
 * @param rows 全行の差分結果
 * @param isChangedOnly 変更行のみ表示するか
 * @returns 表示用の行配列
 */
function buildDisplayRows(rows: LineDiffRow[], isChangedOnly: boolean): DisplayDiffItem[] {
    if (isChangedOnly === false) {
        return rows.map((row, idx) => ({ type: 'row', row, key: `r-${idx}` }));
    }
    const visible = new Set<number>();
    rows.forEach((row, idx) => {
        if (row.kind !== 'same') {
            for (let k = Math.max(0, idx - 2); k <= Math.min(rows.length - 1, idx + 2); k++) {
                visible.add(k);
            }
        }
    });
    if (visible.size === 0) {
        return [];
    }
    const items: DisplayDiffItem[] = [];
    let hiddenStreak = 0;
    for (let idx = 0; idx < rows.length; idx++) {
        if (visible.has(idx) === true) {
            if (hiddenStreak > 0) {
                items.push({ type: 'skip', count: hiddenStreak, key: `skip-${idx}` });
                hiddenStreak = 0;
            }
            items.push({ type: 'row', row: rows[idx], key: `r-${idx}` });
        } else {
            hiddenStreak += 1;
        }
    }
    if (hiddenStreak > 0) {
        items.push({ type: 'skip', count: hiddenStreak, key: 'skip-end' });
    }
    return items;
}

/**
 * セッション内のプロンプト版履歴と2版間の差分 (本文・生成設定・参照アセット) を確認・復元するモーダル
 *
 * 左ペインで任意の版 (または現在の下書き) を選ぶと既定で1つ前の版との差分を表示し、
 * 比較元プルダウンで任意の2版同士を比較したり、そのままフォームへ復元したりできる。
 */
export function PromptVersionDiffModal({
    isOpen,
    versions,
    currentDraft = null,
    initialTargetVersion = null,
    matchingVersionNumbers,
    onClose,
    onRestoreVersion,
}: PromptVersionDiffModalProps) {
    const allEntries = useMemo<PromptVersionEntry[]>(
        () => (currentDraft !== null ? [currentDraft, ...versions] : versions),
        [currentDraft, versions],
    );

    // スマホは版の一覧を出さず、2つのセレクタで版を選んで差分本文を広く見せる
    const isSheet = useMediaQuery(SHEET_MEDIA_QUERY);
    const targetVersion = useSignal<number>(versions[0]?.version ?? 0);
    /** 比較元の版番号 (-1 は比較なし・全文表示) */
    const baseVersion = useSignal<number>(-1);
    const isChangedOnly = useSignal<boolean>(true);
    // スマホで生成設定と参照の差分帯を開いているか
    const isSettingsOpen = useSignal<boolean>(false);

    // モーダルを開いたときに初期選択の版と、その1つ前の比較元を自動で揃える
    useEffect(() => {
        if (isOpen === false) return;
        const defaultTarget = initialTargetVersion !== null && allEntries.some(e => e.version === initialTargetVersion)
            ? initialTargetVersion
            : (versions[0]?.version ?? allEntries[0]?.version ?? 0);
        targetVersion.value = defaultTarget;
        const targetIndex = allEntries.findIndex(e => e.version === defaultTarget);
        const prevEntry = targetIndex >= 0 ? allEntries[targetIndex + 1] : undefined;
        baseVersion.value = prevEntry !== undefined ? prevEntry.version : -1;
        isChangedOnly.value = true;
        isSettingsOpen.value = false;
    }, [isOpen, initialTargetVersion, allEntries, versions, targetVersion, baseVersion, isChangedOnly, isSettingsOpen]);

    const selectedEntry = allEntries.find(e => e.version === targetVersion.value) ?? allEntries[0] ?? null;
    const baseEntry = baseVersion.value === -1
        ? null
        : (allEntries.find(e => e.version === baseVersion.value) ?? null);

    // 各版の「1つ前の版からの増減行数」をサイドバー用に事前計算する
    const sidebarDeltaMap = useMemo(() => {
        const map = new Map<number, { added: number; removed: number }>();
        for (let i = 0; i < allEntries.length; i++) {
            const entry = allEntries[i];
            const prev = allEntries[i + 1];
            if (prev === undefined) continue;
            const res = computePromptDiff(prev.promptText, entry.promptText);
            map.set(entry.version, { added: res.addedCount, removed: res.removedCount });
        }
        return map;
    }, [allEntries]);

    const diffResult = useMemo(() => {
        if (selectedEntry === null) return null;
        if (baseEntry === null) {
            return computePromptDiff(selectedEntry.promptText, selectedEntry.promptText);
        }
        return computePromptDiff(baseEntry.promptText, selectedEntry.promptText);
    }, [baseEntry, selectedEntry]);

    const displayItems = useMemo(() => {
        if (diffResult === null) return [];
        return buildDisplayRows(diffResult.rows, baseEntry !== null && isChangedOnly.value === true);
    }, [diffResult, baseEntry, isChangedOnly.value]);

    // 生成設定と参照アセットの差分チップを構築する
    const settingDiffs = useMemo(() => {
        if (selectedEntry === null) return { items: [], addedRefs: [], removedRefs: [] };
        const specs: { key: string; label: string; oldVal?: string; newVal: string }[] = [
            { key: 'engine', label: 'エンジン', oldVal: baseEntry?.engineLabel, newVal: selectedEntry.engineLabel },
            { key: 'model', label: 'モデル', oldVal: baseEntry?.model, newVal: selectedEntry.model },
            { key: 'res', label: '解像度', oldVal: baseEntry?.resolution, newVal: selectedEntry.resolution },
            { key: 'ratio', label: '比率', oldVal: baseEntry?.ratio, newVal: selectedEntry.ratio },
            ...(selectedEntry.durationSec !== undefined || baseEntry?.durationSec !== undefined ? [{
                key: 'dur',
                label: '尺',
                oldVal: baseEntry?.durationSec !== undefined ? `${baseEntry.durationSec}s` : undefined,
                newVal: selectedEntry.durationSec !== undefined ? `${selectedEntry.durationSec}s` : '—',
            }] : []),
            ...(selectedEntry.hasAudio !== undefined || baseEntry?.hasAudio !== undefined ? [{
                key: 'audio',
                label: '音声',
                oldVal: baseEntry?.hasAudio !== undefined ? (baseEntry.hasAudio === true ? 'あり' : 'なし') : undefined,
                newVal: selectedEntry.hasAudio === true ? 'あり' : 'なし',
            }] : []),
        ];

        const items = specs
            .filter(item => item.newVal !== '' || (item.oldVal !== undefined && item.oldVal !== ''))
            .map(item => ({
                ...item,
                isChanged: baseEntry !== null && item.oldVal !== item.newVal,
            }));

        const oldRefMap = new Map((baseEntry?.references ?? []).map(r => [r.id, r]));
        const newRefMap = new Map(selectedEntry.references.map(r => [r.id, r]));
        const addedRefs = baseEntry === null
            ? []
            : selectedEntry.references.filter(r => oldRefMap.has(r.id) === false);
        const removedRefs = baseEntry === null
            ? []
            : baseEntry.references.filter(r => newRefMap.has(r.id) === false);

        return { items, addedRefs, removedRefs };
    }, [baseEntry, selectedEntry]);

    /**
     * 左サイドバーで版を選んだときに表示対象と比較元 (直前の版) を切り替える
     *
     * @param versionNumber 選択した版番号 (0 は下書き)
     */
    const handleSelectEntry = (versionNumber: number) => {
        targetVersion.value = versionNumber;
        const idx = allEntries.findIndex(e => e.version === versionNumber);
        const prev = idx >= 0 ? allEntries[idx + 1] : undefined;
        baseVersion.value = prev !== undefined ? prev.version : -1;
    };

    // スマホで「設定・参照」の開閉ボタンに出す、比較元から変わった項目の数
    const changedSettingCount = settingDiffs.items.filter(item => item.isChanged === true).length
        + settingDiffs.addedRefs.length
        + settingDiffs.removedRefs.length;

    const compareOptions = useMemo(() => ([
        { key: '-1', label: '比較なし (全文表示)' },
        ...allEntries
            .filter(entry => entry.version !== targetVersion.value)
            .map(entry => ({
                key: String(entry.version),
                label: entry.version === 0
                    ? '現在の下書き'
                    : `v${entry.version}${entry.takeRangeLabel !== '' ? ` (${entry.takeRangeLabel})` : ''}`,
            })),
    ]), [allEntries, targetVersion.value]);

    return (
        <AppModal isOpen={isOpen} onOpenChange={(open) => { if (open === false) onClose(); }} size="5xl" scrollBehavior="inside" sheetHeight="full">
            <ModalContent>
                <ModalHeader className={styles['diff-modal__header']}>
                    <Icon icon="solar:history-linear" width={20} className="shrink-0" />
                    <span className="min-w-0 truncate">プロンプト履歴と差分比較</span>
                    <span className={styles['diff-modal__count']}>全 {versions.length} 版</span>
                </ModalHeader>

                <ModalBody className={`${styles['diff-modal__body']} overflow-hidden p-0`}>
                    <div className={styles['diff-modal__layout']}>
                        {/* 左ペイン: 版一覧 (現在の下書き + 新しい順の版履歴)。スマホは下のセレクタで選ぶ */}
                        {isSheet === false && (
                            <aside className={[styles['diff-modal__sidebar'], 'scrollbar-thin'].join(' ')} aria-label="プロンプト版の一覧">
                                {allEntries.map((entry) => {
                                    const isActive = selectedEntry?.version === entry.version;
                                    const delta = sidebarDeltaMap.get(entry.version);
                                    const isDraft = entry.version === 0;
                                    return (
                                        <button
                                            key={entry.version}
                                            type="button"
                                            className={[
                                                styles['diff-modal__ver-item'],
                                                isActive === true ? styles['diff-modal__ver-item--active'] : '',
                                            ].join(' ')}
                                            onClick={() => handleSelectEntry(entry.version)}
                                        >
                                            <div className={styles['diff-modal__ver-top']}>
                                                <span className={[
                                                    styles['diff-modal__ver-badge'],
                                                    isDraft === true ? styles['diff-modal__ver-badge--draft'] : '',
                                                ].join(' ')}
                                                >
                                                    {isDraft === true ? '下書き' : `v${entry.version}`}
                                                </span>
                                                {entry.takeRangeLabel !== '' && (
                                                    <span className={styles['diff-modal__ver-takes']}>{entry.takeRangeLabel}</span>
                                                )}
                                                <span className={styles['diff-modal__ver-date']}>
                                                    {isDraft === true ? '編集中' : dayjs(entry.createdAt).format('MM/DD HH:mm')}
                                                </span>
                                            </div>
                                            <div className={styles['diff-modal__ver-meta']}>
                                                <span>{entry.model}</span>
                                                {entry.references.length > 0 && <span>参照 {entry.references.length}件</span>}
                                                {delta !== undefined && (delta.added > 0 || delta.removed > 0) && (
                                                    <span className={styles['diff-modal__stats']}>
                                                        {delta.added > 0 && <span className={styles['diff-modal__stat-add']}>+{delta.added}</span>}
                                                        {delta.removed > 0 && <span className={styles['diff-modal__stat-del']}>-{delta.removed}</span>}
                                                    </span>
                                                )}
                                            </div>
                                            <p className={styles['diff-modal__ver-preview']}>
                                                {summarizeFirstLine(entry.promptText)}
                                            </p>
                                        </button>
                                    );
                                })}
                            </aside>
                        )}

                        {/* 右ペイン: 比較元セレクタ + 設定・参照差分 + プロンプト本文差分 */}
                        <section className={styles['diff-modal__main']} aria-label="プロンプトと設定の差分">
                            {/* スマホ: 「比較元 → 表示する版」の2つのセレクタと、差分の行数・絞り込み・設定の開閉を2行にまとめる */}
                            {isSheet === true && (
                                <div className={styles['diff-modal__mobile-controls']}>
                                    <div className={styles['diff-modal__mobile-selects']}>
                                        <Select
                                            size="sm"
                                            aria-label="比較元の版を選ぶ"
                                            selectedKeys={[String(baseVersion.value)]}
                                            classNames={{ value: 'text-xs' }}
                                            onSelectionChange={(keys) => {
                                                const first = [...keys][0];
                                                if (first !== undefined) {
                                                    baseVersion.value = Number(first);
                                                }
                                            }}
                                        >
                                            {compareOptions.map(option => (
                                                <SelectItem key={option.key}>{option.key === '-1' ? '比較なし' : option.label}</SelectItem>
                                            ))}
                                        </Select>
                                        <Icon icon="solar:arrow-right-linear" width={16} className="shrink-0 text-app-placeholder" />
                                        <Select
                                            size="sm"
                                            aria-label="表示する版を選ぶ"
                                            selectedKeys={selectedEntry !== null ? [String(selectedEntry.version)] : []}
                                            disallowEmptySelection
                                            classNames={{ value: 'text-xs font-bold' }}
                                            onSelectionChange={(keys) => {
                                                const first = [...keys][0];
                                                if (first !== undefined) {
                                                    handleSelectEntry(Number(first));
                                                }
                                            }}
                                        >
                                            {allEntries.map((entry) => {
                                                const delta = sidebarDeltaMap.get(entry.version);
                                                const label = entry.version === 0
                                                    ? '現在の下書き'
                                                    : `v${entry.version}${entry.takeRangeLabel !== '' ? ` (${entry.takeRangeLabel})` : ''}`;
                                                // 一覧はセレクタと同じ幅で開くので、説明は日時と増減行数だけにして1行に収める (モデルと参照は設定の差分帯で見られる)
                                                const description = [
                                                    entry.version === 0 ? '編集中' : dayjs(entry.createdAt).format('MM/DD HH:mm'),
                                                    delta !== undefined && (delta.added > 0 || delta.removed > 0) ? `+${delta.added} -${delta.removed}` : '',
                                                ].filter(text => text !== '').join(' · ');
                                                return (
                                                    <SelectItem key={String(entry.version)} textValue={label} description={description}>
                                                        {label}
                                                    </SelectItem>
                                                );
                                            })}
                                        </Select>
                                    </div>
                                    <div className={styles['diff-modal__mobile-toolbar']}>
                                        {baseEntry !== null && diffResult !== null ? (
                                            <span className={styles['diff-modal__stats']}>
                                                {diffResult.isIdentical === true ? (
                                                    <span className={styles['diff-modal__stat-same']}>本文の変更なし</span>
                                                ) : (
                                                    <>
                                                        <span className={styles['diff-modal__stat-add']}>+{diffResult.addedCount}</span>
                                                        <span className={styles['diff-modal__stat-del']}>-{diffResult.removedCount}</span>
                                                    </>
                                                )}
                                            </span>
                                        ) : (
                                            <span className={styles['diff-modal__stat-same']}>全文を表示中</span>
                                        )}
                                        <div className="ml-auto flex shrink-0 items-center gap-1">
                                            {baseEntry !== null && (
                                                <Button
                                                    size="sm"
                                                    variant={isChangedOnly.value === true ? 'flat' : 'light'}
                                                    color={isChangedOnly.value === true ? 'primary' : 'default'}
                                                    className="h-8 min-w-0 px-2.5"
                                                    startContent={<Icon icon="solar:filter-linear" width={15} />}
                                                    onPress={() => { isChangedOnly.value = !isChangedOnly.value; }}
                                                >
                                                    {isChangedOnly.value === true ? '変更行のみ' : '全文'}
                                                </Button>
                                            )}
                                            <Button
                                                size="sm"
                                                variant={isSettingsOpen.value === true ? 'flat' : 'light'}
                                                className="h-8 min-w-0 px-2.5"
                                                aria-expanded={isSettingsOpen.value}
                                                startContent={<Icon icon="solar:tuning-2-linear" width={15} />}
                                                endContent={<Icon icon={isSettingsOpen.value === true ? 'solar:alt-arrow-up-linear' : 'solar:alt-arrow-down-linear'} width={14} />}
                                                onPress={() => { isSettingsOpen.value = !isSettingsOpen.value; }}
                                            >
                                                設定
                                                {changedSettingCount > 0 && (
                                                    <span className={styles['diff-modal__changed-badge']}>{changedSettingCount}</span>
                                                )}
                                            </Button>
                                        </div>
                                    </div>
                                </div>
                            )}

                            {isSheet === false && (
                                <div className={styles['diff-modal__controls']}>
                                    <div className={styles['diff-modal__compare-row']}>
                                        <span className={styles['diff-modal__compare-label']}>比較元</span>
                                        <div className="w-[196px] shrink-0">
                                            <Select
                                                size="sm"
                                                aria-label="比較元の版を選ぶ"
                                                selectedKeys={[String(baseVersion.value)]}
                                                onSelectionChange={(keys) => {
                                                    const first = [...keys][0];
                                                    if (first !== undefined) {
                                                        baseVersion.value = Number(first);
                                                    }
                                                }}
                                            >
                                                {compareOptions.map(option => (
                                                    <SelectItem key={option.key}>{option.label}</SelectItem>
                                                ))}
                                            </Select>
                                        </div>
                                        <Icon icon="solar:arrow-right-linear" width={16} className="shrink-0 text-app-placeholder" />
                                        <strong className="shrink-0 text-sm">
                                            {selectedEntry === null ? '—' : selectedEntry.version === 0 ? '現在の下書き' : `v${selectedEntry.version}`}
                                        </strong>
                                        {baseEntry !== null && diffResult !== null && (
                                            <span className={styles['diff-modal__stats']}>
                                                {diffResult.isIdentical === true ? (
                                                    <span className={styles['diff-modal__stat-same']}>本文の変更なし</span>
                                                ) : (
                                                    <>
                                                        <span className={styles['diff-modal__stat-add']}>+{diffResult.addedCount}</span>
                                                        <span className={styles['diff-modal__stat-del']}>-{diffResult.removedCount}</span>
                                                    </>
                                                )}
                                            </span>
                                        )}
                                    </div>
                                    {baseEntry !== null && (
                                        <Tooltip content="変更があった行とその前後 2 行だけに絞って表示します">
                                            <Button
                                                size="sm"
                                                variant={isChangedOnly.value === true ? 'flat' : 'light'}
                                                color={isChangedOnly.value === true ? 'primary' : 'default'}
                                                startContent={<Icon icon="solar:filter-linear" width={15} />}
                                                onPress={() => { isChangedOnly.value = !isChangedOnly.value; }}
                                            >
                                                {isChangedOnly.value === true ? '変更行のみ' : '全文表示'}
                                            </Button>
                                        </Tooltip>
                                    )}
                                </div>
                            )}

                            {/* 生成設定と参照アセットの差分帯 (スマホは「設定」ボタンで開いたときだけ出す) */}
                            {selectedEntry !== null && (isSheet === false || isSettingsOpen.value === true) && (
                                <div className={styles['diff-modal__settings-strip']}>
                                    {settingDiffs.items.map(item => (
                                        <span
                                            key={item.key}
                                            className={[
                                                styles['diff-modal__chip'],
                                                item.isChanged === true ? styles['diff-modal__chip--changed'] : '',
                                            ].join(' ')}
                                        >
                                            <span>{item.label}:</span>
                                            {item.isChanged === true ? (
                                                <>
                                                    <span className={styles['diff-modal__chip-old']}>{item.oldVal || '—'}</span>
                                                    <Icon icon="solar:arrow-right-linear" width={12} />
                                                    <span className={styles['diff-modal__chip-new']}>{item.newVal || '—'}</span>
                                                </>
                                            ) : (
                                                <span>{item.newVal}</span>
                                            )}
                                        </span>
                                    ))}
                                    {baseEntry === null && selectedEntry.references.length > 0 && (
                                        <span className={styles['diff-modal__chip']}>
                                            <Icon icon="solar:gallery-linear" width={13} />
                                            <span>参照 {selectedEntry.references.length}件</span>
                                        </span>
                                    )}
                                    {settingDiffs.addedRefs.map(ref => (
                                        <span key={`add-${ref.id}`} className={[styles['diff-modal__chip'], styles['diff-modal__chip--added']].join(' ')}>
                                            <Icon icon="solar:add-circle-linear" width={13} />
                                            <span>{ref.label}</span>
                                        </span>
                                    ))}
                                    {settingDiffs.removedRefs.map(ref => (
                                        <span key={`del-${ref.id}`} className={[styles['diff-modal__chip'], styles['diff-modal__chip--removed']].join(' ')}>
                                            <Icon icon="solar:minus-circle-linear" width={13} />
                                            <span>{ref.label}</span>
                                        </span>
                                    ))}
                                </div>
                            )}

                            {/* プロンプト本文の行・語句差分ビュー */}
                            <div className={[styles['diff-modal__diff-scroll'], 'scrollbar-thin'].join(' ')}>
                                {displayItems.length === 0 ? (
                                    <div className={styles['diff-modal__empty']}>
                                        {baseEntry !== null && diffResult?.isIdentical === true
                                            ? 'プロンプト本文に差分はありません (生成設定または参照のみ変更されています)。'
                                            : '表示できるプロンプトがありません。'}
                                    </div>
                                ) : (
                                    <table className={styles['diff-modal__diff-table']}>
                                        <tbody>
                                            {displayItems.map((item) => {
                                                if (item.type === 'skip') {
                                                    return (
                                                        <tr key={item.key} className={styles['diff-modal__diff-row--skip']}>
                                                            <td colSpan={4}>⋯ 変更のない {item.count} 行を省略 ⋯</td>
                                                        </tr>
                                                    );
                                                }
                                                const { row } = item;
                                                const rowClass = row.kind === 'added'
                                                    ? styles['diff-modal__diff-row--added']
                                                    : row.kind === 'removed'
                                                        ? styles['diff-modal__diff-row--removed']
                                                        : '';
                                                const signClass = row.kind === 'added'
                                                    ? styles['diff-modal__sign--added']
                                                    : row.kind === 'removed'
                                                        ? styles['diff-modal__sign--removed']
                                                        : '';
                                                return (
                                                    <tr key={item.key} className={rowClass}>
                                                        {/* スマホは本文の幅を優先して行番号を1列にまとめる */}
                                                        {isSheet === true ? (
                                                            <td className={styles['diff-modal__ln']}>{row.newLineNumber ?? row.oldLineNumber ?? ''}</td>
                                                        ) : (
                                                            <>
                                                                <td className={styles['diff-modal__ln']}>{baseEntry !== null ? (row.oldLineNumber ?? '') : ''}</td>
                                                                <td className={styles['diff-modal__ln']}>{row.newLineNumber ?? ''}</td>
                                                            </>
                                                        )}
                                                        <td className={[styles['diff-modal__sign'], signClass].join(' ')}>
                                                            {row.kind === 'added' ? '+' : row.kind === 'removed' ? '-' : ''}
                                                        </td>
                                                        <td className={styles['diff-modal__code']}>
                                                            {row.segments !== undefined ? (
                                                                row.segments.map((seg, sIdx) => (
                                                                    <span
                                                                        key={sIdx}
                                                                        className={
                                                                            seg.kind === 'added'
                                                                                ? styles['diff-modal__seg-add']
                                                                                : seg.kind === 'removed'
                                                                                    ? styles['diff-modal__seg-del']
                                                                                    : undefined
                                                                        }
                                                                    >
                                                                        {seg.text}
                                                                    </span>
                                                                ))
                                                            ) : (
                                                                row.text === '' ? '\u00A0' : row.text
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        </section>
                    </div>
                </ModalBody>

                <ModalFooter className={`${styles['diff-modal__footer']} flex-col items-stretch gap-2 md:flex-row md:items-center`}>
                    <span className={styles['diff-modal__footer-note']}>
                        {selectedEntry !== null && selectedEntry.version > 0
                            ? `v${selectedEntry.version} で生成したテイク: ${selectedEntry.takeCount} 件${selectedEntry.takeRangeLabel !== '' ? ` (${selectedEntry.takeRangeLabel})` : ''}`
                            : '現在フォームで編集中の下書きを表示中'}
                    </span>
                    <div className={styles['diff-modal__footer-actions']}>
                        {/* スマホは復元ボタンのラベルを省略せずに収めるため、閉じるはアイコンだけにする */}
                        {isSheet === true && selectedEntry !== null && selectedEntry.version > 0 ? (
                            <Button variant="flat" isIconOnly aria-label="閉じる" className="shrink-0" onPress={onClose}>
                                <Icon icon="solar:close-circle-linear" width={18} />
                            </Button>
                        ) : (
                            <Button variant="flat" startContent={<Icon icon="solar:close-circle-linear" width={16} />} onPress={onClose}>
                                閉じる
                            </Button>
                        )}
                        {selectedEntry !== null && selectedEntry.version > 0 && (() => {
                            const isSelectedMatchingDraft = matchingVersionNumbers?.has(selectedEntry.version) === true;
                            return (
                                <Tooltip content={isSelectedMatchingDraft === true ? '現在のフォームの内容と一致しています' : `v${selectedEntry.version} のプロンプト・参照・生成設定をフォームへ復元します`}>
                                    <span className="inline-flex shrink-0">
                                        <Button
                                            color={isSelectedMatchingDraft === true ? 'default' : 'primary'}
                                            variant={isSelectedMatchingDraft === true ? 'flat' : 'solid'}
                                            isDisabled={isSelectedMatchingDraft === true}
                                            startContent={<Icon icon="solar:restart-linear" width={16} />}
                                            onPress={() => {
                                                onRestoreVersion(selectedEntry.version);
                                                onClose();
                                            }}
                                        >
                                            {`v${selectedEntry.version} のプロンプトと設定を復元`}
                                        </Button>
                                    </span>
                                </Tooltip>
                            );
                        })()}
                    </div>
                </ModalFooter>
            </ModalContent>
        </AppModal>
    );
}
