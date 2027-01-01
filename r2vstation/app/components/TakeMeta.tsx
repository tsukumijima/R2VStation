import { Icon } from '@iconify-icon/react';

import { IMAGE_QUALITY_LABELS, formatTakeName } from '~/components/GenerateViewModels';
import { elapsedSecondsSince, formatGenerationDuration, formatJstDateTime } from '~/utils/dateTime';
import { formatPrice } from '~/utils/PromptDoc';

import styles from './TakeMeta.module.scss';

import type { SessionKind, TakeItem } from '~/components/GenerateViewModels';


/** 生成設定のチップ1つ */
interface SettingChip {
    key: string;
    label: string;
    icon?: string;
    /** 目立たせる種類 (Draft は主色、変換の注記は注意の色) */
    tone?: 'accent' | 'warning';
    /** 見出しにモデル名が出ている広いカードでは隠すチップか */
    isNarrowOnly?: boolean;
}


/**
 * テイクが生成中か (投入できたか分からずに止まったテイクは含めない)
 *
 * @param take テイク
 * @returns 生成中なら true
 */
function isGenerating(take: TakeItem): boolean {
    return (take.status === 'preparing' || take.status === 'submitting' || take.status === 'generating') && take.isSubmissionUnknown === false;
}

/**
 * テイクの生成設定を、チップの並びにする
 *
 * @param take テイク
 * @param kind セッションの種類
 * @param groupSize 画像の組の枚数 (動画は無視する)
 * @returns チップの並び
 */
function settingChips(take: TakeItem, kind: SessionKind, groupSize: number): SettingChip[] {
    const isImage = kind === 'image';
    const model = take.modelLabel !== '' ? [{ key: 'model', label: take.modelLabel, icon: 'solar:box-minimalistic-linear', isNarrowOnly: true }] : [];
    // 手で置いた動画は生成の設定を持たないので、そのことだけを出す
    if (take.isManual === true) {
        return [{ key: 'engine', label: take.engineLabel, icon: 'solar:upload-minimalistic-linear' }];
    }
    return [
        ...model,
        { key: 'engine', label: take.engineLabel, icon: 'solar:server-square-linear' },
        ...(take.resolution !== '' ? [{ key: 'resolution', label: take.resolution }] : []),
        ...(take.ratio !== '' ? [{ key: 'ratio', label: take.ratio }] : []),
        ...(isImage === true ? [{ key: 'count', label: `${groupSize}枚` }] : take.duration > 0 ? [{ key: 'duration', label: `${take.duration}秒` }] : []),
        ...(isImage === false && take.hasAudio !== null && take.hasAudio !== undefined
            ? [{ key: 'audio', label: take.hasAudio === true ? '音声あり' : '音声なし', icon: take.hasAudio === true ? 'solar:volume-loud-linear' : 'solar:volume-cross-linear' }]
            : []),
        ...(take.quality !== null ? [{ key: 'quality', label: `品質 ${IMAGE_QUALITY_LABELS[take.quality] ?? take.quality}` }] : []),
        ...(take.isDraft === true ? [{ key: 'draft', label: 'Draft', tone: 'accent' as const }] : []),
        ...(take.draftOfNumber !== null ? [{ key: 'final', label: `Take${String(take.draftOfNumber).padStart(2, '0')} の本生成`, icon: 'solar:rocket-2-linear', tone: 'accent' as const }] : []),
        ...(take.conversionLabel !== null && take.conversionLabel !== undefined && take.conversionLabel !== ''
            ? [{ key: 'conversion', label: take.conversionLabel, icon: 'solar:refresh-linear', tone: 'warning' as const }]
            : []),
    ];
}

/**
 * 生成にかかった時間の表示を求める (完了したテイクは確定した時間、生成中は経過時間)
 *
 * @param take テイク
 * @param now いまの時刻 (ミリ秒。生成中の経過時間に使う)
 * @returns 表示の文言と、生成中か (時間が分からなければ null)
 */
export function takeDurationLabel(take: TakeItem, now: number): { label: string; isElapsed: boolean } | null {
    // 確定した所要時間があれば、経過時間に優先する
    if (take.generationDurationSeconds !== null && Number.isFinite(take.generationDurationSeconds)) {
        return { label: formatGenerationDuration(take.generationDurationSeconds), isElapsed: false };
    }
    // 生成中は投入からの経過時間を出す (描き直しの時刻が届いていないときは出さない)
    if (isGenerating(take) === true) {
        const seconds = elapsedSecondsSince(take.submittedAt, now);
        return seconds === null ? null : { label: formatGenerationDuration(seconds), isElapsed: true };
    }
    return null;
}

/**
 * 生成設定のチップの並び (語の途中では折り返さず、入りきらないときはチップ単位で次の行へ送る)
 */
export function TakeSettingChips({ take, kind, groupSize = 1, className = '' }: { take: TakeItem; kind: SessionKind; groupSize?: number; className?: string }) {
    return (
        <span className={[styles['setting-chips'], className].join(' ')}>
            {settingChips(take, kind, groupSize).map(chip => (
                <span
                    key={chip.key}
                    className={[
                        styles['setting-chip'],
                        chip.tone !== undefined ? styles[`setting-chip--${chip.tone}`] : '',
                        chip.isNarrowOnly === true ? styles['setting-chip--narrow-only'] : '',
                    ].join(' ')}
                >
                    {chip.icon !== undefined && <Icon icon={chip.icon} width="12" />}
                    {chip.label}
                </span>
            ))}
        </span>
    );
}

/**
 * 生成または追加した時刻 (日本時間) と、生成にかかった時間の表示
 */
export function TakeTimeStamp({ take, now, className = '' }: { take: TakeItem; now: number; className?: string }) {
    const timestamp = formatJstDateTime(take.timestamp);
    const duration = takeDurationLabel(take, now);
    return (
        <span className={[styles['time-stamp'], className].join(' ')}>
            {timestamp !== null && (
                <span className={styles['time-stamp__item']} aria-label={`${take.isManual ? '追加した時刻' : '生成した時刻'} ${timestamp}`}>
                    <Icon icon="solar:clock-circle-linear" width="12" />
                    {timestamp}
                </span>
            )}
            {duration !== null && (
                <span
                    className={[styles['time-stamp__item'], duration.isElapsed === true ? styles['time-stamp__item--running'] : ''].join(' ')}
                    aria-label={duration.isElapsed === true ? `生成を始めてから ${duration.label}` : `生成にかかった時間 ${duration.label}`}
                >
                    <Icon icon="solar:stopwatch-linear" width="12" />
                    {duration.label}
                </span>
            )}
        </span>
    );
}

/**
 * ツールチップに出す、テイクの設定・時刻・料金のまとめ
 */
export function TakeSummary({ take, kind, groupSize = 1, now }: { take: TakeItem; kind: SessionKind; groupSize?: number; now: number }) {
    const duration = takeDurationLabel(take, now);
    const cost = take.details.cost;
    const rows: [string, string][] = [
        ['モデル', take.modelLabel !== '' ? take.modelLabel : '—'],
        ['提供元', take.engineLabel],
        ...(take.isManual === false ? [
            ...(take.resolution !== '' ? [['解像度', take.resolution] as [string, string]] : []),
            ...(take.ratio !== '' ? [['縦横比', take.ratio] as [string, string]] : []),
            ...(kind === 'image' ? [['枚数', `${groupSize}枚`] as [string, string]] : take.duration > 0 ? [['尺', `${take.duration}秒`] as [string, string]] : []),
            ...(kind === 'video' && take.hasAudio !== null && take.hasAudio !== undefined ? [['音声', take.hasAudio === true ? 'あり' : 'なし'] as [string, string]] : []),
            ...(take.quality !== null ? [['品質', IMAGE_QUALITY_LABELS[take.quality] ?? take.quality] as [string, string]] : []),
            ...(take.isDraft === true ? [['種類', 'Draft (下書き)'] as [string, string]] : []),
            ...(take.draftOfNumber !== null ? [['本生成の元', `Take${String(take.draftOfNumber).padStart(2, '0')}`] as [string, string]] : []),
        ] : []),
        ...(take.conversionLabel !== null && take.conversionLabel !== undefined && take.conversionLabel !== '' ? [['変換', take.conversionLabel] as [string, string]] : []),
        [take.isManual ? '追加した時刻' : '生成した時刻', formatJstDateTime(take.timestamp) ?? '—'],
        ...(take.completedAt !== null ? [['完了した時刻', formatJstDateTime(take.completedAt) ?? '—'] as [string, string]] : []),
        ...(duration !== null ? [[duration.isElapsed === true ? '経過時間' : '所要時間', duration.label] as [string, string]] : []),
        ...(cost !== null ? [[cost.actualJpy !== null ? '料金 (実績)' : '料金 (見積もり)', formatPrice(cost.actualJpy ?? cost.estimatedJpy, cost.usd)] as [string, string]] : []),
    ];
    return (
        <div className={styles['summary']}>
            <p className={styles['summary__title']}>{formatTakeName(take)}</p>
            <dl className={styles['summary__list']}>
                {rows.map(([label, value]) => (
                    <div key={label} className={styles['summary__row']}>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                    </div>
                ))}
            </dl>
            <p className={styles['summary__hint']}>
                <Icon icon="solar:info-circle-linear" width="12" />
                メニューの「情報を表示」で内部の記録をすべて見られます
            </p>
        </div>
    );
}
