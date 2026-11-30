import type { BrowserContext, Page } from 'patchright';
import type { RunwayBrowser } from '~/.server/engines/runway';
import type { Take } from '~/.server/schema';


/** 投入の記録 (runway/jobs/<テイク ID>.json) のうち、テストが組み立てる項目 */
export type RunwayJobRecord = {
    sessionUrl: string;
    state: 'prepared' | 'attempted' | 'accepted';
    previousIndexes: number[];
    previousGenerationKeys?: string[];
    resultIndex?: number;
    resultImagePaths?: string[];
    expectedModel?: string;
    inputPrompt?: string;
    inputReferences?: { label: string; assetID: string }[];
    outputKind?: 'image' | 'video';
    imageCount?: number;
};

/** テストから差し替える RunwayBrowser の内部。
 * 実際の Runway の画面を開かずに、受付と結果の行の対応だけを偽のページで検証するために使う。
 * 偽のページは使う操作だけを実装した部分的なオブジェクトなので、ページの型は any で受ける。
 */
export interface RunwayBrowserInternals {
    context?: BrowserContext | object;
    page?: Page | object;
    readPrompt(page: any): Promise<string>;
    readReferenceAssetIDs(page: any): Promise<{ label: string; assetID: string }[]>;
    resultRows(page: any): any;
    lastResultIndex(page: any): Promise<number>;
    resultOnPage(page: any, job: RunwayJobRecord): Promise<unknown>;
    assetIDs(page: any, name: string): Promise<string[]>;
    uploadReferences(page: any, take: Partial<Take>, project: { id: string; name: string; path: string }, homeUrl: URL, signal: AbortSignal): Promise<void>;
    operate<T>(signal: AbortSignal, operation: (page: any, setStep: (step: string) => void) => Promise<T>): Promise<T>;
    readJob(takeID: string): Promise<RunwayJobRecord | undefined>;
    prepareOnPage(page: any, take: Take): Promise<RunwayJobRecord>;
}

/** RunwayBrowser の内部をテストから扱える型で返す。
 * @param browser 対象の自動操作
 * @returns 同じインスタンスの内部
 */
export function runwayInternals(browser: RunwayBrowser): RunwayBrowserInternals {
    return browser as unknown as RunwayBrowserInternals;
}
