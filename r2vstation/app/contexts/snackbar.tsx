import { signal } from '@preact/signals-react';
import { nanoid } from 'nanoid';

import { DEFAULT_SNACKBAR_TIMEOUT_SEC } from '~/constants';
import Utils from '~/utils';


export type SnackbarLevel = 'success' | 'warning' | 'error' | 'info' | 'default';

export type SnackbarAction = {
    label: string;
    icon: string;
    onPress: () => void | Promise<void>;
};

export type SnackbarShowOptions = {
    timeout?: number;
    action?: SnackbarAction;
    /** その場で選べる操作が2つ以上あるとき (「参照欄に追加」と「素材ツールで開く」など) */
    actions?: SnackbarAction[];
};

export interface Snackbar {
    id: string;
    level: SnackbarLevel;
    text: string;
    actions: SnackbarAction[];
    showing: boolean;
    destroying: boolean;
    hide: () => Promise<void>;
}

const snackbarsSignal = signal<Snackbar[]>([]);

function resolveShowOptions(options?: number | SnackbarShowOptions): { timeout: number; actions: SnackbarAction[] } {
    if (typeof options === 'number') {
        return { timeout: options, actions: [] };
    }
    return {
        timeout: options?.timeout ?? DEFAULT_SNACKBAR_TIMEOUT_SEC,
        actions: [...(options?.action !== undefined ? [options.action] : []), ...(options?.actions ?? [])],
    };
}

export async function showSnackbar(level: SnackbarLevel, text: string, options?: number | SnackbarShowOptions): Promise<void> {
    const { timeout, actions } = resolveShowOptions(options);
    // crypto.randomUUID() は https か localhost でしか使えず、別のマシンから http で開いたときに落ちるので nanoid で作る
    const snackbarID = nanoid();
    // 表示の状態は閉じる処理 (別の関数) からも書き換えるので、1つの入れ物にまとめる
    const state = { isShowing: false, isHiding: false };

    // 手動操作とタイムアウトが同じ表示状態を参照し、終了アニメーションを一度だけ進める
    const hide = async () => {
        // 表示の前 (出る直前の短い待ち) に置き換えられたときも閉じる
        if (state.isHiding === true) {
            return;
        }
        state.isShowing = false;
        state.isHiding = true;
        // 表示を閉じる状態を先に配信し、各 Snackbar の退場を同じタイミングで開始する
        snackbarsSignal.value = snackbarsSignal.value.map(
            snackbarItem => snackbarItem.id === snackbarID ? { ...snackbarItem, showing: false } : snackbarItem,
        );
        await Utils.sleep(0.2);
        // 高さを縮める状態へ移し、残った Snackbar の位置を滑らかに詰める
        snackbarsSignal.value = snackbarsSignal.value.map(
            snackbarItem => snackbarItem.id === snackbarID ? { ...snackbarItem, destroying: true } : snackbarItem,
        );
        await Utils.sleep(0.3);
        // 退場アニメーションが完了した Snackbar を表示対象から外す
        snackbarsSignal.value = snackbarsSignal.value.filter(snackbarItem => snackbarItem.id !== snackbarID);
    };

    // Snackbar をスタックに追加
    const snackbar: Snackbar = {
        id: snackbarID,
        level,
        text,
        actions,
        showing: false,
        destroying: false,
        hide,
    };

    // 同じ種類 (エラーかそれ以外か) の表示中のスナックバーは、新しいものに置き換える
    // 縦に積むと互いに重なり、画面の上端の操作 (テイクの見出しなど) を隠すため
    for (const shown of snackbarsSignal.value) {
        if ((shown.level === 'error') === (level === 'error') && shown.destroying === false) {
            void shown.hide();
        }
    }

    // 新しいスナックバーを追加
    snackbarsSignal.value = [...snackbarsSignal.value, snackbar];

    // 少し待ってからすぐに表示する
    await Utils.sleep(0.05);  // 少し待たないと表示時の CSS アニメーションが発生しない
    // 出る前に新しいスナックバーに置き換えられていれば、出さずに終える
    if (state.isHiding === true) {
        return;
    }
    state.isShowing = true;
    // 状態を更新（このスナックバーのみを更新）
    snackbarsSignal.value = snackbarsSignal.value.map(
        snackbarItem => snackbarItem.id === snackbar.id ? { ...snackbarItem, showing: true } : snackbarItem,
    );

    // タイムアウト後も表示中の場合だけ終了処理へ進める
    await Utils.sleep(timeout);
    if (state.isShowing === true) {
        await hide();
    }
}

export function SnackbarProvider({ children }: { children: React.ReactNode }) {
    return children;
}

export const useSnackbar = () => {
    return { snackbars: snackbarsSignal.value, show: showSnackbar };
};
