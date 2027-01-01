import { Button, Input, Tooltip } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';
import { useLoaderData } from 'react-router';

import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { showSnackbar } from '~/contexts/snackbar';
import { isSucceeded, useOperation } from '~/hooks/useOperation';
import { formatGenerationDuration } from '~/utils/dateTime';
import { DEFAULT_WORKER_URL } from '~/utils/workerURL';

import styles from './SettingsScreen.module.scss';

import type { SettingsLoaderData } from '~/routes/settings';


type EditableConfig = SettingsLoaderData['config'];
type ProviderKey = 'modelark' | 'alibaba' | 'fal' | 'wavespeed' | 'higgsfield' | 'openai' | 'google';
type RestartRequiredField = SettingsLoaderData['pendingRestartFields'][number];

interface ConfigPatch {
    projectsRoot?: string;
    alibaba?: { apiKey?: string; baseUrl?: string };
    modelark?: { apiKey?: string; baseUrl?: string };
    fal?: { apiKey?: string; baseUrl?: string };
    wavespeed?: { apiKey?: string; baseUrl?: string };
    higgsfield?: { apiKey?: string; baseUrl?: string };
    openai?: { apiKey?: string; baseUrl?: string };
    google?: { apiKey?: string; baseUrl?: string };
    worker?: { url?: string };
    budget?: { monthlyLimitJpy?: number | null; defaultUsdJpy?: number };
    cloudflaredPath?: string;
}

interface ProviderSpec {
    key: ProviderKey;
    title: string;
    subtitle: string;
    icon: string;
    apiKeyLabel: string;
    apiKeyPlaceholder: string;
    apiKeyHint: string;
    defaultBaseUrl: string;
    baseURLPlaceholder?: string;
}

const DEFAULT_CLOUDFLARED_PATH = 'cloudflared';
const DEFAULT_USD_JPY = 150;
const SETTINGS_INPUT_CLASS_NAMES = {
    inputWrapper: 'bg-app-dark border-app-light/50 data-[hover=true]:border-app-light group-data-[focus=true]:border-app-primary',
};

// GPU Worker URL は保存するとすぐ反映されるので、再起動が要る項目には含めない
const RESTART_FIELD_LABELS: Record<string, string> = {
    projectsRoot: '作品の置き場',
};

/** GPU Worker の疎通確認の結果 (サーバーの checkWorkerHealth の応答) */
interface WorkerHealthResult {
    ok: boolean;
    url: string;
    latencyMs: number;
    version: string | null;
    hasGpu: boolean | null;
    loadedModels: string[];
    uptimeSeconds: number | null;
    error: string | null;
}

const PROVIDER_SPECS: ProviderSpec[] = [
    {
        key: 'modelark',
        title: 'ModelArk',
        subtitle: 'Seedance 2.6 / 2.6 Flash / 2.5 / 2.5 Flash / 2.0 (BytePlus)',
        icon: 'solar:clapperboard-play-linear',
        apiKeyLabel: 'API キー',
        apiKeyPlaceholder: 'API キーを入力',
        apiKeyHint: 'BytePlus ModelArk コンソールで発行した API キーを入力します',
        defaultBaseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
    },
    {
        key: 'alibaba',
        title: 'Alibaba Cloud',
        subtitle: 'HappyWan / HappyWan Prime',
        icon: 'solar:clapperboard-play-linear',
        apiKeyLabel: 'API キー',
        apiKeyPlaceholder: 'API キーを入力',
        apiKeyHint: 'Model Studio で発行した API キーと同じワークスペースの Base URL を入力してください。',
        defaultBaseUrl: '',
        baseURLPlaceholder: 'https://<WorkspaceId>.ap-northeast-1.maas.aliyuncs.com',
    },
    {
        key: 'fal',
        title: 'fal.ai',
        subtitle: 'H3 / Max / Max Turbo / Kling 4.5 Preview / HappyWan / Prime',
        icon: 'solar:clapperboard-play-linear',
        apiKeyLabel: 'API キー (KEY_ID:KEY_SECRET)',
        apiKeyPlaceholder: 'your-key-id:your-key-secret',
        apiKeyHint: 'fal.ai ダッシュボードで発行した API キーを入力します',
        defaultBaseUrl: 'https://queue.fal.run',
    },
    {
        key: 'wavespeed',
        title: 'WaveSpeedAI',
        subtitle: 'MAGI-2.5 / 2 / Kling 4.5 Preview / HappyWan / Prime',
        icon: 'solar:clapperboard-play-linear',
        apiKeyLabel: 'API キー',
        apiKeyPlaceholder: 'API キーを入力',
        apiKeyHint: 'WaveSpeedAI のダッシュボードで発行した API キーを入力します',
        defaultBaseUrl: 'https://api.wavespeed.ai/api/v3',
    },
    {
        key: 'higgsfield',
        title: 'Higgsfield',
        subtitle: 'MAGI-2.5 / 2 / Kling 4.5 Preview / HappyWan / Prime',
        icon: 'solar:clapperboard-play-linear',
        apiKeyLabel: 'API キー (KEY_ID:KEY_SECRET)',
        apiKeyPlaceholder: 'your-key-id:your-key-secret',
        apiKeyHint: 'Higgsfield コンソールで発行した Key ID と Key Secret をコロン区切りで入力します',
        defaultBaseUrl: 'https://api.higgsfield.ai',
    },
    {
        key: 'openai',
        title: 'OpenAI',
        subtitle: 'GPT Image 2.6 Flare / Sunburst',
        icon: 'solar:gallery-linear',
        apiKeyLabel: 'API キー',
        apiKeyPlaceholder: 'sk-...',
        apiKeyHint: 'OpenAI Platform で発行した API キーを入力します',
        defaultBaseUrl: 'https://api.openai.com/v1',
    },
    {
        key: 'google',
        title: 'Google',
        subtitle: 'Nano Banana 3 / 2.1 / 2 Lite',
        icon: 'solar:gallery-linear',
        apiKeyLabel: 'API キー',
        apiKeyPlaceholder: 'AIza...',
        apiKeyHint: 'Google AI Studio で発行した Gemini API キーを入力します',
        defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    },
];


/**
 * 2つの設定部分パッチを合成する
 *
 * @param base 先に積まれていたパッチ
 * @param next 後から加わったパッチ
 * @returns 合成後のパッチ
 */
function mergePatch(base: ConfigPatch, next: ConfigPatch): ConfigPatch {
    const merged: ConfigPatch = { ...base };
    if (next.projectsRoot !== undefined) merged.projectsRoot = next.projectsRoot;
    if (next.cloudflaredPath !== undefined) merged.cloudflaredPath = next.cloudflaredPath;
    if (next.worker !== undefined) merged.worker = { ...base.worker, ...next.worker };
    if (next.budget !== undefined) merged.budget = { ...base.budget, ...next.budget };
    for (const key of ['modelark', 'alibaba', 'fal', 'wavespeed', 'higgsfield', 'openai', 'google'] as const) {
        if (next[key] !== undefined) {
            merged[key] = { ...base[key], ...next[key] };
        }
    }
    return merged;
}

/**
 * サーバーから届いた設定のうち、現在ユーザーが編集中でない項目だけを下書きへ反映する
 *
 * @param current 現在フォームに表示している下書き
 * @param incoming サーバーの最新設定
 * @param dirtyFields 未保存・送信中のフィールドキー集合
 * @returns マージ後の下書き
 */
function mergeIncomingConfig(current: EditableConfig, incoming: EditableConfig, dirtyFields: ReadonlySet<string>): EditableConfig {
    return {
        projectsRoot: dirtyFields.has('projectsRoot') === true ? current.projectsRoot : incoming.projectsRoot,
        alibaba: {
            apiKey: dirtyFields.has('alibaba.apiKey') ? current.alibaba.apiKey : incoming.alibaba.apiKey,
            baseUrl: dirtyFields.has('alibaba.baseUrl') ? current.alibaba.baseUrl : incoming.alibaba.baseUrl,
        },
        modelark: {
            apiKey: dirtyFields.has('modelark.apiKey') === true ? current.modelark.apiKey : incoming.modelark.apiKey,
            baseUrl: dirtyFields.has('modelark.baseUrl') === true ? current.modelark.baseUrl : incoming.modelark.baseUrl,
        },
        fal: {
            apiKey: dirtyFields.has('fal.apiKey') === true ? current.fal.apiKey : incoming.fal.apiKey,
            baseUrl: dirtyFields.has('fal.baseUrl') === true ? current.fal.baseUrl : incoming.fal.baseUrl,
        },
        wavespeed: {
            apiKey: dirtyFields.has('wavespeed.apiKey') === true ? current.wavespeed.apiKey : incoming.wavespeed.apiKey,
            baseUrl: dirtyFields.has('wavespeed.baseUrl') === true ? current.wavespeed.baseUrl : incoming.wavespeed.baseUrl,
        },
        higgsfield: {
            apiKey: dirtyFields.has('higgsfield.apiKey') === true ? current.higgsfield.apiKey : incoming.higgsfield.apiKey,
            baseUrl: dirtyFields.has('higgsfield.baseUrl') === true ? current.higgsfield.baseUrl : incoming.higgsfield.baseUrl,
        },
        openai: {
            apiKey: dirtyFields.has('openai.apiKey') === true ? current.openai.apiKey : incoming.openai.apiKey,
            baseUrl: dirtyFields.has('openai.baseUrl') === true ? current.openai.baseUrl : incoming.openai.baseUrl,
        },
        google: {
            apiKey: dirtyFields.has('google.apiKey') === true ? current.google.apiKey : incoming.google.apiKey,
            baseUrl: dirtyFields.has('google.baseUrl') === true ? current.google.baseUrl : incoming.google.baseUrl,
        },
        worker: {
            url: dirtyFields.has('worker.url') === true ? current.worker.url : incoming.worker.url,
        },
        budget: {
            monthlyLimitJpy: dirtyFields.has('budget.monthlyLimitJpy') === true ? current.budget.monthlyLimitJpy : incoming.budget.monthlyLimitJpy,
            defaultUsdJpy: dirtyFields.has('budget.defaultUsdJpy') === true ? current.budget.defaultUsdJpy : incoming.budget.defaultUsdJpy,
        },
        cloudflaredPath: dirtyFields.has('cloudflaredPath') === true ? current.cloudflaredPath : incoming.cloudflaredPath,
    };
}


/**
 * 設定画面: API キー・接続先・予算・為替レート・フォルダ・外部ツールを一元管理する
 *
 * 変更された項目だけを部分パッチとして直列キューで自動保存し、編集中の入力消失や他タブの上書きを防ぐ。
 * API キーや予算などのランタイム設定はサーバー再起動なしで即座に反映される。
 */
export function SettingsScreen() {
    const data = useLoaderData() as SettingsLoaderData;
    const operation = useOperation();
    // 疎通確認は自動保存と結果を取り合わないよう、別の操作として送る
    const healthOperation = useOperation();
    const isCheckingWorker = useSignal(false);
    const workerHealth = useSignal<WorkerHealthResult | null>(null);
    const draft = useSignal<EditableConfig>(structuredClone(data.config));
    // URL を確認している間は、自動保存キューへ積まずに候補として保持する
    const workerURLInput = useSignal<string | null>(null);
    const monthlyLimitInput = useSignal(data.config.budget.monthlyLimitJpy === null ? '' : String(data.config.budget.monthlyLimitJpy));
    const defaultRateInput = useSignal(String(data.config.budget.defaultUsdJpy));
    const revealedKeys = useSignal<Partial<Record<ProviderKey, boolean>>>({});
    const isSaving = useSignal(false);
    const saveError = useSignal<string | null>(null);
    const pendingRestartFields = useSignal<RestartRequiredField[]>(data.pendingRestartFields);
    // 編集中・送信待ちのフィールド集合と未送信パッチ (保存中の再取得で新しい入力が上書きされないように保つ)
    const dirtyFieldsRef = useRef<Set<string>>(new Set());
    const pendingPatchRef = useRef<ConfigPatch>({});
    const pendingFieldKeysRef = useRef<Set<string>>(new Set());
    const isDrainingRef = useRef(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // loader が最新の設定を返したとき、編集中でない項目だけを同期する
    useEffect(() => {
        draft.value = mergeIncomingConfig(draft.peek(), data.config, dirtyFieldsRef.current);
        if (dirtyFieldsRef.current.has('budget.monthlyLimitJpy') === false) {
            monthlyLimitInput.value = data.config.budget.monthlyLimitJpy === null ? '' : String(data.config.budget.monthlyLimitJpy);
        }
        if (dirtyFieldsRef.current.has('budget.defaultUsdJpy') === false) {
            defaultRateInput.value = String(data.config.budget.defaultUsdJpy);
        }
        pendingRestartFields.value = data.pendingRestartFields;
    }, [data.config, data.pendingRestartFields, draft, monthlyLimitInput, defaultRateInput, pendingRestartFields]);

    // アンマウント時に未発火の自動保存タイマーを掃除する
    useEffect(() => () => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
        }
    }, []);

    /**
     * 蓄積されている部分パッチを1件ずつ直列でサーバーへ送信する
     */
    const drainSaveQueue = async (): Promise<void> => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        if (isDrainingRef.current === true) {
            return;
        }
        isDrainingRef.current = true;
        isSaving.value = true;
        try {
            while (pendingFieldKeysRef.current.size > 0) {
                const patchToSend = pendingPatchRef.current;
                const sentKeys = [...pendingFieldKeysRef.current];
                pendingPatchRef.current = {};
                pendingFieldKeysRef.current = new Set();
                saveError.value = null;

                const response = await operation.run<SettingsLoaderData>(
                    { intent: 'updateSettings', patch: patchToSend },
                    '/settings',
                );
                if (isSucceeded(response)) {
                    // 送信中にさらに追加入力されなかった項目だけ dirty を解除する
                    for (const fieldKey of sentKeys) {
                        if (pendingFieldKeysRef.current.has(fieldKey) === false) {
                            dirtyFieldsRef.current.delete(fieldKey);
                        }
                    }
                    // 空欄や末尾スラッシュを含む入力は、サーバーで正規化した値に揃える
                    if (sentKeys.includes('worker.url') && dirtyFieldsRef.current.has('worker.url') === false) {
                        draft.value = { ...draft.peek(), worker: response.result.config.worker };
                    }
                    pendingRestartFields.value = response.result.pendingRestartFields;
                    if (pendingFieldKeysRef.current.size === 0) {
                        void showSnackbar('success', response.message);
                    }
                } else {
                    saveError.value = response.error;
                    break;
                }
            }
        } finally {
            isDrainingRef.current = false;
            isSaving.value = false;
        }
    };

    /**
     * 変更項目を下書きと未送信パッチへ積み、短い debounce または即座に保存キューへ流す
     *
     * @param fieldKey 変更されたフィールドの識別キー
     * @param patch サーバーへ送る部分パッチ
     * @param updater 下書きの変換関数
     * @param isImmediate true のときは待たずに即座に保存する
     */
    const queueFieldUpdate = (
        fieldKey: string,
        patch: ConfigPatch,
        updater: (current: EditableConfig) => EditableConfig,
        isImmediate = false,
    ) => {
        draft.value = updater(draft.peek());
        dirtyFieldsRef.current.add(fieldKey);
        pendingFieldKeysRef.current.add(fieldKey);
        pendingPatchRef.current = mergePatch(pendingPatchRef.current, patch);
        saveError.value = null;
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        if (isImmediate === true) {
            void drainSaveQueue();
            return;
        }
        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            void drainSaveQueue();
        }, 600);
    };

    /**
     * API プロバイダーのキーまたは Base URL を更新する
     *
     * @param key 対象プロバイダー
     * @param field 更新対象フィールド
     * @param value 新しい値
     * @param isImmediate 即時保存するか
     */
    const updateProviderField = (key: ProviderKey, field: 'apiKey' | 'baseUrl', value: string, isImmediate = false) => {
        queueFieldUpdate(
            `${key}.${field}`,
            { [key]: { [field]: value } },
            current => ({ ...current, [key]: { ...current[key], [field]: value } }),
            isImmediate,
        );
    };

    /**
     * 今月の予算上限の入力文字列を解釈する (空欄にしただけでは自動解除せず、明示ボタンで上限を外す)
     *
     * @param raw 入力された文字列
     */
    const handleMonthlyLimitChange = (raw: string) => {
        monthlyLimitInput.value = raw;
        dirtyFieldsRef.current.add('budget.monthlyLimitJpy');
        const trimmed = raw.trim();
        if (trimmed === '') {
            // 入力途中の空欄で意図せず上限解除されないよう、保存せず案内だけ出す
            if (draft.peek().budget.monthlyLimitJpy !== null) {
                saveError.value = '予算上限を外す場合は右の「上限なし」ボタンを押してください。';
            }
            return;
        }
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) === false || parsed < 0) {
            saveError.value = '今月の予算上限は 0 以上の数値を入力してください。';
            return;
        }
        queueFieldUpdate(
            'budget.monthlyLimitJpy',
            { budget: { monthlyLimitJpy: Math.round(parsed) } },
            current => ({ ...current, budget: { ...current.budget, monthlyLimitJpy: Math.round(parsed) } }),
        );
    };

    /**
     * 今月の予算上限を明示的に解除 (上限なし) して保存する
     */
    const clearMonthlyLimit = () => {
        monthlyLimitInput.value = '';
        queueFieldUpdate(
            'budget.monthlyLimitJpy',
            { budget: { monthlyLimitJpy: null } },
            current => ({ ...current, budget: { ...current.budget, monthlyLimitJpy: null } }),
            true,
        );
    };

    /**
     * 既定為替レートの入力文字列を解釈して更新する
     *
     * @param raw 入力された文字列
     */
    const handleDefaultRateChange = (raw: string) => {
        defaultRateInput.value = raw;
        dirtyFieldsRef.current.add('budget.defaultUsdJpy');
        const parsed = Number(raw.trim());
        if (Number.isFinite(parsed) === false || parsed <= 0) {
            saveError.value = '既定の為替レートは 0 より大きい数値を入力してください。';
            return;
        }
        queueFieldUpdate(
            'budget.defaultUsdJpy',
            { budget: { defaultUsdJpy: parsed } },
            current => ({ ...current, budget: { ...current.budget, defaultUsdJpy: parsed } }),
        );
    };

    /**
     * 設定ファイルのフルパスをクリップボードへコピーする
     */
    const copyConfigPath = async () => {
        try {
            await navigator.clipboard.writeText(data.filePath);
            void showSnackbar('info', '設定ファイルのパスをコピーしました。');
        } catch {
            void showSnackbar('error', 'クリップボードへのコピーに失敗しました。');
        }
    };

    /**
     * フォーカス離脱時に未保存の変更を即座に確定保存する
     */
    const flushSave = () => {
        if (saveError.value === null && pendingFieldKeysRef.current.size > 0) {
            void drainSaveQueue();
        }
    };

    /**
     * URL 欄と確認ボタンの外へフォーカスが移ったときに、候補を自動保存する
     */
    const saveWorkerURL = () => {
        const url = workerURLInput.peek();
        // 入力を変更していない場合は保存リクエストを送らない
        if (url === null || url === draft.peek().worker.url) {
            workerURLInput.value = null;
            return;
        }
        queueFieldUpdate('worker.url', { worker: { url } }, prev => ({ ...prev, worker: { ...prev.worker, url } }), true);
        workerURLInput.value = null;
    };

    /**
     * GPU Worker へ接続できるかを確認し、結果をスナックバーと入力欄の下に出す
     */
    const checkWorkerHealth = async () => {
        // 連打を防ぎつつ、ボタンにフォーカスを残す
        if (isCheckingWorker.value === true) {
            return;
        }
        const url = workerURLInput.peek() ?? draft.peek().worker.url;
        isCheckingWorker.value = true;
        try {
            const response = await healthOperation.run<WorkerHealthResult>({ intent: 'checkWorkerHealth', url }, '/settings');
            // 入力が変わった場合は、失敗の通知も含めて古い結果を表示しない
            if (url !== (workerURLInput.peek() ?? draft.peek().worker.url)) {
                return;
            }
            // 操作そのものが失敗したときは isSucceeded がスナックバーで理由を出すので、入力欄の下にも同じ理由を残す
            if (isSucceeded(response) === false) {
                workerHealth.value = { ok: false, url, latencyMs: 0, version: null, hasGpu: null, loadedModels: [], uptimeSeconds: null, error: response.error };
                return;
            }
            workerHealth.value = response.result;
            // 応答はあっても Worker に届かなかったときは、理由を添えて失敗として伝える
            if (response.result.ok === true) {
                void showSnackbar('success', `GPU Worker (${response.result.url}) に接続できました。応答時間は ${Math.round(response.result.latencyMs)} ms です。`);
            } else {
                void showSnackbar('error', `GPU Worker (${response.result.url}) に接続できませんでした。${response.result.error ?? 'Worker が起動しているか、URL とポートを確認してください。'}`);
            }
        } finally {
            isCheckingWorker.value = false;
        }
    };

    const current = draft.value;
    const restartFields = pendingRestartFields.value.filter(field => (field as string) !== 'workerUrl');
    const restartFieldSummary = restartFields.map(field => RESTART_FIELD_LABELS[field] ?? field).join('・');

    return (
        <div className={styles['settings-screen']}>
            <ScreenHeader
                title="設定"
                icon="solar:settings-linear"
                actions={(
                    <div className={styles['settings-screen__header-status']}>
                        <span className={styles['settings-screen__autosave']}>
                            <Icon icon={isSaving.value === true ? 'solar:restart-linear' : 'solar:check-circle-linear'} width="15" />
                            {isSaving.value === true ? '保存中...' : '変更は自動で保存されます'}
                        </span>
                        <Tooltip content={`設定ファイルのパスをコピー: ${data.filePath}`}>
                            <Button
                                size="sm"
                                variant="flat"
                                color="default"
                                startContent={<Icon icon="solar:copy-linear" width="15" />}
                                onPress={() => void copyConfigPath()}
                            >
                                config.json パス
                            </Button>
                        </Tooltip>
                    </div>
                )}
            />

            <div className={`${styles['settings-screen__scroll']} scrollbar-thin`}>
                <div className={styles['settings-screen__container']}>
                    {data.isGenerationLeader === false && <p className="text-xs text-muted">生成の投入と取得は、同じ作品を開いている別のサーバーが処理しています。</p>}
                    {saveError.value !== null && (
                        <div className={styles['settings-screen__banner--error']} role="alert">
                            <Icon icon="solar:danger-triangle-linear" width="18" className="shrink-0" />
                            <span>{saveError.value}</span>
                        </div>
                    )}
                    {restartFields.length > 0 && (
                        <div className={styles['settings-screen__banner--warning']} role="status">
                            <Icon icon="solar:danger-triangle-linear" width="18" className="shrink-0" />
                            <span>{restartFieldSummary} の変更を保存しました。これらの設定はサーバー再起動後に反映されます。</span>
                        </div>
                    )}

                    <section className={styles['settings-section']}>
                        <div className={styles['settings-section__head']}>
                            <Icon icon="solar:key-linear" width="18" className="text-app-primary-light" />
                            <h2 className={styles['settings-section__title']}>生成プロバイダー (API キー・接続先)</h2>
                            <span className={styles['settings-section__hint']}>保存するとサーバー再起動なしですぐ反映されます</span>
                        </div>
                        <div className={styles['settings-grid']}>
                            {PROVIDER_SPECS.map((spec) => {
                                const providerConfig = current[spec.key];
                                const isConfigured = providerConfig.apiKey.trim() !== '' && providerConfig.baseUrl.trim() !== '';
                                const isRevealed = revealedKeys.value[spec.key] === true;
                                const isCustomBaseUrl = spec.defaultBaseUrl !== '' && providerConfig.baseUrl !== spec.defaultBaseUrl;
                                return (
                                    <article key={spec.key} className={styles['provider-card']}>
                                        <div className={styles['provider-card__head']}>
                                            <div className={styles['provider-card__title-group']}>
                                                <Icon icon={spec.icon} width="18" className="text-app-primary-light shrink-0" />
                                                <div className="min-w-0">
                                                    <h3 className={styles['provider-card__title']}>{spec.title}</h3>
                                                    <p className={styles['provider-card__subtitle']}>{spec.subtitle}</p>
                                                </div>
                                            </div>
                                            <span className={isConfigured === true ? styles['status-pill--configured'] : styles['status-pill--empty']}>
                                                {isConfigured === true ? '設定済み' : '未設定'}
                                            </span>
                                        </div>

                                        <div className={styles['provider-card__fields']}>
                                            <Input
                                                size="sm"
                                                variant="bordered"
                                                classNames={SETTINGS_INPUT_CLASS_NAMES}
                                                label={spec.apiKeyLabel}
                                                labelPlacement="outside"
                                                placeholder={spec.apiKeyPlaceholder}
                                                description={spec.apiKeyHint}
                                                type={isRevealed === true ? 'text' : 'password'}
                                                autoComplete="off"
                                                value={providerConfig.apiKey}
                                                onValueChange={value => updateProviderField(spec.key, 'apiKey', value)}
                                                onBlur={flushSave}
                                                endContent={(
                                                    <Tooltip content={isRevealed === true ? 'API キーを隠す' : 'API キーを表示する'}>
                                                        <Button
                                                            isIconOnly
                                                            size="sm"
                                                            variant="light"
                                                            aria-label={isRevealed === true ? `${spec.title} の API キーを隠す` : `${spec.title} の API キーを表示する`}
                                                            onPress={() => {
                                                                revealedKeys.value = { ...revealedKeys.peek(), [spec.key]: !isRevealed };
                                                            }}
                                                        >
                                                            <Icon icon={isRevealed === true ? 'solar:eye-closed-linear' : 'solar:eye-linear'} width="16" />
                                                        </Button>
                                                    </Tooltip>
                                                )}
                                            />

                                            <div className={styles['field-with-reset']}>
                                                <Input
                                                    size="sm"
                                                    variant="bordered"
                                                    classNames={SETTINGS_INPUT_CLASS_NAMES}
                                                    label="Base URL"
                                                    labelPlacement="outside"
                                                    placeholder={spec.baseURLPlaceholder ?? spec.defaultBaseUrl}
                                                    autoComplete="off"
                                                    value={providerConfig.baseUrl}
                                                    onValueChange={value => updateProviderField(spec.key, 'baseUrl', value)}
                                                    onBlur={flushSave}
                                                />
                                                {isCustomBaseUrl === true && (
                                                    <Tooltip content={`既定の URL (${spec.defaultBaseUrl}) に戻す`}>
                                                        <Button
                                                            isIconOnly
                                                            size="sm"
                                                            variant="flat"
                                                            className={styles['field-with-reset__btn']}
                                                            aria-label={`${spec.title} の Base URL を既定値に戻す`}
                                                            onPress={() => updateProviderField(spec.key, 'baseUrl', spec.defaultBaseUrl, true)}
                                                        >
                                                            <Icon icon="solar:restart-linear" width="16" />
                                                        </Button>
                                                    </Tooltip>
                                                )}
                                            </div>
                                        </div>
                                    </article>
                                );
                            })}
                        </div>
                    </section>

                    <section className={styles['settings-section']}>
                        <div className={styles['settings-section__head']}>
                            <Icon icon="solar:wallet-money-linear" width="18" className="text-app-primary-light" />
                            <h2 className={styles['settings-section__title']}>予算・為替レート</h2>
                        </div>
                        <div className={styles['settings-card']}>
                            <div className={styles['settings-grid']}>
                                <div className={styles['field-with-reset']}>
                                    <Input
                                        size="sm"
                                        variant="bordered"
                                        classNames={SETTINGS_INPUT_CLASS_NAMES}
                                        type="number"
                                        min={0}
                                        step={500}
                                        label="今月の予算上限 (円)"
                                        labelPlacement="outside"
                                        placeholder="上限なし"
                                        description="実績と投入済み見積もりの合計がこの金額を超えると投入を止めます"
                                        value={monthlyLimitInput.value}
                                        onValueChange={handleMonthlyLimitChange}
                                        onBlur={flushSave}
                                    />
                                    {current.budget.monthlyLimitJpy !== null && (
                                        <Tooltip content="今月の予算上限を外して上限なしにする">
                                            <Button
                                                size="sm"
                                                variant="flat"
                                                className={styles['field-with-reset__btn']}
                                                startContent={<Icon icon="solar:close-circle-linear" width="15" />}
                                                onPress={clearMonthlyLimit}
                                            >
                                                上限なし
                                            </Button>
                                        </Tooltip>
                                    )}
                                </div>
                                <div className={styles['field-with-reset']}>
                                    <Input
                                        size="sm"
                                        variant="bordered"
                                        classNames={SETTINGS_INPUT_CLASS_NAMES}
                                        type="number"
                                        min={1}
                                        step={0.1}
                                        label="既定の為替レート (1 USD → JPY)"
                                        labelPlacement="outside"
                                        placeholder={String(DEFAULT_USD_JPY)}
                                        description="公開 API から相場を取得できない場合だけ使うフォールバック値です"
                                        value={defaultRateInput.value}
                                        onValueChange={handleDefaultRateChange}
                                        onBlur={flushSave}
                                    />
                                    {current.budget.defaultUsdJpy !== DEFAULT_USD_JPY && (
                                        <Tooltip content={`既定値 (${DEFAULT_USD_JPY} 円) に戻す`}>
                                            <Button
                                                isIconOnly
                                                size="sm"
                                                variant="flat"
                                                className={styles['field-with-reset__btn']}
                                                aria-label="既定の為替レートを 150 に戻す"
                                                onPress={() => {
                                                    defaultRateInput.value = String(DEFAULT_USD_JPY);
                                                    queueFieldUpdate(
                                                        'budget.defaultUsdJpy',
                                                        { budget: { defaultUsdJpy: DEFAULT_USD_JPY } },
                                                        prev => ({ ...prev, budget: { ...prev.budget, defaultUsdJpy: DEFAULT_USD_JPY } }),
                                                        true,
                                                    );
                                                }}
                                            >
                                                <Icon icon="solar:restart-linear" width="16" />
                                            </Button>
                                        </Tooltip>
                                    )}
                                </div>
                            </div>
                        </div>
                    </section>

                    <section className={styles['settings-section']}>
                        <div className={styles['settings-section__head']}>
                            <Icon icon="solar:folder-with-files-linear" width="18" className="text-app-primary-light" />
                            <h2 className={styles['settings-section__title']}>フォルダ・外部ツール</h2>
                        </div>
                        <div className={styles['settings-card']}>
                            <div className={styles['settings-grid']}>
                                <Input
                                    size="sm"
                                    variant="bordered"
                                    classNames={SETTINGS_INPUT_CLASS_NAMES}
                                    label="作品の置き場"
                                    labelPlacement="outside"
                                    placeholder="~/Documents/R2VStation Projects"
                                    description={`稼働中: ${data.resolvedProjectsRoot} (変更後はサーバー再起動で反映)`}
                                    value={current.projectsRoot}
                                    onValueChange={value => queueFieldUpdate('projectsRoot', { projectsRoot: value }, prev => ({ ...prev, projectsRoot: value }))}
                                    onBlur={flushSave}
                                />
                                <div className={styles['worker-field']}>
                                    <div className={styles['field-with-reset']} onBlur={(event) => {
                                        // URL 欄と接続確認ボタンの間を移動しても、候補のまま保持する
                                        if (event.currentTarget.contains(event.relatedTarget) === false) saveWorkerURL();
                                    }}>
                                        <Input
                                            size="sm"
                                            variant="bordered"
                                            classNames={SETTINGS_INPUT_CLASS_NAMES}
                                            label="GPU Worker URL"
                                            labelPlacement="outside"
                                            placeholder={DEFAULT_WORKER_URL}
                                            description={`稼働中: ${data.resolvedWorkerUrl} (保存するとサーバー再起動なしですぐ反映されます)`}
                                            value={workerURLInput.value ?? current.worker.url}
                                            onValueChange={(value) => {
                                                // URL を変えたら前の確認結果は当てはまらないので消す
                                                workerHealth.value = null;
                                                workerURLInput.value = value;
                                            }}
                                        />
                                        {(workerURLInput.value ?? current.worker.url) !== DEFAULT_WORKER_URL && (
                                            <Tooltip content={`既定の URL (${DEFAULT_WORKER_URL}) に戻す`}>
                                                <Button
                                                    isIconOnly
                                                    size="sm"
                                                    variant="flat"
                                                    className={styles['field-with-reset__btn']}
                                                    aria-label="GPU Worker URL を既定値に戻す"
                                                    onPress={() => {
                                                        workerHealth.value = null;
                                                        workerURLInput.value = null;
                                                        queueFieldUpdate('worker.url', { worker: { url: DEFAULT_WORKER_URL } }, prev => ({ ...prev, worker: { ...prev.worker, url: DEFAULT_WORKER_URL } }), true);
                                                    }}
                                                >
                                                    <Icon icon="solar:restart-linear" width="16" />
                                                </Button>
                                            </Tooltip>
                                        )}
                                        <Tooltip content="この URL の GPU Worker に接続できるかを確認します">
                                            <Button
                                                size="sm"
                                                variant="flat"
                                                color="primary"
                                                className={styles['field-with-reset__btn']}
                                                aria-busy={isCheckingWorker.value}
                                                startContent={<Icon icon={isCheckingWorker.value ? 'svg-spinners:ring-resize' : 'solar:plug-circle-linear'} width="16" />}
                                                onPress={() => void checkWorkerHealth()}
                                            >
                                                接続を確認
                                            </Button>
                                        </Tooltip>
                                    </div>
                                    {workerHealth.value !== null && <WorkerHealthStatus health={workerHealth.value} />}
                                </div>
                                <div className={styles['field-with-reset']}>
                                    <Input
                                        size="sm"
                                        variant="bordered"
                                        classNames={SETTINGS_INPUT_CLASS_NAMES}
                                        label="cloudflared パス"
                                        labelPlacement="outside"
                                        placeholder={DEFAULT_CLOUDFLARED_PATH}
                                        description="ModelArk へ参照動画を一時配信する際に使うコマンド名またはパスです"
                                        value={current.cloudflaredPath}
                                        onValueChange={value => queueFieldUpdate('cloudflaredPath', { cloudflaredPath: value }, prev => ({ ...prev, cloudflaredPath: value }))}
                                        onBlur={flushSave}
                                    />
                                    {current.cloudflaredPath !== DEFAULT_CLOUDFLARED_PATH && (
                                        <Tooltip content={`既定値 (${DEFAULT_CLOUDFLARED_PATH}) に戻す`}>
                                            <Button
                                                isIconOnly
                                                size="sm"
                                                variant="flat"
                                                className={styles['field-with-reset__btn']}
                                                aria-label="cloudflared パスを既定値に戻す"
                                                onPress={() => queueFieldUpdate('cloudflaredPath', { cloudflaredPath: DEFAULT_CLOUDFLARED_PATH }, prev => ({ ...prev, cloudflaredPath: DEFAULT_CLOUDFLARED_PATH }), true)}
                                            >
                                                <Icon icon="solar:restart-linear" width="16" />
                                            </Button>
                                        </Tooltip>
                                    )}
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        </div>
    );
}


/**
 * GPU Worker の疎通確認の結果 (接続できたら応答時間・バージョン・GPU・読み込み済みのモデル、できなければ理由)
 *
 * @param props.health 疎通確認の結果
 */
function WorkerHealthStatus({ health }: { health: WorkerHealthResult }) {
    if (health.ok === false) {
        return (
            <div className={[styles['worker-health'], styles['worker-health--error']].join(' ')} role="status">
                <Icon icon="solar:close-circle-linear" width="16" className="shrink-0" />
                <div className="min-w-0">
                    <p className={styles['worker-health__title']}>接続できませんでした ({health.url})</p>
                    <p className={styles['worker-health__detail']}>{health.error ?? 'Worker が起動しているか、URL とポートを確認してください。'}</p>
                </div>
            </div>
        );
    }
    const items = [
        `応答 ${Math.round(health.latencyMs)} ms`,
        ...(health.version !== null ? [`バージョン ${health.version}`] : []),
        ...(health.hasGpu !== null ? [health.hasGpu === true ? 'GPU あり' : 'GPU なし'] : []),
        ...(health.uptimeSeconds !== null ? [`起動から ${formatGenerationDuration(health.uptimeSeconds)}`] : []),
    ];
    return (
        <div className={[styles['worker-health'], styles['worker-health--ok']].join(' ')} role="status">
            <Icon icon="solar:check-circle-linear" width="16" className="shrink-0" />
            <div className="min-w-0">
                <p className={styles['worker-health__title']}>接続できました ({health.url})</p>
                <p className={styles['worker-health__detail']}>{items.join(' · ')}</p>
                <p className={styles['worker-health__detail']}>
                    読み込み済みのモデル: {health.loadedModels.length > 0 ? health.loadedModels.join('・') : 'なし (最初に使うときに読み込みます)'}
                </p>
            </div>
        </div>
    );
}
