import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { identify, readJSON, recycle, replaceFile, resolveInside, sameFile, serialize, validateName, writeJSON } from '~/.server/fs';
import { requestPrevisRender, type PrevisRenderer } from '~/.server/previs-renderer';
import { characterPatchSchema, characterSchema, folderSchema, previsCameraSchema, previsShotSchema, worldSchema, type Character, type PrevisShot, type World } from '~/.server/schema';

import type { ProjectEntry } from '~/.server/catalog';
import type { Operations } from '~/.server/operations';
import type { PrevisCaptureSpec } from '~/previs/previs-shot';

export const worldsPath = '03_Previs/Worlds';
export const exportsPath = '03_Previs/Exports';
export const charactersPath = 'Library/Characters';
const vconPath = '03_Previs/VCon.json';

/** 描画の仕組みを変えて、同じ設定でも結果の画像が変わるときに上げる。シグネチャに含めて古い成果物を使い回さないようにする */
export const PREVIS_RENDER_VERSION = 1;

/** 03_Previs/Worlds/<フォルダ>/World.json の内容と、その置き場所 */
export type WorldEntry = World & {
    folder: string;
    /** ワールドのフォルダの、作品の置き場からの相対パス */
    rootPath: string;
    /** 同じ id の World.json を持つ別のフォルダ (手で複製したとき)。空でなければこのワールドは操作できない */
    duplicateIdFolders: string[];
};
export type CharacterEntry = Character & { isSaved: boolean; rootPath: string };
/** 描画に使う、Character.json とワールドの上書きを解決したキャラクターの外観 */
export type ResolvedCharacter = Pick<Character, 'name' | 'heightCm' | 'headRatio' | 'color' | 'description'>;

const worldShape = worldSchema.shape;
/**
 * ワールドの部分更新の入力。指定した項目だけを更新し、省略した項目は保存済みの値を保つ。
 * characterOverrides はキャラクター名ごとに指定した項目だけを上書きする。shots は新しいワールドを作るときだけ使い、既存のショットは upsertShot で更新する。
 */
export const previsWorldInputSchema = z.object({
    id: z.string().min(1).optional(),
    name: worldShape.name.optional(),
    description: worldShape.description.unwrap().optional(),
    ambientLight: worldShape.ambientLight.unwrap().optional(),
    sunDirection: worldShape.sunDirection.unwrap().optional(),
    defaultOverrideColor: worldShape.defaultOverrideColor.unwrap().optional(),
    useFlatPrevisShading: worldShape.useFlatPrevisShading.unwrap().optional(),
    objects: worldShape.objects.unwrap().optional(),
    characters: worldShape.characters.unwrap().optional(),
    characterOverrides: worldShape.characterOverrides.unwrap().optional(),
    shots: worldShape.shots.unwrap().optional(),
});
export type PrevisWorldInput = z.input<typeof previsWorldInputSchema>;

const shotShape = previsShotSchema.shape;
const cameraShape = previsCameraSchema.shape;
/** ショットの追加と部分更新の入力。id がないか見つからなければ新しいショットを追加し、あれば指定した項目だけを更新する */
export const previsShotInputSchema = z.object({
    id: z.string().min(1).regex(/^[^<>:"/\\|?*\s]+$/, 'ショットの ID には空白とファイル名に使えない文字を含めないでください。').optional(),
    name: z.string().optional(),
    // Zod 4 の partial() は内側の既定値も適用し、省略した縦線補正などを既定値で上書きしてしまうため、既定値を外した形で受ける
    camera: z.object({
        position: cameraShape.position.optional(),
        target: cameraShape.target.optional(),
        fovMm: cameraShape.fovMm.optional(),
        fStop: cameraShape.fStop.optional(),
        focusDistance: cameraShape.focusDistance.optional(),
        bokehStrength: cameraShape.bokehStrength.optional(),
        exposureEv: cameraShape.exposureEv.optional(),
        panFocus: cameraShape.panFocus.optional(),
        roll: cameraShape.roll.unwrap().optional(),
        aspect: cameraShape.aspect.unwrap().optional(),
        verticalCorrection: cameraShape.verticalCorrection.unwrap().optional(),
        clipNear: cameraShape.clipNear.unwrap().optional(),
    }).optional(),
    objects: shotShape.objects.unwrap().optional(),
    output: shotShape.output.optional(),
    depth: z.object({
        nearMeters: z.number().nonnegative().optional(),
        farMeters: z.number().positive().optional(),
        excludeFloor: z.boolean().optional(),
    }).optional(),
});
export type PrevisShotInput = z.input<typeof previsShotInputSchema>;

/** 新しいショットの既定のカメラ。立った人物の目線の高さから原点を向く */
const defaultShotCamera: z.infer<typeof previsCameraSchema> = {
    position: [0, 1.45, 4.2], target: [0, 1.2, 0], fovMm: 35, fStop: 2.8, focusDistance: 4.2, bokehStrength: 1,
    exposureEv: 0, panFocus: false, roll: 0, aspect: 16 / 9, verticalCorrection: true, clipNear: 0.05,
};
const defaultShotOutput = { width: 1920, height: 1080 };
const defaultShotDepth = { nearMeters: 0.3, farMeters: 20, excludeFloor: false };

/** renderShot の結果 */
export type PrevisRenderResult = {
    /** 作品フォルダからの相対パス */
    colorPath: string;
    depthPath: string;
    /** 作品の置き場からの相対パス (画面の配信と参照の追加に使う) */
    colorRootPath: string;
    depthRootPath: string;
    revision: number;
    signature: string;
    /** 同じ設定の既存の成果物を返したか */
    isReused: boolean;
    /** ショットの outputs を今回の成果物へ更新したか (描画中にショットが変わっていれば更新しない) */
    isShotUpdated: boolean;
};

/**
 * キーの順序に依存しない JSON 文字列を作る (シグネチャの計算用)
 *
 * @param value 対象の値
 * @returns キーを並べ替えた JSON 文字列
 */
function canonicalJSON(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined)
            .map((key) => `${JSON.stringify(key)}:${canonicalJSON((value as Record<string, unknown>)[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

/**
 * 書き出しのファイル名に使えるよう、人が付けた名前のファイル名に使えない文字を置き換える
 *
 * @param name 人が付けた名前
 * @returns ファイル名に使える名前 (使えなければ undefined)
 */
function fileNamePart(name: string): string | undefined {
    // 制御文字を含む名前は validateName が拒否するので、呼び出し元が ID などの別の名前へ切り替える
    const replaced = name.replace(/[<>:"/\\|?*\s]+/g, '_').replace(/[._]+$/, '');
    try { return validateName(replaced); }
    catch { return undefined; }
}

/** 3D プリビズのワールド・キャラクター・ショットの正本を読み書きし、ショットを描画する。画面の action と MCP が共有する。 */
export class PrevisStudio {
    // 同じショットを同じ設定で同時に描画しないよう、進行中の描画を共有する
    private readonly inFlight = new Map<string, Promise<PrevisRenderResult>>();

    /**
     * @param operations プロセスで共有する操作層
     * @param renderer ショットの描画処理 (省略時はリーダーの previs 専用タブへジョブを渡す)
     */
    constructor(
        private readonly operations: Operations,
        private readonly renderer: PrevisRenderer = (spec, signal) => requestPrevisRender(operations.dataDirectory, spec, signal),
    ) {}

    /**
     * 作品 ID から作品と絶対パスを求める
     *
     * @param projectID 作品 ID
     * @returns 作品の情報と絶対パス
     */
    private async project(projectID: string): Promise<{ project: ProjectEntry; directory: string }> {
        const project = (await this.operations.listProjects()).projects.find((entry) => entry.id === projectID);
        if (!project) throw new Error('作品が見つかりません。');
        return { project, directory: await resolveInside(this.operations.config.projectsRoot, project.path) };
    }

    /**
     * 作品の 3D ワールドを一覧する。
     * 手で複製して id が重複したワールドも一覧には出し、duplicateIdFolders で重複を示す (操作は readWorld などが拒否する)。
     *
     * @param projectID 作品 ID
     * @returns World.json を持つワールドの一覧
     */
    async listWorlds(projectID: string): Promise<WorldEntry[]> {
        const { directory } = await this.project(projectID);
        const worldsDirectory = await resolveInside(directory, worldsPath);
        const worlds: WorldEntry[] = [];
        let vconOverrides: World['characterOverrides'] | undefined;
        for (const folder of await this.subdirectories(worldsDirectory)) {
            const filePath = await resolveInside(directory, `${worldsPath}/${folder}/World.json`);
            let raw: Record<string, unknown>;
            // World.json のないフォルダ (作りかけの Assets だけなど) はワールドとして扱わない
            try { raw = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>; }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            let world = worldSchema.parse(raw);
            // VCon.json の上書きをまだ取り込んでいない World.json も、初回の書き込みで取り込む値と同じ外観で描けるよう、読むときから参照する
            if (raw.characterOverrides === undefined) {
                vconOverrides ??= await this.vconCharacterOverrides(directory);
                world = { ...world, characterOverrides: vconOverrides };
            }
            worlds.push({ ...world, folder, rootPath: path.relative(this.operations.config.projectsRoot, path.dirname(filePath)).split(path.sep).join('/'), duplicateIdFolders: [] });
        }
        for (const world of worlds) world.duplicateIdFolders = worlds.filter((other) => other !== world && other.id === world.id).map((other) => other.folder);
        return worlds;
    }

    /**
     * ワールドを1つ読む。id が重複しているときは、先に見つかったフォルダを選ばずに理由付きで失敗する
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @returns ワールドとフォルダ
     */
    async readWorld(projectID: string, worldId: string): Promise<WorldEntry> {
        const matches = (await this.listWorlds(projectID)).filter((entry) => entry.id === worldId);
        if (matches.length === 0) throw new Error('ワールドが見つかりません。ワールドの一覧を読み直してください。');
        if (matches.length > 1) {
            throw new Error(`同じ id のワールドが複数のフォルダにあります (${matches.map((entry) => entry.folder).join('、')})。複製したフォルダの World.json の id を別の値に書き換えてください。`);
        }
        return matches[0];
    }

    /**
     * ワールドを保存する。id がないか見つからなければ、名前のフォルダを作って新しく保存する。
     * 既存のワールドは指定した項目だけを更新し、保存済みのショットは消さない。
     * フォルダ名は作成時の名前のまま変えない (人が付けた名前にシステムが依存しないため)。
     *
     * @param projectID 作品 ID
     * @param input 更新する項目
     * @returns 保存したワールド
     */
    async saveWorld(projectID: string, input: PrevisWorldInput): Promise<WorldEntry> {
        const parsed = previsWorldInputSchema.parse(input);
        const { directory } = await this.project(projectID);
        const worldsDirectory = await resolveInside(directory, worldsPath);
        const existing = parsed.id !== undefined ? (await this.listWorlds(projectID)).filter((entry) => entry.id === parsed.id) : [];
        if (existing.length > 0) {
            // 既定値で埋まった空の配列は「指定なし」とみなし、中身のあるショットの指定だけを拒否する
            if ((parsed.shots ?? []).length > 0) throw new Error('既存のワールドのショットはショットの保存で1つずつ更新してください。');
            return this.changeWorld(projectID, parsed.id!, (world) => {
                const { id: _id, shots: _shots, characterOverrides, ...fields } = parsed;
                const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
                const overrides = { ...world.characterOverrides };
                for (const [name, patch] of Object.entries(characterOverrides ?? {})) {
                    overrides[name] = { ...overrides[name], ...Object.fromEntries(Object.entries(characterPatchSchema.parse(patch)).filter(([, value]) => value !== undefined)) };
                }
                return worldSchema.parse({ ...world, ...defined, characterOverrides: overrides });
            });
        }
        if (parsed.name === undefined) throw new Error('新しいワールドには名前を指定してください。');
        const name = parsed.name;
        const created = await serialize(worldsDirectory, async () => {
            // ロックを待つ間に同じ id のワールドが作られていたら、新しいフォルダを作らずに既存のワールドの更新へ回す
            if (parsed.id !== undefined && (await this.listWorlds(projectID)).some((entry) => entry.id === parsed.id)) return undefined;
            const world = worldSchema.parse({ ...parsed, schemaVersion: 1, id: parsed.id ?? randomUUID(), name, characterOverrides: { ...await this.vconCharacterOverrides(directory), ...parsed.characterOverrides } });
            this.assertUniqueShotIds(world);
            // 新しいワールドは名前のフォルダを作り、同名があれば連番を付ける
            const base = validateName(name);
            await mkdir(worldsDirectory, { recursive: true });
            let folder = '';
            for (let number = 1; ; number++) {
                const candidate = base + (number === 1 ? '' : `-${String(number).padStart(2, '0')}`);
                try { await mkdir(await resolveInside(directory, `${worldsPath}/${candidate}`)); folder = candidate; break; }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
            }
            await mkdir(await resolveInside(directory, `${worldsPath}/${folder}/Assets`), { recursive: true });
            const filePath = await resolveInside(directory, `${worldsPath}/${folder}/World.json`);
            await serialize(filePath, () => writeJSON(filePath, worldSchema, world));
            this.operations.sync.notify();
            return { ...world, folder, rootPath: path.relative(this.operations.config.projectsRoot, path.dirname(filePath)).split(path.sep).join('/'), duplicateIdFolders: [] } satisfies WorldEntry;
        });
        return created ?? this.saveWorld(projectID, input);
    }

    /**
     * ショットを1つ追加するか、指定した項目だけを更新する。他のショットとワールドの配置には触れない。
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @param input ショットの内容 (id がないか見つからなければ新しいショット)
     * @returns 保存したショット
     */
    async upsertShot(projectID: string, worldId: string, input: PrevisShotInput): Promise<PrevisShot> {
        const parsed = previsShotInputSchema.parse(input);
        let saved: PrevisShot | undefined;
        await this.changeWorld(projectID, worldId, (world) => {
            const index = parsed.id !== undefined ? world.shots.findIndex((shot) => shot.id === parsed.id) : -1;
            const current = index >= 0 ? world.shots[index] : undefined;
            // 自動で付ける ID は削除したショットと重ならない UUID にし、書き出した画像の来歴が別のショットを指さないようにする
            const id = parsed.id ?? randomUUID();
            const next = previsShotSchema.parse({
                id,
                name: parsed.name ?? current?.name ?? this.nextShotName(world),
                camera: { ...(current?.camera ?? defaultShotCamera), ...parsed.camera },
                objects: parsed.objects ?? current?.objects ?? {},
                output: parsed.output ?? current?.output ?? defaultShotOutput,
                depth: { ...(current?.depth ?? defaultShotDepth), ...parsed.depth },
                outputs: current?.outputs,
                updatedAt: current?.updatedAt ?? new Date().toISOString(),
            });
            // 同じ内容の再送は更新日時も変えず、ファイルに触れない
            if (current !== undefined && canonicalJSON(next) === canonicalJSON(current)) {
                saved = current;
                return world;
            }
            saved = { ...next, updatedAt: new Date().toISOString() };
            const shots = [...world.shots];
            if (index >= 0) shots[index] = saved;
            else shots.push(saved);
            return { ...world, shots };
        });
        return saved!;
    }

    /**
     * ショットを World.json から外す。書き出した画像は消さない
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @param shotId ショットの id
     * @returns 外したショットと元の位置 (元に戻すときに使う)
     */
    async deleteShot(projectID: string, worldId: string, shotId: string): Promise<{ shot: PrevisShot; index: number }> {
        let removed: { shot: PrevisShot; index: number } | undefined;
        await this.changeWorld(projectID, worldId, (world) => {
            const index = world.shots.findIndex((shot) => shot.id === shotId);
            if (index < 0) throw new Error('ショットが見つかりません。ワールドを読み直してください。');
            removed = { shot: world.shots[index], index };
            return { ...world, shots: world.shots.filter((shot) => shot.id !== shotId) };
        });
        return removed!;
    }

    /**
     * deleteShot で外したショットを元の位置へ戻す
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @param shot 外したショット
     * @param index 元の位置
     * @returns 戻したショット
     */
    async restoreShot(projectID: string, worldId: string, shot: PrevisShot, index: number): Promise<PrevisShot> {
        const valid = previsShotSchema.parse(shot);
        await this.changeWorld(projectID, worldId, (world) => {
            if (world.shots.some((item) => item.id === valid.id)) throw new Error('同じ id のショットがすでにあります。');
            const shots = [...world.shots];
            shots.splice(Math.min(Math.max(index, 0), shots.length), 0, valid);
            return { ...world, shots };
        });
        return valid;
    }

    /**
     * ショットをカラー画像と深度画像に描画し、03_Previs/Exports/ へリビジョン付きの名前で書き出す。
     * 同じ設定 (シグネチャ) の成果物が残っていれば描画せずにそれを返し、force のときは描画し直す。
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @param shotId ショットの id
     * @param options force で同じ設定でも描画し直す。signal で待つのをやめる
     * @returns 書き出した (または使い回した) 画像
     */
    async renderShot(projectID: string, worldId: string, shotId: string, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<PrevisRenderResult> {
        const { directory } = await this.project(projectID);
        const entry = await this.readWorld(projectID, worldId);
        const shot = entry.shots.find((item) => item.id === shotId);
        if (!shot) throw new Error('ショットが見つかりません。ワールドを読み直してください。');
        const characters = await this.resolveCharacters(entry);
        const signature = await this.signature(directory, entry, shot, characters);
        const key = [projectID, worldId, shotId, signature, options.force === true].join('\n');
        const running = this.inFlight.get(key);
        if (running) return running;
        const job = (async () => {
            if (options.force !== true) {
                const reused = await this.findRendered(directory, entry.id, shot.id, signature);
                if (reused) {
                    const isShotUpdated = await this.recordOutputs(projectID, worldId, shotId, signature, reused);
                    return { ...reused, isReused: true, isShotUpdated };
                }
            }
            const spec: PrevisCaptureSpec = {
                world: {
                    id: entry.id, name: entry.name, description: entry.description, rootPath: entry.rootPath, ambientLight: entry.ambientLight,
                    sunDirection: entry.sunDirection, defaultOverrideColor: entry.defaultOverrideColor, useFlatPrevisShading: entry.useFlatPrevisShading,
                    objects: entry.objects, characters: entry.characters,
                },
                characters,
                assetBaseUrl: `/api/files/${entry.rootPath.split('/').map(encodeURIComponent).join('/')}/`,
                shot: { camera: shot.camera, objects: shot.objects, output: shot.output, depth: shot.depth },
            };
            const rendered = await this.renderer(spec, options.signal);
            const written = await this.writeOutputs(directory, entry, shot, signature, rendered);
            const isShotUpdated = await this.recordOutputs(projectID, worldId, shotId, signature, written);
            return { ...written, isReused: false, isShotUpdated };
        })();
        this.inFlight.set(key, job);
        try { return await job; }
        finally { this.inFlight.delete(key); }
    }

    /**
     * ワールドに登場するキャラクターの外観を、共有ライブラリの Character.json とワールドの上書きから解決する
     *
     * @param world ワールド
     * @returns キャラクター名ごとの外観
     */
    async resolveCharacters(world: Pick<World, 'characters' | 'characterOverrides'>): Promise<ResolvedCharacter[]> {
        const names = [...new Set(world.characters.map((character) => character.characterName))];
        return Promise.all(names.map(async (name) => {
            let base: Character;
            // フォルダ名に使えない名前のキャラクターは共有ライブラリにないので、既定の外観で描く
            try { base = await this.readCharacter(name); }
            catch { base = characterSchema.parse({ schemaVersion: 1, name }); }
            const patch = Object.fromEntries(Object.entries(world.characterOverrides[name] ?? {}).filter(([, value]) => value !== undefined));
            const resolved = { ...base, ...patch };
            return { name, heightCm: resolved.heightCm, headRatio: resolved.headRatio, color: resolved.color, description: resolved.description };
        }));
    }

    /**
     * 共有ライブラリのキャラクターを一覧する。Character.json がないキャラクターは既定値で返す
     *
     * @returns キャラクターの一覧
     */
    async listCharacters(): Promise<CharacterEntry[]> {
        const characters: CharacterEntry[] = [];
        for (const folder of await this.subdirectories(path.join(this.operations.config.projectsRoot, charactersPath))) characters.push(await this.readCharacter(folder));
        return characters;
    }

    /**
     * キャラクターを1人読む。フォルダ名を名前の正とする
     *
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

    /**
     * キャラクターの設定を保存する。フォルダがなければ作る
     *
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

    /**
     * 書き出した画像の来歴から、その画像を描いたワールドとショットを引く
     *
     * @param projectID 作品 ID
     * @param imagePath 03_Previs/Exports/ の画像の、作品フォルダからの相対パス
     * @returns ワールドとショットの id (来歴がなければ undefined)
     */
    async findShotByExport(projectID: string, imagePath: string): Promise<{ worldId: string; shotId: string } | undefined> {
        const { directory } = await this.project(projectID);
        const exportsDirectory = await resolveInside(directory, exportsPath);
        const filePath = await resolveInside(directory, imagePath);
        if (path.dirname(filePath) !== exportsDirectory) return undefined;
        const folder = await this.readExportsFolder(exportsDirectory);
        let identity;
        try { identity = await identify(filePath); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
        const record = folder.files.find((file) => file.derivedFrom?.tool === 'previs' && sameFile(file.identity, identity));
        const settings = z.object({ worldId: z.string(), shotId: z.string() }).safeParse(record?.derivedFrom?.settings);
        return settings.success ? settings.data : undefined;
    }

    /**
     * id のワールドの World.json をロック内で読み、変更して書き戻す。
     * VCon.json から作品別のキャラクターの上書きを取り込む前の World.json は、初回の書き込みで取り込む。
     *
     * @param projectID 作品 ID
     * @param worldId World.json の id
     * @param change 現在のワールドから次のワールドを作る処理 (変えなければ同じものを返す)
     * @returns 書き込んだワールド
     */
    private async changeWorld(projectID: string, worldId: string, change: (world: World) => World): Promise<WorldEntry> {
        const { directory } = await this.project(projectID);
        const entry = await this.readWorld(projectID, worldId);
        const filePath = await resolveInside(directory, `${worldsPath}/${entry.folder}/World.json`);
        return serialize(filePath, async () => {
            const raw = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
            const current = worldSchema.parse(raw);
            // ロックを取る前にフォルダの World.json が書き換えられていたら、別のワールドを更新しない
            if (current.id !== worldId) throw new Error('ワールドの id が変わりました。ワールドの一覧を読み直してください。');
            this.assertUniqueShotIds(current);
            const before = canonicalJSON(current);
            const base = raw.characterOverrides === undefined ? { ...current, characterOverrides: await this.vconCharacterOverrides(directory) } : current;
            const next = worldSchema.parse(change(base));
            this.assertUniqueShotIds(next);
            // 変化がなければファイルに触れない
            if (canonicalJSON(next) !== before) {
                await writeJSON(filePath, worldSchema, next);
                this.operations.sync.notify();
            }
            return { ...next, folder: entry.folder, rootPath: entry.rootPath, duplicateIdFolders: [] };
        });
    }

    /**
     * ショットの id の重複を拒否する (手で編集した World.json で、別のショットを上書きしないため)
     *
     * @param world 検査するワールド
     */
    private assertUniqueShotIds(world: World): void {
        const ids = world.shots.map((shot) => shot.id);
        const duplicated = ids.find((id, index) => ids.indexOf(id) !== index);
        if (duplicated !== undefined) throw new Error(`ワールドのショットの id「${duplicated}」が重複しています。World.json の id を別の値に書き換えてください。`);
    }

    /**
     * 新しいショットの表示名を、ワールドの「Shot NN」のうち最大の番号の次で作る
     *
     * @param world ワールド
     * @returns 新しいショットの表示名
     */
    private nextShotName(world: World): string {
        const numbers = world.shots.map((shot) => Number(/^Shot (\d+)$/.exec(shot.name)?.[1] ?? 0));
        return `Shot ${String(Math.max(world.shots.length, ...numbers) + 1).padStart(2, '0')}`;
    }

    /**
     * VCon.json に保存された作品別のキャラクターの上書きを読む (ワールドがまだ取り込んでいないときだけ使う)
     *
     * @param directory 作品フォルダの絶対パス
     * @returns キャラクター名ごとの上書き
     */
    private async vconCharacterOverrides(directory: string): Promise<World['characterOverrides']> {
        try {
            const vcon = JSON.parse(await readFile(await resolveInside(directory, vconPath), 'utf8')) as { characterOverrides?: unknown };
            return z.record(z.string(), characterPatchSchema).catch({}).parse(vcon.characterOverrides ?? {});
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
            throw error;
        }
    }

    /**
     * 描画の結果を決める入力 (ワールドの空間・ショット・キャラクターの外観・.glb の中身・描画の版) からシグネチャを作る
     *
     * @param directory 作品フォルダの絶対パス
     * @param world ワールド
     * @param shot ショット
     * @param characters 解決済みのキャラクターの外観
     * @returns 16 桁の16進数のシグネチャ
     */
    private async signature(directory: string, world: WorldEntry, shot: PrevisShot, characters: ResolvedCharacter[]): Promise<string> {
        const missing: string[] = [];
        const assets: { path: string; size: number; fingerprint: string }[] = [];
        for (const object of world.objects) {
            if (object.kind !== 'glb' || object.assetPath === undefined) continue;
            try {
                const identity = await identify(await resolveInside(directory, `${worldsPath}/${world.folder}/${object.assetPath}`));
                assets.push({ path: object.assetPath, size: identity.size, fingerprint: identity.fingerprint });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                missing.push(object.assetPath);
            }
        }
        // 代わりの箱で描いた画像を成功として残さないよう、欠けた .glb があれば描画を始めない
        if (missing.length > 0) throw new Error(`ワールドの .glb が見つかりません (${[...new Set(missing)].join('、')})。${worldsPath}/${world.folder}/ に置いてから撮影してください。`);
        // 名前・説明・ショット一覧と、描画の結果に関わらない置き場所の情報は含めない
        const { shots: _shots, name: _name, description: _description, folder: _folder, rootPath: _rootPath, duplicateIdFolders: _duplicates, schemaVersion: _version, ...space } = world;
        const payload = {
            version: PREVIS_RENDER_VERSION, space, characters: [...characters].sort((left, right) => left.name.localeCompare(right.name)), assets,
            shot: { camera: shot.camera, objects: shot.objects, output: shot.output, depth: shot.depth },
        };
        return createHash('sha256').update(canonicalJSON(payload)).digest('hex').slice(0, 16);
    }

    /**
     * 03_Previs/Exports/ の来歴を読む。なければ空の来歴を返す
     *
     * @param exportsDirectory 03_Previs/Exports/ の絶対パス
     * @returns 来歴
     */
    private async readExportsFolder(exportsDirectory: string): Promise<z.infer<typeof folderSchema>> {
        try { return await readJSON(path.join(exportsDirectory, 'R2VStation.Folder.json'), folderSchema); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            return folderSchema.parse({ schemaVersion: 1, files: [] });
        }
    }

    /**
     * 同じシグネチャで描いたカラーと深度の画像が、記録どおりの実体のまま揃って残っていれば返す
     *
     * @param directory 作品フォルダの絶対パス
     * @param worldId ワールドの id
     * @param shotId ショットの id
     * @param signature 描画のシグネチャ
     * @returns 残っている画像 (なければ undefined)
     */
    private async findRendered(directory: string, worldId: string, shotId: string, signature: string): Promise<Omit<PrevisRenderResult, 'isReused' | 'isShotUpdated'> | undefined> {
        const exportsDirectory = await resolveInside(directory, exportsPath);
        const folder = await this.readExportsFolder(exportsDirectory);
        // contentHash は書き出した時点のファイル全体の SHA-256 (これを持たない記録は使い回さない)
        const settingsSchema = z.object({ worldId: z.string(), shotId: z.string(), revision: z.number(), signature: z.string(), kind: z.enum(['color', 'depth']), contentHash: z.string() });
        const records = folder.files.flatMap((file) => {
            const settings = file.derivedFrom?.tool === 'previs' ? settingsSchema.safeParse(file.derivedFrom.settings) : undefined;
            return settings?.success === true && settings.data.worldId === worldId && settings.data.shotId === shotId && settings.data.signature === signature ? [{ file, settings: settings.data }] : [];
        });
        // 新しいリビジョンから順に、カラーと深度の両方が書き出した時点の内容のまま残っている組を探す
        for (const color of records.filter((record) => record.settings.kind === 'color').sort((left, right) => right.settings.revision - left.settings.revision)) {
            const depth = records.find((record) => record.settings.kind === 'depth' && record.settings.revision === color.settings.revision);
            if (!depth) continue;
            let isIntact = true;
            for (const record of [color, depth]) {
                // identify の指紋はファイルの一部しか読まず、更新日時とサイズが同じなら前回の値を返すため、中身の上書きを見逃さないようファイル全体を照合する
                try {
                    isIntact &&= createHash('sha256').update(await readFile(path.join(exportsDirectory, record.file.name))).digest('hex') === record.settings.contentHash;
                }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    isIntact = false;
                }
            }
            if (!isIntact) continue;
            return this.outputPaths(directory, color.file.name, depth.file.name, color.settings.revision, signature);
        }
        return undefined;
    }

    /**
     * 書き出した画像の、作品フォルダと作品の置き場からの相対パスを組み立てる
     *
     * @param directory 作品フォルダの絶対パス
     * @param colorName カラー画像のファイル名
     * @param depthName 深度画像のファイル名
     * @param revision リビジョン
     * @param signature 描画のシグネチャ
     * @returns 画像のパスとリビジョン
     */
    private outputPaths(directory: string, colorName: string, depthName: string, revision: number, signature: string): Omit<PrevisRenderResult, 'isReused' | 'isShotUpdated'> {
        const projectPath = path.relative(this.operations.config.projectsRoot, directory).split(path.sep).join('/');
        return {
            colorPath: `${exportsPath}/${colorName}`, depthPath: `${exportsPath}/${depthName}`,
            colorRootPath: `${projectPath}/${exportsPath}/${colorName}`, depthRootPath: `${projectPath}/${exportsPath}/${depthName}`,
            revision, signature,
        };
    }

    /**
     * カラーと深度の画像を、両方を一時ファイルに書き終えてから次のリビジョンの名前で公開し、来歴を記録する。
     * 既存のリビジョンの画像は上書きしない (過去のテイクや編集ソフトが参照している構図を差し替えないため)。
     *
     * @param directory 作品フォルダの絶対パス
     * @param world ワールド
     * @param shot ショット
     * @param signature 描画のシグネチャ
     * @param rendered 描画した画像
     * @returns 書き出した画像
     */
    private async writeOutputs(directory: string, world: WorldEntry, shot: PrevisShot, signature: string, rendered: { color: Buffer; depth: Buffer }): Promise<Omit<PrevisRenderResult, 'isReused' | 'isShotUpdated'>> {
        const exportsDirectory = await resolveInside(directory, exportsPath);
        await mkdir(exportsDirectory, { recursive: true });
        const metadataPath = path.join(exportsDirectory, 'R2VStation.Folder.json');
        const worldFile = await resolveInside(directory, `${worldsPath}/${world.folder}/World.json`);
        const base = `${fileNamePart(world.folder) ?? 'World'}_${fileNamePart(shot.name) ?? fileNamePart(shot.id) ?? 'Shot'}`;
        return serialize(metadataPath, async () => {
            const folder = await this.readExportsFolder(exportsDirectory);
            // 来歴とファイル名の両方から、このショットの最大のリビジョンを求める (来歴を消した場合や同名の手置きファイルも避ける)
            let revision = 0;
            for (const file of folder.files) {
                const settings = file.derivedFrom?.tool === 'previs' ? file.derivedFrom.settings : undefined;
                if (settings?.worldId === world.id && settings.shotId === shot.id && typeof settings.revision === 'number') revision = Math.max(revision, settings.revision);
            }
            const namePattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_r(\\d+)(?:_depth)?\\.png$`, 'i');
            for (const name of await readdir(exportsDirectory)) revision = Math.max(revision, Number(namePattern.exec(name)?.[1] ?? 0));
            // .r2vtmp- で始まる一時ファイルは追随の対象外なので、書きかけの画像を素材として拾われない
            const temporaryColor = path.join(exportsDirectory, `.r2vtmp-previs-${randomUUID()}.png`);
            const temporaryDepth = path.join(exportsDirectory, `.r2vtmp-previs-${randomUUID()}.png`);
            let colorName = '';
            let depthName = '';
            try {
                await replaceFile(temporaryColor, rendered.color);
                await replaceFile(temporaryDepth, rendered.depth);
                // 両方の名前を排他的に確保できたリビジョンで公開する
                for (;;) {
                    revision += 1;
                    const stem = `${base}_r${String(revision).padStart(2, '0')}`;
                    try { await link(temporaryColor, path.join(exportsDirectory, `${stem}.png`)); }
                    catch (error) {
                        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
                        throw error;
                    }
                    try { await link(temporaryDepth, path.join(exportsDirectory, `${stem}_depth.png`)); }
                    catch (error) {
                        await unlink(path.join(exportsDirectory, `${stem}.png`));
                        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
                        throw error;
                    }
                    colorName = `${stem}.png`;
                    depthName = `${stem}_depth.png`;
                    break;
                }
            } finally {
                await Promise.all([temporaryColor, temporaryDepth].map((filePath) => unlink(filePath).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== 'ENOENT') throw error;
                })));
            }
            const colorPath = path.join(exportsDirectory, colorName);
            const depthPath = path.join(exportsDirectory, depthName);
            try {
                const source = { identity: await identify(worldFile), name: 'World.json' };
                const createdAt = new Date().toISOString();
                for (const [name, filePath, kind, data] of [[colorName, colorPath, 'color', rendered.color], [depthName, depthPath, 'depth', rendered.depth]] as const) {
                    const contentHash = createHash('sha256').update(data).digest('hex');
                    folder.files.push({
                        name, identity: await identify(filePath),
                        derivedFrom: { ...source, tool: 'previs', settings: { worldId: world.id, shotId: shot.id, revision, signature, kind, contentHash }, createdAt },
                    });
                }
                await writeJSON(metadataPath, folderSchema, folder);
            } catch (error) {
                // 来歴を書けなかった画像は、ほかの素材の保存と同じくごみ箱へ送る
                await recycle([colorPath, depthPath]);
                throw error;
            }
            this.operations.sync.notify();
            return this.outputPaths(directory, colorName, depthName, revision, signature);
        });
    }

    /**
     * 描画を終えた時点でショットの設定が描画時と同じなら、ショットの outputs を今回の画像へ更新する
     *
     * @param projectID 作品 ID
     * @param worldId ワールドの id
     * @param shotId ショットの id
     * @param signature 描画に使ったシグネチャ
     * @param written 書き出した画像
     * @returns outputs を更新したか
     */
    private async recordOutputs(projectID: string, worldId: string, shotId: string, signature: string, written: Omit<PrevisRenderResult, 'isReused' | 'isShotUpdated'>): Promise<boolean> {
        const { directory } = await this.project(projectID);
        let isUpdated = false;
        let currentSignature: string | undefined;
        // シグネチャは .glb やキャラクターの読み込みを伴うので、ロックの外で今の設定から計算し直す
        const entry = await this.readWorld(projectID, worldId);
        const shot = entry.shots.find((item) => item.id === shotId);
        if (shot) currentSignature = await this.signature(directory, entry, shot, await this.resolveCharacters(entry));
        if (currentSignature !== signature) return false;
        await this.changeWorld(projectID, worldId, (world) => {
            const index = world.shots.findIndex((item) => item.id === shotId);
            // 計算し直した後にショットが書き換えられていたら、古い画像を最新として記録しない
            if (index < 0 || canonicalJSON(world.shots[index].camera) !== canonicalJSON(shot!.camera) || canonicalJSON(world.shots[index].objects) !== canonicalJSON(shot!.objects)
                || canonicalJSON(world.shots[index].output) !== canonicalJSON(shot!.output) || canonicalJSON(world.shots[index].depth) !== canonicalJSON(shot!.depth)) return world;
            if (world.shots[index].outputs?.signature === signature && world.shots[index].outputs?.revision === written.revision) {
                isUpdated = true;
                return world;
            }
            const shots = [...world.shots];
            shots[index] = { ...shots[index], outputs: { colorPath: written.colorPath, depthPath: written.depthPath, revision: written.revision, signature, renderedAt: new Date().toISOString() } };
            isUpdated = true;
            return { ...world, shots };
        });
        return isUpdated;
    }

    /**
     * フォルダ直下のフォルダ名を返す。フォルダがなければ空
     *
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
}

const studios = new WeakMap<Operations, PrevisStudio>();

/**
 * プロセスで共有する操作層に対応する PrevisStudio を返す (画面の action・MCP・Vコンテで同じものを使う)
 *
 * @param operations プロセスで共有する操作層
 * @returns 3D プリビズの操作層
 */
export function previsStudioFor(operations: Operations): PrevisStudio {
    let studio = studios.get(operations);
    if (!studio) {
        studio = new PrevisStudio(operations);
        studios.set(operations, studio);
    }
    return studio;
}
