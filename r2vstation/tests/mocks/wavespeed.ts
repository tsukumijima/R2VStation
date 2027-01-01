import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { readBody, sendJson, startMockServer, type MockServer } from './http';


type MagiInput = { prompt: string; aspect_ratio: string; duration: number; generate_audio: boolean; reference_images?: string[]; reference_videos?: string[]; reference_audios?: string[] };

export type WaveSpeedMock = MockServer & {
    uploads: { id: string; filename: string; contentType: string; bytes: number }[];
    submissions: MagiInput[];
    predictionIDs: string[];
    polls: Map<string, number>;
    authorizations: (string | undefined)[];
    readonly downloads: number;
    /** 受け付ける API キー。設定画面での変更を再現するときに書き換える */
    expectedKey: string;
};

const validKeys = ['prompt', 'aspect_ratio', 'duration', 'generate_audio', 'reference_images', 'reference_videos', 'reference_audios'];

/** WaveSpeedAI の MAGI-2 R2V (アップロード・投入・結果の取得・出力の配信) を、公式の応答の形 ({ code, message, data }) で再現するモックを起動する。
 * プロンプトに [mock-submit-drop]・[mock-submit-500]・[mock-submit-400]・[mock-poll-retry]・[mock-fail]・[mock-download-<status>] を含めると、各エラーの経路を再現する。
 * @param sampleVideo 出力として配信する動画
 * @param expectedKey 受け付ける API キー
 * @returns 起動したモック
 */
export async function startWaveSpeedMock(sampleVideo: string, expectedKey: string): Promise<WaveSpeedMock> {
    const predictions = new Map<string, MagiInput>();
    let downloads = 0;
    let base = '';
    // テストが書き換える expectedKey を応答の処理から読めるよう、返すオブジェクトそのものに状態を持たせる
    const state: WaveSpeedMock = {
        url: '', port: 0, close: async () => {},
        uploads: [], submissions: [], predictionIDs: [], polls: new Map(), authorizations: [], expectedKey,
        get downloads() { return downloads; },
    };
    const server = await startMockServer(async (request, response) => {
        const url = new URL(request.url ?? '/', base);
        const body = await readBody(request);
        if (request.method === 'GET' && url.pathname.startsWith('/outputs/')) {
            const status = Number(url.pathname.split('/').pop()) || 200;
            if (status !== 200) {
                response.writeHead(status);
                response.end();
                return;
            }
            downloads++;
            response.writeHead(200, { 'Content-Type': 'video/mp4' });
            response.end(await readFile(sampleVideo));
            return;
        }
        state.authorizations.push(request.headers.authorization);
        if (request.headers.authorization !== `Bearer ${state.expectedKey}`) return sendJson(response, 401, { code: 401, message: 'Unauthorized' });
        if (request.method === 'POST' && url.pathname === '/api/v3/media/upload/binary') {
            const text = body.toString('latin1');
            // file パートの見出し (ファイル名と MIME タイプ) だけを読む
            const header = /name="file"; filename="([^"]+)"\r\nContent-Type: ([^\r\n]+)\r\n\r\n/i.exec(text);
            const filename = header?.[1];
            const contentType = header?.[2];
            if (!/multipart\/form-data/.test(request.headers['content-type'] ?? '') || !/name="file"/.test(text) || !filename || !contentType) return sendJson(response, 400, { code: 400, message: 'file field required' });
            const id = randomUUID();
            state.uploads.push({ id, filename, contentType, bytes: body.length });
            return sendJson(response, 200, { code: 200, message: 'success', data: { type: 'file', download_url: `${base}/files/${id}/${filename}`, filename, size: body.length } });
        }
        const model = url.pathname.slice('/api/v3/'.length);
        const isMagi25 = model === 'sand-ai/magi-2.5/reference-to-video';
        if (request.method === 'POST' && (isMagi25 || model === 'sand-ai/magi-2/reference-to-video')) {
            const input = JSON.parse(body.toString()) as MagiInput;
            state.submissions.push(input);
            if (input.prompt.includes('[mock-submit-500]')) return sendJson(response, 502, { code: 502, message: 'Bad gateway' });
            // 公式スキーマに合わない入力は 400 で拒否する
            if (Object.keys(input).some((key) => !validKeys.includes(key)) || typeof input.prompt !== 'string' || input.prompt.length > 15000 || !['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].includes(input.aspect_ratio) ||
                !Number.isInteger(input.duration) || input.duration < 4 || input.duration > 30 || typeof input.generate_audio !== 'boolean' ||
                (input.reference_images?.length ?? 0) > (isMagi25 ? 50 : 10) || (input.reference_videos?.length ?? 0) > (isMagi25 ? 10 : 5) ||
                (input.reference_audios?.length ?? 0) > (isMagi25 ? 10 : 5) || input.prompt.includes('[mock-submit-400]')) {
                return sendJson(response, 400, { code: 400, message: 'Invalid input' });
            }
            const id = randomUUID();
            predictions.set(id, input);
            state.predictionIDs.push(id);
            // 受付履歴には予測 ID が残り、投入元だけが応答を受け取れなかった状況を再現する
            if (input.prompt.includes('[mock-submit-drop]')) {
                response.destroy();
                return;
            }
            return sendJson(response, 200, { code: 200, message: 'success', data: { id, model, status: 'created', outputs: [], urls: { get: `${base}/api/v3/predictions/${id}/result` }, error: '' } });
        }
        const match = /^\/api\/v3\/predictions\/([^/]+)\/result$/.exec(url.pathname);
        if (request.method === 'GET' && match) {
            const input = predictions.get(match[1]);
            if (!input) return sendJson(response, 404, { code: 404, message: 'Not found' });
            const polls = (state.polls.get(match[1]) ?? 0) + 1;
            state.polls.set(match[1], polls);
            const isRetrying = input.prompt.includes('[mock-poll-retry]');
            if (isRetrying && polls <= 4) return sendJson(response, [429, 503, 403, 404][polls - 1], { code: 0, message: 'Retry later' });
            // 再試行させた分は数えず、成功した確認の回数で状態を進める
            const answered = isRetrying ? polls - 4 : polls;
            const status = answered === 1 ? 'created' : answered === 2 ? 'processing' : input.prompt.includes('[mock-fail]') ? 'failed' : 'completed';
            const downloadStatus = /\[mock-download-(\d+)\]/.exec(input.prompt)?.[1] ?? '200';
            return sendJson(response, 200, { code: 200, message: 'success', data: { id: match[1], status, outputs: status === 'completed' ? [`${base}/outputs/${downloadStatus}`] : [], error: status === 'failed' ? 'Mock generation failed. Revise the prompt.' : '' } });
        }
        sendJson(response, 404, { code: 404, message: 'Not found' });
    });
    base = server.url;
    state.url = server.url;
    state.port = server.port;
    state.close = server.close;
    return state;
}
