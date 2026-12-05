import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { configSchema } from '~/.server/config';
import { Operations } from '~/.server/operations';
import { vconSchema } from '~/.server/schema';
import { FileSync } from '~/.server/sync';
import { exportVConToYmmp, timeSpan } from '~/.server/ymmp';
import {
    accommodateCutsForVideoItems,
    findActiveVideoItemAtLocalSec,
    splitCutIntervalsByVideoItems,
    splitVideoItemAtLocalSec,
    trimVideoItemLeft,
    trimVideoItemRight,
} from '~/utils/vconVideoItems';

import { createTempDirectory } from '../helpers/temp';

/** UTF-8 BOM 付き .ymmp バッファを JSON オブジェクトとして読む。
 * @param buffer 書き出された .ymmp バイト列
 * @returns パース済みのプロジェクトオブジェクト
 */
function parseYmmpBuffer(buffer: Buffer): {
    FilePath: string;
    Timelines: {
        VideoInfo: { FPS: number; Width: number; Height: number };
        Items: Record<string, unknown>[];
        LayerSettings: { Items: { Layer: number; Label: string | null }[] };
        Length: number;
        MaxLayer: number;
    }[];
} {
    expect(buffer[0]).toBe(0xef);
    expect(buffer[1]).toBe(0xbb);
    expect(buffer[2]).toBe(0xbf);
    return JSON.parse(buffer.subarray(3).toString('utf8'));
}

describe('Vコンテの完成動画アイテム・自動カット伸長・YMM4 書き出し', () => {
    it('videoItems を持たない従来の VCon.json を後方互換で読み込める', () => {
        const legacy = {
            schemaVersion: 1 as const,
            fps: 24,
            resolution: { width: 1280, height: 720 },
            cuts: [
                {
                    id: 'cut-1',
                    title: 'カット 1',
                    durationSec: 3,
                    mode: 'video' as const,
                    videoSource: {
                        filePath: '04_Media/Generated/Videos/SessionA/Take01.mp4',
                        inSec: 0.5,
                        outSec: 3.5,
                        muted: false,
                    },
                },
            ],
        };
        const parsed = vconSchema.parse(legacy);
        expect(parsed.videoItems).toEqual([]);
        expect(parsed.cuts[0].videoSource?.inSec).toBe(0.5);
        expect(parsed.cuts[0].videoSource?.outSec).toBe(3.5);
    });

    it('不正な切り出し範囲や重複 ID の完成動画アイテムをスキーマで拒否する', () => {
        expect(() => vconSchema.parse({
            schemaVersion: 1,
            cuts: [{ id: 'cut-1', durationSec: 3 }],
            videoItems: [{
                id: 'vid-1',
                cutId: 'cut-1',
                filePath: '04_Media/Generated/Videos/SessionA/Take01.mp4',
                inSec: 3,
                outSec: 2,
            }],
        })).toThrow();

        expect(() => vconSchema.parse({
            schemaVersion: 1,
            cuts: [{ id: 'cut-1', durationSec: 3 }],
            videoItems: [
                { id: 'dup', cutId: 'cut-1', filePath: '04_Media/Camera/a.mp4', inSec: 0, outSec: 1 },
                { id: 'dup', cutId: 'cut-1', filePath: '04_Media/Camera/b.mp4', inSec: 0, outSec: 1 },
            ],
        })).toThrow();
    });

    it('完成動画アイテムが所属カットより長い場合は所属カットの後ろを自動で引き伸ばす', () => {
        const cuts = [
            { id: 'cut-1', durationSec: 3 },
            { id: 'cut-2', durationSec: 4 },
        ];
        const videoItems = [
            { id: 'vid-1', cutId: 'cut-1', offsetInCutSec: 0, inSec: 1.0, outSec: 6.5 },
            { id: 'vid-2', cutId: 'cut-2', offsetInCutSec: 0.5, inSec: 0, outSec: 2.0 },
            { id: 'vid-orphan', cutId: 'cut-missing', offsetInCutSec: 0, inSec: 0, outSec: 5.0 },
        ];
        const result = accommodateCutsForVideoItems(cuts, videoItems);
        expect(result.cuts[0].durationSec).toBeCloseTo(5.5, 4);
        // 短いアイテムではカットを縮めず元の尺を維持する
        expect(result.cuts[1].durationSec).toBe(4);
        expect(result.extendedCutIds).toEqual(['cut-1']);
        // 存在しないカットに属するアイテムは取り除かれる
        expect(result.videoItems.map((item) => item.id)).toEqual(['vid-1', 'vid-2']);
    });

    it('左右トリムと分割で切り出し範囲 (inSec/outSec) と所属カット長を正確に更新できる', () => {
        const baseItem = {
            id: 'vid-1',
            cutId: 'cut-1',
            offsetInCutSec: 1.0,
            inSec: 2.0,
            outSec: 6.0,
            sourceDurationSec: 8.0,
        };

        // 左端を +0.5s 右へドラッグすると、offsetInCutSec と inSec が揃って +0.5s 移動する
        const leftTrimmed = trimVideoItemLeft(baseItem, 0.5);
        expect(leftTrimmed.offsetInCutSec).toBeCloseTo(1.5, 4);
        expect(leftTrimmed.inSec).toBeCloseTo(2.5, 4);

        // 左端を限界以上に左へ引いても offsetInCutSec=0 未満にはならない
        const leftClamped = trimVideoItemLeft(baseItem, -5.0);
        expect(leftClamped.offsetInCutSec).toBe(0);
        expect(leftClamped.inSec).toBeCloseTo(1.0, 4);

        // 右端を +5.0s 伸ばしても sourceDurationSec (8.0s) でクランプされ、所属カットは自動延長される
        const nextOut = trimVideoItemRight(baseItem, 5.0);
        expect(nextOut).toBeCloseTo(8.0, 4);
        const extended = accommodateCutsForVideoItems(
            [{ id: 'cut-1', durationSec: 4.0 }],
            [{ ...baseItem, outSec: nextOut }],
        );
        expect(extended.cuts[0].durationSec).toBeCloseTo(7.0, 4);

        // カット内 2.5s (アイテム開始から 1.5s) で分割すると前後2つに分かれる
        const split = splitVideoItemAtLocalSec(baseItem, 2.5, 'vid-2');
        expect(split).not.toBeNull();
        expect(split!.first.inSec).toBeCloseTo(2.0, 4);
        expect(split!.first.outSec).toBeCloseTo(3.5, 4);
        expect(split!.second.offsetInCutSec).toBeCloseTo(2.5, 4);
        expect(split!.second.inSec).toBeCloseTo(3.5, 4);
        expect(split!.second.outSec).toBeCloseTo(6.0, 4);
    });

    it('カット内の再生位置に応じて完成動画アイテムの切り出し位置と下絵区間を切り替えられる', () => {
        const cutItems = [
            { id: 'vid-1', cutId: 'cut-1', offsetInCutSec: 1.0, inSec: 3.0, outSec: 5.0 },
        ];
        expect(findActiveVideoItemAtLocalSec(cutItems, 0.5)).toBeNull();
        const mid = findActiveVideoItemAtLocalSec(cutItems, 2.25);
        expect(mid).not.toBeNull();
        expect(mid!.item.id).toBe('vid-1');
        expect(mid!.sourceTimeSec).toBeCloseTo(4.25, 4);
        expect(findActiveVideoItemAtLocalSec(cutItems, 3.5)).toBeNull();

        const intervals = splitCutIntervalsByVideoItems(4.0, cutItems);
        expect(intervals.map((i) => ({ start: i.startSec, end: i.endSec, id: i.item?.id ?? null, sourceIn: i.sourceInSec }))).toEqual([
            { start: 0, end: 1.0, id: null, sourceIn: 0 },
            { start: 1.0, end: 3.0, id: 'vid-1', sourceIn: 3.0 },
            { start: 3.0, end: 4.0, id: null, sourceIn: 0 },
        ]);
    });

    it('.ymmp 書き出しで完成動画アイテムの inSec・outSec・配置位置が ContentOffset・Length・Frame へ正確に反映される', async () => {
        const tempDir = await createTempDirectory('vcon-ymmp');
        const videoDir = path.join(tempDir, '04_Media/Generated/Videos/SessionA');
        const musicDir = path.join(tempDir, '04_Media/Music');
        await mkdir(videoDir, { recursive: true });
        await mkdir(musicDir, { recursive: true });
        const take1 = path.join(videoDir, 'Take01.mp4');
        const take2 = path.join(videoDir, 'Take02.mp4');
        const bgm = path.join(musicDir, 'bgm.mp3');
        await writeFile(take1, 'dummy');
        await writeFile(take2, 'dummy');
        await writeFile(bgm, 'dummy');

        const vcon = vconSchema.parse({
            schemaVersion: 1,
            fps: 24,
            resolution: { width: 1920, height: 1080 },
            audioTracks: [
                {
                    id: 'aud-1',
                    filePath: '04_Media/Music/bgm.mp3',
                    label: 'BGM',
                    startSec: 0,
                    inSec: 0,
                    outSec: 10,
                    volume: 80,
                },
            ],
            cuts: [
                { id: 'cut-1', title: 'カット1', durationSec: 4, mode: '3d' },
                { id: 'cut-2', title: 'カット2', durationSec: 3, mode: 'text', sceneDescription: '仮テキスト' },
            ],
            videoItems: [
                {
                    id: 'vid-1',
                    cutId: 'cut-1',
                    offsetInCutSec: 0.5,
                    filePath: '04_Media/Generated/Videos/SessionA/Take01.mp4',
                    inSec: 1.25,
                    outSec: 3.75,
                    muted: false,
                    volume: 90,
                },
                {
                    id: 'vid-2',
                    cutId: 'cut-2',
                    offsetInCutSec: 0,
                    filePath: '04_Media/Generated/Videos/SessionA/Take02.mp4',
                    inSec: 2.0,
                    outSec: 5.0,
                    muted: true,
                    volume: 100,
                },
            ],
        });

        const outputFile = path.join(tempDir, '01_Project/Sample_VCon.ymmp');
        const buffer = await exportVConToYmmp({ vcon, directory: tempDir, filePath: outputFile });
        const parsed = parseYmmpBuffer(buffer);
        const timeline = parsed.Timelines[0];

        expect(timeline.VideoInfo.FPS).toBe(24);
        expect(timeline.VideoInfo.Width).toBe(1920);
        expect(timeline.VideoInfo.Height).toBe(1080);

        const videoItems = timeline.Items.filter((item) => item.$type === 'YukkuriMovieMaker.Project.Items.VideoItem, YukkuriMovieMaker');
        expect(videoItems).toHaveLength(2);

        // 1件目: カット1 (0s開始) の +0.5s (= 12f) に配置、尺 2.5s (= 60f)、ContentOffset 1.25s、音量 90%
        expect(videoItems[0].FilePath).toBe(take1);
        expect(videoItems[0].Frame).toBe(12);
        expect(videoItems[0].Length).toBe(60);
        expect(videoItems[0].ContentOffset).toBe(timeSpan(1.25));
        expect((videoItems[0].Volume as { Values: { Value: number }[] }).Values[0].Value).toBe(90);

        // 2件目: カット2 (4s開始 = 96f) に配置、尺 3.0s (= 72f)、ContentOffset 2.0s、ミュートなので音量 0%
        expect(videoItems[1].FilePath).toBe(take2);
        expect(videoItems[1].Frame).toBe(96);
        expect(videoItems[1].Length).toBe(72);
        expect(videoItems[1].ContentOffset).toBe(timeSpan(2.0));
        expect((videoItems[1].Volume as { Values: { Value: number }[] }).Values[0].Value).toBe(0);

        // カット1に未カバー区間 (0〜0.5s, 3.0〜4.0s) があるため下絵レイヤー (Layer 1) が生成され、完成動画はその手前 (Layer 2) へ置かれる
        expect(videoItems[0].Layer).toBe(2);
        expect(videoItems[1].Layer).toBe(2);
    });

    it('全カットが完成動画アイテムで覆われている場合は不要な仮テキストや空レイヤーを出さずに .ymmp へ書き出す', async () => {
        const tempDir = await createTempDirectory('vcon-ymmp-full');
        const videoDir = path.join(tempDir, '04_Media/Camera');
        await mkdir(videoDir, { recursive: true });
        const clipPath = path.join(videoDir, 'clip.mp4');
        await writeFile(clipPath, 'dummy');

        const vcon = vconSchema.parse({
            schemaVersion: 1,
            fps: 24,
            resolution: { width: 1280, height: 720 },
            cuts: [{ id: 'cut-1', title: 'カット1', durationSec: 2.5, mode: '3d' }],
            videoItems: [{
                id: 'vid-1',
                cutId: 'cut-1',
                offsetInCutSec: 0,
                filePath: '04_Media/Camera/clip.mp4',
                inSec: 0.5,
                outSec: 3.0,
                muted: false,
                volume: 100,
            }],
        });

        const buffer = await exportVConToYmmp({ vcon, directory: tempDir, filePath: path.join(tempDir, '01_Project/Full.ymmp') });
        const parsed = parseYmmpBuffer(buffer);
        const timeline = parsed.Timelines[0];

        expect(timeline.Items).toHaveLength(1);
        expect(timeline.Items[0].$type).toBe('YukkuriMovieMaker.Project.Items.VideoItem, YukkuriMovieMaker');
        expect(timeline.Items[0].Layer).toBe(0);
        expect(timeline.Items[0].Frame).toBe(0);
        expect(timeline.Items[0].Length).toBe(60);
        expect(timeline.Items[0].ContentOffset).toBe(timeSpan(0.5));
        expect(timeline.LayerSettings.Items).toEqual([
            { Layer: 0, Label: '完成動画', Color: '#00FFFFFF', IsHidden: false, Volume: 0 },
        ]);
    });

    it('レガシーな cut.mode=video + cut.videoSource のみの VCon も従来通り .ymmp へ書き出せる', async () => {
        const tempDir = await createTempDirectory('vcon-ymmp-legacy');
        const videoDir = path.join(tempDir, '04_Media/Camera');
        await mkdir(videoDir, { recursive: true });
        const legacyPath = path.join(videoDir, 'legacy.mp4');
        await writeFile(legacyPath, 'dummy');

        const vcon = vconSchema.parse({
            schemaVersion: 1,
            fps: 24,
            cuts: [{
                id: 'cut-legacy',
                title: '旧動画カット',
                durationSec: 4,
                mode: 'video',
                videoSource: {
                    filePath: '04_Media/Camera/legacy.mp4',
                    inSec: 1.5,
                    outSec: 3.5,
                    muted: false,
                },
            }],
        });

        const buffer = await exportVConToYmmp({ vcon, directory: tempDir, filePath: path.join(tempDir, '01_Project/Legacy.ymmp') });
        const parsed = parseYmmpBuffer(buffer);
        const timeline = parsed.Timelines[0];
        expect(timeline.Items).toHaveLength(1);
        expect(timeline.Items[0].FilePath).toBe(legacyPath);
        expect(timeline.Items[0].ContentOffset).toBe(timeSpan(1.5));
        expect(timeline.Items[0].Length).toBe(48);
    });

    it('VConStudio の save・deleteCut・exportYmmp を通して自動カット伸長と連動削除が永続化される', async () => {
        const tempDir = await createTempDirectory('vcon-studio-ops');
        const projectsRoot = path.join(tempDir, 'projects');
        const dataDirectory = path.join(tempDir, 'data');
        await mkdir(projectsRoot, { recursive: true });
        await mkdir(dataDirectory, { recursive: true });
        const config = configSchema.parse({ projectsRoot });
        const sync = new FileSync(projectsRoot);
        const operations = new Operations(config, sync, dataDirectory);
        try {
            const project = await operations.createProject('Sample Project');
            const projectDir = path.join(projectsRoot, project.path);
            await mkdir(path.join(projectDir, '04_Media/Camera'), { recursive: true });
            await writeFile(path.join(projectDir, '04_Media/Camera/clip.mp4'), 'dummy-video-bytes');

            const saved = await operations.vcon.save(project.id, {
                schemaVersion: 1,
                fps: 24,
                resolution: { width: 1280, height: 720 },
                cuts: [
                    { id: 'cut-a', title: 'カット A', durationSec: 2.0, mode: '3d' },
                    { id: 'cut-b', title: 'カット B', durationSec: 3.0, mode: 'text' },
                ],
                videoItems: [
                    {
                        id: 'vid-a',
                        cutId: 'cut-a',
                        offsetInCutSec: 0,
                        filePath: '04_Media/Camera/clip.mp4',
                        inSec: 0.75,
                        outSec: 4.25,
                        muted: false,
                        volume: 100,
                    },
                ],
            });
            // 尺 3.5s の完成動画アイテムに合わせてカット A が 2.0s → 3.5s へ自動伸長されて保存される
            expect(saved.cuts[0].durationSec).toBeCloseTo(3.5, 4);
            expect(saved.videoItems[0].identity).toBeDefined();

            const exported = await operations.vcon.exportYmmp(project.id);
            const ymmpBuffer = await readFile(path.join(projectDir, exported.path));
            const ymmp = parseYmmpBuffer(ymmpBuffer);
            const exportedVideo = ymmp.Timelines[0].Items.find((item) => item.$type === 'YukkuriMovieMaker.Project.Items.VideoItem, YukkuriMovieMaker');
            expect(exportedVideo).toBeDefined();
            expect(exportedVideo!.ContentOffset).toBe(timeSpan(0.75));
            expect(exportedVideo!.Length).toBe(84);

            // カット A を削除すると所属する完成動画アイテム vid-a も同時に除去される
            const afterDelete = await operations.vcon.deleteCut(project.id, 'cut-a');
            expect(afterDelete.cuts.map((cut) => cut.id)).toEqual(['cut-b']);
            expect(afterDelete.videoItems).toEqual([]);
        } finally {
            await operations.media.release(projectsRoot);
            await sync.close();
        }
    });
});
