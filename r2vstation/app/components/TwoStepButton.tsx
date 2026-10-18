import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';
import { useSignal } from '@preact/signals-react';
import { useEffect, useRef } from 'react';

import type { ButtonProps } from '@heroui/react';


/** 1回目を押してから、もう一度押せる状態を保つ時間 (ミリ秒) */
const ARMED_RESET_MS = 4000;


interface TwoStepButtonProps {
    /** 2段階にするか (課金のある投入だけ true) */
    isTwoStep: boolean;
    /** 通常の文言 */
    label: string;
    /** 1回目を押した後の文言 (「約 ¥1,156 で生成」) */
    armedLabel: string;
    icon: string;
    isDisabled?: boolean;
    size?: ButtonProps['size'];
    className?: string;
    /** 投入する処理。終わるまでボタンを読み込み中にする */
    onConfirm: () => void | Promise<void>;
}


/**
 * 課金のある操作のための2段階のボタン
 *
 * 1回目で金額を書いた文言に変わり、数秒以内にもう一度押すと実行する。押さなければ元に戻る。
 * 課金のない操作では1回で実行する。
 */
export function TwoStepButton({ isTwoStep, label, armedLabel, icon, isDisabled = false, size = 'md', className, onConfirm }: TwoStepButtonProps) {
    const isArmed = useSignal(false);
    const isRunning = useSignal(false);
    const timerRef = useRef<number | null>(null);

    /**
     * 2回目を待つ状態を解く
     */
    const disarm = () => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        isArmed.value = false;
    };

    useEffect(() => () => {
        if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
        }
    }, []);

    // 押せなくなったら、2回目を待つ状態も解く
    useEffect(() => {
        if (isDisabled === true && timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
            isArmed.value = false;
        }
    }, [isDisabled, isArmed]);

    /**
     * 押したときの処理 (1回目は待ち状態にし、2回目か1段階のときに実行する)
     */
    const handlePress = async () => {
        if (isTwoStep === true && isArmed.value === false) {
            isArmed.value = true;
            timerRef.current = window.setTimeout(disarm, ARMED_RESET_MS);
            return;
        }
        disarm();
        isRunning.value = true;
        try {
            await onConfirm();
        } finally {
            isRunning.value = false;
        }
    };

    return (
        <Button
            size={size}
            color={isArmed.value === true ? 'warning' : 'primary'}
            className={className}
            isDisabled={isDisabled}
            isLoading={isRunning.value}
            onPress={() => void handlePress()}
        >
            {/* 2つの文言を同じ枠に重ね、長い方の幅を常に取る。1回目で幅が変わると周りが折り返し直し、2回目のクリックが別のボタンに当たるため */}
            <span className="grid justify-items-center">
                <span className={`col-start-1 row-start-1 inline-flex items-center gap-2 ${isArmed.value === true ? 'invisible' : ''}`}>
                    {isRunning.value === false && <Icon icon={icon} width="20" />}
                    {label}
                </span>
                {isTwoStep === true && (
                    <span className={`col-start-1 row-start-1 inline-flex items-center gap-2 ${isArmed.value === true ? '' : 'invisible'}`}>
                        {isRunning.value === false && <Icon icon="solar:check-circle-linear" width="20" />}
                        {armedLabel}
                    </span>
                )}
            </span>
        </Button>
    );
}
