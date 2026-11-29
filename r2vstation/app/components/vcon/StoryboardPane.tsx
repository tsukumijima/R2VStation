import { Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';

import styles from './StoryboardPane.module.scss';

import type { VConCutItem } from '~/components/vcon/VConTimeline';
import type { PrevisWorldData } from '~/previs/previs-engine';

const CUT_MODES: { value: VConCutItem['mode']; label: string; icon: string }[] = [
    { value: 'text', label: '字', icon: 'material-symbols:notes' },
    { value: '2d', label: '2D', icon: 'solar:gallery-linear' },
    { value: '3d', label: '3D', icon: 'material-symbols:view-in-ar' },
    { value: 'video', label: '動画', icon: 'solar:videocamera-record-linear' },
    { value: 'blank', label: '黒', icon: 'material-symbols:rectangle-outline' },
];

interface StoryboardPaneProps {
    projectFolderPath: string;
    cuts: VConCutItem[];
    worlds: PrevisWorldData[];
    cutThumbnails: Record<string, string>;
    selectedCutId: string | null;
    rangeCutIds: string[];
    onSelectCut: (cutId: string, isRangeSelect: boolean) => void;
    onUpdateCut: (cutId: string, patch: Partial<VConCutItem>) => void;
    onMoveCut: (cutId: string, direction: -1 | 1) => void;
    onDuplicateCut: (cutId: string) => void;
    onDeleteCut: (cutId: string) => void;
    onAddCut: (mode: VConCutItem['mode']) => void;
    onCollapse: () => void;
}

/**
 * 左側の折り畳み可能な「絵コンテペイン」
 *
 * 全カットを一覧性の高いコンパクトカードで縦に並べ、編集フォームはアコーディオンで開閉する。
 * 3D カットの先頭フレームキャプチャや動画のホバー簡易再生に対応し、タイムラインビューと双方向に連動する。
 */
export function StoryboardPane({
    projectFolderPath,
    cuts,
    worlds,
    cutThumbnails,
    selectedCutId,
    rangeCutIds,
    onSelectCut,
    onUpdateCut,
    onMoveCut,
    onDuplicateCut,
    onDeleteCut,
    onAddCut,
    onCollapse,
}: StoryboardPaneProps) {
    const hoveredCutId = useSignal<string | null>(null);
    const expandedCutIds = useSignal<string[]>([]);

    /**
     * 指定カットの編集アコーディオンを開閉する
     *
     * @param cutId 対象のカット ID
     */
    const toggleExpand = (cutId: string): void => {
        const current = expandedCutIds.peek();
        if (current.includes(cutId) === true) {
            expandedCutIds.value = current.filter((id) => id !== cutId);
        } else {
            expandedCutIds.value = [...current, cutId];
        }
    };

    /**
     * 作品相対パスから配信 URL を作る
     *
     * @param filePath 作品相対パス
     * @returns /api/files URL
     */
    const fileUrl = (filePath: string): string => (
        `/api/files/${`${projectFolderPath}/${filePath}`.split('/').map(encodeURIComponent).join('/')}`
    );

    return (
        <aside className={styles['storyboard']} aria-label="絵コンテペイン">
            <header className={styles['storyboard__header']}>
                <div className={styles['storyboard__title']}>
                    <Icon icon="solar:document-text-linear" width={18} />
                    <span>絵コンテ ({cuts.length})</span>
                </div>
                <div className={styles['storyboard__head-actions']}>
                    {expandedCutIds.value.length > 0 && (
                        <Tooltip content="開いている編集フォームをすべて閉じる">
                            <button
                                type="button"
                                className={styles['storyboard__icon-btn']}
                                aria-label="すべて閉じる"
                                onClick={() => { expandedCutIds.value = []; }}
                            >
                                <Icon icon="material-symbols:unfold-less" width={18} />
                            </button>
                        </Tooltip>
                    )}
                    <Tooltip content="新しいカットを末尾に追加">
                        <button type="button" className={styles['storyboard__icon-btn']} aria-label="カット追加" onClick={() => onAddCut('text')}>
                            <Icon icon="material-symbols:add" width={18} />
                        </button>
                    </Tooltip>
                    <Tooltip content="絵コンテペインを畳む">
                        <button type="button" className={styles['storyboard__icon-btn']} aria-label="畳む" onClick={onCollapse}>
                            <Icon icon="material-symbols:left-panel-close" width={18} />
                        </button>
                    </Tooltip>
                </div>
            </header>

            <div className={[styles['storyboard__list'], 'scrollbar-thin'].join(' ')}>
                {cuts.map((cut, index) => {
                    const isSelected = selectedCutId === cut.id;
                    const isInRange = rangeCutIds.includes(cut.id);
                    const isHovered = hoveredCutId.value === cut.id;
                    const isExpanded = expandedCutIds.value.includes(cut.id);
                    const first2D = cut.frames[0]?.layers2d?.[0];
                    const thumb3DUrl = cutThumbnails[cut.id] ?? null;
                    const dialogueText = cut.dialogues[0]?.text ?? '';
                    const modeMeta = CUT_MODES.find((m) => m.value === cut.mode) ?? CUT_MODES[0];

                    return (
                        <article
                            key={cut.id}
                            className={[
                                styles['storyboard__card'],
                                isSelected === true ? styles['storyboard__card--selected'] : '',
                                isInRange === true ? styles['storyboard__card--range'] : '',
                                isExpanded === true ? styles['storyboard__card--expanded'] : '',
                            ].join(' ')}
                            onClick={(e) => onSelectCut(cut.id, e.shiftKey)}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                toggleExpand(cut.id);
                            }}
                            onMouseEnter={() => { hoveredCutId.value = cut.id; }}
                            onMouseLeave={() => { if (hoveredCutId.value === cut.id) hoveredCutId.value = null; }}
                        >
                            {/* コンパクト一覧行 (既定で 1 カードを小さく保ち、最低 3 枚以上を同時に見渡せるようにする) */}
                            <div className={styles['storyboard__summary']}>
                                <div className={styles['storyboard__thumb']}>
                                    {cut.mode === 'video' && cut.videoSource ? (
                                        <video
                                            src={fileUrl(cut.videoSource.filePath)}
                                            muted
                                            loop
                                            playsInline
                                            autoPlay={isHovered === true}
                                            preload="metadata"
                                        />
                                    ) : cut.mode === '2d' && first2D ? (
                                        <img src={fileUrl(first2D.filePath)} alt="" loading="lazy" />
                                    ) : cut.mode === '3d' && thumb3DUrl !== null ? (
                                        <img src={thumb3DUrl} alt={`${cut.title} の先頭フレーム`} />
                                    ) : cut.mode === '3d' ? (
                                        <div className={styles['storyboard__thumb-placeholder']}>
                                            <Icon icon="material-symbols:view-in-ar" width={18} />
                                            <span>3D 読込中</span>
                                        </div>
                                    ) : cut.mode === 'blank' ? (
                                        <div className={[styles['storyboard__thumb-placeholder'], styles['storyboard__thumb-placeholder--black']].join(' ')}>
                                            <span>黒カット</span>
                                        </div>
                                    ) : (
                                        <div className={styles['storyboard__thumb-placeholder']}>
                                            <Icon icon="material-symbols:notes" width={18} />
                                            <span>字コンテ</span>
                                        </div>
                                    )}
                                    <span className={styles['storyboard__mode-pill']}>
                                        <Icon icon={modeMeta.icon} width={11} />
                                        <span>{modeMeta.label}</span>
                                    </span>
                                    {cut.linkedSessionIds.length > 0 && (
                                        <span className={styles['storyboard__session-pill']}>
                                            <Icon icon="solar:link-round-linear" width={11} />
                                            {cut.linkedSessionIds.length}
                                        </span>
                                    )}
                                </div>

                                <div className={styles['storyboard__meta']}>
                                    <div className={styles['storyboard__meta-head']}>
                                        <span className={styles['storyboard__num']}>C{String(index + 1).padStart(2, '0')}</span>
                                        <span className={styles['storyboard__card-title']} title={cut.title || '無題カット'}>
                                            {cut.title || '無題カット'}
                                        </span>
                                        <span className={styles['storyboard__dur-badge']}>{cut.durationSec.toFixed(1)}s</span>
                                        <Tooltip content={isExpanded === true ? '編集フォームを閉じる' : 'カットの詳細を編集'}>
                                            <button
                                                type="button"
                                                className={[
                                                    styles['storyboard__toggle-btn'],
                                                    isExpanded === true ? styles['storyboard__toggle-btn--open'] : '',
                                                ].join(' ')}
                                                aria-expanded={isExpanded}
                                                aria-label={isExpanded === true ? '編集フォームを閉じる' : 'カットの詳細を編集'}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    toggleExpand(cut.id);
                                                }}
                                            >
                                                <Icon
                                                    icon={isExpanded === true ? 'material-symbols:keyboard-arrow-up' : 'material-symbols:keyboard-arrow-down'}
                                                    width={16}
                                                />
                                            </button>
                                        </Tooltip>
                                    </div>
                                    <p className={styles['storyboard__desc-preview']}>
                                        {cut.sceneDescription.trim() !== '' ? cut.sceneDescription : 'シーン説明は未記入'}
                                    </p>
                                    {dialogueText.trim() !== '' && (
                                        <p className={styles['storyboard__dialogue-preview']}>「{dialogueText}」</p>
                                    )}
                                </div>
                            </div>

                            {/* 展開時のみ表示する編集アコーディオン */}
                            {isExpanded === true && (
                                <div className={styles['storyboard__editor']} onClick={(e) => e.stopPropagation()}>
                                    <div className={styles['storyboard__editor-row']}>
                                        <input
                                            className={styles['storyboard__title-input']}
                                            type="text"
                                            value={cut.title}
                                            placeholder="カット名"
                                            onChange={(e) => onUpdateCut(cut.id, { title: e.target.value })}
                                        />
                                        <label className={styles['storyboard__dur']}>
                                            <input
                                                type="number"
                                                min={0.25}
                                                max={60}
                                                step={0.25}
                                                value={cut.durationSec}
                                                onChange={(e) => {
                                                    const next = Math.max(0.25, Number(e.target.value) || 0.25);
                                                    onUpdateCut(cut.id, { durationSec: next });
                                                }}
                                            />
                                            <span>s</span>
                                        </label>
                                    </div>

                                    {/* モード切替 */}
                                    <div className={styles['storyboard__modes']}>
                                        {CUT_MODES.map((m) => (
                                            <button
                                                key={m.value}
                                                type="button"
                                                className={[styles['storyboard__mode-btn'], cut.mode === m.value ? styles['storyboard__mode-btn--on'] : ''].join(' ')}
                                                onClick={() => onUpdateCut(cut.id, { mode: m.value })}
                                            >
                                                <Icon icon={m.icon} width={13} />
                                                <span>{m.label}</span>
                                            </button>
                                        ))}
                                    </div>

                                    {/* 3D モード時はワールド選択 */}
                                    {cut.mode === '3d' && (
                                        <select
                                            className={styles['storyboard__world-select']}
                                            value={cut.worldId ?? ''}
                                            aria-label="使用する 3D ワールド"
                                            onChange={(e) => onUpdateCut(cut.id, { worldId: e.target.value || undefined })}
                                        >
                                            <option value="">既定の簡易空間</option>
                                            {worlds.map((world) => (
                                                <option key={world.id} value={world.id}>ワールド: {world.name}</option>
                                            ))}
                                        </select>
                                    )}

                                    {/* シーン説明 (字コンテ) と仮セリフ */}
                                    <textarea
                                        className={styles['storyboard__textarea']}
                                        rows={2}
                                        value={cut.sceneDescription}
                                        placeholder="シーン説明・アングル・動き (プレビュー上部に表示)"
                                        onChange={(e) => onUpdateCut(cut.id, { sceneDescription: e.target.value })}
                                    />
                                    <input
                                        className={styles['storyboard__dialogue']}
                                        type="text"
                                        value={dialogueText}
                                        placeholder="仮セリフ (プレビュー下部に表示)"
                                        onChange={(e) => {
                                            const text = e.target.value;
                                            const nextDialogues = text.trim() === ''
                                                ? []
                                                : [{
                                                    id: cut.dialogues[0]?.id ?? `dlg_${Date.now().toString(36)}`,
                                                    speaker: cut.dialogues[0]?.speaker ?? '',
                                                    text,
                                                    offsetSec: 0,
                                                    durationSec: cut.durationSec,
                                                }];
                                            onUpdateCut(cut.id, { dialogues: nextDialogues });
                                        }}
                                    />

                                    {/* キーフレーム数と並べ替え・複製・削除 */}
                                    <div className={styles['storyboard__card-foot']}>
                                        <span className={styles['storyboard__frame-count']}>
                                            {cut.frames.length} キーフレーム
                                        </span>
                                        <div className={styles['storyboard__foot-actions']}>
                                            <Tooltip content="上へ移動">
                                                <button
                                                    type="button"
                                                    className={styles['storyboard__mini-btn']}
                                                    disabled={index === 0}
                                                    aria-label="上へ移動"
                                                    onClick={() => onMoveCut(cut.id, -1)}
                                                >
                                                    <Icon icon="material-symbols:arrow-upward" width={14} />
                                                </button>
                                            </Tooltip>
                                            <Tooltip content="下へ移動">
                                                <button
                                                    type="button"
                                                    className={styles['storyboard__mini-btn']}
                                                    disabled={index === cuts.length - 1}
                                                    aria-label="下へ移動"
                                                    onClick={() => onMoveCut(cut.id, 1)}
                                                >
                                                    <Icon icon="material-symbols:arrow-downward" width={14} />
                                                </button>
                                            </Tooltip>
                                            <Tooltip content="カットを複製">
                                                <button
                                                    type="button"
                                                    className={styles['storyboard__mini-btn']}
                                                    aria-label="カットを複製"
                                                    onClick={() => onDuplicateCut(cut.id)}
                                                >
                                                    <Icon icon="material-symbols:content-copy-outline" width={14} />
                                                </button>
                                            </Tooltip>
                                            <Tooltip content="カットを削除">
                                                <button
                                                    type="button"
                                                    className={[styles['storyboard__mini-btn'], styles['storyboard__mini-btn--danger']].join(' ')}
                                                    disabled={cuts.length <= 1}
                                                    aria-label="カットを削除"
                                                    onClick={() => onDeleteCut(cut.id)}
                                                >
                                                    <Icon icon="solar:trash-bin-trash-linear" width={14} />
                                                </button>
                                            </Tooltip>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </article>
                    );
                })}
            </div>
        </aside>
    );
}
