import { formatReference } from '~/.server/engines/prompt';
import { AlibabaAdapter } from '~/.server/engines/providers/alibaba/adapter';
import { alibabaModels } from '~/.server/engines/providers/alibaba/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** Alibaba Cloud Model Studio の HappyWan シリーズ */
export const alibabaProvider: ProviderDefinition = {
    id: 'alibaba',
    label: 'Alibaba Cloud',
    isBillable: true,
    models: alibabaModels,
    formatReference: (kind, number) => formatReference(kind, number).replace(' ', ''),
    createAdapter: context => new AlibabaAdapter(context),
};
