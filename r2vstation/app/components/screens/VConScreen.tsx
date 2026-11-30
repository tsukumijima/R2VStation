import { useCallback, useMemo } from 'react';
import { useLoaderData, useNavigate, useSearchParams } from 'react-router';

import { formatTakeName } from '~/components/GenerateViewModels';
import { mediaUrl } from '~/components/screens/viewModels';
import { VConStudio } from '~/components/vcon/VConStudio';
import { UNDO_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import { showSnackbar } from '~/contexts/snackbar';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';
import { useSaveUIState } from '~/hooks/useUIState';

import type { CanvasImageOption } from '~/components/vcon/Canvas2DEditor';
import type { DrawerSessionSummary, GeneralVideoOption } from '~/components/vcon/LinkedSessionDrawer';
import type { VConDocument } from '~/components/vcon/VConStudio';
import type { AudioFileOption } from '~/components/vcon/VConTimeline';
import type { PrevisWorldData, ResolvedCharacterConfig } from '~/previs/previs-engine';
import type { VConLoaderData } from '~/routes/projects.$projectId.vcon';


/** 作品ルートからのパスから作品フォルダ内相対パスを取り出す
 *
 * @param rootPath projectsRoot からの相対パス
 * @param projectFolder 作品フォルダ名 (例: 202610_Sample)
 * @returns 作品フォルダからの相対パス
 */
function toProjectRelativePath(rootPath: string, projectFolder: string): string {
    const prefix = `${projectFolder}/`;
    return rootPath.startsWith(prefix) === true ? rootPath.slice(prefix.length) : rootPath;
}


/**
 * Vコンテ画面のルート接続コンポーネント
 *
 * vconLoader の正本データを VConStudio へ渡し、自動保存・キャラクター設定・スナップ保存・
 * マルチカット書き出し→セッション作成・.ymmp 書き出し・クイック素材加工をサーバー action へ接続する。
 *
 * @returns Vコンテ画面
 */
export function VConScreen() {
    const data = useLoaderData<VConLoaderData>();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const vconPath = `/projects/${data.project.id}/vcon`;
    const actionOperation = useOperation(vconPath);
    const saveUIState = useSaveUIState();
    useRevalidateOnChanges();

    const projectId = data.project.id;
    const projectFolder = data.project.path;
    const initialCutId = searchParams.get('cut');

    // アセットの rootPath → duration 辞書を作り、生成テイクの尺解決に使う
    const durationByRootPath = useMemo(() => {
        const map = new Map<string, number>();
        for (const asset of data.assets) {
            if (asset.duration !== undefined) {
                map.set(asset.rootPath, asset.duration);
            }
        }
        return map;
    }, [data.assets]);

    // 作品内相対パス → VConAsset 辞書 (クイック素材加工で生成テイクの ID を引くために使う)
    const assetByRelativePath = useMemo(() => {
        const map = new Map<string, VConLoaderData['assets'][number]>();
        for (const asset of data.assets) {
            map.set(asset.path, asset);
        }
        return map;
    }, [data.assets]);

    // ライブラリ正本と作品上書きをマージしたキャラクター定義一覧
    const characters = useMemo<ResolvedCharacterConfig[]>(() => {
        const overrides = data.vcon.characterOverrides ?? {};
        const names = new Set<string>([
            ...data.characters.map(c => c.name),
            ...Object.keys(overrides),
        ]);
        const list: ResolvedCharacterConfig[] = [];
        for (const name of names) {
            const base = data.characters.find(c => c.name === name);
            const ov = overrides[name];
            list.push({
                name,
                heightCm: ov?.heightCm ?? base?.heightCm ?? 160,
                headRatio: ov?.headRatio ?? base?.headRatio ?? 6.5,
                color: ov?.color ?? base?.color ?? '#e2b857',
                description: ov?.description ?? base?.description ?? '',
            });
        }
        return list.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    }, [data.characters, data.vcon.characterOverrides]);

    // 3D ワールド一覧 (rootPath を引き継いで .glb 配信パスを解決する)
    const worlds = useMemo<PrevisWorldData[]>(() => (
        data.worlds.map(world => ({
            id: world.id,
            name: world.name,
            description: world.description,
            rootPath: world.rootPath,
            ambientLight: world.ambientLight,
            sunDirection: world.sunDirection,
            defaultOverrideColor: world.defaultOverrideColor,
            useFlatPrevisShading: world.useFlatPrevisShading,
            objects: world.objects,
            characters: world.characters,
        }))
    ), [data.worlds]);

    // 右ドロワー用のセッション・テイク一覧
    const sessions = useMemo<DrawerSessionSummary[]>(() => (
        [...data.sessions]
            .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
            .map(session => ({
                id: session.id,
                name: session.name,
                kind: session.kind,
                linkedCutIds: session.linkedCutIds,
                isAutoPolicyEnabled: session.isAutoPolicyEnabled,
                takes: session.takes.map((take) => {
                    // 生成の日時は loader が返すようになった版だけが持つので、無い版でも型を崩さずに読む
                    const times = take as typeof take & Partial<{ createdAt: string; submittedAt: string | null; completedAt: string | null }>;
                    return {
                        id: take.id,
                        fileName: formatTakeName({ number: take.number }),
                        filePath: toProjectRelativePath(take.path, projectFolder),
                        thumbnailUrl: mediaUrl('thumbnails', take.path),
                        durationSec: durationByRootPath.get(take.path) ?? take.engineDuration,
                        visualRating: take.videoRating ?? undefined,
                        isRejected: take.isRejected,
                        isManual: take.isManual,
                        createdAt: times.createdAt,
                        submittedAt: times.submittedAt ?? null,
                        completedAt: times.completedAt ?? null,
                    };
                }),
            }))
    ), [data.sessions, projectFolder, durationByRootPath]);

    // 2D キャンバスで選べる作品内画像
    const availableImages = useMemo<CanvasImageOption[]>(() => (
        data.assets
            .filter(asset => asset.kind === 'image')
            .map(asset => ({
                filePath: asset.path,
                label: asset.name,
                previewUrl: mediaUrl('thumbnails', asset.rootPath),
            }))
    ), [data.assets]);

    // BGM・音声トラックで選べる作品内音声
    const availableAudios = useMemo<AudioFileOption[]>(() => (
        data.assets
            .filter(asset => asset.kind === 'audio')
            .map(asset => ({
                filePath: asset.path,
                label: asset.name,
                durationSec: asset.duration,
            }))
    ), [data.assets]);

    // 一般動画 (生成物以外の参照動画・カメラ素材・プリビズ書き出し)
    const generalVideos = useMemo<GeneralVideoOption[]>(() => (
        data.assets
            .filter(asset => asset.kind === 'video' && asset.category !== 'generated')
            .map(asset => ({
                filePath: asset.path,
                label: asset.name,
                durationSec: asset.duration,
            }))
    ), [data.assets]);

    // VCon.json の自動保存 (画面遷移直前の離脱保存でもブラウザに打ち切られないよう keepalive POST を使う)
    const handleSaveVCon = useCallback(async (next: VConDocument): Promise<boolean> => {
        try {
            const response = await fetch(`/projects/${encodeURIComponent(projectId)}/vcon`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ intent: 'saveVCon', vcon: next }),
                keepalive: true,
            });
            const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) as { ok?: boolean; error?: string };
            if (response.ok === false || payload.ok === false) {
                void showSnackbar('error', `Vコンテの保存に失敗しました。${payload.error ?? ''}`);
                return false;
            }
            return true;
        } catch (error) {
            void showSnackbar('error', `Vコンテの保存に失敗しました。${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }, [projectId]);

    // カットとセッションの紐づけ・解除 (VCon.json と Session.json の双方を同期する)
    const handleLinkSession = useCallback(async (cutId: string, sessionId: string) => {
        const result = await actionOperation.run({ intent: 'linkCutSession', cutId, sessionId });
        if (result.ok === false) {
            void showSnackbar('error', `セッションの紐づけに失敗しました。${result.error}`);
            return;
        }
        void showSnackbar('success', 'セッションをカットへ紐づけました。');
    }, [actionOperation]);

    const handleUnlinkSession = useCallback(async (cutId: string, sessionId: string) => {
        const result = await actionOperation.run({ intent: 'unlinkCutSession', cutId, sessionId });
        if (result.ok === false) {
            void showSnackbar('error', `セッションの紐づけ解除に失敗しました。${result.error}`);
            return;
        }
        void showSnackbar('info', 'セッションの紐づけを解除しました。');
    }, [actionOperation]);

    // キャラクター設定の保存 (ライブラリ正本または作品上書き)
    const handleSaveCharacter = useCallback(async (config: ResolvedCharacterConfig, scope: 'library' | 'project') => {
        if (scope === 'library') {
            const result = await actionOperation.run({
                intent: 'saveCharacter',
                name: config.name,
                character: {
                    heightCm: config.heightCm,
                    headRatio: config.headRatio,
                    color: config.color,
                    description: config.description,
                },
            });
            if (result.ok === false) {
                void showSnackbar('error', `キャラクター設定を保存できませんでした。${result.error}`);
                return;
            }
            void showSnackbar('success', `「${config.name}」の設定をライブラリ正本に保存しました。`);
            return;
        }
        // 作品専用の上書きは他のカット編集を巻き込まない専用 intent でサーバー側マージ保存する
        const result = await actionOperation.run({
            intent: 'saveProjectCharacterOverride',
            name: config.name,
            character: {
                heightCm: config.heightCm,
                headRatio: config.headRatio,
                color: config.color,
                description: config.description,
            },
        });
        if (result.ok === false) {
            void showSnackbar('error', `作品固有のキャラクター上書きを保存できませんでした。${result.error}`);
            return;
        }
        void showSnackbar('success', `「${config.name}」の設定をこの作品専用の上書きとして保存しました。`);
    }, [actionOperation]);

    // 3D / 2D ステージのスナップを 03_Previs/Exports へ保存
    const handleCaptureSnapshot = useCallback(async (blob: Blob, cutTitle: string) => {
        const form = new FormData();
        form.set('intent', 'saveSnapshot');
        form.set('projectID', projectId);
        form.set('name', `${cutTitle.replace(/[\\/:*?"<>|]/g, '_') || 'shot'}.png`);
        form.set('destination', JSON.stringify({ type: 'exports' }));
        form.set('file', new File([blob], 'snapshot.png', { type: 'image/png' }));
        const response = await fetch('/api/vcon/export', { method: 'POST', body: form });
        const payload = await response.json() as { ok: boolean; message?: string; error?: string };
        if (payload.ok === false) {
            void showSnackbar('error', payload.error ?? '構図スナップの保存に失敗しました。');
            return;
        }
        void showSnackbar('success', payload.message ?? '構図スナップを 03_Previs/Exports に保存しました。');
    }, [projectId]);

    // 選択範囲カットをマルチカット MP4 書き出し (3D カットの描画フレームも MP4 本体へ組み込む) し、参照へ組み込んだ生成セッションを作成
    const handleExportMulticutToSession = useCallback(async (payload: {
        cutIds: string[];
        blobs: { cutId: string; durationSec: number; blob: Blob }[];
    }) => {
        const form = new FormData();
        form.set('intent', 'exportRange');
        form.set('projectID', projectId);
        form.set('cutIds', JSON.stringify(payload.cutIds));
        form.set('includeAudio', 'true');
        if (payload.blobs.length > 0) {
            form.set('renderedMeta', JSON.stringify(payload.blobs.map(({ cutId, durationSec }) => ({ cutId, durationSec }))));
            payload.blobs.forEach((entry, index) => {
                form.append('renderedFrames', new File([entry.blob], `rendered_${String(index).padStart(4, '0')}.png`, { type: 'image/png' }));
            });
        }
        const exportRes = await fetch('/api/vcon/export', { method: 'POST', body: form });
        const exportJson = await exportRes.json() as { ok: boolean; error?: string; result?: { path: string } };
        if (exportJson.ok === false || exportJson.result === undefined) {
            void showSnackbar('error', exportJson.error ?? 'プリビズ動画の書き出しに失敗しました。');
            return;
        }

        const sessionResult = await actionOperation.run<{ session: { id: string; name: string } }>({
            intent: 'createSessionFromVConRange',
            cutIds: payload.cutIds,
            exportPath: exportJson.result.path,
        });
        if (sessionResult.ok === false) {
            void showSnackbar('error', `セッションを作成できませんでした。${sessionResult.error}`);
            return;
        }
        const created = sessionResult.result.session;

        void showSnackbar('success', `プリビズ動画を書き出し、セッション「${created.name}」を作りました。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: [{
                label: 'セッションを開く',
                icon: 'solar:clapperboard-play-linear',
                onPress: () => navigate(`/projects/${projectId}/sessions/${created.id}`),
            }],
        });
    }, [projectId, actionOperation, navigate]);

    // Vコンテ全体を1本のプリビズ MP4 として 03_Previs/Exports へ書き出す (確認・共有用)
    const handleExportAllVideo = useCallback(async (payload: {
        cutIds: string[];
        blobs: { cutId: string; durationSec: number; blob: Blob }[];
    }) => {
        const form = new FormData();
        form.set('intent', 'exportRange');
        form.set('projectID', projectId);
        form.set('cutIds', JSON.stringify(payload.cutIds));
        form.set('includeAudio', 'true');
        if (payload.blobs.length > 0) {
            form.set('renderedMeta', JSON.stringify(payload.blobs.map(({ cutId, durationSec }) => ({ cutId, durationSec }))));
            payload.blobs.forEach((entry, index) => {
                form.append('renderedFrames', new File([entry.blob], `rendered_${String(index).padStart(4, '0')}.png`, { type: 'image/png' }));
            });
        }
        const exportRes = await fetch('/api/vcon/export', { method: 'POST', body: form });
        const exportJson = await exportRes.json() as { ok: boolean; error?: string; result?: { path: string } };
        if (exportJson.ok === false || exportJson.result === undefined) {
            void showSnackbar('error', exportJson.error ?? 'Vコンテ動画の書き出しに失敗しました。');
            return;
        }
        const exportedPath = exportJson.result.path;
        void showSnackbar('success', `Vコンテ全体の動画を ${exportedPath} に書き出しました。`, {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: [{
                label: '素材で確認',
                icon: 'solar:play-circle-linear',
                onPress: () => navigate(`/projects/${projectId}/materials?path=${encodeURIComponent(exportedPath)}`),
            }],
        });
    }, [projectId, navigate]);

    // 確定済み Vコンテを YMM4 プロジェクト (.ymmp) として 01_Project へ書き出す
    const handleExportYmmp = useCallback(async () => {
        const result = await actionOperation.run<{ path: string; cutCount: number; audioCount: number }>({
            intent: 'exportVConYmmp',
        });
        if (result.ok === false) {
            void showSnackbar('error', `YMM4 プロジェクトを書き出せませんでした。${result.error}`);
            return;
        }
        void showSnackbar('success', `YMM4 プロジェクトを ${result.result.path} に書き出しました (カット ${result.result.cutCount} 件・音声 ${result.result.audioCount} 件)。`);
    }, [actionOperation]);

    // Vコンテのプレビューや右ドロワーから直接クイック素材加工を実行
    const handleRunQuickMaterial = useCallback(async (payload: {
        filePath: string;
        timeSec: number;
        tool: 'frame-only' | 'rmbg-image' | 'sam3-video';
        prompt?: string;
        destinationKind: 'Location' | 'Look' | 'Motion' | 'Other';
    }) => {
        const asset = assetByRelativePath.get(payload.filePath);
        const rootPath = asset?.rootPath ?? `${projectFolder}/${payload.filePath}`;
        const isVideoInput = asset?.kind === 'video' || /\.(mp4|mov|webm|mkv|avi)$/i.test(payload.filePath);

        /**
         * 対象動画から指定時刻の1フレームを原寸 PNG として切り出す (生成テイク・一般動画の両対応)
         *
         * @returns 保存した PNG の作品ルート相対パスとファイル名。失敗時は null
         */
        const extractFrameFromVideo = async (): Promise<{ path: string; name: string } | null> => {
            if (asset?.take !== undefined) {
                const frameRes = await actionOperation.run<{ path: string; name: string }>({
                    intent: 'captureFrame',
                    projectID: projectId,
                    sessionID: asset.take.sessionId,
                    takeID: asset.take.takeId,
                    seconds: payload.timeSec,
                    destination: { scope: 'project', projectID: projectId, kind: payload.destinationKind },
                });
                if (frameRes.ok === false) {
                    void showSnackbar('error', `フレームを切り出せませんでした。${frameRes.error}`);
                    return null;
                }
                return frameRes.result;
            }
            const videoFrameRes = await actionOperation.run<{ path: string; name: string }>({
                intent: 'captureVideoFrame',
                filePath: payload.filePath,
                seconds: payload.timeSec,
                kind: payload.destinationKind,
            });
            if (videoFrameRes.ok === false) {
                void showSnackbar('error', `動画のフレームを切り出せませんでした。${videoFrameRes.error}`);
                return null;
            }
            return videoFrameRes.result;
        };

        if (payload.tool === 'frame-only') {
            const extracted = await extractFrameFromVideo();
            if (extracted === null) return false;
            void showSnackbar('success', `${extracted.name} を 02_Reference/${payload.destinationKind} に保存しました。`, {
                timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                actions: [{
                    label: '素材ツールで開く',
                    icon: 'solar:magic-stick-3-linear',
                    onPress: () => navigate(`/projects/${projectId}/materials?path=${encodeURIComponent(extracted.path)}`),
                }],
            });
            return true;
        }

        if (payload.tool === 'rmbg-image') {
            let imagePath = rootPath;
            if (isVideoInput === true) {
                const extracted = await extractFrameFromVideo();
                if (extracted === null) return false;
                imagePath = extracted.path;
            }
            const rmbgRes = await actionOperation.run({
                intent: 'executeMaterial',
                projectID: projectId,
                path: imagePath,
                options: { tool: 'image-rmbg' },
            });
            if (rmbgRes.ok === false) {
                void showSnackbar('error', `背景除去を開始できませんでした。${rmbgRes.error}`);
                return false;
            }
            void showSnackbar('success', '背景除去 (RMBG 2.0) を開始しました。素材ツールで結果を確認して保存できます。', {
                timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
                actions: [{
                    label: '素材ツールで開く',
                    icon: 'solar:magic-stick-3-linear',
                    onPress: () => navigate(`/projects/${projectId}/materials?path=${encodeURIComponent(imagePath)}`),
                }],
            });
            return true;
        }

        const samRes = await actionOperation.run({
            intent: 'executeMaterial',
            projectID: projectId,
            path: rootPath,
            options: {
                tool: 'sam3',
                method: 'matting',
                prompt: payload.prompt?.trim() || 'person',
                output_format: 'H.264 MP4',
                mp4_background: 'GB (Green Background)',
            },
        });
        if (samRes.ok === false) {
            void showSnackbar('error', `SAM 3.1 切り抜きを開始できませんでした。${samRes.error}`);
            return false;
        }
        void showSnackbar('success', 'SAM 3.1 の動画切り抜きを開始しました。素材ツールで結果を確認して保存できます。', {
            timeout: UNDO_SNACKBAR_TIMEOUT_SEC,
            actions: [{
                label: '素材ツールで開く',
                icon: 'solar:magic-stick-3-linear',
                onPress: () => navigate(`/projects/${projectId}/materials?path=${encodeURIComponent(rootPath)}`),
            }],
        });
        return true;
    }, [assetByRelativePath, projectFolder, projectId, actionOperation, navigate]);

    return (
        <VConStudio
            key={projectId}
            projectId={projectId}
            projectFolderPath={projectFolder}
            projectName={data.project.name}
            initialCutId={initialCutId}
            initialVCon={data.vcon as unknown as VConDocument}
            worlds={worlds}
            characters={characters}
            sessions={sessions}
            availableImages={availableImages}
            availableAudios={availableAudios}
            generalVideos={generalVideos}
            initialLayout={{
                storyboardWidthPx: data.uiState.columnWidths['vcon-storyboard'],
                drawerWidthPx: data.uiState.columnWidths['vcon-drawer'],
                timelineHeightPx: data.uiState.columnWidths['vcon-timeline-h'],
            }}
            onCommitLayout={(patch) => saveUIState({ columnWidths: patch })}
            onSaveVCon={handleSaveVCon}
            onLinkSession={handleLinkSession}
            onUnlinkSession={handleUnlinkSession}
            onSaveCharacter={handleSaveCharacter}
            onCaptureSnapshot={handleCaptureSnapshot}
            onExportAllVideo={handleExportAllVideo}
            onExportMulticutToSession={handleExportMulticutToSession}
            onExportYmmp={handleExportYmmp}
            onRunQuickMaterial={handleRunQuickMaterial}
            onNotify={(message) => void showSnackbar('info', message)}
        />
    );
}
