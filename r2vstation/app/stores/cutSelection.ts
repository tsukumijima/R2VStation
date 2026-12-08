import { signal } from '@preact/signals-react';


/**
 * テイクごとに選んでいるカット (キーはテイク ID、値はカット ID)
 *
 * プレイヤーの再生位置が属するカットと、カットの帯や行を押して選んだカットをここへ記録し、数字キーの評価の対象にする。
 * 画面を移る間は残し、リロードで消えてよい。
 */
export const selectedCutIds = signal<ReadonlyMap<string, string>>(new Map());

/** 選んでいないカードでも、全カットの行とメモ欄を展開するか (結果の流れの上部の帯で切り替える) */
export const isAllCutMemosExpanded = signal(false);

/**
 * テイクの選んでいるカットを変える
 *
 * @param takeId 対象のテイク
 * @param cutId 選ぶカット
 */
export function selectCut(takeId: string, cutId: string): void {
    // 同じカットのままなら書き込まず、カードを描き直さない
    if (selectedCutIds.peek().get(takeId) === cutId) {
        return;
    }
    selectedCutIds.value = new Map(selectedCutIds.peek()).set(takeId, cutId);
}
