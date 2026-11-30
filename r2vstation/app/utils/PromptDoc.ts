import { mergeBlockParagraphs } from '~/utils/blockOverrides';

import type {
    BlockInline,
    FileIdentity,
    PromptBlockItem,
    PromptDoc,
    PromptInline,
    ReferenceItem,
    ReferenceKind,
    ReferenceLimits,
} from '~/components/GenerateViewModels';


/** 参照の種類ごとの表示名 (エンジンへ送る文字列と同じ英語表記にする) */
const KIND_LABELS: Record<ReferenceKind, string> = {
    image: 'Image',
    video: 'Video',
    audio: 'Audio',
};


/**
 * 2つのファイルの身元が同じファイルを指すかを判定する
 *
 * 設計書 2.1 と同じく、ino と dev の一致を第一にし、移動やコピーで ino が変わった場合は指紋で補う。
 *
 * @param a 比べる身元
 * @param b 比べる身元
 * @returns 同じファイルなら true
 */
export function isSameIdentity(a: FileIdentity, b: FileIdentity): boolean {
    return (a.ino === b.ino && a.dev === b.dev) || a.fingerprint === b.fingerprint;
}


/**
 * 参照欄の並びから、種類ごとの番号付きの表示名 (Image 1・Video 1) を求める
 *
 * 番号は保存せず、並べ替えのたびにここで計算し直す。
 *
 * @param references 参照欄の並び
 * @returns refId から表示名への対応
 */
export function computeReferenceLabels(references: readonly ReferenceItem[]): Map<string, string> {
    const counters: Record<ReferenceKind, number> = { image: 0, video: 0, audio: 0 };
    const labels = new Map<string, string>();
    for (const reference of references) {
        counters[reference.kind] += 1;
        labels.set(reference.refId, `${KIND_LABELS[reference.kind]} ${counters[reference.kind]}`);
    }
    return labels;
}


/**
 * ファイルのパスから表示用のファイル名を取り出す
 *
 * @param path 作品の置き場からの相対パス
 * @returns ファイル名
 */
export function basename(path: string): string {
    return path.split(/[\\/]/).pop() ?? path;
}


/**
 * 定型文ブロックの中の参照 (身元で指す) を、いまの参照欄の参照へ引き当てる
 *
 * @param identity ブロックに記録した参照の身元
 * @param references 参照欄の並び
 * @returns 参照欄にあればその参照、なければ null
 */
export function findReferenceByIdentity(identity: FileIdentity, references: readonly ReferenceItem[]): ReferenceItem | null {
    return references.find(reference => isSameIdentity(reference.identity, identity)) ?? null;
}


/**
 * プロンプトを、エンジンへ送る形の全文へ展開する
 *
 * チップは「@Image 1」に、定型文ブロックは中身に置き換え、段落は改行でつなぐ。
 * 文字数の表示と、外のアプリへのコピーの両方がこの形を使う。
 * エンジンごとの書式の違いはサーバー側のアダプタが吸収するので、ここでは共通の形だけを作る。
 *
 * @param doc プロンプト
 * @param references 参照欄の並び
 * @param blocks 定型文ブロックの一覧
 * @returns 展開した全文
 */
export function expandPromptDoc(doc: PromptDoc, references: readonly ReferenceItem[], blocks: readonly PromptBlockItem[]): string {
    const labels = computeReferenceLabels(references);
    const lines: string[] = [];
    for (const segment of doc.segments) {
        // 本文は段落ごと、ブロックは中身の段落ごとに1行へ展開する
        if (segment.type === 'text') {
            lines.push(...segment.paragraphs.map(paragraph => expandPromptInlines(paragraph, labels)));
        } else {
            const block = blocks.find(item => item.blockId === segment.blockId);
            if (block !== undefined) {
                lines.push(...mergeBlockParagraphs(block.content.paragraphs, segment.overrides).map(paragraph => expandBlockInlines(paragraph, references)));
            }
        }
    }
    return lines.join('\n');
}


/**
 * セッションのプロンプトの1段落を文字列へ展開する
 *
 * @param inlines 段落の要素
 * @param labels refId から表示名への対応
 * @returns 展開した文字列
 */
function expandPromptInlines(inlines: readonly PromptInline[], labels: ReadonlyMap<string, string>): string {
    return inlines.map(inline => inline.type === 'text' ? inline.text : `@${labels.get(inline.refId) ?? '参照なし'}`).join('');
}


/**
 * 定型文ブロックの1段落を文字列へ展開する
 *
 * ブロックの参照が参照欄にないときは、送る前に気づけるようにファイル名のまま残す。
 *
 * @param inlines 段落の要素
 * @param references 参照欄の並び
 * @returns 展開した文字列
 */
export function expandBlockInlines(inlines: readonly BlockInline[], references: readonly ReferenceItem[]): string {
    const labels = computeReferenceLabels(references);
    return inlines.map((inline) => {
        if (inline.type === 'text') {
            return inline.text;
        }
        const reference = findReferenceByIdentity(inline.identity, references);
        return reference !== null ? `@${labels.get(reference.refId)}` : `@${basename(inline.path)}`;
    }).join('');
}


/**
 * 参照の上限を超えている項目を、利用者に見せる文で返す
 *
 * 生成バーは1件でもあれば生成を押せなくし、参照欄は全件を出す。
 *
 * @param references 参照欄の並び
 * @param limits エンジンの参照の上限
 * @returns 超えている項目の説明 (超えていなければ空)
 */
export function getReferenceLimitProblems(references: readonly ReferenceItem[], limits: ReferenceLimits): string[] {
    const problems: string[] = [];
    const countOf = (kind: ReferenceKind) => references.filter(reference => reference.kind === kind).length;
    const secondsOf = (kind: ReferenceKind) => references
        .filter(reference => reference.kind === kind)
        .reduce((total, reference) => total + (reference.durationSec ?? 0), 0);

    const imageCount = countOf('image');
    const videoCount = countOf('video');
    const audioCount = countOf('audio');
    // 参照を受け付けないモデルでは、件数を並べずにそのことだけを書く
    if (limits.total === 0) {
        return references.length > 0 ? ['このモードでは参照を使いません'] : [];
    }
    // 件数の上限は種類ごとと合計の両方で調べ、何を何件外せばよいかを書く
    if (limits.image === 0 && imageCount > 0) {
        problems.push(`このモードでは画像を使えません (${imageCount} 枚)`);
    }
    if (limits.video === 0 && videoCount > 0) {
        problems.push(`このモードでは動画を使えません (${videoCount} 本)`);
    }
    if (limits.audio === 0 && audioCount > 0) {
        problems.push(`このモードでは音声を使えません (${audioCount} 本)`);
    }
    if (imageCount > limits.image && limits.image > 0) {
        problems.push(`画像が ${imageCount - limits.image} 枚多すぎます (${imageCount}/${limits.image})`);
    }
    if (videoCount > limits.video && limits.video > 0) {
        problems.push(`動画が ${videoCount - limits.video} 本多すぎます (${videoCount}/${limits.video})`);
    }
    if (audioCount > limits.audio && limits.audio > 0) {
        problems.push(`音声が ${audioCount - limits.audio} 本多すぎます (${audioCount}/${limits.audio})`);
    }
    if (references.length > limits.total) {
        problems.push(`参照が合計で ${references.length - limits.total} 件多すぎます (${references.length}/${limits.total})`);
    }
    const videoSeconds = secondsOf('video');
    const audioSeconds = secondsOf('audio');
    if (videoSeconds > limits.videoTotalSec && limits.videoTotalSec > 0) {
        problems.push(`動画の合計が ${formatSeconds(videoSeconds)} 秒で、上限の ${limits.videoTotalSec} 秒を超えています`);
    }
    if (audioSeconds > limits.audioTotalSec && limits.audioTotalSec > 0) {
        problems.push(`音声の合計が ${formatSeconds(audioSeconds)} 秒で、上限の ${limits.audioTotalSec} 秒を超えています`);
    }
    return problems;
}


/**
 * 秒数を小数1桁までの表示にする
 *
 * @param seconds 秒数
 * @returns 表示用の文字列
 */
function formatSeconds(seconds: number): string {
    return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}


/**
 * 円の金額を「1,156」の形にする
 *
 * @param jpy 金額
 * @returns 桁区切りの文字列
 */
export function formatJpy(jpy: number): string {
    return Math.round(jpy).toLocaleString('ja-JP');
}

/**
 * USD の金額を「$1.20」の形にする (10セント未満は1/10セントの桁まで出す)
 *
 * @param usd 金額
 * @returns ドル記号付きの文字列
 */
export function formatUsd(usd: number): string {
    return '$' + usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: usd < 0.1 ? 3 : 2 });
}

/**
 * 円とドルを並べた金額を「¥192 ($1.20)」の形にする (ドルの記録がない古い見積もりは円だけ)
 *
 * @param jpy 円換算の金額
 * @param usd ドルの金額
 * @returns 表示用の文字列
 */
export function formatPrice(jpy: number, usd: number | null | undefined): string {
    return `¥${formatJpy(jpy)}${usd !== null && usd !== undefined ? ` (${formatUsd(usd)})` : ''}`;
}

/**
 * 見積もりの金額を「約 ¥192 ($1.20)」の形にする
 *
 * @param jpy 円換算の金額
 * @param usd ドルの金額
 * @returns 表示用の文字列
 */
export function formatEstimate(jpy: number, usd: number | null | undefined): string {
    return `約 ${formatPrice(jpy, usd)}`;
}
