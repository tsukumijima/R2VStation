import { WaveSpeedAdapter } from '~/.server/engines/providers/wavespeed/adapter';
import { waveSpeedModels } from '~/.server/engines/providers/wavespeed/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** WaveSpeedAI (MAGI・Kling・HappyWan の R2V) */
export const waveSpeedProvider: ProviderDefinition = {
    id: 'wavespeed',
    label: 'WaveSpeedAI',
    isBillable: true,
    models: waveSpeedModels,
    formatReference: (kind, number) => `@${kind}_${number}`,
    createAdapter: (context) => new WaveSpeedAdapter(context),
};
