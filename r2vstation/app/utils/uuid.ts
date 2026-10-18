/**
 * UUID (v4) を作る
 *
 * crypto.randomUUID() は https か localhost でしか使えず、スマホから http で開いたときに落ちるので、
 * どこでも使える crypto.getRandomValues() から組み立てる。
 *
 * @returns UUID の文字列
 */
export function createUUID(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    // 版 (4) と変種 (RFC 4122) のビットを立てる
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
