import { signal } from '@preact/signals-react';


/** 作品マネージャーモーダルの開閉状態 (どの画面の左上ボタンからでも共通の1つのモーダルを開く) */
export const isProjectManagerOpen = signal(false);

/**
 * 作品マネージャーモーダルを開く
 */
export function openProjectManager(): void {
    isProjectManagerOpen.value = true;
}

/**
 * 作品マネージャーモーダルを閉じる
 */
export function closeProjectManager(): void {
    isProjectManagerOpen.value = false;
}
