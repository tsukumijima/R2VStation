import type { Composition, Take } from '~/.server/schema';

export type EngineSettings = Composition['engine'];
export const referenceLimits = { image: 9, video: 3, audio: 3, total: 15, videoTotalSec: 15, audioTotalSec: 15 };
const ratios = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const seedance = { ratios, durations: { min: 4, max: 15 }, supportsAudio: true, referenceLimits };
export const engineCapabilities = [
    // ModelArk の固定の文字数上限は未確認のため、null で表す
    { ...seedance, engineId: 'modelark', model: 'seedance-2.5', resolutions: ['480p', '720p', '1080p'], supportsDraft: true, promptMaxChars: null },
    { ...seedance, engineId: 'modelark', model: 'seedance-2.0', resolutions: ['480p', '720p', '1080p'], supportsDraft: false, promptMaxChars: null },
    // Runway の実画面で選べる解像度に合わせ、尺と参照数は全エンジンで 2.0 互換に保つ
    { ...seedance, engineId: 'runway-unlimited', model: 'seedance-2.5', resolutions: ['480p', '720p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-unlimited', model: 'seedance-2.0', resolutions: ['480p', '720p'], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', model: 'seedance-2.5', resolutions: ['480p', '720p', '1080p'], ratios: ['Auto', ...ratios], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', model: 'seedance-2.0', resolutions: ['480p', '720p', '1080p', '4K'], supportsDraft: false, promptMaxChars: 3500 },
    { ...seedance, engineId: 'runway-credits', model: 'h3', resolutions: ['768p', '2K'], durations: { min: 5, max: 15 }, supportsAudio: false, supportsDraft: false, promptMaxChars: 3500 },
] satisfies { engineId: EngineSettings['engineId']; model: EngineSettings['model']; resolutions: string[]; ratios: string[]; durations: { min: number; max: number }; supportsAudio: boolean; supportsDraft: boolean; promptMaxChars: number | null; referenceLimits: typeof referenceLimits }[];

/** エンジンとモデルの組に対応する能力を返す。
 * @param engine 選択した設定
 * @returns 対応する能力
 */
export function capabilities(engine: Pick<EngineSettings, 'engineId' | 'model'>) {
    const entry = engineCapabilities.find((item) => item.engineId === engine.engineId && item.model === engine.model);
    if (!entry) throw new Error('このエンジンでは選択したモデルを使えません。');
    return entry;
}

/** 待ち行列から投入可能なテイクを選ぶ。クレジットには枠の制約を掛けない。
 * @param queued queueKey 順の待ち行列
 * @param running 投入中または生成中のテイク
 * @returns この時点で投入できるテイク
 */
export function selectNextTakes<T extends Pick<Take, 'engine'>>(queued: readonly T[], running: readonly T[]): T[] {
    const selected = queued.filter((take) => take.engine && take.engine.engineId !== 'runway-unlimited');
    const active = running.filter((take) => take.engine?.engineId === 'runway-unlimited');
    const waiting = queued.filter((take) => take.engine?.engineId === 'runway-unlimited');
    // 空きが2枠あれば、待ち行列の先頭が 2.0 でも 2.5 から開始する
    const draftModel = waiting.find((take) => take.engine?.model === 'seedance-2.5');
    if (active.length === 0 && draftModel) { selected.push(draftModel); active.push(draftModel); }
    // 2.5 が待っている間に 2.0 を単独で追加すると、2.5 がいつまでも開始できない
    if (draftModel && !active.some((take) => take.engine?.model === 'seedance-2.5')) return selected;
    for (const take of waiting) {
        if (active.length >= 2) break;
        if (take.engine?.model !== 'seedance-2.0') continue;
        selected.push(take); active.push(take);
    }
    return selected;
}
