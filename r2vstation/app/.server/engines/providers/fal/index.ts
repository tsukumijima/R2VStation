import { formatReference } from '~/.server/engines/prompt';
import { FalAdapter } from '~/.server/engines/providers/fal/adapter';
import { falModels } from '~/.server/engines/providers/fal/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** fal.ai (MiniMax H3 系・Kling・HappyWan の R2V) */
export const falProvider: ProviderDefinition = {
    id: 'fal',
    label: 'fal.ai',
    isBillable: true,
    models: falModels,
    // 参照を使わない T2V・I2V は提供を終えた。過去のテイクを読めるようにだけ残す
    retiredModels: ['minimax/h3-max/text-to-video', 'minimax/h3-max-turbo/text-to-video', 'minimax/h3-max-turbo/image-to-video'],
    /**
     * fal の参照表記は Image 1 / Video 1 / Audio 1
     * @param kind 参照の種類
     * @param number 種類ごとの番号
     * @returns API が使う参照表記
     */
    formatReference: (kind, number) => formatReference(kind, number).replace(/^@/, ''),
    createAdapter: (context) => new FalAdapter(context),
};
