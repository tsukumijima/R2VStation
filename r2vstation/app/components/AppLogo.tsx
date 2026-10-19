/**
 * R2VStation のマーク (参照のカードから再生の三角が出てくる形)
 *
 * public/icon.svg と同じ図形で、manifest のアイコンもここから作る。
 *
 * @param props.size 一辺の大きさ (px)
 */
export function AppLogo({ size }: { size: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="shrink-0">
            <defs>
                <linearGradient id="app-logo-gradient" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stopColor="#5BB4F2" />
                    <stop offset="1" stopColor="#1F6FC4" />
                </linearGradient>
            </defs>
            <rect x="2" y="2" width="60" height="60" rx="15" fill="url(#app-logo-gradient)" />
            <rect x="12" y="17" width="22" height="30" rx="4" fill="none" stroke="#FFFFFF" strokeOpacity="0.55" strokeWidth="3" />
            <path d="M29 21.6v20.8a2 2 0 0 0 3.05 1.7l16.9-10.4a2 2 0 0 0 0-3.4L32.05 19.9A2 2 0 0 0 29 21.6z" fill="#FFFFFF" />
        </svg>
    );
}
