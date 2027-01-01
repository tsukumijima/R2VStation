import styles from './MaterialTransition.module.scss';


/** 素材のパスごとの画像の縦横比 (幅 / 高さ)。一覧のサムネイルか原寸の画像を読み込んだときに覚える */
const aspectRatios = new Map<string, number>();


/**
 * 素材の縦横比を覚える
 *
 * 拡大表示の画像は、原寸の画像の読み込みを待たずに表示の大きさを決めたいので、先に読み込まれる一覧のサムネイルから縦横比を取っておく。
 * サムネイルは縦横比を保ったまま縮小しているので、原寸の画像と同じ縦横比になる。
 *
 * @param path 素材の、作品の置き場からの相対パス
 * @param width 画像の幅 (px)
 * @param height 画像の高さ (px)
 */
export function rememberAspectRatio(path: string, width: number, height: number): void {
    if (width > 0 && height > 0) {
        aspectRatios.set(path, width / height);
    }
}


/**
 * 覚えている素材の縦横比を返す
 *
 * @param path 素材の、作品の置き場からの相対パス
 * @returns 幅 / 高さ (まだ分からなければ null)
 */
export function aspectRatioOf(path: string): number | null {
    return aspectRatios.get(path) ?? null;
}


/**
 * 一覧のタイルの画像を返す (読み込み済みの画像だけ)
 *
 * 拡大表示を開閉するときに、タイルの画像と1枚表示の画像をつなぐために使う。
 *
 * @param path 素材の、作品の置き場からの相対パス
 * @returns タイルの画像 (画面に描画されていないか、まだ読み込めていなければ null)
 */
export function findTileImage(path: string): HTMLImageElement | null {
    return document.querySelector<HTMLImageElement>(`[data-material-path="${CSS.escape(path)}"] img[data-loaded]`);
}


/**
 * 拡大表示の開閉で、タイルと1枚表示の間を画像が拡大・縮小していくアニメーションを行うかを返す
 *
 * 動きを減らす設定のときは、アニメーションせずにフェードだけで開閉する。
 *
 * @returns アニメーションさせるなら true
 */
export function canAnimateMaterialImage(): boolean {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches === false;
}


/**
 * 画像の複製を1枚だけ画面の最前面に置き、from の位置と大きさから to の位置と大きさまで動かす
 *
 * 動かすのはこの複製の1枚だけなので、後ろの一覧や拡大表示を描き直さずに済む。
 * 複製は動き終わっても残すので、呼び出し元が後ろの画像を表示し直してから element.remove() で取り除く。
 *
 * @param src 画像の URL
 * @param from 動き始める位置と大きさ
 * @param to 動き終わる位置と大きさ
 * @returns 複製の要素と、動き終わったときに解決される Promise
 */
export function flyMaterialImage(src: string, from: DOMRect, to: DOMRect): { element: HTMLElement; finished: Promise<void> } {
    // 複製は、切り抜かずに画像の全体を表示する1枚表示の側 (面積の大きいほう) の位置と大きさで1回だけ配置する
    // 位置と大きさを毎フレーム変えるとレイアウトが毎フレーム走るので、動かすのは GPU の合成だけで済む transform にする
    const base = from.width * from.height >= to.width * to.height ? from : to;
    const element = document.createElement('div');
    element.className = styles['material-flying-image'];
    element.style.left = `${base.left}px`;
    element.style.top = `${base.top}px`;
    element.style.width = `${base.width}px`;
    element.style.height = `${base.height}px`;
    const image = document.createElement('img');
    image.className = styles['material-flying-image__image'];
    image.src = src;
    image.alt = '';
    element.append(image);
    document.body.append(element);

    // 外枠は配置した箱を各時点の位置と大きさに合わせて伸び縮みさせ、はみ出した部分を切り抜く
    // タイルは画像を縦横比のまま切り抜いて並べているので、中の画像は外枠の伸び縮みを打ち消しつつ、箱を覆う大きさまで拡大して見せる
    const toKeyframes = (rect: DOMRect) => {
        const scaleX = rect.width / base.width;
        const scaleY = rect.height / base.height;
        const coverScale = Math.max(scaleX, scaleY);
        return {
            outer: { transform: `translate(${rect.left - base.left}px, ${rect.top - base.top}px) scale(${scaleX}, ${scaleY})` },
            inner: { transform: `scale(${coverScale / scaleX}, ${coverScale / scaleY})` },
        };
    };
    const start = toKeyframes(from);
    const end = toKeyframes(to);
    const timing: KeyframeAnimationOptions = {
        duration: 220,
        easing: 'cubic-bezier(0.26, 0.68, 0.55, 0.99)',
        fill: 'forwards',
    };
    const animation = element.animate([start.outer, end.outer], timing);
    image.animate([start.inner, end.inner], timing);
    return { element, finished: animation.finished.then(() => undefined, () => undefined) };
}
