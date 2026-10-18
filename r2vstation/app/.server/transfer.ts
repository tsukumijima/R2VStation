/** 送受信が続いている間は総所要時間で打ち切らず、応答待ちとデータの停止を検出する。
 * fetch の単一の期限ではアップロードと結果の読み取りまで打ち切るため、進行に応じて期限を更新する。
 * @param url 接続先
 * @param init リクエストの指定
 * @returns データの停止を監視する HTTP 応答
 */
export async function transfer(url: string, init: RequestInit = {}): Promise<Response> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** 通信が進むたびに、次のデータを待つ期限を設定する。
     * @param message 停止した工程の案内
     */
    const arm = (message: string) => {
        clearTimeout(timer);
        timer = setTimeout(() => abort.abort(new Error(message)), 30000);
    };
    /** ストリームを逐次読み、データが途絶えた場合だけ中断する。
     * @param source 送信か受信のデータ
     * @param isUpload 送信が終わった後も応答を待つか
     * @returns 背圧を保ったストリーム
     */
    const monitored = (source: ReadableStream<Uint8Array>, isUpload: boolean) => {
        const reader = source.getReader();
        return new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const result = await reader.read();
                    if (result.done) {
                        controller.close();
                        if (isUpload) arm('送信後30秒間、応答がありません。接続先の状態を確認してください。');
                        else clearTimeout(timer);
                        return;
                    }
                    arm('データの送受信が30秒間停止しました。接続を確認して、もう一度実行してください。');
                    controller.enqueue(result.value);
                } catch (error) { clearTimeout(timer); controller.error(abort.signal.aborted ? abort.signal.reason : error); }
            },
            async cancel(reason) { clearTimeout(timer); abort.abort(reason); await reader.cancel(reason); },
        });
    };
    const request = new Request(url, init);
    arm('接続先から30秒間、応答がありません。接続を確認してください。');
    try {
        const response = await fetch(request, {
            signal: AbortSignal.any([request.signal, abort.signal]),
            ...(request.body ? { body: monitored(request.body, true), duplex: 'half' } : {}),
        });
        clearTimeout(timer);
        if (!response.body) return response;
        arm('結果の受信が30秒間停止しました。接続を確認して、もう一度実行してください。');
        return new Response(monitored(response.body, false), { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) { clearTimeout(timer); throw error; }
}
