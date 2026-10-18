import { signal } from '@preact/signals-react';


/** 作品の参照の種類 (02_Reference の下のフォルダ) */
export const PROJECT_REFERENCE_KINDS = ['Location', 'Look', 'Motion', 'Other'] as const;

/** ライブラリのキャラクターの参照の種類 */
export const LIBRARY_REFERENCE_KINDS = ['Capture', 'Face', 'Outfit', 'Sheet', 'Look'] as const;

/** アップロードの保存先 */
export type UploadDestination =
    | { scope: 'project'; kind: typeof PROJECT_REFERENCE_KINDS[number] }
    | { scope: 'library'; character: string; kind: typeof LIBRARY_REFERENCE_KINDS[number] };

/** 直前の選択を覚えておくキー (サーバーの UI ステートができたら、そちらへ移す) */
const STORAGE_KEY = 'r2vstation.uploadDestination';

/**
 * 保存しておいた直前の選択を読む
 *
 * @returns 直前の選択 (なければ作品の Other)
 */
function readStoredDestination(): UploadDestination {
    try {
        const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as UploadDestination | null;
        // 読めた値が今の種類の一覧に合うときだけ使う
        if (stored?.scope === 'project' && PROJECT_REFERENCE_KINDS.includes(stored.kind) === true) {
            return stored;
        }
        if (stored?.scope === 'library' && LIBRARY_REFERENCE_KINDS.includes(stored.kind) === true && typeof stored.character === 'string') {
            return stored;
        }
    } catch {
        // 読めない値は捨てて既定に戻す
    }
    return { scope: 'project', kind: 'Other' };
}

/** 直前に選んだアップロードの保存先 (次のアップロードの既定にする) */
export const lastUploadDestination = signal<UploadDestination>(typeof window !== 'undefined' ? readStoredDestination() : { scope: 'project', kind: 'Other' });

/**
 * アップロードの保存先を覚える
 *
 * @param destination 選んだ保存先
 */
export function rememberUploadDestination(destination: UploadDestination): void {
    lastUploadDestination.value = destination;
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(destination));
    } catch {
        // 保存できない環境では、この画面を開いている間だけ覚える
    }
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
