import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, onTestFinished } from 'vitest';

import { configSchema } from '~/.server/config';
import { identify } from '~/.server/fs';
import { Operations } from '~/.server/operations';
import { FileSync } from '~/.server/sync';
import { toTakeItem } from '~/components/screens/viewModels';
import { TakeCutsSection } from '~/components/TakeCuts';
import { formatReviewModelName } from '~/utils/activeCutReviews';

import { createTempDirectory } from '../helpers/temp';

import type { CutRating, Take } from '~/.server/schema';


const directory = await createTempDirectory('cut-review');
let fixtureCount = 0;

/** 一時作品と操作層を組み立て、テストの終了時に追随を閉じる。
 * @returns 作品ルート・操作層・一時作品
 */
async function createFixture() {
    const root = path.join(directory, String(fixtureCount++), 'projects');
    await mkdir(root, { recursive: true });
    const sync = new FileSync(root);
    const operations = new Operations(configSchema.parse({ projectsRoot: root }), sync, path.join(path.dirname(root), 'data'));
    onTestFinished(async () => {
        await sync.close();
    });
    const project = await operations.createProject('Sample Project');
    return { root, operations, project };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** 1カット24フレームのカットを持つ動画テイクを組み立てる。
 * @param number テイク番号
 * @param ratings 各カットの人間の評価
 * @param overrides テイクの既定値から変える項目
 * @returns Session.json に追加するテイク
 */
function cutTake(number: number, ratings: CutRating[], overrides: Partial<Take> = {}): Take {
    return {
        id: randomUUID(), version: 0, number, origin: 'manual', status: 'completed', createdAt: `2026-12-0${number}T00:00:00Z`,
        ratings: { video: null, audio: null }, memo: '', agentMemo: '', isVideoRatingManual: false,
        cuts: ratings.map((rating, index) => ({
            id: `cut-${index + 1}`, startFrame: index * 24, endFrame: (index + 1) * 24, startSec: index, endSec: index + 1,
            rating, memo: '', agentRating: null, hasAgentSplit: false, agentReviews: [],
        })),
        cutsAnalysis: { contentFingerprint: 'fingerprint', analyzerVersion: 1, totalFrames: ratings.length * 24, timeBase: '1/12288', closedGopIdrFrames: [0, 24, 48], analyzedAt: '2026-12-08T00:00:00Z' },
        ...overrides,
    };
}

/** 動画のセッションを作り、テイクを追加する。
 * @param f 一時作品
 * @param takes 追加するテイク
 * @returns セッション ID
 */
async function createVideoSession(f: Fixture, takes: Take[]): Promise<string> {
    const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'video');
    await f.operations.changeSession(f.project.id, session.id, (data) => { data.takes.push(...takes); });
    return session.id;
}

/** 動画ファイルの実体を持つ3カットのテイクを追加する。
 * 指紋の照合を検証するため、セッションのフォルダに実際のファイルを書き、カット解析の指紋もそのファイルに合わせる。
 * @param f 一時作品
 * @param sessionID セッション ID
 * @param ratings 各カットの人間の評価
 * @returns 追加したテイクの ID とファイルの指紋
 */
async function addFileTake(f: Fixture, sessionID: string, ratings: CutRating[]): Promise<{ takeID: string; fingerprint: string }> {
    const take = cutTake(1, ratings);
    let fingerprint = '';
    await f.operations.changeSession(f.project.id, sessionID, async (session, sessionDirectory) => {
        const filePath = path.join(sessionDirectory, `Take${String(session.takes.length + 1).padStart(2, '0')}.mp4`);
        await writeFile(filePath, randomUUID().repeat(64));
        const identity = await identify(filePath);
        fingerprint = identity.fingerprint;
        session.takes.push({ ...take, number: session.takes.length + 1, file: { name: path.basename(filePath), identity }, cutsAnalysis: { ...take.cutsAnalysis!, contentFingerprint: identity.fingerprint } });
    });
    return { takeID: take.id, fingerprint };
}

/** セッションの正本から1件のテイクを読む。
 * @param f 一時作品
 * @param sessionID セッション ID
 * @param takeID テイク ID
 * @returns テイクとセッション
 */
async function readTake(f: Fixture, sessionID: string, takeID: string) {
    const { session } = await f.operations.readSession(f.project.id, sessionID);
    return { session, take: session.takes.find((take) => take.id === takeID)! };
}

/** テイクのカット境界のシグネチャ ("id:startFrame-endFrame") を作る。
 * @param take テイク
 * @returns カット境界のシグネチャ
 */
function signatureOf(take: Take): string[] {
    return take.cuts!.map((cut) => `${cut.id}:${cut.startFrame}-${cut.endFrame}`);
}

describe('人間のカット評価と全体評価', () => {
    it('改修前の評価のテイクはカット評価で自動算出へ移り、1回の取り消しで旧評価と印へ戻る', async () => {
        const f = await createFixture();
        const legacy = cutTake(1, [null, null, null], { ratings: { video: 3, audio: null }, isVideoRatingManual: true, isLegacyRating: true });
        const sessionID = await createVideoSession(f, [legacy]);

        const rated = await f.operations.rateCuts(f.project.id, sessionID, [{ takeId: legacy.id, cutId: 'cut-1' }, { takeId: legacy.id, cutId: 'cut-2' }], 4);
        let { take } = await readTake(f, sessionID, legacy.id);
        expect(take.cuts!.map((cut) => cut.rating)).toEqual([4, 4, null]);
        // 本命が2カットあるので、旧評価の星3ではなくカット評価から算出した星5になる
        expect(take.ratings.video).toBe(5);
        expect(take.isLegacyRating).toBe(false);
        expect(take.isVideoRatingManual).toBe(false);

        await f.operations.undoTakeOperation(f.project.id, sessionID, rated.operationId);
        ({ take } = await readTake(f, sessionID, legacy.id));
        expect(take.cuts!.map((cut) => cut.rating)).toEqual([null, null, null]);
        expect(take.ratings.video).toBe(3);
        expect(take.isLegacyRating).toBe(true);
        expect(take.isVideoRatingManual).toBe(true);
    });

    it('全体評価の手動固定はカット評価より優先し、null で固定を外すとカット評価からの算出へ戻る', async () => {
        const f = await createFixture();
        const target = cutTake(1, [3, 1, null]);
        const sessionID = await createVideoSession(f, [target]);
        await f.operations.rateCuts(f.project.id, sessionID, [{ takeId: target.id, cutId: 'cut-3' }], 1);
        expect((await readTake(f, sessionID, target.id)).take.ratings.video).toBe(3);

        await f.operations.rateTakes(f.project.id, sessionID, [target.id], { video: 5 });
        let { take } = await readTake(f, sessionID, target.id);
        expect(take.ratings.video).toBe(5);
        expect(take.isVideoRatingManual).toBe(true);
        // 手動で固定している間は、カット評価を変えても全体評価は変わらない
        await f.operations.rateCuts(f.project.id, sessionID, [{ takeId: target.id, cutId: 'cut-1' }], 2);
        expect((await readTake(f, sessionID, target.id)).take.ratings.video).toBe(5);

        await f.operations.rateTakes(f.project.id, sessionID, [target.id], { video: null });
        ({ take } = await readTake(f, sessionID, target.id));
        expect(take.isVideoRatingManual).toBe(false);
        expect(take.isLegacyRating).toBe(false);
        expect(take.ratings.video).toBe(2);
    });

    it('カットのメモを人間のメモ欄に保存し、存在しないカットは断る', async () => {
        const f = await createFixture();
        const target = cutTake(1, [null, null]);
        const sessionID = await createVideoSession(f, [target]);
        await f.operations.saveCutMemo(f.project.id, sessionID, target.id, 'cut-2', 'The hand is broken at the start.');
        const { take } = await readTake(f, sessionID, target.id);
        expect(take.cuts!.map((cut) => cut.memo)).toEqual(['', 'The hand is broken at the start.']);
        expect(take.cuts![1].agentReviews).toEqual([]);
        await expect(f.operations.saveCutMemo(f.project.id, sessionID, target.id, 'cut-9', 'memo')).rejects.toThrow(/指定したカットがありません/);
    });
});

describe('取り消しの操作主体の制限', () => {
    it('AI からの取り消しは operationId を指定した AI 自身の操作だけを受け付ける', async () => {
        const f = await createFixture();
        const target = cutTake(1, [null, null]);
        const sessionID = await createVideoSession(f, [target]);
        const human = await f.operations.rateCuts(f.project.id, sessionID, [{ takeId: target.id, cutId: 'cut-1' }], 4);

        await expect(f.operations.undoTakeOperation(f.project.id, sessionID, undefined, { allowedActor: 'agent' })).rejects.toThrow(/operationId を指定/);
        await expect(f.operations.undoTakeOperation(f.project.id, sessionID, human.operationId, { allowedActor: 'agent' })).rejects.toThrow(/AI からは取り消せません/);
        expect((await readTake(f, sessionID, target.id)).take.cuts![0].rating).toBe(4);

        const { session } = await f.operations.readSession(f.project.id, sessionID);
        const agentUndo = { id: randomUUID(), actor: 'agent' as const, takes: [], cutChanges: [{ takeId: target.id, cutId: 'cut-2', previousRating: null }] };
        // AI の操作の記録を取り消し履歴へ積み、AI からはその操作だけを取り消せることを検証する
        await f.operations.changeSession(f.project.id, session.id, (data) => {
            data.takes.find((take) => take.id === target.id)!.cuts![1].rating = 2;
            data.undo = [...data.undo ?? [], agentUndo];
        });
        await f.operations.undoTakeOperation(f.project.id, sessionID, agentUndo.id, { allowedActor: 'agent' });
        const { take } = await readTake(f, sessionID, target.id);
        expect(take.cuts!.map((cut) => cut.rating)).toEqual([4, null]);
    });

    it('採否の変更は指定した操作主体で取り消し履歴に記録し、AI の採否の変更は AI から取り消せる', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'video');
        const { takeID } = await addFileTake(f, session.id, [null, null, null]);
        const rejected = await f.operations.setRejected(f.project.id, session.id, [takeID], true, { actor: 'agent' });
        expect(rejected.undo?.at(-1)?.actor).toBe('agent');
        expect(rejected.takes.find((take) => take.id === takeID)?.isRejected).toBe(true);

        await f.operations.undoTakeOperation(f.project.id, session.id, rejected.operationId, { allowedActor: 'agent' });
        expect((await readTake(f, session.id, takeID)).take.isRejected).toBe(false);
        const human = await f.operations.setRejected(f.project.id, session.id, [takeID], true);
        expect(human.undo?.at(-1)?.actor).toBe('human');
    });
});

describe('事前検品ルーブリック', () => {
    it('凍結前の版は上書きし、同じ内容は版を上げず、生成の投入で凍結した後は次の版を作る', async () => {
        const f = await createFixture();
        const reference = path.join(f.root, f.project.path, '02_Reference/Location/street.png');
        await writeFile(reference, 'image');
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'image');
        const input = { mustHavePositive: ['Character A holds an umbrella'], mustAvoidNegative: ['Extra fingers'], cutExpectations: [{ cutNumber: 1, summary: 'Wide shot of the street', references: ['02_Reference/Location/street.png'] }] };

        let saved = await f.operations.saveSessionQcCriteria(f.project.id, session.id, input);
        expect(saved.qcCriteria?.currentVersion).toBe(1);
        expect(saved.qcCriteria?.versions[0].cutExpectations[0].references[0]).toMatchObject({ path: `${f.project.path}/02_Reference/Location/street.png`, identity: await identify(reference) });
        saved = await f.operations.saveSessionQcCriteria(f.project.id, session.id, { ...input, mustAvoidNegative: ['Extra fingers', 'Floating props'] });
        expect(saved.qcCriteria?.versions).toHaveLength(1);
        expect(saved.qcCriteria?.versions[0].mustAvoidNegative).toEqual(['Extra fingers', 'Floating props']);

        const take = await f.operations.reserveGeneration(f.project.id, session.id);
        expect(take.qcCriteriaVersion).toBe(1);
        saved = (await f.operations.readSession(f.project.id, session.id)).session;
        expect(saved.qcCriteria?.versions[0].isFrozen).toBe(true);

        // 凍結済みの版と同じ内容なら新しい版を作らない
        saved = await f.operations.saveSessionQcCriteria(f.project.id, session.id, { ...input, mustAvoidNegative: ['Extra fingers', 'Floating props'] });
        expect(saved.qcCriteria?.versions).toHaveLength(1);
        saved = await f.operations.saveSessionQcCriteria(f.project.id, session.id, { ...input, mustHavePositive: ['Character A opens an umbrella'] });
        expect(saved.qcCriteria?.currentVersion).toBe(2);
        expect(saved.qcCriteria?.versions.map((version) => [version.version, version.isFrozen, version.mustHavePositive[0]])).toEqual([
            [1, true, 'Character A holds an umbrella'],
            [2, false, 'Character A opens an umbrella'],
        ]);
    });
});

describe('検品モデルの表示名', () => {
    it.each([
        ['claude-opus-5.5', 'Claude', 'Claude Opus 5.5'],
        ['claude-sonnet-5.5', 'Claude', 'Claude Sonnet 5.5'],
        ['gpt-6.2-sol', 'GPT', 'GPT-6.2 Sol'],
        ['gpt-6.3-astra', 'GPT', 'GPT-6.3 Astra'],
        ['gpt-5-mini', 'GPT', 'GPT-5 Mini'],
        ['gpt-4o-mini', 'GPT', 'GPT-4o Mini'],
        ['gemini-4-neon', 'Gemini', 'Gemini 4 Neon'],
        ['gemini-4-carbon', 'Gemini', 'Gemini 4 Carbon'],
        ['deepseek-r2', 'DeepSeek', 'DeepSeek R2'],
        ['deepseek-v3.2', 'DeepSeek', 'DeepSeek V3.2'],
        ['deepseek-test', 'DeepSeek', 'DeepSeek Test'],
        ['openai-gpt-4o', 'OpenAI', 'OpenAI GPT-4o'],
        ['minimax-tts', 'MiniMax', 'MiniMax TTS'],
        ['qwen-vl', 'Qwen', 'Qwen VL'],
        ['glm-asr', 'Other', 'GLM ASR'],
        ['example-llm-r2v', 'Other', 'Example LLM R2V'],
        ['GPT-4o Mini', 'GPT', 'GPT-4o Mini'],
        ['custom/model-2:beta', 'Other', 'custom/model-2:beta'],
    ])('%s を %s の表記に合わせる', (model, brand, expected) => {
        expect(formatReviewModelName(model, brand)).toBe(expected);
    });
});

describe('AI の合議レビューの記録', () => {
    it.each([
        { description: '違反を省略', correction: {} },
        { description: '空配列を明示', correction: { violations: [] } },
    ])('同じモデル・同じ基準での採点では致命的な違反と星2の上限を維持し、合格への訂正で両方を解除する ($description)', async ({ correction }) => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'video');
        const { takeID, fingerprint } = await addFileTake(f, session.id, [null, null, null]);
        await f.operations.saveSessionQcCriteria(f.project.id, session.id, { mustHavePositive: ['Natural hands'], mustAvoidNegative: [] });
        const { take } = await readTake(f, session.id, takeID);
        const base = { contentFingerprint: fingerprint, cutSignature: signatureOf(take), qcCriteriaVersion: 1, brand: 'GPT', model: 'gpt-6.2-sol' };
        const violations = [{ criterion: 'Extra fingers', frames: [12], note: '' }];
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, cuts: [{ cutId: 'cut-1', gate: 'fatal', violations, expectedCutNumber: 1 }] });
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, cuts: [{ cutId: 'cut-1', rating: 4 }] });
        const { take: rated } = await readTake(f, session.id, takeID);
        expect(rated.cuts![0]).toMatchObject({ agentRating: 2, agentReviews: [{ gate: 'fatal', violations, expectedCutNumber: 1, rating: 4 }] });

        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, cuts: [{ cutId: 'cut-1', gate: 'pass', ...correction, expectedCutNumber: null }] });
        const { take: corrected } = await readTake(f, session.id, takeID);
        expect(corrected.cuts![0]).toMatchObject({ agentRating: 4, agentReviews: [{ gate: 'pass', expectedCutNumber: null, rating: 4 }] });
        expect(corrected.cuts![0].agentReviews[0].violations).toEqual(correction.violations);
    });

    it('総評の本文に同じ角括弧行があっても指定モデルの総評だけを更新・削除する', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'video');
        const { takeID, fingerprint } = await addFileTake(f, session.id, [null, null, null]);
        const { take } = await readTake(f, session.id, takeID);
        const base = { contentFingerprint: fingerprint, cutSignature: signatureOf(take), cuts: [{ cutId: 'cut-1' }] };
        const first = { ...base, brand: 'GPT', model: 'gpt-6.2-sol', takeMemo: '構図\n[採用候補] カット1\n[後付けルーブリック v2 で再採点] 良好' };
        const second = { ...base, brand: 'Claude', model: 'claude-opus-5.5', takeMemo: '演技\n[採用候補] カット2' };
        await f.operations.reviewTake(f.project.id, session.id, takeID, first);
        await f.operations.reviewTake(f.project.id, session.id, takeID, second);
        const { take: reviewed } = await readTake(f, session.id, takeID);
        expect.soft(reviewed.agentMemo).toBe(`[${first.model}] ${first.takeMemo}\n\n[${second.model}] ${second.takeMemo}`);
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...second, takeMemo: '' });
        const { take: remaining } = await readTake(f, session.id, takeID);
        expect(remaining.agentMemo).toBe(`[${first.model}] ${first.takeMemo}`);
    });

    it('ファイルの指紋とカット境界が検品時と一致するときだけ記録し、人間の評価と取り消し履歴に触れずに合議評価を算出する', async () => {
        const f = await createFixture();
        const session = await f.operations.createSession(f.project.id, 'Sample Session', undefined, 'video');
        const { takeID, fingerprint } = await addFileTake(f, session.id, [3, null, null]);
        await f.operations.saveSessionQcCriteria(f.project.id, session.id, { mustHavePositive: ['Character A walks'], mustAvoidNegative: [] });
        const { take: before } = await readTake(f, session.id, takeID);
        const cutSignature = signatureOf(before);
        const base = { contentFingerprint: fingerprint, cutSignature, qcCriteriaVersion: 1 };

        await expect(f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, contentFingerprint: 'replaced', brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-1', rating: 4 }] })).rejects.toThrow(/差し替えられました/);
        await expect(f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, cutSignature: ['cut-1:0-36', 'cut-2:36-48', 'cut-3:48-72'], brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-1', rating: 4 }] })).rejects.toThrow(/カット境界が検品の後に変わりました/);
        await expect(f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, qcCriteriaVersion: 9, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-1', rating: 4 }] })).rejects.toThrow(/版 9 はありません/);

        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, brand: 'GPT', model: 'gpt-6.2-sol', cuts: [{ cutId: 'cut-2', gate: 'fatal', violations: [{ criterion: 'Extra fingers', frames: [30], note: '' }] }] });
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-1', rating: 2 }, { cutId: 'cut-2', rating: 4 }] });
        // 同じレビュアーが検品し直した記録は、古い記録を置き換える
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, brand: 'Claude', model: 'claude-opus-5.5', cuts: [{ cutId: 'cut-1', rating: 4, memo: 'Strong layout' }, { cutId: 'cut-2', rating: 4 }] });
        await f.operations.reviewTake(f.project.id, session.id, takeID, { ...base, brand: 'DeepSeek', model: 'deepseek-test', audio: 2, takeMemo: 'Natural motion', cuts: [{ cutId: 'cut-1', rating: 2, memo: 'Camera shake' }, { cutId: 'cut-2', rating: 3 }] });

        const { session: after, take } = await readTake(f, session.id, takeID);
        const card = toTakeItem({ ...take, isRejected: false }, [], []);
        expect(card.cuts?.[0].agentReviews).toMatchObject([
            { brand: 'Claude', model: 'claude-opus-5.5', rating: 4 },
            { brand: 'DeepSeek', model: 'deepseek-test', rating: 2 },
        ]);
        // 採点を変えずに、講評だけを残したモデルも含めて表示を確認する
        const cut = card.cuts![0];
        const agentReviews = [
            ...cut.agentReviews,
            { ...cut.agentReviews[0], brand: 'GPT', model: 'gpt-6.2-sol', rating: null, memo: 'Good lighting' },
            { ...cut.agentReviews[0], brand: 'Gemini', model: 'gemini-4-neon', rating: null, memo: 'Natural pose' },
        ];
        const markup = renderToStaticMarkup(createElement(TakeCutsSection, {
            take: card, cuts: [{ ...cut, agentReviews }], activeCutId: 'cut-1', isExpanded: true,
            onSelectCut: () => {}, onRateCut: () => {}, onCutMemoChange: async () => true, onExportCuts: async () => {},
        }));
        expect(markup).toContain('data-brand="Claude">Claude Opus 5.5</span>Strong layout');
        expect(markup).toContain('data-brand="DeepSeek">DeepSeek Test</span>Camera shake');
        expect(markup).toContain('data-brand="GPT">GPT-6.2 Sol</span>Good lighting');
        expect(markup).toContain('data-brand="Gemini">Gemini 4 Neon</span>Natural pose');
        expect(take.cuts![0]).toMatchObject({ agentRating: 2, hasAgentSplit: true });
        // 致命的な要件違反があるカットは、審美の採点が高くても星2を上限にする
        expect(take.cuts![1]).toMatchObject({ agentRating: 2, hasAgentSplit: false });
        expect(take.cuts![2].agentRating).toBeNull();
        expect(take.agentRatings).toEqual({ video: 2, audio: 2 });
        // 総評は並列のレビュアーで消し合わないよう、レビュアーの見出しを付けて残す
        expect(take.agentMemo).toBe('[deepseek-test] Natural motion');
        // 人間の評価とメモ、取り消し履歴には触れない
        expect(take.cuts!.map((cut) => [cut.rating, cut.memo])).toEqual([[3, ''], [null, ''], [null, '']]);
        expect(take.ratings).toEqual({ video: 3, audio: null });
        expect(take.memo).toBe('');
        expect(after.undo).toBeUndefined();
        expect(after.qcCriteria?.versions[0].isFrozen).toBe(true);
    });
});

describe('人間較正事例の抽出', () => {
    it('改修前の評価と除外したテイクを使わず、ダメ出し・乖離・本命の順に1テイク2件まで返す', async () => {
        const f = await createFixture();
        const review = (rating: CutRating) => ({ brand: 'Claude', model: 'claude-opus-5.5', rating, memo: 'Agent note', reviewedAt: '2026-12-08T00:00:00Z' });
        const rejection = cutTake(1, [1, 2, 1]);
        for (const cut of rejection.cuts!) cut.memo = 'Face collapses';
        const divergence = cutTake(2, [4, null]);
        divergence.cuts![0] = { ...divergence.cuts![0], agentRating: 1, agentReviews: [review(1)] };
        const favorite = cutTake(3, [4]);
        favorite.cuts![0].memo = 'Great acting';
        const legacy = cutTake(4, [1], { isLegacyRating: true });
        legacy.cuts![0].memo = 'Legacy memo';
        const excluded = cutTake(5, [1]);
        excluded.cuts![0].memo = 'Under review';
        const manual = cutTake(6, [null], { ratings: { video: 2, audio: null }, isVideoRatingManual: true, memo: 'Background degrades' });
        const sessionID = await createVideoSession(f, [rejection, divergence, favorite, legacy, excluded, manual]);

        const examples = await f.operations.getHumanCalibrationExamples(f.project.id, { sessionID, excludeTakeIds: [excluded.id] });
        expect(examples.map((example) => [example.takeNumber, example.cutNumber, example.category])).toEqual([
            [6, null, 'human_rejection'],
            [1, 1, 'human_rejection'],
            [1, 2, 'human_rejection'],
            [2, 1, 'divergence'],
            [3, 1, 'human_favorite'],
        ]);
        expect(examples[3]).toMatchObject({ sessionID, takeID: divergence.id, cutId: 'cut-1', startFrame: 0, endFrame: 24, humanRating: 4, agentRating: 1, agentReviewsSummary: [{ brand: 'Claude', model: 'claude-opus-5.5', rating: 1, memo: 'Agent note' }] });
        expect(await f.operations.getHumanCalibrationExamples(f.project.id, { limit: 2 })).toHaveLength(2);
    });
});

describe('参照と素材の検索', () => {
    it('03_Previs/Exports と 04_Media の素材を含め、タイル画像と不採用の生成テイクを除き、尺は詳細の指定時だけ取得する', async () => {
        const f = await createFixture();
        const projectDirectory = path.join(f.root, f.project.path);
        const files = ['03_Previs/Exports/room_shot-1_r1.png', '03_Previs/Exports/room_shot-1_r1_depth.png', '04_Media/Music/theme.mp3', '04_Media/Generated/Videos/Sample/Take01.mp4', '04_Media/Generated/Videos/Sample/Take01_tile.jpg', '04_Media/Generated/Videos/Sample/Rejected/Take02.mp4'];
        for (const file of files) {
            await mkdir(path.dirname(path.join(projectDirectory, file)), { recursive: true });
            await writeFile(path.join(projectDirectory, file), file);
        }

        const results = await f.operations.searchReferences('', f.project.id);
        expect(results.map((result) => [result.path.slice(f.project.path.length + 1), result.category]).sort()).toEqual([
            ['03_Previs/Exports/room_shot-1_r1.png', 'previs'],
            ['03_Previs/Exports/room_shot-1_r1_depth.png', 'previs'],
            ['04_Media/Generated/Videos/Sample/Take01.mp4', 'media'],
            ['04_Media/Music/theme.mp3', 'media'],
        ]);
        // 通常の検索では動画と音声の尺を取得しない
        expect(results.every((result) => result.duration === undefined && result.durationError === undefined)).toBe(true);
        expect((await f.operations.searchReferences('depth', f.project.id, { kind: 'image' })).map((result) => result.name)).toEqual(['room_shot-1_r1_depth.png']);
        // 詳細を指定すると尺を取得し、取得できない壊れたファイルには理由を添える
        const detailed = await f.operations.searchReferences('theme', f.project.id, { includeMediaDetails: true });
        expect(detailed).toHaveLength(1);
        expect(detailed[0].duration ?? detailed[0].durationError).toBeDefined();
    });
});

describe('セッションの書き込み前の検査', () => {
    it('カットの不変条件を満たさない変更は保存せず、変更していない別のテイクの不整合では保存を止めない', async () => {
        const f = await createFixture();
        const target = cutTake(1, [null, null]);
        const handEdited = cutTake(2, [null, null]);
        const sessionID = await createVideoSession(f, [target, handEdited]);
        await expect(f.operations.changeSession(f.project.id, sessionID, (session) => {
            session.takes[0].cuts![1].startFrame = 30;
        })).rejects.toThrow(/カットの記録が不整合/);
        expect((await readTake(f, sessionID, target.id)).take.cuts![1].startFrame).toBe(24);

        // 手編集で別のテイクのカットが壊れていても、そのテイクに触れない操作は保存できる
        const sessionPath = path.join(f.root, (await f.operations.readSession(f.project.id, sessionID)).session.path, 'Session.json');
        const raw = JSON.parse(await readFile(sessionPath, 'utf8')) as { takes: { id: string; cuts: { startFrame: number }[] }[] };
        raw.takes.find((take) => take.id === handEdited.id)!.cuts[1].startFrame = 30;
        await writeFile(sessionPath, JSON.stringify(raw));
        await f.operations.rateCuts(f.project.id, sessionID, [{ takeId: target.id, cutId: 'cut-1' }], 3);
        expect((await readTake(f, sessionID, target.id)).take.ratings.video).toBe(3);
    });
});
