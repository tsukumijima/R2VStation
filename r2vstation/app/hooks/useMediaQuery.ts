import { useCallback, useSyncExternalStore } from 'react';


/** PC の3列の配置に切り替える幅 (これより狭いとスマホの下端タブにする) */
export const DESKTOP_MEDIA_QUERY = '(min-width: 1024px)';


/**
 * メディアクエリが一致しているかを返し、画面幅の変化に追随する
 *
 * PC とスマホで部品を1回だけ描くために使う (CSS だけで出し分けると、エディタのような部品が2つ作られる)。
 *
 * @param query メディアクエリ
 * @returns 一致していれば true
 */
export function useMediaQuery(query: string): boolean {
    const subscribe = useCallback((onChange: () => void) => {
        const mediaQueryList = window.matchMedia(query);
        mediaQueryList.addEventListener('change', onChange);
        return () => mediaQueryList.removeEventListener('change', onChange);
    }, [query]);
    return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}
