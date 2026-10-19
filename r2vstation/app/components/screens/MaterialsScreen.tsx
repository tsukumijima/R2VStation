import { Button, ButtonGroup, Input, Progress, Select, SelectItem } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useEffect, useRef } from 'react';
import { useLoaderData, useNavigate, useSearchParams } from 'react-router';

import { ListPaneResizeHandle } from '~/components/ListPaneResizeHandle';
import { MaterialBrowser } from '~/components/MaterialBrowser';
import { MaterialCompare } from '~/components/MaterialCompare';
import { MATERIAL_DEFAULTS, MATERIAL_TOOLS, MaterialSettings } from '~/components/MaterialSettings';
import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { mediaUrl } from '~/components/screens/viewModels';
import { UploadModal } from '~/components/UploadModal';
import { showSnackbar } from '~/contexts/snackbar';
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from '~/hooks/useMediaQuery';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';
import { adoptStoredUploadDestination, describeUploadDestination, rememberUploadDestination } from '~/stores/uploadDestination';
import { basename } from '~/utils/PromptDoc';

import styles from './MaterialsScreen.module.scss';

import type { MaterialEntry } from '~/components/MaterialBrowser';
import type { MaterialOptionValues, MaterialToolId } from '~/components/MaterialSettings';
import type { OperationResult } from '~/hooks/useOperation';
import type { MaterialsLoaderData } from '~/routes/projects.$projectId.materials';
import type { StoredUploadDestination, UploadDestination } from '~/stores/uploadDestination';


type MaterialJob = MaterialsLoaderData['jobs'][number];

/** 素材の一覧の列の幅の既定値と、UI ステートに残すときのキー */
const BROWSER_WIDTH_DEFAULT_PX = 300;
const BROWSER_WIDTH_KEY = 'materials';

/** ジョブの処理の表示名 (マスクの確認を含む) */
const JOB_TOOL_LABELS: Record<MaterialJob['options']['tool'], string> = {
    'image-rmbg': '画像の背景除去',
    'video-rmbg': '動画の背景除去',
    'matanyone2': 'MatAnyone2',
    'sam3': 'SAM 3.1 の切り抜き',
    'sam3-preview': 'SAM 3.1 のマスクの確認',
};

/** ジョブの状態の表示名 */
const JOB_STATUS_LABELS: Record<MaterialJob['worker']['status'], string> = {
    queued: '順番待ち',
    running: '処理中',
    cancelling: '取り消し中',
    cancelled: '取り消し済み',
    succeeded: '保存前',
    failed: '失敗',
};

/** 実行中の状態 */
const RUNNING_STATUSES = new Set(['queued', 'running', 'cancelling']);


/**
 * 失敗した操作の理由をスナックバーで出す
 *
 * @param result action の結果
 * @returns 成功していれば true
 */
function isSucceeded<T>(result: OperationResult<T>): result is Extract<OperationResult<T>, { ok: true }> {
    if (result.ok === false) {
        void showSnackbar('error', result.error);
        return false;
    }
    return true;
}


/**
 * 素材ツール: 作品と Library の素材を選んで背景除去・切り抜きをかけ、結果を見比べて良ければ入力の隣に保存する
 *
 * PC は左に素材のファイラー、中央に入力と結果の見比べ、右に処理の設定と進み具合を並べる。
 * スマホは下端のタブで「素材」と「処理」を切り替える。
 */
export function MaterialsScreen() {
    const data = useLoaderData() as MaterialsLoaderData;
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
    const operation = useOperation();
    const uploadOperation = useOperation();
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    const initialPath = searchParams.get('path');
    const selectedPath = useSignal<string | null>(initialPath);
    const selectedJobId = useSignal<string | null>(null);
    const toolByKind = useSignal<{ image: MaterialToolId; video: MaterialToolId }>({ image: 'image-rmbg', video: 'video-rmbg' });
    const optionValues = useSignal<Record<MaterialToolId, MaterialOptionValues>>(structuredClone(MATERIAL_DEFAULTS));
    const previewSeconds = useSignal(0);
    const initialCutoutPath = useSignal('');
    const mobileTab = useSignal<'files' | 'process'>(initialPath !== null ? 'process' : 'files');
    const browserWidth = useSignal(data.uiState.columnWidths[BROWSER_WIDTH_KEY] ?? BROWSER_WIDTH_DEFAULT_PX);
    const uploadFiles = useSignal<File[]>([]);
    const runningAction = useSignal<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    // 直前のアップロード先はサーバーの UI ステートが正本なので、読み直すたびに画面の既定へ取り込む
    const storedUploadDestination = data.uiState.lastUploadDestination as StoredUploadDestination;
    useEffect(() => {
        adoptStoredUploadDestination(storedUploadDestination);
    }, [storedUploadDestination]);

    const projectPath = `/projects/${data.project.id}`;
    const entries: MaterialEntry[] = data.materials.map(material => ({
        path: material.path,
        name: material.name,
        folder: material.folder,
        // loader は画像と動画だけを返す (型は文字列なので、ここで2種類に絞る)
        kind: material.kind === 'video' ? 'video' : 'image',
        thumbnailUrl: mediaUrl('thumbnails', material.path),
    }));
    const rootLabels = new Map([[data.project.path, data.project.name], ['Library', 'Library']]);
    const selected = entries.find(entry => entry.path === selectedPath.value) ?? null;
    const jobs = data.jobs;
    // 見比べに出すジョブ: 選んだジョブ、なければ選んだ素材の最新のジョブ
    const shownJob = jobs.find(job => job.id === selectedJobId.value) ?? jobs.find(job => job.input.path === selectedPath.value) ?? null;
    const tool = selected !== null ? toolByKind.value[selected.kind] : null;
    const toolInfo = MATERIAL_TOOLS.find(item => item.id === tool) ?? null;
    const values = tool !== null ? optionValues.value[tool] : {};
    const characters = [...new Set(data.materials
        .map(material => /^Library\/Characters\/([^/]+)\//.exec(material.path)?.[1])
        .filter((name): name is string => name !== undefined))];
    const isWorkerOnline = data.worker.isOnline === true;
    const runBlockedReason = selected === null
        ? '左の一覧から、処理する画像か動画を選んでください。'
        : isWorkerOnline === false ? 'Worker を起動すると実行できます。' : null;

    /**
     * 素材を選ぶ (URL のクエリも置き換え、再読み込みしても同じ素材を開く)
     *
     * @param entry 選んだ素材
     */
    const selectEntry = (entry: MaterialEntry) => {
        selectedPath.value = entry.path;
        selectedJobId.value = null;
        // 選ぶたびに loader を走らせないよう、URL だけを置き換える
        window.history.replaceState(window.history.state, '', `${projectPath}/materials?path=${encodeURIComponent(entry.path)}`);
        mobileTab.value = 'process';
    };

    /**
     * 押したボタンを読み込み中にしながら操作する
     *
     * @param key 読み込み中にするボタンの識別子
     * @param task 操作
     */
    const withRunning = async (key: string, task: () => Promise<void>) => {
        runningAction.value = key;
        try {
            await task();
        } finally {
            runningAction.value = null;
        }
    };

    /**
     * 選んだ素材に処理をかける
     *
     * @param options Worker へ渡す処理と設定
     * @param label スナックバーに出す処理の名前
     */
    const execute = (options: Record<string, unknown>, label: string) => withRunning(`execute:${String(options.tool)}`, async () => {
        if (selected === null) {
            return;
        }
        const useInitialCutout = options.tool === 'matanyone2' && initialCutoutPath.value !== '';
        const result = await operation.run<MaterialJob>({
            intent: 'executeMaterial',
            path: selected.path,
            options,
            ...(useInitialCutout === true ? { initialCutoutPath: initialCutoutPath.value } : {}),
        });
        if (isSucceeded(result) === false) {
            return;
        }
        selectedJobId.value = result.result.id;
        void showSnackbar('success', `${selected.name} の${label}を始めました。進み具合は結果の欄に出ます。`);
    });

    /**
     * いまの処理と設定で実行する
     */
    const runCurrentTool = () => {
        if (tool === null || toolInfo === null) {
            return;
        }
        void execute(tool === 'image-rmbg' ? { tool } : { tool, ...values }, JOB_TOOL_LABELS[tool]);
    };

    /**
     * SAM 3.1 の対象の説明文で、1フレームだけのマスクを確かめる
     */
    const previewSamMask = () => {
        const sam = optionValues.value.sam3;
        void execute({ tool: 'sam3-preview', prompt: sam.prompt, preview_seconds: previewSeconds.value, mp4_background: sam.mp4_background }, 'マスクの確認');
    };

    /**
     * 設定の1項目を変える
     *
     * @param key 設定のキー
     * @param value 新しい値
     */
    const changeOption = (key: string, value: string | number | boolean) => {
        if (tool === null) {
            return;
        }
        optionValues.value = { ...optionValues.value, [tool]: { ...optionValues.value[tool], [key]: value } };
    };

    /**
     * 実行中の処理を取り消す
     *
     * @param job 対象のジョブ
     */
    const cancelJob = (job: MaterialJob) => withRunning(`cancel:${job.id}`, async () => {
        const result = await operation.run({ intent: 'cancelMaterial', jobID: job.id });
        if (isSucceeded(result) === true) {
            void showSnackbar('success', '取り消しを頼みました。止まったら結果を破棄できます。');
        }
    });

    /**
     * 結果を入力の隣に保存する
     *
     * @param job 対象のジョブ
     */
    const saveJob = (job: MaterialJob) => withRunning(`save:${job.id}`, async () => {
        const result = await operation.run<{ path: string }>({ intent: 'saveMaterial', jobID: job.id });
        if (isSucceeded(result) === false) {
            return;
        }
        selectedJobId.value = null;
        const savedPath = result.result.path;
        void showSnackbar('success', `${basename(savedPath)} を ${savedPath.split('/').slice(0, -1).join('/')} に保存しました。`);
    });

    /**
     * 結果を保存せずに捨てる
     *
     * @param job 対象のジョブ
     */
    const discardJob = (job: MaterialJob) => withRunning(`discard:${job.id}`, async () => {
        const result = await operation.run({ intent: 'discardMaterial', jobID: job.id });
        if (isSucceeded(result) === false) {
            return;
        }
        if (selectedJobId.value === job.id) {
            selectedJobId.value = null;
        }
        void showSnackbar('success', '結果を破棄しました。入力の素材はそのままです。');
    });

    /**
     * 選んだ保存先へファイルを1件ずつアップロードし、最後のファイルを選ぶ
     *
     * @param destination 保存先
     */
    const upload = async (destination: UploadDestination) => {
        let lastPath: string | null = null;
        for (const file of uploadFiles.value) {
            const form = new FormData();
            form.set('intent', 'uploadReference');
            form.set('file', file);
            form.set('kind', destination.kind);
            // ライブラリへの保存は、作品の画面からでも scope で指定する
            if (destination.scope === 'library') {
                form.set('scope', 'library');
                form.set('character', destination.character);
            }
            const result = await uploadOperation.run<{ path: string }>(form);
            if (result.ok === false) {
                void showSnackbar('error', `${file.name} を保存できませんでした。${result.error}`);
                continue;
            }
            lastPath = result.result.path;
        }
        uploadFiles.value = [];
        if (lastPath !== null) {
            selectedPath.value = lastPath;
            selectedJobId.value = null;
            mobileTab.value = 'process';
            void showSnackbar('success', `${basename(lastPath)} を ${describeUploadDestination(destination)} に保存しました。続けて処理を選べます。`);
        }
    };

    const header = (
        <ScreenHeader
            icon="solar:magic-stick-3-linear"
            title={`素材ツール · ${data.project.name}`}
            onBack={() => (window.history.length > 1 ? navigate(-1) : navigate(projectPath))}
            actions={(
                <Button size="sm" variant="flat" color="primary" startContent={<Icon icon="solar:upload-linear" width="18" />} onPress={() => fileInputRef.current?.click()}>
                    アップロード
                </Button>
            )}
        />
    );

    const browser = <MaterialBrowser entries={entries} rootLabels={rootLabels} selectedPath={selectedPath.value} onSelect={selectEntry} />;

    const compare = (
        <MaterialCompare
            input={selected !== null ? { name: selected.name, url: mediaUrl('files', selected.path), kind: selected.kind } : null}
            resultState={shownJob !== null ? shownJob.worker : null}
            resultFiles={shownJob?.files ?? []}
            resultLabel={shownJob !== null ? `${JOB_TOOL_LABELS[shownJob.options.tool]} · ${basename(shownJob.input.path)}` : ''}
        />
    );

    const controls = (
        <div className={styles['material-controls']}>
            {/* Worker が起動していないときは、何をすれば使えるかを先に出す */}
            {isWorkerOnline === false && (
                <div className={styles['worker-offline']} role="status">
                    <p className="flex items-center gap-1.5 font-bold">
                        <Icon icon="solar:danger-triangle-linear" width="18" />
                        Worker に接続できません
                    </p>
                    <p className="mt-1">GPU マシンの r2vstation-worker フォルダで、次のコマンドを実行してください。起動すると、この画面からすぐに使えます。</p>
                    <code className={styles['worker-offline__command']}>uv run task serve</code>
                </div>
            )}

            {selected !== null && toolInfo !== null && (
                <section className={styles['material-controls__section']}>
                    {/* 動画はツールを選べる。画像は背景除去だけ */}
                    {selected.kind === 'video' ? (
                        <ButtonGroup size="sm" variant="flat" className="w-full">
                            {MATERIAL_TOOLS.filter(item => item.kind === 'video').map(item => (
                                <Button
                                    key={item.id}
                                    className="flex-1"
                                    color={item.id === tool ? 'primary' : 'default'}
                                    aria-pressed={item.id === tool}
                                    onPress={() => {
                                        toolByKind.value = { ...toolByKind.value, video: item.id };
                                    }}
                                >
                                    {item.label}
                                </Button>
                            ))}
                        </ButtonGroup>
                    ) : (
                        <p className="font-bold">{toolInfo.label}</p>
                    )}
                    <p className={styles['material-controls__description']}>{toolInfo.description}</p>

                    {/* SAM 3.1 は対象を英語で書き、実行前に1フレームのマスクで確かめられる */}
                    {tool === 'sam3' && (
                        <div className="flex flex-col gap-2">
                            <Input
                                size="sm"
                                label="切り抜く対象 (英語の説明)"
                                placeholder="person"
                                description="例: person、girl with long hair、red umbrella"
                                value={String(values.prompt ?? '')}
                                onValueChange={value => changeOption('prompt', value)}
                            />
                            <div className="flex items-end gap-2">
                                <Input
                                    size="sm"
                                    type="number"
                                    label="確かめる時刻 (秒)"
                                    min={0}
                                    step={0.5}
                                    defaultValue={String(previewSeconds.value)}
                                    className="w-36"
                                    onValueChange={(text) => {
                                        const seconds = Number(text);
                                        if (text !== '' && Number.isFinite(seconds) && seconds >= 0) {
                                            previewSeconds.value = seconds;
                                        }
                                    }}
                                />
                                <Button
                                    size="md"
                                    variant="flat"
                                    className="flex-1"
                                    isDisabled={runBlockedReason !== null || String(values.prompt ?? '').trim() === ''}
                                    isLoading={runningAction.value === 'execute:sam3-preview'}
                                    startContent={runningAction.value !== 'execute:sam3-preview' ? <Icon icon="solar:eye-linear" width="18" /> : undefined}
                                    onPress={previewSamMask}
                                >
                                    マスクを確認
                                </Button>
                            </div>
                        </div>
                    )}

                    {/* MatAnyone2 は、手で作ったマスクを初期マスクにできる (なければ自動で作る) */}
                    {tool === 'matanyone2' && (
                        <Select
                            size="sm"
                            variant="bordered"
                            classNames={{ trigger: 'border-1 border-app-light' }}
                            label="初期マスク (任意)"
                            selectedKeys={new Set([initialCutoutPath.value === '' ? '__auto' : initialCutoutPath.value])}
                            disallowEmptySelection
                            onSelectionChange={(keys) => {
                                const key = String([...keys][0] ?? '__auto');
                                initialCutoutPath.value = key === '__auto' ? '' : key;
                            }}
                            items={[{ key: '__auto', label: 'なし (背景除去で自動で作る)' }, ...entries.filter(entry => entry.kind === 'image').map(entry => ({ key: entry.path, label: entry.path }))]}
                        >
                            {item => <SelectItem key={item.key}>{item.label}</SelectItem>}
                        </Select>
                    )}

                    <MaterialSettings
                        tool={toolInfo.id}
                        values={values}
                        onChange={changeOption}
                        onReset={() => {
                            optionValues.value = { ...optionValues.value, [toolInfo.id]: structuredClone(MATERIAL_DEFAULTS[toolInfo.id]) };
                        }}
                    />

                    <Button
                        color="primary"
                        className="font-bold"
                        isDisabled={runBlockedReason !== null}
                        isLoading={runningAction.value === `execute:${toolInfo.id}`}
                        startContent={runningAction.value !== `execute:${toolInfo.id}` ? <Icon icon="solar:magic-stick-3-linear" width="20" /> : undefined}
                        onPress={runCurrentTool}
                    >
                        {toolInfo.runLabel}
                    </Button>
                </section>
            )}
            {runBlockedReason !== null && <p className={styles['material-controls__blocked']}>{runBlockedReason}</p>}

            {/* 見比べている結果の操作 (保存・破棄・取り消し) */}
            {shownJob !== null && (
                <JobActions
                    job={shownJob}
                    runningAction={runningAction.value}
                    onCancel={() => void cancelJob(shownJob)}
                    onSave={() => void saveJob(shownJob)}
                    onDiscard={() => void discardJob(shownJob)}
                    // Worker に届かないときは切り抜きに進めない (理由は上に出している)
                    onCutWithPrompt={shownJob.options.tool === 'sam3-preview' && isWorkerOnline === true ? () => {
                        toolByKind.value = { ...toolByKind.value, video: 'sam3' };
                        void execute({ tool: 'sam3', ...optionValues.value.sam3 }, '切り抜き');
                    } : null}
                />
            )}

            <section className={styles['material-controls__section']}>
                <h2 className={styles['material-controls__heading']}>
                    <Icon icon="solar:history-linear" width="16" />
                    この作品の処理
                    <span className={styles['material-controls__count']}>{jobs.length}</span>
                </h2>
                {jobs.length === 0 && <p className={styles['material-controls__description']}>まだ処理はありません。保存も破棄もしていない結果は、保存か破棄をするまでここに残ります。</p>}
                <ul className="flex flex-col gap-1">
                    {jobs.map(job => (
                        <li key={job.id}>
                            <button
                                type="button"
                                className={[styles['job-row'], job.id === shownJob?.id ? styles['job-row--current'] : ''].join(' ')}
                                onClick={() => {
                                    selectedJobId.value = job.id;
                                    selectedPath.value = job.input.path;
                                    mobileTab.value = 'process';
                                }}
                            >
                                <img src={mediaUrl('thumbnails', job.input.path)} alt="" loading="lazy" className={styles['job-row__thumbnail']} />
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-sm">{basename(job.input.path)}</span>
                                    <span className="block truncate text-xs text-app-placeholder">
                                        {JOB_TOOL_LABELS[job.options.tool]} · {dayjs(job.createdAt).format('M/D HH:mm')}
                                    </span>
                                </span>
                                <span className={[styles['job-row__status'], styles[`job-row__status--${job.worker.status}`]].join(' ')}>
                                    {RUNNING_STATUSES.has(job.worker.status) === true ? `${Math.round(job.worker.progress * 100)}%` : JOB_STATUS_LABELS[job.worker.status]}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            </section>
        </div>
    );

    const modals = (
        <>
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,video/*"
                className="hidden"
                onChange={(event) => {
                    const files = [...(event.target.files ?? [])];
                    event.target.value = '';
                    if (files.length > 0) {
                        uploadFiles.value = files;
                    }
                }}
            />
            <UploadModal
                files={uploadFiles.value}
                canUseProject={true}
                characters={characters}
                onUpload={upload}
                onRemember={(destination) => {
                    saveUIState({ lastUploadDestination: rememberUploadDestination(destination, data.project.id) });
                }}
                onClose={() => {
                    uploadFiles.value = [];
                }}
            />
        </>
    );

    // スマホは「素材」と「処理」を下端のタブで切り替える
    if (isDesktop === false) {
        return (
            <div className={styles['materials-mobile']}>
                {header}
                <main className={styles['materials-mobile__content']}>
                    {mobileTab.value === 'files' ? browser : (
                        <div className={`${styles['materials-mobile__process']} scrollbar-thin`}>
                            <div className={styles['materials-mobile__compare']}>{compare}</div>
                            {controls}
                        </div>
                    )}
                </main>
                <nav className={styles['materials-mobile__tabs']} aria-label="画面の切り替え">
                    {([['files', '素材', 'solar:folder-linear'], ['process', '処理', 'solar:magic-stick-3-linear']] as const).map(([key, label, icon]) => (
                        <button
                            key={key}
                            type="button"
                            className={[styles['materials-mobile__tab'], mobileTab.value === key ? styles['materials-mobile__tab--active'] : ''].join(' ')}
                            aria-current={mobileTab.value === key ? 'page' : undefined}
                            onClick={() => {
                                mobileTab.value = key;
                            }}
                        >
                            <Icon icon={icon} width="24" />
                            <span>{label}</span>
                        </button>
                    ))}
                </nav>
                {modals}
            </div>
        );
    }

    return (
        <div className={styles['materials']}>
            {header}
            <div className={styles['materials__body']}>
                <aside className={styles['materials__browser']} style={{ width: browserWidth.value }}>
                    {browser}
                    <ListPaneResizeHandle
                        widthPx={browserWidth.value}
                        ariaLabel="素材の一覧の幅を調整"
                        onWidthChange={(widthPx) => {
                            browserWidth.value = widthPx;
                        }}
                        onWidthCommit={widthPx => saveUIState({ columnWidths: { [BROWSER_WIDTH_KEY]: widthPx } })}
                    />
                </aside>
                <main className={styles['materials__compare']}>{compare}</main>
                <aside className={`${styles['materials__controls']} scrollbar-thin`}>{controls}</aside>
            </div>
            {modals}
        </div>
    );
}


interface JobActionsProps {
    job: MaterialJob;
    runningAction: string | null;
    onCancel: () => void;
    onSave: () => void;
    onDiscard: () => void;
    /** マスクの確認の結果から、同じ説明文で切り抜く (マスクの確認のときだけ) */
    onCutWithPrompt: (() => void) | null;
}


/**
 * 見比べている結果の状態と操作
 */
function JobActions({ job, runningAction, onCancel, onSave, onDiscard, onCutWithPrompt }: JobActionsProps) {
    const status = job.worker.status;
    const isRunning = RUNNING_STATUSES.has(status);
    const isPreview = job.options.tool === 'sam3-preview';
    return (
        <section className={`${styles['material-controls__section']} ${styles['job-actions']}`}>
            <p className="flex items-center gap-1.5 text-sm font-bold">
                <Icon icon={status === 'succeeded' ? 'solar:check-circle-linear' : status === 'failed' ? 'solar:danger-triangle-linear' : 'solar:hourglass-linear'} width="18" />
                {JOB_TOOL_LABELS[job.options.tool]} · {JOB_STATUS_LABELS[status]}
            </p>
            {isRunning === true && (
                <Progress size="sm" aria-label="処理の進み具合" value={Math.round(job.worker.progress * 100)} showValueLabel label={job.worker.message !== status ? job.worker.message : undefined} />
            )}
            {status === 'failed' && <p className="text-xs leading-[1.6] text-danger">{job.worker.error ?? '失敗の理由は記録されていません。'}</p>}
            {/* マスクの確認は保存せず、良ければ同じ説明文で切り抜きに進む */}
            {status === 'succeeded' && isPreview === true && (
                <p className="text-xs leading-[1.6] text-app-light">マスクが対象を覆っていれば、同じ説明文で切り抜きます。ずれていれば説明文を変えて確かめ直します。</p>
            )}
            <div className="flex flex-wrap gap-2">
                {isRunning === true && (
                    <Button
                        size="sm"
                        variant="flat"
                        isDisabled={status === 'cancelling'}
                        isLoading={runningAction === `cancel:${job.id}`}
                        startContent={runningAction !== `cancel:${job.id}` ? <Icon icon="solar:close-circle-linear" width="18" /> : undefined}
                        onPress={onCancel}
                    >
                        取り消す
                    </Button>
                )}
                {status === 'succeeded' && isPreview === false && (
                    <Button
                        size="sm"
                        color="primary"
                        isLoading={runningAction === `save:${job.id}`}
                        startContent={runningAction !== `save:${job.id}` ? <Icon icon="solar:diskette-linear" width="18" /> : undefined}
                        onPress={onSave}
                    >
                        入力の隣に保存
                    </Button>
                )}
                {status === 'succeeded' && onCutWithPrompt !== null && (
                    <Button size="sm" color="primary" startContent={<Icon icon="solar:magic-stick-3-linear" width="18" />} onPress={onCutWithPrompt}>
                        この説明文で切り抜く
                    </Button>
                )}
                {isRunning === false && (
                    <Button
                        size="sm"
                        variant="flat"
                        color="danger"
                        isLoading={runningAction === `discard:${job.id}`}
                        startContent={runningAction !== `discard:${job.id}` ? <Icon icon="solar:trash-bin-trash-linear" width="18" /> : undefined}
                        onPress={onDiscard}
                    >
                        破棄
                    </Button>
                )}
            </div>
        </section>
    );
}
