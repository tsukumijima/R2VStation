import { z } from 'zod';

import { readOnly, sessionInput, textResult, type McpToolContext } from '~/.server/mcp/shared';
import { characterPatchSchema, vconSchema } from '~/.server/schema';
import { vconCutInputSchema, vconSettingsInputSchema } from '~/.server/vcon';
import { cutTimings } from '~/.server/vcon-export';

/** Vコンテのツールを登録する。
 * Vコンテは当面の制作フローで使わないため、server.ts の呼び出しをコメントアウトして封印している (docs/20261208_cut_review_and_mcp_redesign.md の第1節)。
 * コードは再開に備えて残し、型検査の対象に保つ。
 * @param context MCP リクエストの文脈
 */
export function registerVconTools({ server, operations }: McpToolContext): void {
    server.registerTool('get_vcon', {
        description: 'Vコンテ (03_Previs/VCon.json) を返します。BGM などの音声トラック、カット列 (尺・字コンテ・仮セリフ・モード・紐づくセッション・採用テイク)、カットへ紐づく完成動画アイテム (videoItems: cutId・offsetInCutSec・filePath・inSec・outSec)、キャラクターの上書きを含みます。cutIds でカットと所属動画アイテムを絞れます。キーフレーム (frames) は includeFrames: true のとき (cutIds 指定時の既定) だけ返し、それ以外は frameCount だけ返します。cutTimings は各カットの Vコンテ上の開始・終了秒、missingFiles は見つからない素材の作品内パスです。save_vcon に渡す vcon は、cutIds なし・includeFrames: true で取得してください。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1).optional(), includeFrames: z.boolean().optional() }, annotations: readOnly,
    }, async ({ projectID, cutIds, includeFrames }) => {
        const view = await operations.vcon.read(projectID);
        const unknown = (cutIds ?? []).filter((id) => !view.vcon.cuts.some((cut) => cut.id === id));
        if (unknown.length) throw new Error(`カット ${unknown.join('・')} が見つかりません。get_vcon で全カットを確認してください。`);
        const timings = view.vcon.cuts.length ? cutTimings(view.vcon).map(({ cut, startSec, endSec }) => ({ cutId: cut.id, title: cut.title, startSec, endSec })) : [];
        const shouldIncludeFrames = includeFrames ?? cutIds !== undefined;
        const cuts = view.vcon.cuts.filter((cut) => !cutIds || cutIds.includes(cut.id));
        const videoItems = view.vcon.videoItems.filter((item) => !cutIds || cutIds.includes(item.cutId));
        return textResult({
            ...view, vcon: { ...view.vcon, cuts: shouldIncludeFrames ? cuts : cuts.map(({ frames, ...cut }) => ({ ...cut, frameCount: frames.length })), videoItems },
            cutTimings: timings.filter((timing) => !cutIds || cutIds.includes(timing.cutId)), totalDurationSec: timings.at(-1)?.endSec ?? 0,
        });
    });

    server.registerTool('save_vcon', {
        description: 'Vコンテ全体を保存します。get_vcon (cutIds なし・includeFrames: true) で取得した vcon を編集して渡してください。素材のパス (filePath) は作品フォルダからの相対パスです。カット1つの編集は upsert_vcon_cut、fps・解像度・BPM・音声トラック・キャラクターの上書きは update_vcon_settings の方が安全です。',
        inputSchema: { projectID: sessionInput.projectID, vcon: vconSchema },
    }, async ({ projectID, vcon }) => {
        const saved = await operations.vcon.save(projectID, vcon);
        return textResult({ message: 'Vコンテを保存しました。', cutCount: saved.cuts.length });
    });

    server.registerTool('update_vcon_settings', {
        description: 'カット列を上書きせずに Vコンテの設定を更新します。fps・resolution・bpm (null で解除)・bpmOffsetSec は指定したものだけ変えます。audioTracks.upsert は id が一致するトラックの指定項目だけを上書きし、id がないか見つからなければ追加します (新規は filePath が必須、outSec 省略時は素材の尺)。audioTracks.remove は id で削除します。characterOverrides はキャラクター名ごとに、この作品だけの身長・頭身・識別色・説明を上書きします。素材のパスは作品フォルダからのパスです。',
        inputSchema: { projectID: sessionInput.projectID, ...vconSettingsInputSchema.shape, characterOverrides: z.record(z.string().min(1), characterPatchSchema).optional() },
    }, async ({ projectID, characterOverrides, ...settings }) => {
        const hasSettings = Object.values(settings).some((value) => value !== undefined);
        let vcon = hasSettings ? await operations.vcon.updateSettings(projectID, settings) : undefined;
        for (const [name, patch] of Object.entries(characterOverrides ?? {})) vcon = await operations.vcon.setCharacterOverride(projectID, name, patch);
        if (!vcon) throw new Error('変更する設定を指定してください。');
        return textResult({ message: 'Vコンテの設定を保存しました。', fps: vcon.fps, resolution: vcon.resolution, bpm: vcon.bpm, bpmOffsetSec: vcon.bpmOffsetSec, audioTracks: vcon.audioTracks, characterOverrides: vcon.characterOverrides });
    });

    server.registerTool('upsert_vcon_cut', {
        description: 'カットを追加するか、同じ id のカットへ指定した項目だけを上書きします。id を省略すると新しいカットを作ります (durationSec が必須)。index で挿入・移動の位置を指定できます。mode は blank・text (字コンテ)・2d・3d (worldId でワールドを指定)・video (videoSource で作品内の動画の inSec〜outSec を当てる) です。linkedSessionIds を変えると、セッション側の紐づけも揃えます。',
        inputSchema: { projectID: sessionInput.projectID, cut: vconCutInputSchema, index: z.number().int().nonnegative().optional() },
    }, async ({ projectID, cut, index }) => {
        const result = await operations.vcon.upsertCut(projectID, cut, index);
        return textResult({ message: 'カットを保存しました。', cut: result.cut, index: result.vcon.cuts.findIndex((item) => item.id === result.cut.id) });
    });

    server.registerTool('delete_vcon_cut', {
        description: 'Vコンテからカットを削除し、紐づいていたセッションの紐づけからも外します。セッションとテイクのファイルは削除しません。',
        inputSchema: { projectID: sessionInput.projectID, cutId: z.string().min(1) },
    }, async ({ projectID, cutId }) => {
        const vcon = await operations.vcon.deleteCut(projectID, cutId);
        return textResult({ message: 'カットを削除しました。', cutCount: vcon.cuts.length });
    });

    server.registerTool('reorder_vcon_cuts', {
        description: 'カットを並べ替えます。cutIds には全カットの id を新しい順に並べてください。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)) },
    }, async ({ projectID, cutIds }) => {
        await operations.vcon.reorderCuts(projectID, cutIds);
        return textResult({ message: 'カットを並べ替えました。' });
    });

    server.registerTool('link_cut_session', {
        description: 'カットとセッションを紐づけ (isLinked: true)、または解除します (false)。VCon.json と Session.json の両方を揃えます。紐づけたセッションのテイクは assign_take_to_cuts でカットへ当て込めます。',
        inputSchema: { projectID: sessionInput.projectID, cutId: z.string().min(1), sessionID: z.string().uuid(), isLinked: z.boolean() },
    }, async ({ projectID, cutId, sessionID, isLinked }) => {
        await operations.vcon.setCutSessionLink(projectID, cutId, sessionID, isLinked);
        return textResult({ message: isLinked ? 'セッションをカットへ紐づけました。' : 'セッションの紐づけを解除しました。' });
    });

    server.registerTool('assign_take_to_cuts', {
        description: '完了した動画テイクを、そのセッションに紐づくカットへ完成動画アイテム (videoItems) として当て込みます。カットの範囲から作ったセッションは作成時の区間でテイクを切り分けて各カットへ、それ以外は各カットへテイク全体を当て込み、アイテムがカットより長い場合は所属カットの後ろを自動で引き伸ばします。',
        inputSchema: { ...sessionInput, takeID: z.string().uuid() },
    }, async ({ projectID, sessionID, takeID }) => {
        const result = await operations.vcon.assignTakeToCuts(projectID, sessionID, takeID);
        return textResult({ message: `このテイクを Vコンテの${result.updatedCutIds.length}カットに当て込みました。`, ...result });
    });

    server.registerTool('export_vcon_video', {
        description: '連続するカットの範囲 (cutIds 省略時は全カット) をサーバーで1本のプリビズ MP4 (Vコンテの fps と解像度) にして 03_Previs/Exports へ書き出します。動画のカットは素材、採用テイクのあるカットはそのテイク、それ以外は字コンテの文字・2D の構成の静止画になり、3D のカットは画面からの書き出しでだけ描画されます (サーバーではタイトルと説明の文字カード)。端数は黒で埋めて整数秒にします。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1).optional(), name: z.string().optional(), includeAudio: z.boolean().default(true) },
    }, async ({ projectID, cutIds, name, includeAudio }) => {
        const exported = await operations.vcon.exportRange(projectID, { cutIds, name, includeAudio });
        return textResult({ message: 'プリビズ動画を書き出しました。', ...exported });
    });

    server.registerTool('create_session_from_vcon_range', {
        description: '連続するカットの範囲 (合計2〜15秒の範囲) を参照動画にした動画の生成セッションを作り、カットと紐づけます。exportPath (作品内の書き出し済み MP4) を省略するとサーバーで範囲を書き出しますが、サーバーの書き出しでは 3D のカットはタイトルと説明の文字カードになります。3D の構図を参照にしたいときは、画面で書き出した MP4 を exportPath に渡してください。下書きには、参照動画 (音声は渡さない設定) と、各カットの切り替わり秒数・字コンテ・仮セリフのメモが入ります。生成や課金は行いません。',
        inputSchema: { projectID: sessionInput.projectID, cutIds: z.array(z.string().min(1)).min(1), name: z.string().optional(), exportPath: z.string().optional() },
    }, async ({ projectID, cutIds, name, exportPath }) => {
        const result = await operations.vcon.createSessionFromRange(projectID, { cutIds, name, exportPath });
        return textResult({ message: 'カットの範囲から生成セッションを作りました。', sessionID: result.session.id, name: result.session.name, exportPath: result.exportPath, cutTimings: result.cutTimings, engine: result.session.draft.engine });
    });

    server.registerTool('export_vcon_ymmp', {
        description: 'Vコンテを YMM4 のプロジェクト (.ymmp) の土台として 01_Project/<作品名>_VCon.ymmp へ書き出します (同名があれば連番を付け、既存のファイルは上書きしません)。上の段に音声トラック、下の段に各カットの採用動画を並べます。previsVideoPath (作品内の全体のプリビズ MP4) を渡すと、採用動画のないカットにその区間を当てます。渡さなければ仮のテキストを置きます。',
        inputSchema: { projectID: sessionInput.projectID, previsVideoPath: z.string().optional() },
    }, async ({ projectID, previsVideoPath }) => {
        const result = await operations.vcon.exportYmmp(projectID, { previsVideoPath });
        return textResult({ message: 'YMM4 のプロジェクトを書き出しました。', ...result });
    });
}
