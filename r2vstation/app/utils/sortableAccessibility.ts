import type { Announcements, ScreenReaderInstructions, UniqueIdentifier } from '@dnd-kit/core';


/** 並べ替えの操作のしかた (スクリーンリーダー向け) */
const SCREEN_READER_INSTRUCTIONS: ScreenReaderInstructions = {
    draggable: 'スペースキーで持ち上げ、矢印キーで動かし、もう一度スペースキーで置きます。Escape キーで並べ替えをやめます。',
};


/**
 * dnd-kit の並べ替えで読み上げる文言を日本語にする
 *
 * dnd-kit の既定の文言は英語で、項目を内部の識別子で読み上げるため、項目の名前で読み上げる文言に置き換える。
 *
 * @param nameOf 識別子から項目の名前を引く
 * @returns DndContext の accessibility に渡す設定
 */
export function sortableAccessibility(nameOf: (id: UniqueIdentifier) => string): { announcements: Announcements; screenReaderInstructions: ScreenReaderInstructions } {
    return {
        screenReaderInstructions: SCREEN_READER_INSTRUCTIONS,
        announcements: {
            onDragStart: ({ active }) => `${nameOf(active.id)} を持ち上げました。`,
            onDragOver: ({ active, over }) => over !== null ? `${nameOf(active.id)} を ${nameOf(over.id)} の位置へ動かしています。` : `${nameOf(active.id)} は並びの外にあります。`,
            onDragEnd: ({ active, over }) => over !== null ? `${nameOf(active.id)} を ${nameOf(over.id)} の位置に置きました。` : `${nameOf(active.id)} を元の位置に戻しました。`,
            onDragCancel: ({ active }) => `${nameOf(active.id)} の並べ替えをやめました。`,
        },
    };
}
