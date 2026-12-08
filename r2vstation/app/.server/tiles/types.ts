/** タイルに描画する代表フレーム。frameIndex は表示順の0始まりのフレーム番号 */
export type SelectedFrame = {
    cutIndex: number;
    cutId: string;
    frameIndex: number;
    time: number;
};

export type FramePlan = {
    columns: number;
    frames: SelectedFrame[];
    rows: number;
};

export type FramePlanOptions = {
    columns?: number;
    mode: 'auto' | 'fixed';
    targetCount?: number;
};
