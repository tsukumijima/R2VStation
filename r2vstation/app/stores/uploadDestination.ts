import { signal } from '@preact/signals-react';


/** 作品の参照の種類 (02_Reference の下のフォルダ) */
export const PROJECT_REFERENCE_KINDS = ['Location', 'Look', 'Motion', 'Other'] as const;

/** ライブラリのキャラクターの参照の種類 */
export const LIBRARY_REFERENCE_KINDS = ['Capture', 'Face', 'Outfit', 'Sheet', 'Look'] as const;

/** アップロードの保存先 (画面での形) */
export type UploadDestination =
    | { scope: 'project'; kind: typeof PROJECT_REFERENCE_KINDS[number] }
    | { scope: 'library'; character: string; kind: typeof LIBRARY_REFERENCE_KINDS[number] };

/** サーバーの UI ステートに保存する形 (作品の参照は作品の ID を持つ) */
export type StoredUploadDestination =
    | { projectID: string; kind: typeof PROJECT_REFERENCE_KINDS[number] }
    | { character: string; kind: typeof LIBRARY_REFERENCE_KINDS[number] }
    | null;

/** 直前に選んだアップロードの保存先 (次のアップロードの既定にする)。正本はサーバーの UI ステート */
export const lastUploadDestination = signal<UploadDestination>({ scope: 'project', kind: 'Other' });

/**
 * サーバーの UI ステートに保存されていた直前の保存先を、画面の既定として取り込む
 *
 * @param stored UI ステートの直前の保存先
 */
export function adoptStoredUploadDestination(stored: StoredUploadDestination): void {
    if (stored === null) {
        return;
    }
    lastUploadDestination.value = 'projectID' in stored
        ? { scope: 'project', kind: stored.kind }
        : { scope: 'library', character: stored.character, kind: stored.kind };
}

/**
 * 画面で選んだ保存先を覚え、UI ステートに保存する形にする
 *
 * @param destination 選んだ保存先
 * @param projectID いまの作品 (作品の参照を選んだときに記録する)
 * @returns UI ステートに保存する形 (作品のない画面で作品の参照を選ぶことはないので、そのときは null)
 */
export function rememberUploadDestination(destination: UploadDestination, projectID: string | null): StoredUploadDestination {
    lastUploadDestination.value = destination;
    if (destination.scope === 'library') {
        return { character: destination.character, kind: destination.kind };
    }
    return projectID !== null ? { projectID, kind: destination.kind } : null;
}

/**
 * 保存先をフォルダのパスで表す (利用者に見せる文言用)
 *
 * @param destination 保存先
 * @returns 作品フォルダか置き場からのパス
 */
export function describeUploadDestination(destination: UploadDestination): string {
    return destination.scope === 'project'
        ? `02_Reference/${destination.kind}`
        : `Library/Characters/${destination.character || '(キャラクター名)'}/${destination.kind}`;
}
