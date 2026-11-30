// 耐障害性のテストで、OS がファイル操作を完了した地点の直後に子プロセスを強制終了させる準備処理
// R2V_TEST_BOUNDARY で終了させる地点を選ぶ。本番コードに検証用の分岐を入れずに、ファイル操作の関数だけを包む
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';


const boundary = process.env.R2V_TEST_BOUNDARY ?? '';

// 生成した動画をセッションへ公開した直後 (ハードリンクの作成後)
const link = fs.promises.link;
fs.promises.link = async (source: fs.PathLike, destination: fs.PathLike) => {
    await link(source, destination);
    if (boundary === 'installed' && /[/\\]Take\d+_Seedance2\.5\.mp4$/.test(String(destination))) process.kill(process.pid, 'SIGKILL');
};

// JSON の記録を一時ファイルから置き換えた直後
const rename = fs.rename;
fs.rename = ((source: fs.PathLike, destination: fs.PathLike, callback: fs.NoParamCallback) => rename(source, destination, (error) => {
    if (!error) {
        const target = String(destination);
        // OpenAI の応答の本文を保存した直後
        if (boundary === 'openai-raw' && /[/\\]response\.json$/.test(target)) process.kill(process.pid, 'SIGKILL');
        // Higgsfield の受付 ID を記録した直後
        if (boundary === 'higgs-id' && target.includes('higgsfield') && target.endsWith('.json') && JSON.parse(fs.readFileSync(target, 'utf8')).request_id) process.kill(process.pid, 'SIGKILL');
        // 投入の準備中の状態、または実績額を正本へ書いた直後
        if ((boundary === 'preparing' || boundary === 'budget') && target.endsWith('Session.json')) {
            const takes: { status: string; cost?: { actualJpy?: number } }[] = JSON.parse(fs.readFileSync(target, 'utf8')).takes;
            if (takes.some((take) => boundary === 'preparing' ? take.status === 'preparing' : take.cost?.actualJpy !== undefined)) process.kill(process.pid, 'SIGKILL');
        }
    }
    callback(error);
})) as typeof fs.rename;
syncBuiltinESMExports();
