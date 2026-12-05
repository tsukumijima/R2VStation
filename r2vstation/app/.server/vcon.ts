import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import dayjs from 'dayjs';
import { z } from 'zod';

import { capabilities, engineCapabilities } from '~/.server/engines/capabilities';
import { locateReference, referenceDuration, type ReferenceSearch } from '~/.server/engines/references';
import { audioExtensions, identify, imageExtensions, readJSON, replaceFile, resolveInside, sameFile, serialize, validateName, videoExtensions, walk, writeJSON, writeUniqueFile } from '~/.server/fs';
import { characterPatchSchema, characterSchema, vconCutBaseSchema, vconCutSchema, vconSchema, worldSchema, type Character, type Composition, type FileIdentity, type VCon, type VConCut, type World } from '~/.server/schema';
import { cutTimings, exportRangeVideo, type CutTiming, type ExportedVideo, type RenderedCutPiece } from '~/.server/vcon-export';
import { exportVConToYmmp } from '~/.server/ymmp';
import { accommodateCutsForVideoItems } from '~/utils/vconVideoItems';

const execute = promisify(execFile);

import type { ProjectEntry } from '~/.server/catalog';
import type { Operations, SessionView } from '~/.server/operations';

export const vconPath = '03_Previs/VCon.json';
export const worldsPath = '03_Previs/Worlds';
export const exportsPath = '03_Previs/Exports';
export const charactersPath = 'Library/Characters';

/** Vコンテのアセット一覧に出す作品内のフォルダと、その分類 */
const assetRoots = [
    { folder: '02_Reference', category: 'reference' },
    { folder: '03_Previs/Exports', category: 'previs' },
    { folder: '04_Media/Generated', category: 'generated' },
    { folder: '04_Media/Camera', category: 'camera' },
    { folder: '04_Media/Music', category: 'music' },
    { folder: '04_Media/Voice', category: 'voice' },
    { folder: '04_Media/SoundEffect', category: 'soundEffect' },
] as const;

export type VConAsset = {
    // 作品フォルダからの相対パス (VCon.json に書く形)
    path: string;
    // 作品ルートからの相対パス (/api/files と /api/thumbnails に渡す形)
    rootPath: string;
    name: string;
    kind: 'image' | 'video' | 'audio';
    category: typeof assetRoots[number]['category'];
    duration?: number;
    durationError?: string;
    isRejected?: boolean;
    take?: { sessionId: string; sessionName: string; takeId: string; number: number };
};
export type WorldEntry = World & { folder: string; rootPath: string };
export type CharacterEntry = Character & { isSaved: boolean; rootPath: string };
export type VConView = { vcon: VCon; missingFiles: string[] };
export type VConExport = ExportedVideo & { path: string; rootPath: string };
export const vconCutInputSchema = vconCutBaseSchema.partial();
/** Vコンテ全体の設定の部分更新。値の範囲は保存時に vconSchema で検証する */
export const vconSettingsInputSchema = z.object({
    fps: z.number().int().positive().max(120).optional(),
    resolution: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
    bpm: z.number().positive().nullable().optional(),
    bpmOffsetSec: z.number().optional(),
    audioTracks: z.object({
        // id が既存のトラックと一致すれば指定した項目だけを上書きし、なければ追加する
        upsert: z.array(z.object({
            id: z.string().min(1).optional(),
            filePath: z.string().min(1).optional(),
            label: z.string().optional(),
            startSec: z.number().nonnegative().optional(),
            inSec: z.number().nonnegative().optional(),
            outSec: z.number().positive().optional(),
            volume: z.number().nonnegative().max(400).optional(),
            fadeInSec: z.number().nonnegative().optional(),
            fadeOutSec: z.number().nonnegative().optional(),
            muted: z.boolean().optional(),
        })).optional(),
        remove: z.array(z.string().min(1)).optional(),
    }).optional(),
});
export type VConCutInput = z.input<typeof vconCutInputSchema>;
export type WorldInput = Omit<z.input<typeof worldSchema>, 'id' | 'schemaVersion'> & { id?: string };
export const snapshotDestinationSchema = z.union([
    z.object({ type: z.literal('exports') }),
    z.object({ type: z.literal('reference'), kind: z.enum(['Location', 'Look', 'Motion', 'Other']) }),
]);

/** Vコンテ・3D ワールド・キャラクターの正本を読み書きする。画面の action と MCP が共有する。 */
export class VConStudio {
    /**
     * @param operations プロセスで共有する操作層
     */
    constructor(private readonly operations: Operations) {}

    /** 作品 ID から作品と絶対パスを求める。
     * @param projectID 作品 ID
     * @returns 作品の情報と絶対パス
     */
    private async project(projectID: string): Promise<{ project: ProjectEntry; directory: string }> {
        const project = (await this.operations.listProjects()).projects.find((entry) => entry.id === projectID);
        if (!project) throw new Error('作品が見つかりません。');
        return { project, directory: await resolveInside(this.operations.config.projectsRoot, project.path) };
    }

    /** VCon.json を読む。ないときは既定の空の Vコンテを返す。
     * 素材が改名・移動されていれば身元で追随し、正本のパスを書き直す。
     * @param projectID 作品 ID
     * @returns Vコンテと、見つからない素材の作品内パス
     */
    async read(projectID: string): Promise<VConView> {
        const { directory } = await this.project(projectID);
        const filePath = await resolveInside(directory, vconPath);
        return serialize(filePath, async () => {
            const vcon = await this.readFile(filePath);
            const before = JSON.stringify(vcon);
            const missingFiles = await this.repairFiles(directory, vcon);
            // 追随で変わったパスと身元だけを書き戻し、変化がなければファイルに触れない
            if (JSON.stringify(vcon) !== before) {
                await writeJSON(filePath, vconSchema, vcon);
                this.operations.sync.notify();
            }
            return { vcon, missingFiles };
        });
    }

    /** Vコンテ全体を保存する (自動保存の受け口)。
     * カットとセッションの紐づけに差分があれば、関係する Session.json の linkedCutIds も同期する。
     * @param projectID 作品 ID
     * @param input Vコンテ全体
     * @returns 保存した Vコンテ
     */
    async save(projectID: string, input: z.input<typeof vconSchema>): Promise<VCon> {
        const valid = vconSchema.parse(input);
        let previousCuts: VConCut[] = [];
        const saved = await this.change(projectID, (current) => {
            previousCuts = current.cuts;
            return valid;
        });
        await this.syncSessionLinksFromDiff(projectID, previousCuts, saved.cuts);
        return saved;
    }

    /** 作品固有のキャラクター設定上書きだけを更新する (他のカット編集を上書きしない)。
     * @param projectID 作品 ID
     * @param name キャラクター名
     * @param patch 上書き内容
     * @returns 保存した Vコンテ
     */
    async setCharacterOverride(projectID: string, name: string, patch: z.input<typeof characterPatchSchema>): Promise<VCon> {
        const parsed = characterPatchSchema.parse(patch);
        const defined = Object.fromEntries(Object.entries(parsed).filter(([, value]) => value !== undefined));
        return this.change(projectID, (current) => ({
            ...current,
            characterOverrides: {
                ...current.characterOverrides,
                [name]: {
                    ...(current.characterOverrides[name] ?? {}),
                    ...defined,
                },
            },
        }));
    }

    /** VCon.json の保存前後のカット紐づけ差分を検出し、対象セッションの linkedCutIds を同期する。
     * @param projectID 作品 ID
     * @param previousCuts 保存前のカット一覧
     * @param nextCuts 保存後のカット一覧
     */
    private async syncSessionLinksFromDiff(projectID: string, previousCuts: VConCut[], nextCuts: VConCut[]): Promise<void> {
        const prevMap = new Map<string, Set<string>>();
        const nextMap = new Map<string, Set<string>>();
        for (const cut of previousCuts) {
            for (const sessionId of cut.linkedSessionIds) {
                const set = prevMap.get(sessionId) ?? new Set<string>();
                set.add(cut.id);
                prevMap.set(sessionId, set);
            }
        }
        for (const cut of nextCuts) {
            for (const sessionId of cut.linkedSessionIds) {
                const set = nextMap.get(sessionId) ?? new Set<string>();
                set.add(cut.id);
                nextMap.set(sessionId, set);
            }
        }
        const affectedSessionIds = new Set([...prevMap.keys(), ...nextMap.keys()]);
        for (const sessionId of affectedSessionIds) {
            const before = prevMap.get(sessionId) ?? new Set<string>();
            const after = nextMap.get(sessionId) ?? new Set<string>();
            const isSame = before.size === after.size && [...before].every((id) => after.has(id));
            if (isSame === true) continue;
            try {
                await this.operations.changeSession(projectID, sessionId, (session) => {
                    // 範囲から作ったセッションの並び順を保つため、残るカットは既存の順のまま、増えたカットは末尾へ足す
                    const kept = (session.linkedCutIds ?? []).filter((id) => after.has(id));
                    session.linkedCutIds = [...kept, ...[...after].filter((id) => !kept.includes(id))];
                });
            } catch (error) {
                // 既に削除されたセッションへの同期失敗だけを無視し、それ以外は原因を追えるようにログへ残す
                const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof Error && error.message.includes('見つかりません'));
                if (isMissing === false) console.warn('Session link sync failed', { projectID, sessionId, error });
            }
        }
    }

    /** カットを追加するか、同じ ID のカットへ指定した項目だけを上書きする。
     * @param projectID 作品 ID
     * @param input カットの項目 (id を省略すると新しいカットを作る)
     * @param index 挿入または移動する位置 (省略時は既存の位置か末尾)
     * @returns 保存した Vコンテと対象のカット
     */
    async upsertCut(projectID: string, input: VConCutInput, index?: number): Promise<{ vcon: VCon; cut: VConCut }> {
        const partial = vconCutInputSchema.parse(input);
        z.number().int().nonnegative().optional().parse(index);
        let cut!: VConCut;
        let previousCuts: VConCut[] = [];
        const vcon = await this.change(projectID, (current) => {
            previousCuts = current.cuts;
            const id = partial.id ?? randomUUID();
            const position = current.cuts.findIndex((item) => item.id === id);
            if (position < 0 && partial.durationSec === undefined) throw new Error('新しいカットには尺 (durationSec) を指定してください。');
            // 省略した項目は既存の値を残す
            const defined = Object.fromEntries(Object.entries(partial).filter(([, value]) => value !== undefined));
            cut = vconCutSchema.parse({ ...(position >= 0 ? current.cuts[position] : {}), ...defined, id });
            const cuts = current.cuts.filter((item) => item.id !== id);
            cuts.splice(Math.min(index ?? (position >= 0 ? position : cuts.length), cuts.length), 0, cut);
            return { ...current, cuts };
        });
        // カットの linkedSessionIds を変えたときは、相手の Session.json の linkedCutIds も揃える
        await this.syncSessionLinksFromDiff(projectID, previousCuts, vcon.cuts);
        return { vcon, cut };
    }

    /** カットを削除する。紐づいていたセッションの linkedCutIds からもそのカットを外し、所属する完成動画アイテムも削除する。
     * @param projectID 作品 ID
     * @param cutId カット ID
     * @returns 保存した Vコンテ
     */
    async deleteCut(projectID: string, cutId: string): Promise<VCon> {
        let previousCuts: VConCut[] = [];
        const vcon = await this.change(projectID, (current) => {
            if (!current.cuts.some((cut) => cut.id === cutId)) throw new Error('カットが見つかりません。Vコンテを読み直してください。');
            previousCuts = current.cuts;
            return {
                ...current,
                cuts: current.cuts.filter((cut) => cut.id !== cutId),
                videoItems: current.videoItems.filter((item) => item.cutId !== cutId),
            };
        });
        await this.syncSessionLinksFromDiff(projectID, previousCuts, vcon.cuts);
        return vcon;
    }

    /** カットを指定した順に並べ替える。
     * @param projectID 作品 ID
     * @param cutIds 全カットの ID を並べたもの
     * @returns 保存した Vコンテ
     */
    async reorderCuts(projectID: string, cutIds: string[]): Promise<VCon> {
        z.array(z.string()).parse(cutIds);
        return this.change(projectID, (current) => {
            if (cutIds.length !== current.cuts.length || new Set(cutIds).size !== cutIds.length || current.cuts.some((cut) => !cutIds.includes(cut.id))) {
                throw new Error('カットの一覧が変わりました。Vコンテを読み直して並べ替えてください。');
            }
            return { ...current, cuts: cutIds.map((id) => current.cuts.find((cut) => cut.id === id)!) };
        });
    }

    /** カット列を上書きせずに、Vコンテ全体の設定 (fps・解像度・BPM・音声トラック) だけを更新する。
     * 音声トラックは id で照合して指定した項目だけを上書きし、id がないか見つからなければ新しいトラックとして追加する。
     * @param projectID 作品 ID
     * @param input 変更する設定
     * @returns 保存した Vコンテ
     */
    async updateSettings(projectID: string, input: z.input<typeof vconSettingsInputSchema>): Promise<VCon> {
        const valid = vconSettingsInputSchema.parse(input);
        const { project, directory } = await this.project(projectID);
        const durationCacheDir = path.join(this.operations.dataDirectory, 'cache/durations');
        // 新しいトラックで終了位置を省略したときは、素材の尺を読んでから VCon.json のロックに入る
        const upserts = await Promise.all((valid.audioTracks?.upsert ?? []).map(async (track) => {
            // 置き場全体からのパスが渡されたときも、VCon.json に書く作品内パスへ揃える
            const normalized = track.filePath?.replaceAll('\\', '/');
            const filePath = normalized?.startsWith(`${project.path}/`) ? normalized.slice(project.path.length + 1) : normalized;
            const outSec = track.outSec ?? (filePath && track.id === undefined ? await referenceDuration(await resolveInside(directory, filePath), durationCacheDir) : undefined);
            return { ...track, filePath, outSec };
        }));
        return this.change(projectID, (current) => {
            const removed = new Set(valid.audioTracks?.remove ?? []);
            const unknown = [...removed].filter((id) => !current.audioTracks.some((track) => track.id === id));
            if (unknown.length) throw new Error(`音声トラック ${unknown.join('・')} が見つかりません。Vコンテを読み直してください。`);
            const audioTracks = current.audioTracks.filter((track) => !removed.has(track.id));
            for (const track of upserts) {
                const defined = Object.fromEntries(Object.entries(track).filter(([, value]) => value !== undefined));
                const position = track.id === undefined ? -1 : audioTracks.findIndex((item) => item.id === track.id);
                // 既存のトラックは指定した項目だけを上書きし、新しいトラックは開始位置と使う範囲の既定値を補う
                if (position >= 0) audioTracks[position] = { ...audioTracks[position], ...defined };
                else {
                    if (!track.filePath) throw new Error('新しい音声トラックには素材の作品内パス (filePath) を指定してください。');
                    audioTracks.push({ startSec: 0, inSec: 0, label: '', volume: 100, fadeInSec: 0, fadeOutSec: 0, muted: false, ...defined, id: track.id ?? randomUUID() } as VCon['audioTracks'][number]);
                }
            }
            const settings = Object.fromEntries(Object.entries({ fps: valid.fps, resolution: valid.resolution, bpm: valid.bpm, bpmOffsetSec: valid.bpmOffsetSec }).filter(([, value]) => value !== undefined));
            return { ...current, ...settings, audioTracks };
        });
    }

    /** VCon.json を読み、変更して検証し、保存する。
     * @param projectID 作品 ID
     * @param change 現在の Vコンテから新しい Vコンテを作る処理
     * @returns 保存した Vコンテ
     */
    private async change(projectID: string, change: (current: VCon) => VCon | z.input<typeof vconSchema>): Promise<VCon> {
        const { directory } = await this.project(projectID);
        const filePath = await resolveInside(directory, vconPath);
        return serialize(filePath, async () => {
            const parsed = vconSchema.parse(change(await this.readFile(filePath)));
            // 所属カットのない動画アイテムを取り除き、動画アイテムが所属カットより長い場合はカットの後ろを自動伸長する
            const normalized = accommodateCutsForVideoItems(parsed.cuts, parsed.videoItems);
            const next = vconSchema.parse({ ...parsed, cuts: normalized.cuts, videoItems: normalized.videoItems });
            await this.fillIdentities(directory, next);
            await writeJSON(filePath, vconSchema, next);
            this.operations.sync.notify();
            return next;
        });
    }

    /** VCon.json を読む。ないときは既定値を返す。呼び出し元で serialize を使う。
     * @param filePath VCon.json の絶対パス
     * @returns 検証済みの Vコンテ
     */
    private async readFile(filePath: string): Promise<VCon> {
        try { return await readJSON(filePath, vconSchema); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return vconSchema.parse({ schemaVersion: 1 });
        }
    }

    /** Vコンテが参照する素材の一覧を、書き換えられる形で返す。
     * @param vcon Vコンテ
     * @returns パスと身元を持つ参照の一覧
     */
    private mediaSlots(vcon: VCon): { filePath: string; identity?: FileIdentity }[] {
        return [
            ...vcon.audioTracks,
            ...vcon.videoItems,
            ...vcon.cuts.flatMap((cut) => [...(cut.videoSource ? [cut.videoSource] : []), ...cut.frames.flatMap((frame) => frame.layers2d ?? [])]),
        ];
    }

    /** 保存の前に、存在する素材の身元を記録する。消えた素材は記録済みの身元を残す。
     * @param directory 作品の絶対パス
     * @param vcon 保存する Vコンテ
     */
    private async fillIdentities(directory: string, vcon: VCon): Promise<void> {
        for (const slot of this.mediaSlots(vcon)) {
            const filePath = await resolveInside(directory, slot.filePath);
            try { slot.identity = await identify(filePath); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
    }

    /** 素材が記録のパスになければ、身元で作品内の移動先を探して書き換える。
     * @param directory 作品の絶対パス
     * @param vcon 読み込んだ Vコンテ (書き換える)
     * @returns 見つからなかった素材の作品内パス
     */
    private async repairFiles(directory: string, vcon: VCon): Promise<string[]> {
        const root = this.operations.config.projectsRoot;
        const projectRoot = path.relative(root, directory).split(path.sep).join('/');
        const search: ReferenceSearch = { paths: new Map() };
        const missing = new Set<string>();
        for (const slot of this.mediaSlots(vcon)) {
            const filePath = await resolveInside(directory, slot.filePath);
            // 記録のパスにファイルがあれば、差し替えられていてもそのファイルを使い、身元だけ更新する
            try {
                const identity = await identify(filePath);
                if (!slot.identity || !sameFile(slot.identity, identity) || slot.identity.fingerprint !== identity.fingerprint) slot.identity = identity;
                continue;
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            if (!slot.identity) { missing.add(slot.filePath); continue; }
            let located;
            // 身元で見つからない素材は、見つからない一覧に入れて画面と MCP に知らせる
            try { located = await locateReference(root, { refId: randomUUID(), identity: slot.identity, path: `${projectRoot}/${slot.filePath}`, kind: 'image' }, search); }
            catch { missing.add(slot.filePath); continue; }
            const relative = path.relative(directory, located.filePath);
            // 別の作品へ移された素材は作品内のパスで表せないので、見つからない扱いにする
            if (relative.startsWith('..') || path.isAbsolute(relative)) { missing.add(slot.filePath); continue; }
            slot.filePath = relative.split(path.sep).join('/');
            slot.identity = located.reference.identity;
        }
        return [...missing];
    }

    /** 作品内の動画・音声・画像の素材を、Vコンテで選べる形で一覧する。
     * @param projectID 作品 ID
     * @param sessions 読み込み済みのセッション (省略時は読み直す)
     * @returns 素材の一覧
     */
    async listAssets(projectID: string, sessions?: SessionView[]): Promise<VConAsset[]> {
        const { directory } = await this.project(projectID);
        const root = this.operations.config.projectsRoot;
        const views = sessions ?? (await this.operations.openProject(projectID)).sessions;
        // 生成テイクは、配信パスからセッションとテイクを引けるようにする
        const takes = new Map(views.flatMap((session) => session.takes.flatMap((take) => take.path && take.status !== 'deleted' ? [[take.path, { sessionId: session.id, sessionName: session.name, takeId: take.id, number: take.number }] as const] : [])));
        const assets: VConAsset[] = [];
        for (const { folder, category } of assetRoots) {
            for (const filePath of await walk(path.join(directory, folder))) {
                const extension = path.extname(filePath).toLowerCase();
                const kind = imageExtensions.has(extension) ? 'image' : videoExtensions.has(extension) ? 'video' : audioExtensions.has(extension) ? 'audio' : undefined;
                // タイル画像は素材ではないので外す
                if (!kind || /_tile\.jpg$/i.test(filePath)) continue;
                const rootPath = path.relative(root, filePath).split(path.sep).join('/');
                const asset: VConAsset = {
                    path: path.relative(directory, filePath).split(path.sep).join('/'), rootPath, name: path.basename(filePath), kind, category,
                    ...(category === 'generated' ? { isRejected: path.relative(path.join(directory, folder), filePath).split(path.sep).includes('Rejected'), take: takes.get(rootPath) } : {}),
                };
                assets.push(asset);
            }
        }
        // 動画・音声の尺取得は初回に大量の動画があると直列では遅くなるため、同時 8 本まで並列実行する
        const durationCacheDir = path.join(this.operations.dataDirectory, 'cache/durations');
        const mediaTargets = assets.filter((asset) => asset.kind !== 'image');
        let cursor = 0;
        const workerCount = Math.min(8, mediaTargets.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
            while (cursor < mediaTargets.length) {
                const asset = mediaTargets[cursor++];
                const fullPath = path.join(directory, asset.path);
                // 壊れた動画が1本あっても一覧全体は返し、その素材に理由を添える
                try { asset.duration = await referenceDuration(fullPath, durationCacheDir); }
                catch (error) { asset.durationError = error instanceof Error ? error.message : String(error); }
            }
        }));
        return assets;
    }

    /** 作品の 3D ワールドを一覧する。
     * @param projectID 作品 ID
     * @returns World.json を持つワールドの一覧
     */
    async listWorlds(projectID: string): Promise<WorldEntry[]> {
        const { directory } = await this.project(projectID);
        const worldsDirectory = await resolveInside(directory, worldsPath);
        const worlds: WorldEntry[] = [];
        for (const folder of await this.subdirectories(worldsDirectory)) {
            const filePath = await resolveInside(directory, `${worldsPath}/${folder}/World.json`);
            let world: World;
            // World.json のないフォルダ (作りかけの Assets だけなど) はワールドとして扱わない
            try { world = await readJSON(filePath, worldSchema); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            worlds.push({ ...world, folder, rootPath: path.relative(this.operations.config.projectsRoot, path.dirname(filePath)).split(path.sep).join('/') });
        }
        return worlds;
    }

    /** ワールドを1つ読む。
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @returns ワールドとフォルダ
     */
    async readWorld(projectID: string, worldId: string): Promise<WorldEntry> {
        const world = (await this.listWorlds(projectID)).find((entry) => entry.id === worldId);
        if (!world) throw new Error('ワールドが見つかりません。ワールドの一覧を読み直してください。');
        return world;
    }

    /** ワールドを保存する。id がないか見つからなければ、名前のフォルダを作って新しく保存する。
     * フォルダ名は作成時の名前のまま変えない (人が付けた名前にシステムが依存しないため)。
     * @param projectID 作品 ID
     * @param input World.json の内容 (id は省略可)
     * @returns 保存したワールド
     */
    async saveWorld(projectID: string, input: WorldInput): Promise<WorldEntry> {
        const { directory } = await this.project(projectID);
        const worldsDirectory = await resolveInside(directory, worldsPath);
        return serialize(worldsDirectory, async () => {
            const existing = input.id ? (await this.listWorlds(projectID)).find((entry) => entry.id === input.id) : undefined;
            const world = worldSchema.parse({ ...input, schemaVersion: 1, id: input.id ?? randomUUID() });
            let folder = existing?.folder;
            // 新しいワールドは名前のフォルダを作り、同名があれば連番を付ける
            if (!folder) {
                const base = validateName(world.name);
                await mkdir(worldsDirectory, { recursive: true });
                for (let number = 1; ; number++) {
                    const candidate = base + (number === 1 ? '' : `-${String(number).padStart(2, '0')}`);
                    try { await mkdir(await resolveInside(directory, `${worldsPath}/${candidate}`)); folder = candidate; break; }
                    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
                }
                await mkdir(await resolveInside(directory, `${worldsPath}/${folder}/Assets`), { recursive: true });
            }
            const filePath = await resolveInside(directory, `${worldsPath}/${folder}/World.json`);
            await serialize(filePath, () => writeJSON(filePath, worldSchema, world));
            this.operations.sync.notify();
            return { ...world, folder, rootPath: path.relative(this.operations.config.projectsRoot, path.dirname(filePath)).split(path.sep).join('/') };
        });
    }

    /** 共有ライブラリのキャラクターを一覧する。Character.json がないキャラクターは既定値で返す。
     * @returns キャラクターの一覧
     */
    async listCharacters(): Promise<CharacterEntry[]> {
        const characters: CharacterEntry[] = [];
        for (const folder of await this.subdirectories(path.join(this.operations.config.projectsRoot, charactersPath))) characters.push(await this.readCharacter(folder));
        return characters;
    }

    /** キャラクターを1人読む。フォルダ名を名前の正とする。
     * @param name キャラクターのフォルダ名
     * @returns キャラクターの設定
     */
    async readCharacter(name: string): Promise<CharacterEntry> {
        const folder = validateName(name);
        const filePath = await resolveInside(this.operations.config.projectsRoot, `${charactersPath}/${folder}/Character.json`);
        const rootPath = `${charactersPath}/${folder}`;
        try { return { ...await readJSON(filePath, characterSchema), name: folder, isSaved: true, rootPath }; }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return { ...characterSchema.parse({ schemaVersion: 1, name: folder }), isSaved: false, rootPath };
        }
    }

    /** キャラクターの設定を保存する。フォルダがなければ作る。
     * @param name キャラクターのフォルダ名
     * @param change 変更する項目
     * @returns 保存した設定
     */
    async saveCharacter(name: string, change: Partial<Omit<Character, 'schemaVersion' | 'name'>>): Promise<CharacterEntry> {
        const folder = validateName(name);
        const filePath = await resolveInside(this.operations.config.projectsRoot, `${charactersPath}/${folder}/Character.json`);
        return serialize(filePath, async () => {
            const current = await this.readCharacter(folder);
            const defined = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
            const character = characterSchema.parse({ heightCm: current.heightCm, headRatio: current.headRatio, color: current.color, description: current.description, ...defined, schemaVersion: 1, name: folder });
            await writeJSON(filePath, characterSchema, character);
            this.operations.sync.notify();
            return { ...character, isSaved: true, rootPath: `${charactersPath}/${folder}` };
        });
    }

    /** フォルダ直下のフォルダ名を返す。フォルダがなければ空。
     * @param directory 対象の絶対パス
     * @returns フォルダ名の一覧
     */
    private async subdirectories(directory: string): Promise<string[]> {
        try { return (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
    }

    /** 書き出しの保存先のファイル名を決める。
     * @param name 利用者か LLM が指定した名前 (拡張子は無視する)
     * @param prefix 名前を省略したときの接頭辞
     * @param extension 付ける拡張子
     * @returns 検証済みのファイル名
     */
    private exportName(name: string | undefined, prefix: string, extension: string): string {
        const base = name?.trim() ? name.trim().replace(/\.[a-z0-9]+$/i, '') : `${prefix}_${dayjs().format('YYYYMMDD-HHmmss')}`;
        return validateName(base + extension);
    }

    /** 連続するカットの範囲を、サーバーで1本のプリビズ MP4 にして 03_Previs/Exports へ書き出す。
     * 動画のカットは素材を切り出し、それ以外のカットは字コンテの文字や 2D の構成を静止画にする。
     * @param projectID 作品 ID
     * @param options 範囲 (省略時は全カット)・ファイル名・音声を含めるか
     * @returns 保存先と尺
     */
    async exportRange(projectID: string, options: {
        cutIds?: string[];
        name?: string;
        includeAudio?: boolean;
        renderedCutPieces?: Map<string, RenderedCutPiece[]>;
    } = {}): Promise<VConExport> {
        const { directory } = await this.project(projectID);
        const { vcon } = await this.read(projectID);
        const range = cutTimings(vcon, options.cutIds);
        const views = (await this.operations.openProject(projectID)).sessions;
        return this.saveExport(directory, this.exportName(options.name, 'VCon', '.mp4'), () => exportRangeVideo({
            vcon, range, directory, includeAudio: options.includeAudio ?? true, resolveTake: this.takeResolver(views),
            renderedCutPieces: options.renderedCutPieces,
            temporaryDirectory: path.join(this.operations.dataDirectory, 'cache/vcon-export'),
        }));
    }

    /** 一時フォルダで書き出した動画を、同名を避けて Exports へ置く。
     * @param directory 作品の絶対パス
     * @param name 保存するファイル名
     * @param render 動画を書き出す処理
     * @returns 保存先と尺
     */
    private async saveExport(directory: string, name: string, render: () => Promise<ExportedVideo & { data: Buffer }>): Promise<VConExport> {
        const { data, ...result } = await render();
        const saved = await writeUniqueFile(await resolveInside(directory, `${exportsPath}/${name}`), data);
        this.operations.sync.notify();
        return { ...result, path: path.relative(directory, saved).split(path.sep).join('/'), rootPath: path.relative(this.operations.config.projectsRoot, saved).split(path.sep).join('/') };
    }

    /** 3D / 2D ステージの構図スナップ (PNG) を保存する。
     * @param projectID 作品 ID
     * @param image PNG のバイト列
     * @param destination 03_Previs/Exports か 02_Reference の種類
     * @param name ファイル名 (省略時は日時)
     * @returns 保存先
     */
    async saveSnapshot(projectID: string, image: Uint8Array, destination: z.infer<typeof snapshotDestinationSchema>, name?: string): Promise<{ path: string; rootPath: string; name: string }> {
        const valid = snapshotDestinationSchema.parse(destination);
        // PNG の署名を確かめ、画像以外のファイルを素材の置き場に作らない
        if (Buffer.from(image.subarray(0, 8)).toString('hex') !== '89504e470d0a1a0a') throw new Error('PNG の画像を送ってください。');
        const { directory } = await this.project(projectID);
        const folder = valid.type === 'exports' ? exportsPath : `02_Reference/${valid.kind}`;
        const saved = await writeUniqueFile(await resolveInside(directory, `${folder}/${this.exportName(name, 'Snapshot', '.png')}`), Buffer.from(image));
        this.operations.sync.notify();
        return { path: path.relative(directory, saved).split(path.sep).join('/'), rootPath: path.relative(this.operations.config.projectsRoot, saved).split(path.sep).join('/'), name: path.basename(saved) };
    }

    /** 連続するカットの書き出し動画を参照動画にした生成セッションを作り、カットと紐づける。
     * 下書きのプロンプトには、各カットの切り替わり秒数と字コンテ・仮セリフのメモを入れる。
     * @param projectID 作品 ID
     * @param options 範囲・セッション名 (空なら範囲のカット番号とタイトルから付ける)・既存の書き出し動画 (作品内パス。省略時はサーバーで書き出す)
     * @returns 作ったセッション、参照にした動画、カットの切り替わり秒数
     */
    async createSessionFromRange(projectID: string, options: { cutIds: string[]; name?: string; exportPath?: string }) {
        z.array(z.string()).min(1).parse(options.cutIds);
        const { directory } = await this.project(projectID);
        const { vcon } = await this.read(projectID);
        const range = cutTimings(vcon, options.cutIds);
        const rangeStart = range[0].startSec;
        const totalSec = range.at(-1)!.endSec - rangeStart;
        // 参照動画にできない尺の範囲は、プリビズ動画を書き出す前に断って Exports に使えないファイルを残さない
        if (totalSec < 2 - 1e-6) throw new Error(`参照動画は2秒以上にしてください。選んだカットの合計は${totalSec.toFixed(1)}秒です。前後のカットも選ぶか、カットの尺を延ばしてください。`);
        if (totalSec > 15 + 1e-6) throw new Error(`参照動画は15秒までです。選んだカットの合計は${totalSec.toFixed(1)}秒です。カットを減らしてください。`);
        const name = options.name?.trim() || this.rangeSessionName(range);
        // 書き出し済みの動画がなければ、取得済みの同じ VCon スナップショットから範囲を書き出して整合を保つ
        const views = (await this.operations.openProject(projectID)).sessions;
        const exportPath = options.exportPath ?? (await this.saveExport(directory, this.exportName(`${name}_Previs`, 'VCon', '.mp4'), () => exportRangeVideo({
            vcon, range, directory, includeAudio: true, resolveTake: this.takeResolver(views),
            temporaryDirectory: path.join(this.operations.dataDirectory, 'cache/vcon-export'),
        }))).path;
        const exportFile = await resolveInside(directory, exportPath);
        if (!videoExtensions.has(path.extname(exportFile).toLowerCase())) throw new Error('参照にする書き出し動画 (MP4) を指定してください。');
        await stat(exportFile);
        const referenceSeconds = await referenceDuration(exportFile, path.join(this.operations.dataDirectory, 'cache/durations'));
        if (referenceSeconds < 2 || referenceSeconds > 15.05) throw new Error(`参照動画は2〜15秒にしてください。書き出し動画は${referenceSeconds.toFixed(1)}秒です。`);
        const engine = await this.inheritedEngine(views);
        const ability = capabilities(engine);
        // 生成の尺は書き出し動画の秒数 (端数を黒で埋めた整数秒) に合わせる
        engine.duration = Math.min(ability.durations.max, Math.max(ability.durations.min, Math.round(referenceSeconds)));
        const ratio = this.ratioOf(vcon.resolution.width, vcon.resolution.height);
        if (ability.ratios.includes(ratio)) engine.ratio = ratio;
        const refId = randomUUID();
        const lines = range.map(({ cut, startSec, endSec }, index) => {
            const dialogue = cut.dialogues.map((item) => `${item.speaker}「${item.text}」`).join(' ');
            const parts = [cut.title || `カット${index + 1}`, cut.sceneDescription, dialogue].filter((part) => part.trim());
            return `${(startSec - rangeStart).toFixed(1)}〜${(endSec - rangeStart).toFixed(1)}秒: ${parts.join(' / ')}`;
        });
        const draft: Composition = {
            engine,
            // プリビズの音声 (仮の BGM など) は生成の手掛かりにしないので、既定では映像だけを渡す
            references: [{ refId, path: path.relative(this.operations.config.projectsRoot, exportFile).split(path.sep).join('/'), identity: await identify(exportFile), kind: 'video', includeAudio: false }],
            prompt: { segments: [{ type: 'text', paragraphs: [
                [{ type: 'ref', refId }, { type: 'text', text: ' の構図・カメラワーク・カットの切り替わりのタイミングに合わせてください。' }],
                ...lines.map((line) => [{ type: 'text' as const, text: line }]),
            ] }] },
        };
        const created = await this.operations.createSession(projectID, name, draft, 'video');
        const session = await this.operations.changeSession(projectID, created.id, (data) => {
            data.linkedCutIds = range.map(({ cut }) => cut.id);
            // 生成したテイクをカットへ当て込むとき、参照動画と同じ区間で切り分けられるように記録する
            data.cutTimings = range.map(({ cut, startSec, endSec }) => ({ cutId: cut.id, inSec: startSec - rangeStart, outSec: endSec - rangeStart }));
        });
        await this.change(projectID, (current) => ({
            ...current, cuts: current.cuts.map((cut) => options.cutIds.includes(cut.id) && !cut.linkedSessionIds.includes(session.id) ? { ...cut, linkedSessionIds: [...cut.linkedSessionIds, session.id] } : cut),
        }));
        return {
            session, exportPath,
            cutTimings: range.map(({ cut, startSec, endSec }) => ({ cutId: cut.id, title: cut.title, startSec: startSec - rangeStart, endSec: endSec - rangeStart })),
        };
    }

    /** カットの範囲から、セッション名を「C03 タイトル」「C03-C05 タイトル」の形で作る。
     * タイトルは範囲の先頭のカットのものを使い、ファイル名に使えない文字は空白に置き換える。
     * @param range Vコンテの並び順の範囲
     * @returns フォルダ名に使えるセッション名
     */
    private rangeSessionName(range: CutTiming[]): string {
        const label = (timing: CutTiming) => `C${String(timing.index + 1).padStart(2, '0')}`;
        const numbers = range.length === 1 ? label(range[0]) : `${label(range[0])}-${label(range.at(-1)!)}`;
        // フォルダ名に使えない文字と制御文字を空白にし、末尾の空白とピリオドを落とす
        const title = range[0].cut.title.replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').slice(0, 40).replace(/[. ]+$/, '').trim();
        return title ? `${numbers} ${title}` : numbers;
    }

    /** 範囲から作るセッションの初期のエンジン設定を、同じ作品の直近の動画セッションから引き継ぐ。
     * 直前に開いたセッションを優先し、なければ作成日時が最も新しいセッションを使う。
     * 参照動画を受け付けないモデルや画像のセッションしかないときは、Seedance 2.5 の 720p 下書きにする。
     * @param views 作品のセッション
     * @returns 引き継いだエンジン設定の複製
     */
    private async inheritedEngine(views: SessionView[]): Promise<Composition['engine']> {
        const fallback: Composition['engine'] = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: true };
        const { lastSessionID } = await this.operations.readUIState();
        const videoSessions = views.filter((session) => session.kind === 'video').sort((left, right) => right.createdAt.localeCompare(left.createdAt));
        const latest = videoSessions.find((session) => session.id === lastSessionID) ?? videoSessions[0];
        if (!latest) return fallback;
        const engine = structuredClone(latest.draft.engine);
        // 能力表にない古い組み合わせや、参照動画を渡せないモデルは引き継がない
        const ability = engineCapabilities.find((item) => item.engineId === engine.engineId && item.model === engine.model);
        if (!ability || ability.kind !== 'video' || ability.referenceLimits.video < 1) return fallback;
        return engine;
    }

    /** カットとセッションの紐づけを追加・解除し、VCon.json と Session.json の双方を同期する。
     * @param projectID 作品 ID
     * @param cutId カット ID
     * @param sessionId セッション ID
     * @param isLinked true で紐づけ、false で解除
     */
    async setCutSessionLink(projectID: string, cutId: string, sessionId: string, isLinked: boolean): Promise<void> {
        // 片側だけに紐づけが残らないよう、カットとセッションがあることを書き込みの前に確認する
        if (!(await this.read(projectID)).vcon.cuts.some((cut) => cut.id === cutId)) throw new Error('カットが見つかりません。Vコンテを読み直してください。');
        if (isLinked === true && !(await this.operations.openProject(projectID, { includeTileMetadata: false })).sessions.some((session) => session.id === sessionId)) throw new Error('セッションが見つかりません。セッションの一覧を読み直してください。');
        await this.change(projectID, (current) => ({
            ...current,
            cuts: current.cuts.map((cut) => {
                if (cut.id !== cutId) return cut;
                const nextIds = isLinked
                    ? [...new Set([...cut.linkedSessionIds, sessionId])]
                    : cut.linkedSessionIds.filter((id) => id !== sessionId);
                return { ...cut, linkedSessionIds: nextIds };
            }),
        }));
        try {
            await this.operations.changeSession(projectID, sessionId, (session) => {
                const currentIds = session.linkedCutIds ?? [];
                session.linkedCutIds = isLinked
                    ? [...new Set([...currentIds, cutId])]
                    : currentIds.filter((id) => id !== cutId);
            });
        } catch (error) {
            // 既に削除されたセッションの解除で失敗させない
            if (isLinked === true) throw error;
        }
    }

    /** セッションのテイクを、そのセッションに紐づくカットの動画ソースとして一括で当て込む。
     * カットの範囲から作ったセッションは、作成時に記録した区間で1本のテイクを切り分けて各カットへ当てる。
     * 区間の記録がないセッションは、各カットへテイクの先頭からカットの尺の分を当てる。
     * @param projectID 作品 ID
     * @param sessionID セッション ID
     * @param takeID 当て込むテイクの ID
     * @returns 当て込んだカットの ID と、先頭のカットの ID
     */
    async assignTakeToCuts(projectID: string, sessionID: string, takeID: string): Promise<{ updatedCutIds: string[]; firstCutId: string }> {
        const { directory } = await this.project(projectID);
        const session = (await this.operations.openProject(projectID)).sessions.find((entry) => entry.id === sessionID);
        if (!session) throw new Error('セッションが見つかりません。セッションの一覧を読み直してください。');
        if (!session.linkedCutIds?.length) throw new Error('このセッションは Vコンテのカットに紐づいていません。Vコンテ画面でカットとセッションを紐づけてから当て込んでください。');
        const take = session.takes.find((entry) => entry.id === takeID);
        if (!take) throw new Error('テイクが見つかりません。セッションを読み直してください。');
        if (take.status !== 'completed' || !take.path) throw new Error(`テイク ${take.number} はまだ動画がありません。生成の完了を待ってから当て込んでください。`);
        const takeFile = path.join(this.operations.config.projectsRoot, take.path);
        if (!videoExtensions.has(path.extname(takeFile).toLowerCase())) throw new Error('動画のテイクを選んでください。');
        const relative = path.relative(directory, takeFile);
        // 別の作品のフォルダへ移された動画は作品内のパスで表せないので当て込めない
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('テイクの動画が作品フォルダの外にあります。作品の 04_Media に戻してから当て込んでください。');
        const filePath = relative.split(path.sep).join('/');
        const takeDuration = await referenceDuration(takeFile, path.join(this.operations.dataDirectory, 'cache/durations'));
        const linkedCutIds = session.linkedCutIds;
        const linkedSet = new Set(linkedCutIds);
        // 作成時に記録した区間のうち、紐づけを外したカットの区間は当て込みの対象から除く
        const storedTimings = session.cutTimings?.filter(({ cutId }) => linkedSet.has(cutId));
        const updatedCutIds: string[] = [];
        await this.change(projectID, (current) => {
            updatedCutIds.length = 0;
            // 範囲セッションは記録した区間を、それ以外は紐づくカットごとにテイク全体を完成動画アイテムとして配置する
            const spans = storedTimings?.length
                ? storedTimings.map(({ cutId, inSec, outSec }) => ({ cutId, inSec, outSec }))
                : linkedCutIds.flatMap((cutId) => {
                    const cut = current.cuts.find((item) => item.id === cutId);
                    return cut ? [{ cutId, inSec: 0, outSec: takeDuration }] : [];
                });
            const assignments = new Map<string, { inSec: number; outSec: number }>();
            for (const span of spans) {
                // 実際のテイクが参照動画より短いときは末尾で切り詰め、区間がテイクの外に出たカットは当て込まない
                const outSec = Math.min(span.outSec, takeDuration);
                if (outSec - span.inSec < 0.05) continue;
                assignments.set(span.cutId, { inSec: span.inSec, outSec });
            }
            const label = `${session.name} · Take${String(take.number).padStart(2, '0')}`;
            const cuts = current.cuts.map((cut) => {
                const assignment = assignments.get(cut.id);
                if (!assignment) return cut;
                updatedCutIds.push(cut.id);
                return {
                    ...cut,
                    selectedTakeRef: { sessionId: session.id, takeId: take.id },
                };
            });
            if (updatedCutIds.length === 0) throw new Error('当て込めるカットがありません。紐づいたカットが Vコンテから削除されたか、テイクが短すぎます。');
            const updatedCutSet = new Set(updatedCutIds);
            // 当て込み先カットの既存完成動画アイテムを置き換え、他カットのアイテムはそのまま維持する
            const remainingVideoItems = current.videoItems.filter((item) => !updatedCutSet.has(item.cutId));
            const insertedVideoItems: VCon['videoItems'] = updatedCutIds.map((cutId) => {
                const assignment = assignments.get(cutId)!;
                return {
                    id: randomUUID(),
                    cutId,
                    offsetInCutSec: 0,
                    filePath,
                    inSec: assignment.inSec,
                    outSec: assignment.outSec,
                    sourceDurationSec: takeDuration,
                    muted: false,
                    volume: 100,
                    label,
                    takeRef: { sessionId: session.id, takeId: take.id },
                };
            });
            return { ...current, cuts, videoItems: [...remainingVideoItems, ...insertedVideoItems] };
        });
        return { updatedCutIds, firstCutId: updatedCutIds[0] };
    }

    /** 作品内の動画ファイルから指定時刻の1フレームを原寸 PNG として参照フォルダへ切り出す。
     * @param projectID 作品 ID
     * @param relativePath 作品フォルダからの相対パス
     * @param seconds 切り出す時刻 (秒)
     * @param kind 保存先の 02_Reference サブフォルダ
     * @returns 保存した画像の相対パス・作品ルートからのパス・ファイル名
     */
    async captureVideoFrame(
        projectID: string,
        relativePath: string,
        seconds: number,
        kind: 'Location' | 'Look' | 'Motion' | 'Other',
    ): Promise<{ path: string; projectRelativePath: string; name: string }> {
        const { directory } = await this.project(projectID);
        const source = await resolveInside(directory, relativePath);
        if (!videoExtensions.has(path.extname(source).toLowerCase())) throw new Error('動画ファイルを指定してください。');
        await stat(source);
        const safeSec = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
        const stem = validateName(path.parse(source).name);
        const secLabel = `${Math.floor(safeSec)}s${String(Math.round((safeSec % 1) * 100)).padStart(2, '0')}`;
        const folderPath = await resolveInside(directory, `02_Reference/${kind}`);
        await mkdir(folderPath, { recursive: true });
        const target = await resolveInside(directory, `02_Reference/${kind}/${stem}_${secLabel}.png`);
        const { stdout } = await execute('ffmpeg', [
            '-v', 'error', '-nostdin', '-ss', safeSec.toFixed(3), '-i', source,
            '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
        ], { windowsHide: true, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
        if (!stdout || stdout.length === 0) throw new Error('指定した時刻のフレームを切り出せませんでした。時刻を少し前へずらしてください。');
        const saved = await writeUniqueFile(target, stdout);
        this.operations.sync.notify();
        return {
            path: path.relative(this.operations.config.projectsRoot, saved).split(path.sep).join('/'),
            projectRelativePath: path.relative(directory, saved).split(path.sep).join('/'),
            name: path.basename(saved),
        };
    }

    /** Vコンテを YMM4 のプロジェクト (.ymmp) の土台として 01_Project へ書き出す。既存のファイルは上書きしない。
     * @param projectID 作品 ID
     * @param options 未採用のカットに当てるプリビズ動画 (Vコンテ全体の書き出し、作品内パス)
     * @returns 保存先と書き出したカット数・音声数
     */
    async exportYmmp(projectID: string, options: { previsVideoPath?: string } = {}): Promise<{ path: string; rootPath: string; cutCount: number; audioCount: number }> {
        const { project, directory } = await this.project(projectID);
        const { vcon } = await this.read(projectID);
        const views = (await this.operations.openProject(projectID)).sessions;
        const previsVideo = options.previsVideoPath ? await resolveInside(directory, options.previsVideoPath) : undefined;
        if (previsVideo) await stat(previsVideo);
        const target = await resolveInside(directory, `01_Project/${validateName(`${project.name}_VCon.ymmp`)}`);
        const build = (filePath: string) => exportVConToYmmp({ vcon, directory, previsVideo, filePath, resolveTake: this.takeResolver(views) });
        const saved = await writeUniqueFile(target, await build(target));
        // 連番が付いた場合は、ファイルの中に記録する自分のパスも実際の保存先に合わせる
        if (saved !== target) {
            const data = await build(saved);
            await serialize(saved, () => replaceFile(saved, data));
        }
        this.operations.sync.notify();
        return {
            path: path.relative(directory, saved).split(path.sep).join('/'),
            rootPath: path.relative(this.operations.config.projectsRoot, saved).split(path.sep).join('/'),
            cutCount: vcon.cuts.length,
            audioCount: vcon.audioTracks.length,
        };
    }

    /** 読み込んだセッションから、テイクの動画の絶対パスを引く関数を作る。
     * @param views 作品のセッション
     * @returns セッション ID とテイク ID から、完了したテイクの動画の絶対パスを返す関数
     */
    private takeResolver(views: SessionView[]): (sessionId: string, takeId: string) => string | undefined {
        return (sessionId, takeId) => {
            const take = views.find((session) => session.id === sessionId)?.takes.find((item) => item.id === takeId);
            return take?.path && take.status === 'completed' ? path.join(this.operations.config.projectsRoot, take.path) : undefined;
        };
    }

    /** 解像度から、エンジンの縦横比の表記を求める。
     * @param width 幅
     * @param height 高さ
     * @returns 「16:9」のような表記
     */
    private ratioOf(width: number, height: number): string {
        const gcd = (left: number, right: number): number => right === 0 ? left : gcd(right, left % right);
        const divisor = gcd(width, height);
        return `${width / divisor}:${height / divisor}`;
    }
}
