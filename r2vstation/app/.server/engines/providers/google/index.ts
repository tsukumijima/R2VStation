import { GoogleImageAdapter } from '~/.server/engines/providers/google/adapter';
import { googleModels } from '~/.server/engines/providers/google/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** Google (Nano Banana) */
export const googleProvider: ProviderDefinition = {
    id: 'google',
    label: 'Google',
    isBillable: true,
    models: googleModels,
    createAdapter: (context) => new GoogleImageAdapter(context),
};
