import { createContext } from 'react-router';


// プロセスごとに起動した常駐処理を loader・action から参照するためのコンテキスト
export type BackgroundServices = Record<string, never>;
export const backgroundServicesContext = createContext<BackgroundServices>();
