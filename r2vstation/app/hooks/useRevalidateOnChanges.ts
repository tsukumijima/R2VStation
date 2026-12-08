import { useEffect, useRef } from 'react';
import { useRevalidator } from 'react-router';

import { shouldRevalidateRoot } from '~/stores/navigation';


/** 変化の通知が続いたときに、まとめて1回だけ読み直すまでの待ち時間 (ミリ秒) */
const REVALIDATE_DEBOUNCE_MS = 250;


/**
 * サーバーからの変化の通知 (/api/events) を受けて、いまの画面の loader を読み直す
 *
 * エクスプローラーでの改名・移動や MCP からの変更を、開いている画面にすぐ出すために使う。
 * 読み直しは既存の DOM を残したまま行うので、選択・再生位置・入力中の内容は部品の側で保たれる。
 * 接続が切れたときは EventSource が自動でつなぎ直す。
 */
export function useRevalidateOnChanges(): void {
    const revalidator = useRevalidator();
    const revalidatorRef = useRef(revalidator);
    // 読み直しの最中に届いた通知 (その読み直しより後の変化を含むので、終わったらもう1回読む)
    const isPendingRef = useRef(false);

    useEffect(() => {
        revalidatorRef.current = revalidator;
        if (revalidator.state === 'idle' && isPendingRef.current === true) {
            isPendingRef.current = false;
            void revalidator.revalidate();
        }
    }, [revalidator]);

    useEffect(() => {
        const source = new EventSource('/api/events');
        let timer: number | null = null;
        const handleChanged = () => {
            // 画面遷移と重なっても承認待ち件数などの rootLoader 更新を取りこぼさないよう合図を残す
            shouldRevalidateRoot.value = true;
            // 書き込みが続くと通知も続くので、少し待ってからまとめて読み直す
            if (timer !== null) {
                window.clearTimeout(timer);
            }
            timer = window.setTimeout(() => {
                timer = null;
                if (revalidatorRef.current.state === 'idle') {
                    void revalidatorRef.current.revalidate();
                } else {
                    isPendingRef.current = true;
                }
            }, REVALIDATE_DEBOUNCE_MS);
        };
        source.addEventListener('changed', handleChanged);
        return () => {
            if (timer !== null) {
                window.clearTimeout(timer);
            }
            source.removeEventListener('changed', handleChanged);
            source.close();
        };
    }, []);
}
