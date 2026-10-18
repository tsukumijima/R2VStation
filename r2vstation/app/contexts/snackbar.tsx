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
};

export interface Snackbar {
    id: string;
    level: SnackbarLevel;
    text: string;
    action?: SnackbarAction;
    showing: boolean;
    destroying: boolean;
    hide: () => Promise<void>;
}

const snackbarsSignal = signal<Snackbar[]>([]);

function resolveShowOptions(options?: number | SnackbarShowOptions): Required<Pick<SnackbarShowOptions, 'timeout'>> & Pick<SnackbarShowOptions, 'action'> {
    if (typeof options === 'number') {
        return { timeout: options };
    }
    return {
        timeout: options?.timeout ?? DEFAULT_SNACKBAR_TIMEOUT_SEC,
        action: options?.action,
    };
}

export async function showSnackbar(level: SnackbarLevel, text: string, options?: number | SnackbarShowOptions): Promise<void> {
    const { timeout, action } = resolveShowOptions(options);
    // crypto.randomUUID() は https か localhost でしか使えず、別のマシンから http で開いたときに落ちるので nanoid で作る
    const snackbarID = nanoid();
    let isShowing = false;
    let isHiding = false;

    // 手動操作とタイムアウトが同じ表示状態を参照し、終了アニメーションを一度だけ進める
    const hide = async () => {
        if (isShowing === false || isHiding === true) {
            return;
        }
        isShowing = false;
        isHiding = true;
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
        action,
        showing: false,
        destroying: false,
        hide,
    };

    // 新しいスナックバーを追加
    snackbarsSignal.value = [...snackbarsSignal.value, snackbar];

    // 少し待ってからすぐに表示する
    await Utils.sleep(0.05);  // 少し待たないと表示時の CSS アニメーションが発生しない
    isShowing = true;
    // 状態を更新（このスナックバーのみを更新）
    snackbarsSignal.value = snackbarsSignal.value.map(
        snackbarItem => snackbarItem.id === snackbar.id ? { ...snackbarItem, showing: true } : snackbarItem,
    );

    // タイムアウト後も表示中の場合だけ終了処理へ進める
    await Utils.sleep(timeout);
    if (isShowing === true) {
        await hide();
    }
}

export function SnackbarProvider({ children }: { children: React.ReactNode }) {
    return children;
}

export const useSnackbar = () => {
    return { snackbars: snackbarsSignal.value, show: showSnackbar };
};
