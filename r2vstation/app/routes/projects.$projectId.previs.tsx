import { redirect } from 'react-router';
import { z } from 'zod';

import { previsShotInputSchema, previsStudioFor } from '~/.server/previs';
import { respond } from '~/.server/route-handlers';
import { previsShotSchema } from '~/.server/schema';
import { PrevisScreen } from '~/components/previs/PrevisScreen';
import { backgroundServicesContext } from '~/context';

import type { ActionFunctionArgs, LoaderFunctionArgs, ShouldRevalidateFunctionArgs } from 'react-router';

/**
 * ショットやワールドを選び替えただけ (URL のクエリだけが変わった遷移) では loader を読み直さない。
 * 選択は loader のデータから画面で引けるため。保存の後とファイルの変化の通知では読み直す。
 *
 * @param args 遷移の前後の URL と既定の判定
 * @returns loader を読み直すか
 */
export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
    if (formMethod === undefined && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search && nextUrl.searchParams.has('image') === false) return false;
    return defaultShouldRevalidate;
}

/**
 * 3D プリビズの撮影画面のデータを返す。
 * 素材画面から書き出した画像 (?image=) で開いたときは、来歴からワールドとショットを引いてその URL へ移る。
 *
 * @param args loader の引数
 * @returns 作品・ワールドとショット・解決済みのキャラクター・UI ステート
 */
export async function loader({ context, params, request }: LoaderFunctionArgs) {
    const { operations } = context.get(backgroundServicesContext);
    const projectID = z.string().uuid().parse(params.projectId);
    const previs = previsStudioFor(operations);
    const url = new URL(request.url);
    const image = url.searchParams.get('image');
    if (image !== null) {
        const found = await previs.findShotByExport(projectID, image);
        const next = new URLSearchParams(found !== undefined ? { worldId: found.worldId, shotId: found.shotId } : {});
        throw redirect(`${url.pathname}${next.size > 0 ? `?${next}` : ''}`);
    }
    const [{ project, sessions }, currentState, worlds] = await Promise.all([
        operations.openProject(projectID, { includeTileMetadata: false }),
        operations.readUIState(),
        previs.listWorlds(projectID),
    ]);
    const uiState = await operations.saveUIState({ lastProjectID: projectID, ...(currentState.lastProjectID !== projectID ? { lastSessionID: null } : {}) });
    // 画面の棒人間は撮影と同じ外観で描くため、ワールドごとにキャラクターの外観を解決して渡す
    const charactersByWorld = Object.fromEntries(await Promise.all(worlds.map(async (world) => [world.folder, await previs.resolveCharacters(world)] as const)));
    return {
        project,
        // 画面は直前に開いていたセッションが今もあるかだけを見るので、セッションは ID だけ返す
        sessions: sessions.map((session) => ({ id: session.id })),
        worlds,
        charactersByWorld,
        uiState,
    };
}
export type PrevisLoaderData = Awaited<ReturnType<typeof loader>>;

/**
 * 3D プリビズの撮影画面の action。ショットの保存・撮影・削除と元に戻す操作を処理する。
 *
 * @param args action の引数
 * @returns 操作結果と成功通知に使える文言
 */
export async function action({ context, params, request }: ActionFunctionArgs) {
    return respond(async () => {
        const { operations } = context.get(backgroundServicesContext);
        const projectID = z.string().uuid().parse(params.projectId);
        const previs = previsStudioFor(operations);
        const body = z.object({ intent: z.string(), worldId: z.string().min(1) }).passthrough().parse(await request.json());
        switch (body.intent) {
            case 'saveShot': {
                const shot = await previs.upsertShot(projectID, body.worldId, previsShotInputSchema.parse(body.shot));
                return { ok: true, message: `${shot.name} を保存しました。`, result: shot };
            }
            case 'captureShot': {
                // シャッターはいまのアングルをショットへ保存してから、同じ操作層で描画して書き出す
                const parsed = z.object({ shot: previsShotInputSchema, force: z.boolean().default(false) }).parse(body);
                const shot = await previs.upsertShot(projectID, body.worldId, parsed.shot);
                let rendered;
                try {
                    rendered = await previs.renderShot(projectID, body.worldId, shot.id, { force: parsed.force, signal: request.signal });
                } catch (error) {
                    // アングルはショットに保存済みなので、画面がそのショットを選んで撮り直せるよう保存したショットを添えて返す
                    // (新しいショットとして撮ったときに、撮り直しのたびに空のショットが増えないようにする)
                    console.error('Previs capture failed', error);
                    const reason = error instanceof Error ? error.message : String(error);
                    return Response.json({ ok: false, error: `${shot.name} のアングルは保存しましたが、撮影に失敗しました。${reason}`, shot }, { status: 400 });
                }
                return { ok: true, message: `${shot.name} を撮影しました。`, result: { shot, rendered } };
            }
            case 'deleteShot': {
                const removed = await previs.deleteShot(projectID, body.worldId, z.string().min(1).parse(body.shotId));
                return { ok: true, message: `${removed.shot.name} をワールドから外しました。`, result: removed };
            }
            case 'restoreShot': {
                const parsed = z.object({ shot: previsShotSchema, index: z.number().int().nonnegative() }).parse(body);
                const shot = await previs.restoreShot(projectID, body.worldId, parsed.shot, parsed.index);
                return { ok: true, message: `${shot.name} を元に戻しました。`, result: shot };
            }
            default:
                throw new Error('この画面では扱えない操作です。');
        }
    });
}

/**
 * 3D プリビズの撮影画面。ワールドとショットを選び、カメラのアングル・レンズ・ボケを調整して静止画と深度画像を書き出す。
 *
 * @returns 画面
 */
export default function PrevisPage() {
    return <PrevisScreen />;
}
