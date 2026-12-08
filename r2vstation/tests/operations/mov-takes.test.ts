import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';
import { expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { readJSON } from '~/.server/fs';
import { GenerationRunner } from '~/.server/generation';
import { serveFile, serveThumbnail } from '~/.server/media';
import { Operations } from '~/.server/operations';
import { sessionSchema } from '~/.server/schema';
import { FileSync } from '~/.server/sync';

import { createAnalysisQueue, runnerInternals } from '../helpers/internals';
import { createTestVideo } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';


const directory = await createTempDirectory('mov-takes');

it('MOV の取り込み予定を正本から回収し、サムネイルとタイルを生成して不採用に移せる', async () => {
    const root = path.join(directory, 'projects');
    const data = path.join(directory, 'data');
    await mkdir(root);
    const config = configSchema.parse({ projectsRoot: root });
    const sync = new FileSync(root);
    const operations = new Operations(config, sync, data);
    const runner = new GenerationRunner(operations, data);
    onTestFinished(async () => {
        await runner.close();
        operations.materials.close();
        await sync.close();
    });
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A');
    const sessionPath = path.join(root, session.path);
    const sessionFile = path.join(sessionPath, 'Session.json');
    const id = randomUUID();
    const name = 'Take01_Seedance2.5Flash.mov';
    // 生成処理は動画の形式にかかわらず一時ファイル名に .mp4 を使う
    const temporary = `.r2vtmp-${randomUUID()}.mp4`;
    const source = path.join(directory, 'sample.mov');
    await createTestVideo(source);
    await copyFile(source, path.join(sessionPath, temporary));
    const bytes = await readFile(source);
    const pendingImport = { name, temporary, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
    await operations.changeSession(project.id, session.id, (record) => {
        const engine = {
            engineId: 'runway-unlimited', model: 'seedance-2.5-flash', resolution: '720p',
            ratio: '16:9', duration: 5, generateAudio: true, draft: false,
        };
        const createdAt = new Date().toISOString();
        record.versions.push({ version: 1, createdAt, composition: { ...record.draft, engine } });
        record.takes.push({
            id, number: 1, version: 1, origin: 'generated', status: 'generating', engine, pendingImport,
            ratings: { video: null, audio: null }, memo: '', agentMemo: '', createdAt,
        });
    });
    expect((await readJSON(sessionFile, sessionSchema)).takes[0].pendingImport).toEqual(pendingImport);

    await runner.start();
    clearTimeout(runnerInternals(runner).timer);
    const entry = (await operations.listGenerationTakes())[0];
    expect(entry.take).toMatchObject({ id, status: 'completed', file: { name } });
    expect(entry.take.pendingImport).toBeUndefined();
    expect(await createAnalysisQueue(operations, data).processNext()).toBe(true);

    const { session: loaded } = await operations.readSession(project.id, session.id);
    const take = loaded.takes[0];
    const relativePath = path.join(session.path, name);
    expect(take.file?.name).toBe(name);
    const tileName = 'Take01_Seedance2.5Flash_tile.jpg';
    expect(take.tile?.name).toBe(tileName);
    const tile = await sharp(path.join(sessionPath, tileName)).metadata();
    expect(tile.format).toBe('jpeg');
    const thumbnail = await serveThumbnail(root, path.join(data, 'thumbnails'), relativePath);
    expect(thumbnail.headers.get('Content-Type')).toBe('image/jpeg');
    expect((await sharp(Buffer.from(await thumbnail.arrayBuffer())).metadata()).format).toBe('jpeg');

    const response = await serveFile(root, relativePath, new Request('http://localhost/api/files/sample', {
        headers: { Range: 'bytes=0-31' },
    }), operations.media);
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Type')).toBe('video/quicktime');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes.subarray(0, 32));

    await operations.setRejected(project.id, session.id, [id], true);
    const rejected = (await operations.readSession(project.id, session.id)).session.takes[0];
    expect(rejected).toMatchObject({
        isRejected: true, file: { name: `Rejected/${name}` }, tile: { name: `Rejected/${tileName}` },
    });
    expect(await readFile(path.join(sessionPath, 'Rejected', name))).toEqual(bytes);
});
