import { randomUUID } from 'node:crypto';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { takeSchema } from '~/.server/schema';
import { toTakeItem } from '~/components/screens/viewModels';
import { TakeSummary, TakeTimeStamp, takeDurationLabel } from '~/components/TakeMeta';


const manualTake = {
    ...takeSchema.parse({
        id: randomUUID(), number: 1, version: 0, status: 'completed', origin: 'manual',
        createdAt: '2026-02-01T01:00:00Z', memo: '', ratings: { video: null, audio: null },
    }),
    isRejected: false,
};

it('従来のテイクに空のエージェント感想を補い、映像だけ5段階で受け付ける', () => {
    expect(manualTake.agentMemo).toBe('');
    expect(takeSchema.parse({ ...manualTake, ratings: { video: 5, audio: 3 } }).ratings).toEqual({ video: 5, audio: 3 });
    expect(takeSchema.safeParse({ ...manualTake, ratings: { video: 5, audio: 4 } }).success).toBe(false);
    expect(takeSchema.safeParse({ ...manualTake, ratings: { video: 6, audio: 3 } }).success).toBe(false);
});

it('手動で追加した時刻と Runway の生成時刻をカードとツールチップで区別する', () => {
    const manual = toTakeItem(manualTake, [], []);
    const imported = toTakeItem({
        ...manualTake,
        runwaySource: {
            model: 'Sample Model', resolution: '1080p', ratio: '16:9', hasAudio: false, duration: 4,
            createdAt: '2026-01-31T01:00:00Z', taskId: 'sample-task', assetId: 'sample-asset',
        },
    }, [], []);
    const now = Date.parse('2026-02-01T01:01:00Z');

    expect(renderToStaticMarkup(createElement(TakeTimeStamp, { take: manual, now }))).toContain('aria-label="追加した時刻 2026/02/01 10:00:00"');
    expect(renderToStaticMarkup(createElement(TakeSummary, { take: manual, kind: 'video', now }))).toContain('<dt>追加した時刻</dt>');
    expect(renderToStaticMarkup(createElement(TakeTimeStamp, { take: imported, now }))).toContain('aria-label="生成した時刻 2026/01/31 10:00:00"');
});

it('無効な投入時刻の生成中テイクに経過時間を表示しない', () => {
    const take = toTakeItem({ ...manualTake, origin: 'generated', status: 'generating', job: { submittedAt: 'invalid' } }, [], []);
    expect(takeDurationLabel(take, Date.parse('2026-02-01T01:01:00Z'))).toBeNull();
});

it('失敗した生成の詳細から過去の待ち順と進捗を除き、同じ受付の結果を取得し直せる', () => {
    const engineJobId = randomUUID();
    const error = { step: 'poll', message: 'Runway の画面から生成結果の状態を確認できませんでした。' };
    const take = takeSchema.parse({
        ...manualTake, origin: 'generated', status: 'failed',
        engine: { engineId: 'runway-unlimited', model: 'seedance-2.0', resolution: '720p', ratio: '16:9', duration: 15, draft: false },
        job: { engineJobId, engineStatus: 'running', queuePosition: 1, progress: 0.35, error },
    });
    const item = toTakeItem({ ...take, isRejected: false }, [], []);
    expect(item).toMatchObject({ status: 'failed', engineState: null, queuePosition: null, engineProgress: null, recovery: 'resume', error });
    expect(take.job?.engineJobId).toBe(engineJobId);
});
