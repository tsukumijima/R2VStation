import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { tsImport } from 'tsx/esm/api';

const { capabilities } = await tsImport('../app/.server/engines/capabilities.ts', import.meta.url);
const { selectNextTakes } = await tsImport('../app/.server/engines/providers/runway/queue.ts', import.meta.url);
const { estimateCost: estimate, readExchangeRate } = await tsImport('../app/.server/engines/pricing.ts', import.meta.url);
const { expandPrompt, countPromptCharacters } = await tsImport('../app/.server/engines/prompt.ts', import.meta.url);
const { referenceFormatter } = await tsImport('../app/.server/engines/providers/index.ts', import.meta.url);

/** 出力設定と参照の集計から見積もる。
 * @param engine 出力設定
 * @param referenceVideoSeconds 参照動画の合計秒数
 * @param imageCount 参照画像の枚数
 * @param fx 相場
 * @returns 見積もり
 */
const estimateCost = (engine, referenceVideoSeconds, imageCount, fx) => estimate({ engine, referenceVideoSeconds, imageCount, referenceTokens: 0, promptCharacters: 0 }, fx);
const engine = { engineId: 'modelark', model: 'seedance-2.5', resolution: '720p', ratio: '16:9', duration: 5, generateAudio: true, draft: false };

/** モデルと課金経路だけが異なる待ち行列の行を作る。
 * @param id 試験で識別する名前
 * @returns 判定対象の行
 */
function job(id) { return { id, engine: { ...engine, engineId: id.startsWith('c') ? 'runway-credits' : id.startsWith('m') ? 'modelark' : 'runway-unlimited', model: id.includes('25') ? 'seedance-2.5' : 'seedance-2.0' } }; }

// 出典: 追補の同時実行規則。配列は待ち行列の並び順で、選択する ID まで固定する
const rows = [
    [[], ['u25a', 'u20a'], ['u25a', 'u20a']],
    [[], ['u20a', 'u25a'], ['u25a', 'u20a']],
    [[], ['u25a', 'u25b'], ['u25a']],
    [[], ['u20a', 'u20b', 'u20c'], ['u20a', 'u20b']],
    [['u25a'], ['u20a', 'u25b'], ['u20a']],
    [['u25a'], ['u25b'], []],
    [['u20a'], ['u25a', 'u20b'], []],
    [['u20a'], ['u20b'], ['u20b']],
    [['u20a', 'u20b'], ['u25a', 'u20c'], []],
    [['u25a', 'u20a'], ['u20b'], []],
    [['u25a', 'u20a'], ['c25a', 'c25b', 'm20a'], ['c25a', 'c25b', 'm20a']],
    [['c20a'], ['u25a', 'u20a'], ['u25a', 'u20a']],
];
for (const [running, queued, expected] of rows) assert.deepEqual(selectNextTakes(queued.map(job), running.map(job)).map((take) => take.id), expected);
console.log(`Unlimited scheduling: ${rows.length}/${rows.length}`);
assert.deepEqual(capabilities({ engineId: 'runway-unlimited', model: 'seedance-2.0' }).resolutions, ['480p', '720p']);
assert.throws(() => capabilities({ engineId: 'modelark', model: 'h3' }));

// 出典: ModelArk 調査3章、Runway 調査1章と追補。相場は試験用の150円
const fx = { rate: 150, date: '2026-01-01', source: 'api' };
const prices = [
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
];
for (const [overrides, video, images, expected] of prices) {
    const actual = estimateCost({ ...engine, ...overrides }, video, images, fx).usd;
    assert.ok(Math.abs(actual - expected) < 1e-8, JSON.stringify({ overrides, video, images, expected, actual }));
}
assert.equal(estimateCost(engine, 0, 0, fx).tokens, 108000);
assert.match(estimateCost(engine, 2, 0, fx).note, /公式の最低トークン数/);
assert.doesNotMatch(estimateCost(engine, 5, 0, fx).note, /最低トークン数/);
const cachedQuote = estimateCost(engine, 0, 0, { rate: 150, date: '2026-10-16', fetchedOn: '2026-10-19', source: 'cache' });
assert.match(cachedQuote.note, /相場の日付: 2026-10-16/);
assert.match(cachedQuote.note, /取得日: 2026-10-19/);
assert.equal(cachedQuote.fxDate, '2026-10-16');
assert.equal(cachedQuote.fxFetchedOn, '2026-10-19');
console.log(`Pricing: ${prices.length}/${prices.length}`);

const identity = { dev: '1', ino: '2', size: 1, fingerprint: 'fixture' };
const first = { refId: randomUUID(), identity, path: 'a.jpg', kind: 'image' };
const second = { refId: randomUUID(), identity: { ...identity, ino: '3' }, path: 'b.jpg', kind: 'image' };
const block = { id: randomUUID(), content: { paragraphs: [[{ type: 'text', text: 'Block ' }, { type: 'ref', refId: second.refId }]] } };
const input = { engine, references: [second, first], prompt: { segments: [{ type: 'text', paragraphs: [[{ type: 'text', text: 'Subject ' }, { type: 'ref', refId: first.refId }]] }, { type: 'block', blockId: block.id }] } };
assert.equal(expandPrompt(input, [block]), 'Subject @Image 2\nBlock @Image 1');
assert.equal(expandPrompt(input, [block], referenceFormatter('modelark')), 'Subject @Image2\nBlock @Image1');
assert.equal(countPromptCharacters('A😀日'), 3);
assert.throws(() => expandPrompt({ ...input, references: [] }, [block]), /参照/);
const identityBlock = { ...block, content: { paragraphs: [[{ type: 'ref', identity: first.identity, path: first.path }]] } };
assert.equal(expandPrompt(input, [identityBlock]), 'Subject @Image 2\n@Image 2');
console.log('Prompt expansion: 5/5');

// 公開 API への問い合わせが1日1回となることと、取得に失敗した場合の代替値を確認する
const directory = await mkdtemp(path.join(tmpdir(), 'r2vstation-exchange-'));
const originalFetch = global.fetch;
let calls = 0;
try {
    global.fetch = async () => { calls++; return Response.json({ date: '2026-01-01', rates: { JPY: 145 } }); };
    assert.equal((await readExchangeRate(directory, 150)).source, 'api');
    assert.equal((await readExchangeRate(directory, 150)).source, 'cache');
    assert.equal(calls, 1);
    const filePath = path.join(directory, 'cache/usd-jpy.json');
    const cache = JSON.parse(await readFile(filePath, 'utf8'));
    assert.match(cache.fetchedOn, /^\d{4}-\d{2}-\d{2}$/);
    await writeFile(filePath, JSON.stringify({ ...cache, checkedOn: '2000-01-01' }));
    global.fetch = async () => { calls++; throw new Error('Fixture offline'); };
    const offline = await readExchangeRate(directory, 150);
    assert.equal(offline.rate, 145); assert.equal(offline.fetchedOn, cache.fetchedOn);
    const empty = path.join(directory, 'empty'); await mkdir(empty);
    assert.equal((await readExchangeRate(empty, 151)).source, 'default');
    assert.equal((await readExchangeRate(empty, 151)).rate, 151);
    assert.equal(calls, 3);
    console.log('Exchange cache and fallbacks: 6/6');
} finally {
    global.fetch = originalFetch;
    await unlink(path.join(directory, 'cache/usd-jpy.json'));
    await unlink(path.join(directory, 'empty/cache/usd-jpy.json'));
    await rmdir(path.join(directory, 'cache')); await rmdir(path.join(directory, 'empty/cache')); await rmdir(path.join(directory, 'empty')); await rmdir(directory);
}
