import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { configSchema } from '~/.server/config';
import { handleMcpRequest } from '~/.server/mcp/server';
import { Operations } from '~/.server/operations';
import { createPrevisLeaderService } from '~/.server/previs-renderer';
import { FileSync } from '~/.server/sync';

import { ffmpeg, solidPng } from '../helpers/media';
import { createTempDirectory } from '../helpers/temp';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { HeadlessBrowser } from '~/.server/headless-browser';
import type { LeaderServiceContext } from '~/.server/services';
import type { PrevisCaptureResult } from '~/previs/previs-shot';


const directory = await createTempDirectory('mcp');
/** testsrc2 の24フレームと mandelbrot の30フレームを連結し、カット境界とファイル先頭に Closed GOP の IDR を置いた 320x180・24fps の動画 */
const twoCutVideo = path.join(directory, 'two-cut.mp4');
let fixtureCount = 0;

beforeAll(async () => {
    await ffmpeg(
        '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24,trim=end_frame=24', '-f', 'lavfi', '-i', 'mandelbrot=s=320x180:r=24,trim=end_frame=30',
        '-filter_complex', '[0:v]setsar=1,format=yuv420p,setpts=PTS-STARTPTS[a];[1:v]setsar=1,format=yuv420p,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0[v]',
        '-map', '[v]', '-c:v', 'libx264', '-profile:v', 'high', '-x264-params', 'keyint=24:min-keyint=24:scenecut=0:open-gop=0:bframes=2:b-adapt=0',
        '-force_key_frames', 'expr:eq(n,0)+eq(n,24)', '-video_track_timescale', '12288', twoCutVideo,
    );
});

/** 一時作品に操作層を組み立て、2カットの動画を手動のテイクとして取り込み、参照画像を置く。
 * @returns 作品ルート・データディレクトリ・操作層・作品・セッション・テイク ID・MCP の接続
 */
async function createFixture() {
    const base = path.join(directory, String(fixtureCount++));
    const root = path.join(base, 'projects');
    const data = path.join(base, 'data');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, data);
    onTestFinished(async () => { await sync.close(); });
    const project = await operations.createProject('Sample Project');
    const session = await operations.createSession(project.id, 'Session A');
    await writeFile(path.join(root, session.path, 'Take01.mp4'), await readFile(twoCutVideo));
    await mkdir(path.join(root, project.path, '02_Reference/Look'), { recursive: true });
    await writeFile(path.join(root, project.path, '02_Reference/Look/Look A.png'), await solidPng(64, 48));
    await sync.scanProject(project.path);
    const takeID = (await operations.readSession(project.id, session.id)).session.takes[0].id;

    /** 指定したクライアント名で、HTTP サーバーを介さずに MCP のリクエスト処理へ接続する。
     * @param clientName MCP の initialize で名乗るクライアント名
     * @returns MCP クライアント
     */
    const connect = async (clientName: string) => {
        const client = new Client({ name: clientName, version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
            fetch: async (url, init) => handleMcpRequest(new Request(url, init), operations),
        }));
        onTestFinished(async () => { await client.close(); });
        return client;
    };
    return { root, data, operations, project, session, takeID, connect, ids: { projectID: project.id, sessionID: session.id } };
}

/** ツールを呼び、失敗していないことを確かめて先頭の JSON を返す。
 * @param client MCP クライアント
 * @param name ツール名
 * @param args 引数
 * @returns 先頭のテキストの JSON と、ツールの結果
 */
async function call(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    expect(result.isError, JSON.stringify(result.content[0])).toBeFalsy();
    return { json: JSON.parse((result.content[0] as { text: string }).text), result };
}

/** ツールを呼び、失敗することを確かめて理由の文字列を返す。
 * @param client MCP クライアント
 * @param name ツール名
 * @param args 引数
 * @returns 失敗の理由
 */
async function callError(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
    const result = await client.callTool({ name, arguments: args }) as CallToolResult;
    expect(result.isError).toBe(true);
    return (result.content[0] as { text: string }).text;
}

describe('MCP のツール一覧', () => {
    it('廃止したツールと封印した Vコンテのツールは一覧にも呼び出しにも出さず、初期化の説明にも書かない', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names).toEqual(expect.arrayContaining([
            'inspect_media', 'save_session_qc_criteria', 'review_take', 'get_human_calibration_examples', 'export_cuts',
            'list_previs_worlds', 'get_previs_world', 'save_previs_world', 'upsert_previs_shot', 'render_previs_shot',
        ]));
        const removed = [
            'view_media', 'rate_takes', 'save_take_memo', 'list_project_assets', 'list_worlds', 'get_world', 'save_world',
            'get_vcon', 'save_vcon', 'update_vcon_settings', 'upsert_vcon_cut', 'delete_vcon_cut', 'reorder_vcon_cuts',
            'link_cut_session', 'assign_take_to_cuts', 'export_vcon_video', 'create_session_from_vcon_range', 'export_vcon_ymmp',
            // 頻度が低く画面の操作で足りるため、ツール定義の枠を空けるよう封印したツール
            'rename_session', 'duplicate_session', 'save_reference_description', 'list_prompt_blocks', 'list_characters', 'save_character', 'resume_generation',
        ];
        expect(names.filter((name) => removed.includes(name))).toEqual([]);
        expect(await callError(client, 'rate_takes', { ...f.ids, takeIDs: [f.takeID], ratings: { video: 5 } })).toMatch(/not found/i);
        expect(client.getInstructions()).not.toMatch(/Vコンテ|view_media|rate_takes/);
        // ツールの説明にも、廃止したツールへの案内を残さない
        expect(JSON.stringify((await client.listTools()).tools)).not.toMatch(/view_media|rate_takes|save_take_memo|list_project_assets|get_vcon/);
    });

    it('ツール定義の合計は Antigravity の ACP が無効化を始める大きさに収まる', async () => {
        // agy acp は MCP のツール定義の合計が 20,000 トークンを超えると、大きいツールから順に呼べなくする (google-antigravity/antigravity-cli#1530)
        // 日本語の説明を含む UTF-8 のバイト数で、合計 18,000 バイト・1ツール 2,000 バイトを上限にする
        const f = await createFixture();
        const client = await f.connect('antigravity');
        const tools = (await client.listTools()).tools;
        const sizes = tools.map((tool) => ({ name: tool.name, bytes: Buffer.byteLength(JSON.stringify(tool)) })).sort((left, right) => right.bytes - left.bytes);
        const total = sizes.reduce((sum, item) => sum + item.bytes, 0);
        expect(tools.length).toBeLessThanOrEqual(29);
        expect(total, JSON.stringify(sizes)).toBeLessThanOrEqual(18000);
        expect(sizes[0].bytes, JSON.stringify(sizes[0])).toBeLessThanOrEqual(2000);
    });

    it('入力スキーマを軽くしたツールも、ツールの中で厳密に検証して誤った値を断る', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        expect(await callError(client, 'get_session', { projectID: 'not-a-uuid', sessionID: f.session.id })).toMatch(/UUID/);
        expect(await callError(client, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID, views: [{ type: 'motionStrip', fps: 30 }] }] })).toMatch(/items の指定が正しくありません/);
        expect(await callError(client, 'run_material_tool', { projectID: f.project.id, tool: 'image-rmbg', path: '02_Reference/Look/Look A.png', options: { strenght: 1 } })).toMatch(/使えるキー/);
        expect(await callError(client, 'get_session', { ...f.ids, status: 'finished' })).toMatch(/status の指定が正しくありません/);
        expect(await callError(client, 'run_material_tool', { projectID: f.project.id, tool: 'grid', paths: ['02_Reference/Look/Look A.png', '02_Reference/Look/Look A.png'], options: { strength: 1 } })).toMatch(/grid には指定できる設定/);
    });

    it('廃止した composition や references を渡す古い手順の呼び出しは、下書きで予約・投入せずに断る', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        const composition = (await f.operations.readSession(f.project.id, f.session.id)).session.draft;
        for (const name of ['estimate_generation', 'reserve_generation', 'submit_generation']) {
            expect(await callError(client, name, { ...f.ids, composition })).toMatch(/composition は指定できません。composition は廃止しました/);
        }
        expect(await callError(client, 'save_prompt_draft', { ...f.ids, prompt: 'A walk', references: [] })).toMatch(/references は指定できません/);
        expect(await callError(client, 'create_session', { projectID: f.project.id, composition })).toMatch(/composition は指定できません/);
        // どの呼び出しでも、予約や新しいセッションは作られていない
        const { sessions } = await f.operations.openProject(f.project.id);
        expect(sessions).toHaveLength(1);
        expect(sessions[0].takes.filter((take) => take.status === 'reserved')).toEqual([]);
    });

    it('参照画像の余白を残す下書きを保存し、見積もりだけ自動カットに戻せる', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        const engine = { ...f.session.draft.engine, shouldTrimReferenceMargins: false };
        await mkdir(path.join(f.data, 'cache'), { recursive: true });
        const today = new Date().toLocaleDateString('sv-SE');
        await writeFile(path.join(f.data, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
        await call(client, 'save_prompt_draft', { ...f.ids, engine, prompt: 'Landscape' });
        const quote = await call(client, 'estimate_generation', { ...f.ids, shouldTrimReferenceMargins: true });
        expect(quote.json).toMatchObject({ composition: { engine: { shouldTrimReferenceMargins: true } } });
        expect((await call(client, 'estimate_generation', f.ids)).json).toMatchObject({ composition: { engine: { shouldTrimReferenceMargins: false } } });
    });

    it('余白カットを直接指定して同じ画像を2回予約すると、両テイクが同じバージョンを参照する', async () => {
        const f = await createFixture();
        f.operations.config.openai.apiKey = 'mock';
        const client = await f.connect('sample-client');
        await mkdir(path.join(f.data, 'cache'), { recursive: true });
        const today = new Date().toLocaleDateString('sv-SE');
        await writeFile(path.join(f.data, 'cache/usd-jpy.json'), JSON.stringify({ rate: 150, date: today, checkedOn: today }));
        const { json: created } = await call(client, 'create_session', { projectID: f.project.id, kind: 'image', name: 'Landscape', prompt: 'Landscape' });
        const input = { projectID: f.project.id, sessionID: created.sessionID, shouldTrimReferenceMargins: false };
        await call(client, 'reserve_generation', input);
        await call(client, 'reserve_generation', input);
        const { session } = await f.operations.readSession(input.projectID, input.sessionID);
        expect(session.takes.map(take => take.version)).toEqual([1, 1]);
        expect(session.versions.map(version => version.composition.engine.shouldTrimReferenceMargins)).toEqual([false]);
    });

    it('create_session は初期のプロンプトを作成前に検証し、誤りがあれば空のセッションを残さない', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        // 参照のない新しいセッションでは @Image 1 を解決できない
        await callError(client, 'create_session', { projectID: f.project.id, name: 'Broken', prompt: '@Image 1 walks' });
        expect((await f.operations.openProject(f.project.id)).sessions.map((session) => session.name)).toEqual(['Session A']);

        const { json: created } = await call(client, 'create_session', { projectID: f.project.id, name: 'Walk', prompt: 'Character A walks' });
        const { json: session } = await call(client, 'get_session', { projectID: f.project.id, sessionID: created.sessionID, includePromptAst: true });
        expect(session.promptText).toBe('Character A walks');
        expect(session.prompt.segments).toHaveLength(1);
    });
});

describe('セッションの設計意図', () => {
    it('save_prompt_draft の designIntent で保存した設計意図を、get_session がプロンプトと検品の期待要件と一緒に返し、テイクを指定すると生成時点の版も返す', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        // 記録のないセッションへの空の設計意図は版を作らず、プロンプトだけを保存する
        expect((await call(client, 'save_prompt_draft', { ...f.ids, prompt: 'Character A looks at the sea', designIntent: '' })).json).toMatchObject({ designIntent: null });
        await call(client, 'save_session_qc_criteria', { ...f.ids, mustHavePositive: ['Character A looks at the sea'] });
        // 設計意図だけを渡すと、下書きのプロンプトを変えずに設計意図だけを保存する
        const { json: saved } = await call(client, 'save_prompt_draft', { ...f.ids, designIntent: 'Quiet wonder rather than surprise.' });
        expect(saved.designIntent).toEqual({ version: 1, isFrozen: false, versionCount: 1 });

        // limit: 0 でもテイクを省いて、プロンプト・設計意図・検品の期待要件を一度に読める
        const { json: overview } = await call(client, 'get_session', { ...f.ids, limit: 0 });
        expect(overview).toMatchObject({
            promptText: 'Character A looks at the sea',
            designIntent: { version: 1, isFrozen: false, updatedVia: 'mcp', text: 'Quiet wonder rather than surprise.' },
            qcCriteria: { version: 1, mustHavePositive: ['Character A looks at the sea'] },
        });
        expect(overview).not.toHaveProperty('designIntentVersions');

        // 生成で凍結した版をテイクが指したまま、画面から書き直すと新しい版になる
        await f.operations.changeSession(f.project.id, f.session.id, (session) => {
            session.designIntent!.versions[0].isFrozen = true;
            session.takes[0].designIntentVersion = 1;
        });
        await f.operations.saveSessionDesignIntent(f.project.id, f.session.id, { text: 'Show the hands this time.', via: 'ui' });
        const { json: detailed } = await call(client, 'get_session', { ...f.ids, takeID: f.takeID });
        expect(detailed.designIntent).toMatchObject({ version: 2, updatedVia: 'ui', text: 'Show the hands this time.' });
        expect(detailed.takeDesignIntent).toMatchObject({ version: 1, isFrozen: true, text: 'Quiet wonder rather than surprise.' });
        expect(detailed.takes.items[0].designIntentVersion).toBe(1);
        // テイクを指定しない一覧では当時の版を重ねて返さず、版の一覧は指定したときだけ返す
        const { json: listed } = await call(client, 'get_session', { ...f.ids, includeVersionDetails: true });
        expect(listed).not.toHaveProperty('takeDesignIntent');
        expect(listed.designIntentVersions.map((version: { version: number; isFrozen: boolean }) => [version.version, version.isFrozen])).toEqual([[1, true], [2, false]]);
    });
});

describe('カット単位の検品と AI の評価の記録', () => {
    it('inspect_media がカットをその場で解析して原寸の代表フレームと review_take の照合値を返し、review_take は人間の評価に触れずに AI の合議評価を記録する', async () => {
        const f = await createFixture();
        const codex = await f.connect('codex-mcp-client');

        const { json: criteria } = await call(codex, 'save_session_qc_criteria', { ...f.ids, mustHavePositive: ['Character A walks'], mustAvoidNegative: ['Extra fingers'] });
        expect(criteria).toMatchObject({ version: 1, isFrozen: false });

        // 解析前のテイクは、検品で解析されるまで pending と示す
        let { json: session } = await call(codex, 'get_session', f.ids);
        expect(session.takes.items[0]).toMatchObject({ id: f.takeID, cutsStatus: 'pending' });
        expect(session.takes.items[0].cuts).toBeUndefined();
        expect(session.qcCriteria).toMatchObject({ version: 1, mustHavePositive: ['Character A walks'] });
        // 版の一覧と PromptDoc は指定したときだけ返す
        expect(session).not.toHaveProperty('versions');
        expect(session).not.toHaveProperty('prompt');

        const { json: manifest, result: inspected } = await call(codex, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID }], includeVideoResource: true });
        const images = inspected.content.filter((block) => block.type === 'image');
        // 各カットの中央のフレームを、縮小せずに1枚ずつ返す
        expect(images).toHaveLength(2);
        for (const image of images) expect(await sharp(Buffer.from(image.data, 'base64')).metadata()).toMatchObject({ width: 320, height: 180 });
        // 動画を視聴できない Codex には動画を返さず、理由を警告に載せる
        expect(inspected.content.some((block) => block.type === 'resource')).toBe(false);
        expect(manifest.warnings).toEqual([expect.stringContaining('codex-mcp-client')]);
        const target = manifest.reviewTargets[0];
        expect(target).toMatchObject({ takeID: f.takeID, qcCriteriaVersion: 1, cutSignature: ['cut-0:0-24', 'cut-24:24-54'] });
        expect(target.cuts.map((cut: { number: number; id: string }) => [cut.number, cut.id])).toEqual([[1, 'cut-0'], [2, 'cut-24']]);

        // 動画を視聴できるクライアントには、同じ指定で動画そのものを返す
        const videoClient = await f.connect('antigravity');
        const { result: withVideo } = await call(videoClient, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID }], includeVideoResource: true });
        expect(withVideo.content.find((block) => block.type === 'resource')).toMatchObject({ resource: { mimeType: 'video/mp4' } });

        // 人間の評価・メモ・未確認の印を先に付けておき、AI の記録で変わらないことを確かめる
        await f.operations.rateCuts(f.project.id, f.session.id, [{ takeId: f.takeID, cutId: 'cut-0' }], 3);
        await f.operations.saveCutMemo(f.project.id, f.session.id, f.takeID, 'cut-24', 'Hand breaks at the start');
        await f.operations.saveTakeMemo(f.project.id, f.session.id, f.takeID, 'Human note');
        await f.operations.changeSession(f.project.id, f.session.id, (data) => { data.takes[0].isUnviewed = true; });
        const before = (await f.operations.readSession(f.project.id, f.session.id)).session.takes[0];

        const review = { ...f.ids, takeID: f.takeID, contentFingerprint: target.contentFingerprint, cutSignature: target.cutSignature, qcCriteriaVersion: 1 };
        await call(codex, 'review_take', { ...review, brand: 'GPT', model: 'gpt-6.2-sol', takeMemo: 'Cut 2 has extra fingers', cuts: [{ cutId: 'cut-0', gate: 'pass' }, { cutId: 'cut-24', gate: 'fatal', violations: [{ criterion: 'Extra fingers', frames: [30], note: '' }] }] });
        await call(codex, 'review_take', { ...review, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-0', rating: 4, memo: 'Strong layout' }, { cutId: 'cut-24', rating: 4 }] });
        const { json: recorded } = await call(videoClient, 'review_take', { ...review, brand: 'Gemini', model: 'gemini-4-neon', audio: 3, cuts: [{ cutId: 'cut-0', rating: 2 }, { cutId: 'cut-24', rating: 4 }] });
        // 2つのモデルの採点が2段階割れたカットは割れを示し、致命的な違反があるカットは星2を上限にする
        expect(recorded.cuts).toEqual([
            { number: 1, id: 'cut-0', agentRating: 2, hasAgentSplit: true, models: ['gpt-6.2-sol', 'claude-opus-5.5', 'gemini-4-neon'] },
            { number: 2, id: 'cut-24', agentRating: 2, hasAgentSplit: false, models: ['gpt-6.2-sol', 'claude-opus-5.5', 'gemini-4-neon'] },
        ]);
        expect(recorded.agentRatings).toEqual({ video: 2, audio: 3 });

        const after = (await f.operations.readSession(f.project.id, f.session.id)).session.takes[0];
        expect(after.ratings).toEqual(before.ratings);
        expect(after.memo).toBe('Human note');
        expect(after.isUnviewed).toBe(true);
        expect(after.cuts!.map((cut) => [cut.rating, cut.memo])).toEqual([[3, ''], [null, 'Hand breaks at the start']]);

        // 一覧の既定では AI レビュアーのメモ・総評 (agentMemo) を省き、テイクを指定するとメモ・総評と違反の根拠を返す
        ({ json: session } = await call(codex, 'get_session', f.ids));
        const listed = session.takes.items[0];
        expect(listed).toMatchObject({ cutsStatus: 'ready', contentFingerprint: target.contentFingerprint, cutSignature: target.cutSignature, agentRatings: { video: 2, audio: 3 } });
        expect(listed).not.toHaveProperty('agentMemo');
        expect(listed.cuts[0].agentReviews.find((entry: { model: string }) => entry.model === 'claude-opus-5.5')).not.toHaveProperty('memo');
        expect(listed.cuts[1].agentReviews.find((entry: { model: string }) => entry.model === 'gpt-6.2-sol')).not.toHaveProperty('violations');
        // 検品に使ったルーブリックの版は凍結し、以後の変更は新しい版にする
        expect(session.qcCriteria.isFrozen).toBe(true);
        const { json: detailed } = await call(codex, 'get_session', { ...f.ids, takeID: f.takeID });
        expect(detailed.takes.items[0].agentMemo).toBe('[gpt-6.2-sol] Cut 2 has extra fingers');
        expect(detailed.takes.items[0].cuts[0].agentReviews.find((entry: { model: string }) => entry.model === 'claude-opus-5.5')).toMatchObject({ memo: 'Strong layout' });
        expect(detailed.takes.items[0].cuts[1].agentReviews.find((entry: { model: string }) => entry.model === 'gpt-6.2-sol')).toMatchObject({ gate: 'fatal', violations: [{ criterion: 'Extra fingers', frames: [30] }] });
        // takeID 指定でも includeReviewDetails: false なら総評・メモ・違反の根拠を伏せる
        const { json: hiddenDetails } = await call(codex, 'get_session', { ...f.ids, takeID: f.takeID, includeReviewDetails: false });
        expect(hiddenDetails.takes.items[0]).not.toHaveProperty('agentMemo');
        expect(hiddenDetails.takes.items[0].cuts[0].agentReviews.find((entry: { model: string }) => entry.model === 'claude-opus-5.5')).not.toHaveProperty('memo');
        expect(hiddenDetails.takes.items[0].cuts[1].agentReviews.find((entry: { model: string }) => entry.model === 'gpt-6.2-sol')).not.toHaveProperty('violations');
        // limit: 0 でテイク評価に触れずにルーブリックと下書きだけ読める
        const { json: criteriaOnly } = await call(codex, 'get_session', { ...f.ids, limit: 0 });
        expect(criteriaOnly.qcCriteria).toMatchObject({ version: 1, mustHavePositive: ['Character A walks'] });
        expect(criteriaOnly.takes).toEqual({ total: 1, returned: 0, nextOffset: 0, items: [] });

        // 評価の記録後に別レビュアーが inspect_media を呼んでも、media.cuts に人間や他 AI の評価・メモ・違反理由が漏れない
        const { json: postReviewInspect } = await call(codex, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID, views: [{ type: 'frames', frames: [0] }] }] });
        const inspectedCuts = postReviewInspect.items[0].media.cuts as Record<string, unknown>[];
        expect(inspectedCuts).toHaveLength(2);
        for (const cut of inspectedCuts) {
            expect(Object.keys(cut).sort()).toEqual(['cutNumber', 'endFrame', 'endSec', 'startFrame', 'startSec']);
        }
        expect(JSON.stringify(postReviewInspect)).not.toMatch(/Strong layout|Extra fingers|Hand breaks|Human note|agentReviews|agentRating/);

        // 人間がメモ付きで星を下げたカットは、較正事例としてダメ出しの分類で返す
        await f.operations.rateCuts(f.project.id, f.session.id, [{ takeId: f.takeID, cutId: 'cut-24' }], 1);
        const { json: calibration } = await call(codex, 'get_human_calibration_examples', { projectID: f.project.id, sessionID: f.session.id });
        expect(calibration.examples).toContainEqual(expect.objectContaining({ takeID: f.takeID, cutId: 'cut-24', cutNumber: 2, humanRating: 1, humanMemo: 'Hand breaks at the start', category: 'human_rejection' }));

        // 検品の後に再解析でカット境界が変わった場合を模して、古い境界での記録を断る
        expect(await callError(codex, 'review_take', { ...review, cutSignature: ['cut-0:0-30', 'cut-30:30-54'], brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-0', rating: 1 }] })).toMatch(/カット境界が検品の後に変わりました/);
    });

    it('ルーブリックの版を指定しない採点・古い版の遅れた採点・音声を聞けないクライアントの音声評価を断り、並列のレビュアーの総評を残す', async () => {
        const f = await createFixture();
        const claude = await f.connect('claude-code');
        const videoClient = await f.connect('antigravity');
        await call(claude, 'save_session_qc_criteria', { ...f.ids, mustHavePositive: ['Character A walks'] });
        const { json: manifest } = await call(claude, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID }] });
        const target = manifest.reviewTargets[0];
        const review = { ...f.ids, takeID: f.takeID, contentFingerprint: target.contentFingerprint, cutSignature: target.cutSignature };

        // 版を指定しない採点は、後から書き換わる版に対する採点になるので断る
        expect(await callError(claude, 'review_take', { ...review, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-0', rating: 3 }] })).toMatch(/qcCriteriaVersion/);
        // 動画の音声を聞けない Claude Code からの音声の評価は断る
        expect(await callError(claude, 'review_take', { ...review, qcCriteriaVersion: 1, brand: 'Gemini', model: 'gemini-4-neon', audio: 3, cuts: [{ cutId: 'cut-0', rating: 3 }] })).toMatch(/音声の評価/);

        // 2つのモデルが並列で総評を送っても、互いの総評を消さない
        await call(claude, 'review_take', { ...review, qcCriteriaVersion: 1, brand: 'Claude', model: 'claude-opus-5.5', takeMemo: 'Layout is strong', cuts: [{ cutId: 'cut-0', rating: 3 }] });
        await call(videoClient, 'review_take', { ...review, qcCriteriaVersion: 1, brand: 'Gemini', model: 'gemini-4-neon', audio: 2, takeMemo: 'Motion is natural', cuts: [{ cutId: 'cut-0', rating: 3 }] });
        await call(claude, 'review_take', { ...review, qcCriteriaVersion: 1, brand: 'Claude', model: 'claude-opus-5.5', takeMemo: 'Layout is weak', cuts: [{ cutId: 'cut-0', rating: 2 }] });
        let take = (await f.operations.readSession(f.project.id, f.session.id)).session.takes[0];
        expect(take.agentMemo).toBe('[claude-opus-5.5] Layout is weak\n\n[gemini-4-neon] Motion is natural');

        // 検品に使った版を編集すると新しい版になり、新しい版の採点の後に届いた古い版の採点では上書きしない
        const { json: edited } = await call(claude, 'save_session_qc_criteria', { ...f.ids, mustHavePositive: ['Character A runs'] });
        expect(edited).toMatchObject({ version: 2, versionCount: 2 });
        await call(claude, 'review_take', { ...review, qcCriteriaVersion: 2, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-0', rating: 4 }] });
        expect(await callError(claude, 'review_take', { ...review, qcCriteriaVersion: 1, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-0', rating: 1 }] })).toMatch(/新しい版 2/);
        take = (await f.operations.readSession(f.project.id, f.session.id)).session.takes[0];
        expect(take.cuts![0].agentReviews.find((entry) => entry.model === 'claude-opus-5.5')).toMatchObject({ rating: 4, qcCriteriaVersion: 2 });
    });

    it('長いクライアント名でも、動画を視聴できるかの判定を名前全体から引き継ぐ', async () => {
        const f = await createFixture();
        // 名前の後ろに claude を含む長い名前は、セッション ID に残す表示用の名前からは claude が消える
        const client = await f.connect(`${'x'.repeat(190)}-claude-code`);
        const { json: manifest, result } = await call(client, 'inspect_media', { projectID: f.project.id, items: [{ kind: 'take', ...f.ids, takeID: f.takeID }], includeVideoResource: true });
        expect(result.content.some((block) => block.type === 'resource')).toBe(false);
        expect(manifest.warnings).toHaveLength(1);
    });

    it('等倍の切り出しを縮小せずに返し、画像と動画以外は対象ごとの失敗として返す', async () => {
        const f = await createFixture();
        const client = await f.connect('claude-code');
        const { json: manifest, result } = await call(client, 'inspect_media', {
            projectID: f.project.id,
            items: [
                { kind: 'file', path: '02_Reference/Look/Look A.png', views: [{ type: 'crop', crop: { x: 8, y: 4, width: 40, height: 30 } }] },
                { kind: 'file', path: '02_Reference/Look/missing.txt' },
            ],
        });
        const image = result.content.find((block) => block.type === 'image')!;
        expect(await sharp(Buffer.from((image as { data: string }).data, 'base64')).metadata()).toMatchObject({ width: 40, height: 30, format: 'png' });
        expect(manifest.errors).toEqual([expect.objectContaining({ label: '02_Reference/Look/missing.txt' })]);
    });
});

describe('採否の取り消しの範囲', () => {
    it('MCP の set_rejected は AI の操作として取り消せ、人間が画面で行った採否は MCP から取り消せない', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        const { json: rejected } = await call(client, 'set_rejected', { ...f.ids, takeIDs: [f.takeID], isRejected: true });
        expect((await f.operations.readSession(f.project.id, f.session.id)).session.takes[0].isRejected).toBe(true);
        await call(client, 'undo_take_operation', { ...f.ids, operationId: rejected.operationId });
        expect((await f.operations.readSession(f.project.id, f.session.id)).session.takes[0].isRejected).toBe(false);

        const human = await f.operations.setRejected(f.project.id, f.session.id, [f.takeID], true);
        expect(await callError(client, 'undo_take_operation', { ...f.ids, operationId: human.operationId })).toMatch(/人間が画面で行ったもの/);
        expect((await f.operations.readSession(f.project.id, f.session.id)).session.takes[0].isRejected).toBe(true);
    });
});

describe('単体カットの書き出しと参照の検索', () => {
    it('export_cuts が未解析のテイクを解析して全カットを 05_Export/Cuts へ無劣化で書き出し、search_references で作品の素材と一緒に見つかる', async () => {
        const f = await createFixture();
        const client = await f.connect('sample-client');
        const { json: exported } = await call(client, 'export_cuts', { projectID: f.project.id, targets: [{ ...f.ids, takeID: f.takeID }] });
        expect(exported.results.map((item: { cutNumber: number; path: string; method: string; frameCount: number; isExisting: boolean }) => [item.cutNumber, item.path, item.method, item.frameCount, item.isExisting])).toEqual([
            [1, '05_Export/Cuts/Session A_Take01_C1_Manual.mp4', 'lossless_copy', 24, false],
            [2, '05_Export/Cuts/Session A_Take01_C2_Manual.mp4', 'lossless_copy', 30, false],
        ]);
        expect((await stat(path.join(f.root, f.project.path, '05_Export/Cuts/Session A_Take01_C2_Manual.mp4'))).size).toBeGreaterThan(0);
        // 同じカットの再書き出しは既存のファイルを返し、見つからないカットは失敗として個別に返す
        const { json: again } = await call(client, 'export_cuts', { projectID: f.project.id, targets: [{ ...f.ids, takeID: f.takeID, cutIds: ['cut-0', 'cut-999'] }] });
        expect(again.results).toEqual([expect.objectContaining({ cutId: 'cut-0', isExisting: true })]);
        expect(again.errors).toEqual([expect.objectContaining({ cutId: 'cut-999' })]);

        // 生成テイクは作品フォルダからのパスで返す (セッションのフォルダ名は作成日時から始まる)
        const takePath = `${f.session.path.slice(f.project.path.length + 1)}/Take01.mp4`;
        const { json: found } = await call(client, 'search_references', { projectID: f.project.id });
        const byPath = new Map(found.items.map((item: { path: string }) => [item.path, item]));
        expect(byPath.get('02_Reference/Look/Look A.png')).toMatchObject({ category: 'reference', kind: 'image', rootPath: `${f.project.path}/02_Reference/Look/Look A.png` });
        expect(byPath.get(takePath)).toMatchObject({ category: 'media', kind: 'video' });
        expect(byPath.get('02_Reference/Look/Look A.png')).not.toHaveProperty('identity');
        // 尺と所属するテイクは includeMediaDetails のときだけ返す
        expect(byPath.get(takePath)).not.toHaveProperty('duration');
        const { json: detailed } = await call(client, 'search_references', { projectID: f.project.id, query: 'Take01', kind: 'video', includeMediaDetails: true });
        expect(detailed.items).toEqual([expect.objectContaining({ path: takePath, duration: expect.closeTo(54 / 24, 1), take: expect.objectContaining({ takeId: f.takeID, number: 1 }) })]);

        // 不採用のテイクは includeRejected のときだけ候補にする
        await call(client, 'set_rejected', { ...f.ids, takeIDs: [f.takeID], isRejected: true });
        expect((await call(client, 'search_references', { projectID: f.project.id, query: 'Take01', kind: 'video' })).json.total).toBe(0);
        expect((await call(client, 'search_references', { projectID: f.project.id, query: 'Take01', kind: 'video', includeRejected: true })).json.total).toBe(1);
    });
});

describe('単独の 3D プリビズ', () => {
    it('ワールドとショットを作って描画し、書き出した画像を参照の検索で見つけられる', async () => {
        const f = await createFixture();
        // 描画ページの代わりに、赤い 4x2 のカラーと上が白・下が黒の深度を返すリーダーを動かす
        const page = {
            url: () => 'http://127.0.0.1:10600/previs-capture',
            goto: vi.fn(),
            evaluate: vi.fn(async (): Promise<PrevisCaptureResult> => ({
                colorPngBase64: (await sharp({ create: { width: 4, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer()).toString('base64'),
                depthGrayBase64: Buffer.from([255, 255, 255, 255, 0, 0, 0, 0]).toString('base64'),
                width: 4,
                height: 2,
            })),
        };
        const browser = { run: async (_signal: AbortSignal, operation: (target: typeof page) => Promise<unknown>) => operation(page) } as unknown as HeadlessBrowser;
        const service = createPrevisLeaderService();
        await service.start({ browser, dataDirectory: f.data, port: 10600 } as LeaderServiceContext);
        onTestFinished(() => service.stop());

        const client = await f.connect('sample-client');
        const { json: world } = await call(client, 'save_previs_world', { projectID: f.project.id, world: { name: 'Room A', characterOverrides: { 'Character A': { heightCm: 140 } } } });
        const { json: upserted } = await call(client, 'upsert_previs_shot', { projectID: f.project.id, worldId: world.id, shot: { id: 'wide', camera: { fovMm: 24 }, output: { width: 4, height: 2 } } });
        expect(upserted.shot).toMatchObject({ id: 'wide', camera: { fovMm: 24 } });
        // 書き間違えたキーは既定値のまま保存せず、誤ったパスと使えるキーを添えて断る
        const misspelled = await callError(client, 'upsert_previs_shot', { projectID: f.project.id, worldId: world.id, shot: { id: 'wide', camera: { focalLength: 50 } } });
        expect(misspelled).toMatch(/shot\.camera\.focalLength は指定できません/);
        expect(misspelled).toMatch(/fovMm/);
        expect(await callError(client, 'save_previs_world', { projectID: f.project.id, world: { id: world.id, ambientLights: 0.5 } })).toMatch(/world\.ambientLights は指定できません/);
        const { json: rendered } = await call(client, 'render_previs_shot', { projectID: f.project.id, worldId: world.id, shotId: 'wide' });
        expect(rendered).toMatchObject({ isReused: false, isShotUpdated: true, color: { path: expect.stringMatching(/^03_Previs\/Exports\/.+\.png$/) }, depth: { path: expect.stringMatching(/_depth\.png$/) } });
        expect((await call(client, 'render_previs_shot', { projectID: f.project.id, worldId: world.id, shotId: 'wide' })).json.isReused).toBe(true);

        const { json: worlds } = await call(client, 'list_previs_worlds', { projectID: f.project.id });
        expect(worlds).toEqual([expect.objectContaining({ id: world.id, shots: [expect.objectContaining({ id: 'wide', outputs: expect.anything() })] })]);
        // ワールドを保存し直してもショットを消さず、ワールドだけのキャラクターの上書きを解決して返す
        await call(client, 'save_previs_world', { projectID: f.project.id, world: { id: world.id, description: 'Updated' } });
        const { json: detail } = await call(client, 'get_previs_world', { projectID: f.project.id, worldId: world.id });
        expect(detail).toMatchObject({ description: 'Updated', shots: [expect.objectContaining({ id: 'wide' })] });
        expect(detail.characterOverrides).toMatchObject({ 'Character A': { heightCm: 140 } });

        const { json: found } = await call(client, 'search_references', { projectID: f.project.id, kind: 'image' });
        expect(found.items.filter((item: { category: string }) => item.category === 'previs').map((item: { path: string }) => item.path).sort()).toEqual([rendered.color.path, rendered.depth.path].sort());
    });
});
