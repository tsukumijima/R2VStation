import { OpenAIImageAdapter } from '~/.server/engines/providers/openai/adapter';
import { openAIModels } from '~/.server/engines/providers/openai/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** OpenAI (GPT Image) */
export const openAIProvider: ProviderDefinition = {
    id: 'openai',
    label: 'OpenAI',
    isBillable: true,
    models: openAIModels,
    createAdapter: (context) => new OpenAIImageAdapter(context),
};
