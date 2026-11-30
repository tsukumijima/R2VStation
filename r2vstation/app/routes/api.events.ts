import { backgroundServicesContext } from '~/context';

import type { LoaderFunctionArgs } from 'react-router';


/** 正本の変更を、接続中の画面へ SSE で通知する。
 * @param args loader の引数
 * @returns 変更通知のストリーム
 */
export function loader({ context, request }: LoaderFunctionArgs): Response {
    const { sync, shutdown } = context.get(backgroundServicesContext);
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder();
            const change = (event: { type: string }) => controller.enqueue(encoder.encode(`event: changed\ndata: ${JSON.stringify(event)}\n\n`));
            const heartbeat = setInterval(() => controller.enqueue(encoder.encode(': heartbeat\n\n')), 15000);
            const abort = () => { cleanup(); controller.close(); };
            cleanup = () => {
                clearInterval(heartbeat);
                sync.events.off('change', change);
                request.signal.removeEventListener('abort', abort);
                shutdown.signal.removeEventListener('abort', abort);
            };
            sync.events.on('change', change);
            request.signal.addEventListener('abort', abort, { once: true });
            shutdown.signal.addEventListener('abort', abort, { once: true });
            controller.enqueue(encoder.encode(': connected\n\n'));
            if (shutdown.signal.aborted || request.signal.aborted) abort();
        },
        cancel() { cleanup(); },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } });
}
