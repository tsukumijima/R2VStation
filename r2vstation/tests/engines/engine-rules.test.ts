import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';


import { capabilities, type EngineSettings } from '~/.server/engines/capabilities';
import { estimateCost, readExchangeRate, type ExchangeRate } from '~/.server/engines/pricing';
import { countPromptCharacters, expandPrompt } from '~/.server/engines/prompt';
import { referenceFormatter } from '~/.server/engines/providers/index';
import { selectNextTakes } from '~/.server/engines/providers/runway/queue';

import { createTempDirectory } from '../helpers/temp';

import type { Composition, PromptBlock, Take } from '~/.server/schema';


const directory = await createTempDirectory('engine-rules');
const engine: EngineSettings = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };

/** 出力設定と参照の集計から見積もる。
 * @param settings 出力設定
 * @param referenceVideoSeconds 参照動画の合計秒数
 * @param imageCount 参照画像の枚数
 * @param fx 相場
 * @returns 見積もり
 */
function quote(settings: EngineSettings, referenceVideoSeconds: number, imageCount: number, fx: ExchangeRate) {
    return estimateCost({ engine: settings, referenceVideoSeconds, imageCount, referenceTokens: 0, promptCharacters: 0 }, fx);
}

/** モデルと課金経路だけが異なる待ち行列の行を作る。
 * @param id 試験で識別する名前 (先頭が c はクレジット、m は ModelArk、それ以外は Unlimited。25 を含めば Seedance 2.5)
 * @returns 判定対象の行
 */
function job(id: string): Take {
    const engineId = id.startsWith('c') ? 'runway-credits' : id.startsWith('m') ? 'modelark' : 'runway-unlimited';
    return { id, engine: { ...engine, engineId, model: id.includes('25') ? 'seedance-2.5' : 'seedance-2.0' } } as Take;
}

describe('Runway Unlimited の同時実行', () => {
    // 出典: 追補の同時実行規則。配列は待ち行列の並び順で、選択する ID まで固定する
    it.each([
        [[], ['u25a', 'u20a'], ['u25a']],
        [[], ['u20a', 'u25a'], ['u25a']],
        [[], ['u25a', 'u25b'], ['u25a']],
        [[], ['u20a', 'u20b', 'u20c'], ['u20a', 'u20b']],
        [['u25a'], ['u20a', 'u25b'], ['u20a']],
        [['u25a'], ['u25b'], []],
        [['u20a'], ['u25a', 'u20b'], []],
        [['u20a'], ['u20b'], ['u20b']],
        [['u20a', 'u20b'], ['u25a', 'u20c'], []],
        [['u25a', 'u20a'], ['u20b'], []],
        [['u25a', 'u20a'], ['c25a', 'c25b', 'm20a'], ['c25a', 'c25b', 'm20a']],
        [['c20a'], ['u25a', 'u20a'], ['u25a']],
    ])('生成中 %j・待ち %j から %j を選ぶ', (running, queued, expected) => {
        expect(selectNextTakes(queued.map(job), running.map(job)).map((take) => take.id)).toEqual(expected);
    });

    it('同じセッションの後続を飛ばし、別のセッションに空き枠を回す', () => {
        const queued = ['u20a', 'u20b', 'u20c'].map(job);
        expect(selectNextTakes(queued, [], (take) => take.id === 'u20c' ? 'second' : 'first')).toEqual([queued[0], queued[2]]);
    });

    it('受付不明の 2.5 は1枠を使う可能性があるため、残りの1枠だけを別の生成に使う', () => {
        const active = { ...job('u25a'), status: 'submitting' as const, job: { error: { step: 'submit-unknown', message: 'Unknown' } } };
        const queued = ['u20a', 'u20b'].map(job);
        expect(selectNextTakes(queued, [active])).toEqual([queued[0]]);
    });

    it('Unlimited の Seedance 2.0 は 480p と 720p だけを選べ、存在しないモデルは拒否する', () => {
        expect(capabilities({ engineId: 'runway-unlimited', model: 'seedance-2.0' }).resolutions).toEqual(['480p', '720p']);
        expect(() => capabilities({ engineId: 'modelark', model: 'h3' })).toThrow();
    });
});

describe('見積もり', () => {
    // 出典: ModelArk 調査3章、Runway 調査1章と追補。相場は試験用の150円
    const fx: ExchangeRate = { rate: 150, date: '2026-01-01', source: 'api' };

    it.each<[Partial<EngineSettings>, number, number, number]>([
        [{}, 0, 0, 1.1556],
        [{ model: 'seedance-2.0' }, 0, 0, 0.756],
        [{ resolution: '1080p' }, 0, 0, 2.8431],
        [{ engineId: 'runway-credits', duration: 10, resolution: '480p' }, 0, 0, 2],
        [{ engineId: 'runway-credits', duration: 10 }, 5, 0, 3.75],
        [{ engineId: 'runway-credits', duration: 10, resolution: '1080p' }, 5, 0, 8.5],
        [{ engineId: 'runway-credits', duration: 10, draft: true, resolution: '1080p' }, 0, 0, 2],
        // 720p は Runway の画面で確認した1秒30クレジット
        [{ engineId: 'runway-credits', model: 'seedance-2.0', duration: 10 }, 0, 0, 3],
        [{ engineId: 'runway-credits', model: 'seedance-2.0', duration: 10, resolution: '1080p' }, 0, 0, 4],
        [{ engineId: 'runway-credits', model: 'h3', duration: 10, resolution: '2K' }, 5, 2, 2.19],
        [{ engineId: 'runway-credits', model: 'h3', duration: 10, resolution: '768p' }, 0, 0, 1],
        [{ engineId: 'runway-unlimited' }, 15, 9, 0],
    ])('%j・参照動画 %i 秒・参照画像 %i 枚は $%d', (overrides, video, images, expected) => {
        expect(quote({ ...engine, ...overrides }, video, images, fx).usd).toBeCloseTo(expected, 8);
    });

    it('ModelArk のトークン数と最低トークン数の注記', () => {
        expect(quote(engine, 0, 0, fx).tokens).toBe(108000);
        expect(quote(engine, 2, 0, fx).note).toMatch(/公式の最低トークン数/);
        expect(quote(engine, 5, 0, fx).note).not.toMatch(/最低トークン数/);
    });

    it('キャッシュの相場は相場の日付と取得日を注記する', () => {
        const cached = quote(engine, 0, 0, { rate: 150, date: '2026-10-16', fetchedOn: '2026-10-19', source: 'cache' });
        expect(cached.note).toMatch(/相場の日付: 2026-10-16/);
        expect(cached.note).toMatch(/取得日: 2026-10-19/);
        expect(cached.fxDate).toBe('2026-10-16');
        expect(cached.fxFetchedOn).toBe('2026-10-19');
    });
});

describe('プロンプトの展開', () => {
    const identity = { dev: '1', ino: '2', size: 1, fingerprint: 'fixture' };
    const first = { refId: randomUUID(), identity, path: 'a.jpg', kind: 'image' as const };
    const second = { refId: randomUUID(), identity: { ...identity, ino: '3' }, path: 'b.jpg', kind: 'image' as const };
    const block = { id: randomUUID(), content: { paragraphs: [[{ type: 'text', text: 'Block ' }, { type: 'ref', refId: second.refId }]] } } as PromptBlock;
    const input = {
        engine, references: [second, first],
        prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Subject ' }, { type: 'ref', refId: first.refId }]] }, { type: 'block', blockId: block.id }] },
    } as Composition;

    it('参照の並び順で番号を振り、提供元の表記で出力する', () => {
        expect(expandPrompt(input, [block])).toBe('Subject @Image 2\nBlock @Image 1');
        expect(expandPrompt(input, [block], referenceFormatter('modelark'))).toBe('Subject @Image2\nBlock @Image1');
    });

    it('絵文字を1文字として数える', () => {
        expect(countPromptCharacters('A😀日')).toBe(3);
    });

    it('参照の一覧にない参照は拒否し、ブロックの参照はファイルの身元で解決する', () => {
        expect(() => expandPrompt({ ...input, references: [] }, [block])).toThrow(/参照/);
        const identityBlock = { ...block, content: { paragraphs: [[{ type: 'ref', identity: first.identity, path: first.path }]] } } as PromptBlock;
        expect(expandPrompt(input, [identityBlock])).toBe('Subject @Image 2\n@Image 2');
    });
});

describe('為替のキャッシュ', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // 公開 API への問い合わせが1日1回となることと、取得に失敗した場合の代替値を確認する
    it('1日1回だけ取得し、取得に失敗したらキャッシュ、キャッシュもなければ既定値を使う', async () => {
        let calls = 0;
        vi.stubGlobal('fetch', async () => {
            calls++;
            return Response.json({ date: '2026-01-01', rates: { JPY: 145 } });
        });
        expect((await readExchangeRate(directory, 150)).source).toBe('api');
        expect((await readExchangeRate(directory, 150)).source).toBe('cache');
        expect(calls).toBe(1);
        const filePath = path.join(directory, 'cache/usd-jpy.json');
        const cache = JSON.parse(await readFile(filePath, 'utf8'));
        expect(cache.fetchedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        await writeFile(filePath, JSON.stringify({ ...cache, checkedOn: '2000-01-01' }));
        vi.stubGlobal('fetch', async () => {
            calls++;
            throw new Error('Fixture offline');
        });
        const offline = await readExchangeRate(directory, 150);
        expect(offline.rate).toBe(145);
        expect(offline.fetchedOn).toBe(cache.fetchedOn);
        const empty = path.join(directory, 'empty');
        await mkdir(empty);
        expect((await readExchangeRate(empty, 151)).source).toBe('default');
        expect((await readExchangeRate(empty, 151)).rate).toBe(151);
        expect(calls).toBe(3);
    });
});
