export default class Utils {
    /**
     * 値を指定範囲内へ収める。
     *
     * @param value 対象の値
     * @param min 下限
     * @param max 上限
     * @returns min 以上 max 以下に収めた値
     */
    static clamp(value: number, min: number, max: number): number {
        return Math.min(max, Math.max(min, value));
    }

    /**
     * 指定した秒数だけ待機する。
     *
     * @param seconds 待機する秒数
     * @returns 待機後に完了する Promise
     */
    static async sleep(seconds: number): Promise<void> {
        await new Promise<void>(resolve => setTimeout(resolve, seconds * 1000));
    }
}
