import { createContext } from 'react-router';

import type { BackgroundServices } from '~/.server/services';


// プロセスごとに起動した常駐処理を loader・action から参照するためのコンテキスト
export type { BackgroundServices } from '~/.server/services';
export const backgroundServicesContext = createContext<BackgroundServices>();
