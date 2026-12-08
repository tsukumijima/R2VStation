import { useLayoutEffect, useRef } from 'react';

import type { RefObject } from 'react';

/** 画面やペインごとの直近の縦スクロール位置 (リロードで消えてよい作業状態) */
const preservedScrollTops = new Map<string, number>();

/**
 * コンポーネントの再マウントやキー切り替えをまたいで縦スクロール位置を保持する。
 *
 * セッション切り替えで左ペインが再マウントされたり、別タブと行き来したりしても一覧の先頭へ戻らないように使う。
 *
 * @param scrollKey スクロール位置を識別するキー (作品 ID や画面・ワールド単位)
 * @returns スクロール対象の要素へ渡す ref
 */
export function usePreservedScroll<T extends HTMLElement>(scrollKey: string): RefObject<T | null> {
    const ref = useRef<T | null>(null);

    useLayoutEffect(() => {
        const element = ref.current;
        if (element === null) {
            return;
        }
        const saved = preservedScrollTops.get(scrollKey);
        if (saved !== undefined) {
            element.scrollTop = saved;
        }
        const handleScroll = () => {
            preservedScrollTops.set(scrollKey, element.scrollTop);
        };
        element.addEventListener('scroll', handleScroll, { passive: true });
        return () => {
            preservedScrollTops.set(scrollKey, element.scrollTop);
            element.removeEventListener('scroll', handleScroll);
        };
    }, [scrollKey]);

    return ref;
}
