import { expect, it } from 'vitest';

import { computeGenerationDurationSeconds, elapsedSecondsSince, formatJstDateTime } from '~/utils/dateTime';


it.each([
    ['2024-02-29T21:30:45.123Z', '2024/03/01 06:30:45'],
    ['2026-01-01T19:30:00-05:00', '2026/01/02 09:30:00'],
    ['2026-01-02T01:30:00+01:00', '2026/01/02 09:30:00'],
    [0, '1970/01/01 09:00:00'],
])('タイムゾーン付きの日時やミリ秒 %s を日本時間に変換する', (value, expected) => {
    expect(formatJstDateTime(value)).toBe(expected);
});

it.each([
    'invalid',
    '2026-01-01',
    '2026-01-01T12:00:00',
    '2026-02-29T00:00:00Z',
    '2024-04-31T00:00:00+09:00',
    '2024-01-01T24:00:00Z',
    '2024-01-01T00:00:00+09:60',
    NaN,
    Infinity,
    9e15,
])('タイムゾーンがない日時や無効な日時 %s は表示しない', (value) => {
    expect(formatJstDateTime(value)).toBeNull();
});

it('投入と完了が有効なときだけ、同じ瞬間を基準に経過時間と所要時間を求める', () => {
    const submittedAt = '2026-02-01T09:00:00+09:00';
    const completedAt = '2026-02-01T00:01:00.900Z';
    const now = Date.parse(completedAt);
    expect(elapsedSecondsSince(submittedAt, now)).toBe(60);
    expect(elapsedSecondsSince('2026-02-30T00:00:00Z', now)).toBeNull();
    expect(elapsedSecondsSince(null, now)).toBeNull();
    expect(elapsedSecondsSince(submittedAt, Infinity)).toBeNull();
    expect(elapsedSecondsSince(submittedAt, 0)).toBeNull();

    const times = { origin: 'generated' as const, createdAt: submittedAt, submittedAt, completedAt, providerCompletedAt: null };
    expect(computeGenerationDurationSeconds(times)).toBeCloseTo(60.9);
    expect(computeGenerationDurationSeconds({ ...times, submittedAt: 'invalid' })).toBeNull();
    expect(computeGenerationDurationSeconds({ ...times, completedAt: '2026-02-01T10:00:00' })).toBeNull();
    expect(computeGenerationDurationSeconds({ ...times, completedAt: '2026-01-01T00:01:00Z' })).toBeNull();
    expect(computeGenerationDurationSeconds({ ...times, origin: 'manual', submittedAt: null })).toBeNull();
});
