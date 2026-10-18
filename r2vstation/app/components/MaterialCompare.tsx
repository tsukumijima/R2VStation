import { Button, ButtonGroup, Progress } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect } from 'react';

import styles from './MaterialCompare.module.scss';


/** 結果のファイル (保存前の一時結果) */
export interface MaterialResultFile {
    name: string;
    url: string;
}

/** 結果の欄に出すジョブの状態 */
export interface MaterialResultState {
    status: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed';
    progress: number;
    message: string;
    error: string | null;
}

/** 結果のファイル名ごとの表示名 (SAM 3.1 のマスクの確認は2枚返る) */
const RESULT_FILE_LABELS: Record<string, string> = {
    'preview.png': '背景との合成',
    'mask.png': 'マスク',
    'initial_mask.png': '初期マスク',
};


/**
 * 画面に出せる結果のファイルだけを選び、主な結果を先頭にする
 *
 * @param files 結果のファイル
 * @returns 表示できるファイル (主な結果が先頭)
 */
function displayableFiles(files: readonly MaterialResultFile[]): MaterialResultFile[] {
    const media = files.filter(file => /\.(png|webp|apng|mp4|jpg|jpeg)$/i.test(file.name));
    const rank = (name: string) => (name.startsWith('result.') ? 0 : name === 'preview.png' ? 1 : 2);
    return media.sort((left, right) => rank(left.name) - rank(right.name));
}

/**
 * ファイル名から動画として再生するかを決める (透過の WebP と APNG は画像として動く)
 *
 * @param name ファイル名
 * @returns 動画なら true
 */
function isVideoFile(name: string): boolean {
    return /\.mp4$/i.test(name);
}


interface MaterialCompareProps {
    /** 入力の素材 (選んでいなければ null) */
    input: { name: string; url: string; kind: 'image' | 'video' } | null;
    /** 結果の欄に出すジョブ (まだなければ null) */
    resultState: MaterialResultState | null;
    resultFiles: MaterialResultFile[];
    /** 結果の欄の見出しに添える、何の処理の結果か */
    resultLabel: string;
}


/**
 * 入力と結果の見比べ
 *
 * 幅があれば左右に、狭ければ上下に並べる。透過のある結果は市松模様の上に出し、動画は再生できる。
 */
export function MaterialCompare({ input, resultState, resultFiles, resultLabel }: MaterialCompareProps) {
    const files = displayableFiles(resultFiles);
    const shownName = useSignal<string | null>(files[0]?.name ?? null);

    // 結果が替わったら、主な結果を出す
    const fileKey = files.map(file => file.name).join('|');
    useEffect(() => {
        shownName.value = fileKey.split('|')[0] || null;
    }, [fileKey, shownName]);

    const shown = files.find(file => file.name === shownName.value) ?? files[0] ?? null;

    return (
        // 外側の箱は、見比べの幅で左右か上下かを決める (コンテナークエリ) ための入れ物
        <div className={styles['material-compare']}>
            <div className={styles['material-compare__grid']}>
                <section className={styles['compare-panel']} aria-label="入力">
                    <header className={styles['compare-panel__header']}>
                        <Icon icon="solar:import-linear" width="16" />
                        <span>入力</span>
                        {input !== null && <span className={styles['compare-panel__name']}>{input.name}</span>}
                    </header>
                    <div className={`${styles['compare-panel__stage']} ${styles['compare-panel__stage--checker']}`}>
                        {input === null ? (
                            <p className={styles['compare-panel__message']}>左の一覧から、処理する画像か動画を選びます。</p>
                        ) : input.kind === 'video' ? (
                            <video key={input.url} src={input.url} controls loop playsInline className={styles['compare-panel__media']} />
                        ) : (
                            <img key={input.url} src={input.url} alt={input.name} className={styles['compare-panel__media']} />
                        )}
                    </div>
                </section>

                <section className={styles['compare-panel']} aria-label="結果">
                    <header className={styles['compare-panel__header']}>
                        <Icon icon="solar:magic-stick-3-linear" width="16" />
                        <span>結果</span>
                        {resultState !== null && <span className={styles['compare-panel__name']}>{resultLabel}</span>}
                        {/* 結果が複数あるとき (マスクの確認など) は切り替える */}
                        {files.length > 1 && (
                            <ButtonGroup size="sm" variant="flat" className="ml-auto">
                                {files.map(file => (
                                    <Button
                                        key={file.name}
                                        color={file.name === shown?.name ? 'primary' : 'default'}
                                        aria-pressed={file.name === shown?.name}
                                        startContent={<Icon icon={file.name === 'mask.png' ? 'solar:mask-happly-linear' : 'solar:gallery-linear'} width="14" />}
                                        onPress={() => {
                                            shownName.value = file.name;
                                        }}
                                    >
                                        {RESULT_FILE_LABELS[file.name] ?? '結果'}
                                    </Button>
                                ))}
                            </ButtonGroup>
                        )}
                    </header>
                    <div className={`${styles['compare-panel__stage']} ${styles['compare-panel__stage--checker']}`}>
                        <ResultStage state={resultState} file={resultState?.status === 'succeeded' ? shown : null} />
                    </div>
                </section>
            </div>
        </div>
    );
}

/**
 * 結果の欄の中身 (状態ごとの表示)
 */
function ResultStage({ state, file }: { state: MaterialResultState | null; file: MaterialResultFile | null }) {
    if (state === null) {
        return <p className={styles['compare-panel__message']}>処理を実行すると、ここに結果が出ます。良ければ保存し、だめなら破棄します。</p>;
    }
    // 実行中は進み具合と Worker の伝える工程を出す
    if (state.status === 'queued' || state.status === 'running' || state.status === 'cancelling') {
        const label = state.status === 'queued' ? '順番を待っています' : state.status === 'cancelling' ? '取り消しています' : '処理しています';
        return (
            <div className={styles['compare-panel__progress']}>
                <Icon icon="svg-spinners:ring-resize" width="32" />
                <p className="font-bold">{label}</p>
                <Progress size="sm" aria-label="処理の進み具合" value={Math.round(state.progress * 100)} showValueLabel className="w-56 max-w-full" />
                {state.message !== '' && state.message !== state.status && <p className={styles['compare-panel__hint']}>{state.message}</p>}
            </div>
        );
    }
    if (state.status === 'failed') {
        return (
            <div className={`${styles['compare-panel__progress']} text-danger`}>
                <Icon icon="solar:danger-triangle-linear" width="32" />
                <p className="font-bold">処理に失敗しました</p>
                <p className={styles['compare-panel__hint']}>{state.error ?? '失敗の理由は記録されていません。設定を変えてもう一度実行してください。'}</p>
            </div>
        );
    }
    if (state.status === 'cancelled') {
        return <p className={styles['compare-panel__message']}>取り消しました。破棄すると一覧から消えます。</p>;
    }
    if (file === null) {
        return <p className={styles['compare-panel__message']}>結果を受け取っています。</p>;
    }
    return isVideoFile(file.name)
        ? <video key={file.url} src={file.url} controls loop playsInline className={styles['compare-panel__media']} />
        : <img key={file.url} src={file.url} alt="処理した結果" className={styles['compare-panel__media']} />;
}
