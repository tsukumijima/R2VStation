import { HiggsfieldAdapter } from '~/.server/engines/providers/higgsfield/adapter';
import { higgsfieldModels } from '~/.server/engines/providers/higgsfield/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** Higgsfield (MAGI・Kling・HappyWan) */
export const higgsfieldProvider: ProviderDefinition = {
    id: 'higgsfield',
    label: 'Higgsfield',
    isBillable: true,
    models: higgsfieldModels,
    // I2V と T2V は提供を終えた。過去のテイクを読めるようにだけ残す
    retiredModels: ['sand/magi-2/image-to-video', 'sand/magi-2/text-to-video'],
    createAdapter: (context) => new HiggsfieldAdapter(context),
};
