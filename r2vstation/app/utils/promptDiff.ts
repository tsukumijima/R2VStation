/** インライン文字・語句差分の1断片 */
export interface InlineDiffSegment {
    kind: 'same' | 'added' | 'removed';
    text: string;
}

/** 行単位差分の1行 */
export interface LineDiffRow {
    kind: 'same' | 'added' | 'removed';
    oldLineNumber: number | null;
    newLineNumber: number | null;
    text: string;
    /** 隣接する削除行・追加行の組で算出された語句レベルの差分断片 */
    segments?: InlineDiffSegment[];
}

/** 2つのプロンプト全文を比較した結果 */
export interface PromptDiffResult {
    rows: LineDiffRow[];
    addedCount: number;
    removedCount: number;
    isIdentical: boolean;
}

/**
 * 比較用の文字列を改行で分割する (CRLF を LF へ正規化する)
 *
 * @param text 対象文字列
 * @returns 行配列
 */
function splitLines(text: string): string[] {
    const normalized = text.replace(/\r\n/g, '\n');
    if (normalized === '') return [];
    return normalized.split('\n');
}

/**
 * 日本語と英語が混在する1行をインライン比較用の語句トークンへ分割する
 *
 * 英数字のまとまり・空白のまとまり・日本語の1文字単位へ分け、細かすぎず自然に差分が見えるようにする。
 *
 * @param line 1行のテキスト
 * @returns トークン配列
 */
function tokenizeInline(line: string): string[] {
    const matches = line.match(/[A-Za-z0-9_@.-]+|\s+|./gu);
    return matches ?? [];
}

/**
 * 隣り合う同一種別のインライン差分断片を1つへ結合する
 *
 * @param segments 結合前の断片配列
 * @returns 結合後の断片配列
 */
function mergeInlineSegments(segments: InlineDiffSegment[]): InlineDiffSegment[] {
    const merged: InlineDiffSegment[] = [];
    for (const seg of segments) {
        if (seg.text === '') continue;
        const prev = merged[merged.length - 1];
        if (prev !== undefined && prev.kind === seg.kind) {
            prev.text += seg.text;
        } else {
            merged.push({ ...seg });
        }
    }
    return merged;
}

/**
 * 2つの行テキスト間でトークン単位のインライン差分を計算する
 *
 * @param oldLine 変更前の1行
 * @param newLine 変更後の1行
 * @returns 変更前側と変更後側それぞれのハイライト断片配列
 */
function computeInlinePairDiff(oldLine: string, newLine: string): {
    oldSegments: InlineDiffSegment[];
    newSegments: InlineDiffSegment[];
} {
    const a = tokenizeInline(oldLine);
    const b = tokenizeInline(newLine);
    // 共通の前後接頭・接尾を先に削ってから LCS を計算し、長文段落でも変更箇所だけを高速にハイライトする
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
        prefix += 1;
    }
    let suffix = 0;
    while (
        suffix < a.length - prefix
        && suffix < b.length - prefix
        && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
        suffix += 1;
    }

    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const prefixText = prefix > 0 ? a.slice(0, prefix).join('') : '';
    const suffixText = suffix > 0 ? a.slice(a.length - suffix).join('') : '';

    if (midA.length * midB.length > 250000) {
        return {
            oldSegments: mergeInlineSegments([
                { kind: 'same', text: prefixText },
                { kind: 'removed', text: midA.join('') },
                { kind: 'same', text: suffixText },
            ]),
            newSegments: mergeInlineSegments([
                { kind: 'same', text: prefixText },
                { kind: 'added', text: midB.join('') },
                { kind: 'same', text: suffixText },
            ]),
        };
    }

    const m = midA.length;
    const n = midB.length;
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
        const row = i * stride;
        const nextRow = (i + 1) * stride;
        for (let j = n - 1; j >= 0; j--) {
            dp[row + j] = midA[i] === midB[j]
                ? dp[nextRow + j + 1] + 1
                : Math.max(dp[nextRow + j], dp[row + j + 1]);
        }
    }

    const oldSegs: InlineDiffSegment[] = prefixText !== '' ? [{ kind: 'same', text: prefixText }] : [];
    const newSegs: InlineDiffSegment[] = prefixText !== '' ? [{ kind: 'same', text: prefixText }] : [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (midA[i] === midB[j]) {
            oldSegs.push({ kind: 'same', text: midA[i] });
            newSegs.push({ kind: 'same', text: midB[j] });
            i += 1;
            j += 1;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
            oldSegs.push({ kind: 'removed', text: midA[i] });
            i += 1;
        } else {
            newSegs.push({ kind: 'added', text: midB[j] });
            j += 1;
        }
    }
    while (i < m) {
        oldSegs.push({ kind: 'removed', text: midA[i] });
        i += 1;
    }
    while (j < n) {
        newSegs.push({ kind: 'added', text: midB[j] });
        j += 1;
    }
    if (suffixText !== '') {
        oldSegs.push({ kind: 'same', text: suffixText });
        newSegs.push({ kind: 'same', text: suffixText });
    }

    return {
        oldSegments: mergeInlineSegments(oldSegs),
        newSegments: mergeInlineSegments(newSegs),
    };
}

/**
 * 2つのプロンプト全文の行単位・語句単位の差分を計算する
 *
 * @param oldText 比較元 (古い版) のプロンプト全文
 * @param newText 比較先 (新しい版) のプロンプト全文
 * @returns 行ごとの差分情報と増減行数
 */
export function computePromptDiff(oldText: string, newText: string): PromptDiffResult {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    const m = oldLines.length;
    const n = newLines.length;

    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }

    const rows: LineDiffRow[] = [];
    let i = 0;
    let j = 0;
    let addedCount = 0;
    let removedCount = 0;

    while (i < m && j < n) {
        if (oldLines[i] === newLines[j]) {
            rows.push({ kind: 'same', oldLineNumber: i + 1, newLineNumber: j + 1, text: oldLines[i] });
            i += 1;
            j += 1;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            rows.push({ kind: 'removed', oldLineNumber: i + 1, newLineNumber: null, text: oldLines[i] });
            removedCount += 1;
            i += 1;
        } else {
            rows.push({ kind: 'added', oldLineNumber: null, newLineNumber: j + 1, text: newLines[j] });
            addedCount += 1;
            j += 1;
        }
    }
    while (i < m) {
        rows.push({ kind: 'removed', oldLineNumber: i + 1, newLineNumber: null, text: oldLines[i] });
        removedCount += 1;
        i += 1;
    }
    while (j < n) {
        rows.push({ kind: 'added', oldLineNumber: null, newLineNumber: j + 1, text: newLines[j] });
        addedCount += 1;
        j += 1;
    }

    // 連続する削除ブロックと追加ブロックを前から対応付け、変更された語句をインラインハイライトする
    let cursor = 0;
    while (cursor < rows.length) {
        if (rows[cursor].kind !== 'removed') {
            cursor += 1;
            continue;
        }
        const remStart = cursor;
        while (cursor < rows.length && rows[cursor].kind === 'removed') cursor += 1;
        const remEnd = cursor;
        const addStart = cursor;
        while (cursor < rows.length && rows[cursor].kind === 'added') cursor += 1;
        const addEnd = cursor;

        const pairCount = Math.min(remEnd - remStart, addEnd - addStart);
        for (let k = 0; k < pairCount; k++) {
            const remRow = rows[remStart + k];
            const addRow = rows[addStart + k];
            const { oldSegments, newSegments } = computeInlinePairDiff(remRow.text, addRow.text);
            remRow.segments = oldSegments;
            addRow.segments = newSegments;
        }
    }

    return {
        rows,
        addedCount,
        removedCount,
        isIdentical: addedCount === 0 && removedCount === 0,
    };
}
