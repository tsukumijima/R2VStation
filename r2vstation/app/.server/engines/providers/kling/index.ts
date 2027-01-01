import { KlingAdapter, pricePerSecond } from '~/.server/engines/providers/kling/adapter';
import { videoCapabilities } from '~/.server/engines/providers/shared';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** Kling 公式 API のマルチ画像リファレンス生成 */
export const klingProvider: ProviderDefinition = {
    id: 'kling', label: 'Kling', isBillable: true,
    models: [{
        id: 'kling-4.5-preview', label: 'Kling 4.5 Preview', fileLabel: 'Kling4.5Preview',
        draftRetentionDays: 14,
        capabilities: videoCapabilities({
            resolutions: ['480p', '1080p'], durations: { min: 3, max: 45 },
            referenceLimits: { image: 9, video: 0, audio: 0, total: 9, videoTotalSec: 0, audioTotalSec: 0 },
            requiresReference: true, requiresPrompt: true, isAudioAlwaysOn: true, supportsDraft: true, promptMaxChars: 22000,
        }),
        /**
         * @param input 生成設定
         * @returns 出力秒数に基づく見積もり
         */
        price({ engine }) {
            const notes = ['期間限定の割引価格です。定価は 480p が $0.066/秒、1080p が $0.246/秒です。完了後に API からドルの請求額を取得できた場合は実績額を更新します。'];
            if (engine.draft || engine.resolution === '480p') notes.push('下書きは 480p で生成し、成功から14日間は別料金で本生成 (1080p) ができます。');
            return { usd: engine.duration * pricePerSecond(engine), notes };
        },
    }],
    formatReference: (_kind, number) => `@image_${number}`,
    createAdapter: (context) => new KlingAdapter(context),
};
