import { formatReference } from '~/.server/engines/prompt';
import { ModelArkAdapter } from '~/.server/engines/providers/modelark/adapter';
import { modelArkModels } from '~/.server/engines/providers/modelark/models';

import type { ProviderDefinition } from '~/.server/engines/providers/types';

/** BytePlus ModelArk (Seedance の公式 API) */
export const modelArkProvider: ProviderDefinition = {
    id: 'modelark',
    label: 'ModelArk',
    isBillable: true,
    models: modelArkModels,
    /**
     * ModelArk の番号表記は種類名と番号を続ける (@Image1)
     * @param kind 参照の種類
     * @param number 種類ごとの番号
     * @returns API が使う参照表記
     */
    formatReference: (kind, number) => formatReference(kind, number).replace(' ', ''),
    createAdapter: (context) => new ModelArkAdapter(context),
};
