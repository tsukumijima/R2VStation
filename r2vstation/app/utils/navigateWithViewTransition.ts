import type { NavigateFunction, NavigateOptions, To } from 'react-router';


/**
 * 対応しているブラウザでは画面のフェードを伴って URL を移動する。
 *
 * @param navigate React Router の画面遷移関数
 * @param to 移動先
 * @param options 履歴の置き換えなどの画面遷移オプション
 */
export function navigateWithViewTransition(navigate: NavigateFunction, to: To, options?: NavigateOptions): void {
    if (document.startViewTransition === undefined) {
        navigate(to, options);
        return;
    }
    document.startViewTransition(() => {
        navigate(to, options);
    });
}
