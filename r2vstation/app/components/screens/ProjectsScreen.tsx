import { Button, Input } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import dayjs from 'dayjs';
import { useLoaderData, useNavigate } from 'react-router';

import { ScreenHeader } from '~/components/screens/ScreenHeader';
import { showSnackbar } from '~/contexts/snackbar';
import { useOperation } from '~/hooks/useOperation';
import { useRevalidateOnChanges } from '~/hooks/useRevalidateOnChanges';

import type { ProjectsLoaderData } from '~/routes/_index';


type ProjectEntry = ProjectsLoaderData['projects'][number];


/**
 * 作品の一覧: 作品を作る・既存のフォルダを作品として開く・足りないフォルダの作成の提案
 */
export function ProjectsScreen() {
    const data = useLoaderData() as ProjectsLoaderData;
    const navigate = useNavigate();
    const operation = useOperation();
    const newName = useSignal('');
    const runningKey = useSignal<string | null>(null);
    useRevalidateOnChanges();

    // 新しく作った作品が上に来るよう、作成日時の新しい順に並べる
    const projects = [...data.projects].sort((left, right) => right.createdAt.localeCompare(left.createdAt));

    /**
     * 押したボタンを読み込み中にしながら操作する
     *
     * @param key 読み込み中にするボタンの識別子
     * @param task 操作
     */
    const withRunning = async (key: string, task: () => Promise<void>) => {
        runningKey.value = key;
        try {
            await task();
        } finally {
            runningKey.value = null;
        }
    };

    /**
     * 名前を付けて新しい作品を作り、開く
     */
    const createProject = () => withRunning('create', async () => {
        const name = newName.value.trim();
        const result = await operation.run<ProjectEntry>({ intent: 'createProject', name });
        if (result.ok === false) {
            void showSnackbar('error', result.error);
            return;
        }
        newName.value = '';
        void showSnackbar('success', `作品「${result.result.name}」を作り、7つのフォルダを用意しました。`);
        navigate(`/projects/${result.result.id}`);
    });

    /**
     * 既存のフォルダを、移動も改名もせずに作品として開く
     *
     * @param path 作品の置き場からのフォルダのパス
     */
    const openFolder = (path: string) => withRunning(`open:${path}`, async () => {
        const result = await operation.run<ProjectEntry>({ intent: 'openProjectFolder', path });
        if (result.ok === false) {
            void showSnackbar('error', result.error);
            return;
        }
        // 足りないフォルダがあれば、作るかどうかは作品のホームで選べることを伝える
        void showSnackbar('success', result.result.missingFolders.length > 0
            ? `${path} を作品として開きました。足りないフォルダ (${result.result.missingFolders.join('・')}) は作品のホームから作れます。`
            : `${path} を作品として開きました。`);
        navigate(`/projects/${result.result.id}`);
    });

    /**
     * 作品に足りない標準フォルダを作る
     *
     * @param project 対象の作品
     */
    const createMissingFolders = (project: ProjectEntry) => withRunning(`folders:${project.id}`, async () => {
        const result = await operation.run({ intent: 'createMissingFolders' }, `/projects/${project.id}`);
        if (result.ok === false) {
            void showSnackbar('error', result.error);
            return;
        }
        void showSnackbar('success', `「${project.name}」に足りないフォルダを作りました。`);
    });

    return (
        <div className="flex h-dvh flex-col">
            <ScreenHeader
                icon="solar:folder-linear"
                title="作品"
                actions={(
                    <>
                        <Button size="sm" variant="light" startContent={<Icon icon="solar:checklist-minimalistic-linear" width="18" />} onPress={() => navigate('/approvals')}>
                            承認待ち
                        </Button>
                        <Button size="sm" variant="light" startContent={<Icon icon="solar:library-linear" width="18" />} onPress={() => navigate('/library')}>
                            ライブラリ
                        </Button>
                    </>
                )}
            />
            <main className="scrollbar-thin flex-1 overflow-y-auto">
                <div className="mx-auto max-w-3xl px-4 py-5">
                    <form
                        className="flex items-center gap-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (newName.value.trim() !== '') {
                                void createProject();
                            }
                        }}
                    >
                        <Input
                            size="sm"
                            label="新しい作品の名前"
                            placeholder="例: Sample Project"
                            value={newName.value}
                            onValueChange={(value) => {
                                newName.value = value;
                            }}
                        />
                        <Button
                            type="submit"
                            color="primary"
                            className="shrink-0"
                            isDisabled={newName.value.trim() === ''}
                            isLoading={runningKey.value === 'create'}
                            startContent={runningKey.value !== 'create' ? <Icon icon="solar:add-folder-linear" width="18" /> : undefined}
                        >
                            作品を作る
                        </Button>
                    </form>
                    <p className="mt-1 text-xs leading-[1.6] text-app-placeholder">フォルダは「年月_名前」で作り、7つの標準フォルダを用意します。</p>

                    <ul className="mt-4 flex flex-col gap-2">
                        {projects.length === 0 && (
                            <li className="rounded-lg border border-app px-4 py-6 text-center text-sm leading-[1.6] text-app-placeholder">
                                {/* 作品として開けるフォルダがあるときだけ、そちらの道も案内する */}
                                {data.candidates.length > 0
                                    ? 'まだ作品がありません。上で名前を付けて作るか、下の既存のフォルダを作品として開けます。'
                                    : 'まだ作品がありません。上で名前を付けて作ると、7つの標準フォルダを用意して開きます。'}
                            </li>
                        )}
                        {projects.map(project => (
                            <li key={project.id} className="rounded-lg border border-app bg-app-normal/60">
                                <button
                                    type="button"
                                    className="flex w-full items-center gap-3 rounded-lg px-4 py-3 text-left hover:bg-app-light-hover/40"
                                    onClick={() => navigate(`/projects/${project.id}`)}
                                >
                                    <Icon icon="solar:folder-linear" width="22" className="shrink-0 text-app-primary-light" />
                                    <span className="min-w-0 flex-1">
                                        <span className="block truncate font-bold">{project.name}</span>
                                        <span className="block truncate text-xs text-app-placeholder">{project.path} · {dayjs(project.createdAt).format('YYYY/M/D')} に作成</span>
                                    </span>
                                    <Icon icon="solar:alt-arrow-right-linear" width="18" className="shrink-0 text-app-placeholder" />
                                </button>
                                {/* 型に合っていない作品は、足りないフォルダの作成だけを提案する */}
                                {project.missingFolders.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-2 border-t border-app px-4 py-2 text-xs text-warning">
                                        <Icon icon="solar:danger-triangle-linear" width="16" />
                                        <span className="min-w-0 flex-1">{project.missingFolders.join('・')} がありません。</span>
                                        <Button
                                            size="sm"
                                            variant="flat"
                                            isLoading={runningKey.value === `folders:${project.id}`}
                                            startContent={runningKey.value !== `folders:${project.id}` ? <Icon icon="solar:add-folder-linear" width="16" /> : undefined}
                                            onPress={() => void createMissingFolders(project)}
                                        >
                                            足りないフォルダを作る
                                        </Button>
                                    </div>
                                )}
                            </li>
                        ))}
                    </ul>

                    {data.candidates.length > 0 && (
                        <section className="mt-6">
                            <h2 className="text-sm font-bold text-app-light">作品として開けるフォルダ</h2>
                            <p className="mt-1 text-xs leading-[1.6] text-app-placeholder">年月で始まるフォルダです。中のファイルは動かさず、作品の印 (R2VStation.json) だけを足します。</p>
                            <ul className="mt-2 flex flex-col gap-2">
                                {data.candidates.map(path => (
                                    <li key={path} className="flex items-center gap-3 rounded-lg border border-dashed border-app-light px-4 py-2">
                                        <Icon icon="solar:folder-open-linear" width="20" className="shrink-0 text-app-light" />
                                        <span className="min-w-0 flex-1 truncate text-sm">{path}</span>
                                        <Button
                                            size="sm"
                                            variant="flat"
                                            isLoading={runningKey.value === `open:${path}`}
                                            startContent={runningKey.value !== `open:${path}` ? <Icon icon="solar:folder-check-linear" width="16" /> : undefined}
                                            onPress={() => void openFolder(path)}
                                        >
                                            作品として開く
                                        </Button>
                                    </li>
                                ))}
                            </ul>
                        </section>
                    )}
                </div>
            </main>
        </div>
    );
}
