// app/ 以下で参照している Iconify のアイコン名が、実在するアイコンかを調べる
// @iconify-icon/react は描画時に Iconify API からアイコンを取りに行くため、存在しない名前を書いても型検査もビルドも通り、画面ではアイコンが黙って消える
// 参照しているアイコン集のデータ (@iconify-json/*) を開発依存に置き、名前をその一覧と照合して、存在しないものがあれば失敗させる

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// 調べるディレクトリ (引数で渡せば、そのディレクトリを調べる)
const APP_DIR = process.argv[2] ?? fileURLToPath(new URL('../app/', import.meta.url));

// 開発依存に入れたアイコン集。アイコン集を増やすときは @iconify-json/<接頭辞> を追加してここへ足す
const ICON_SETS = ['solar', 'material-symbols', 'svg-spinners'];

// 接頭辞ごとの実在するアイコン名 (別名を含む)
const knownIconNames = new Map(ICON_SETS.map((prefix) => {
    const iconSet = require(`@iconify-json/${prefix}/icons.json`);
    return [prefix, new Set([...Object.keys(iconSet.icons), ...Object.keys(iconSet.aliases ?? {})])];
}));

/**
 * ディレクトリ以下の .ts / .tsx ファイルを再帰的に集める。
 * @param {string} dir 調べるディレクトリ
 * @returns {string[]} ファイルの絶対パス
 */
function collectSourceFiles(dir) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory() === true) {
            return collectSourceFiles(path);
        }
        return /\.tsx?$/.test(name) === true ? [path] : [];
    });
}

// 登録済みの接頭辞を持つ文字列リテラル ('solar:xxx' など) を、どこに書かれていてもアイコン名として扱う
const iconLiteralPattern = new RegExp(`['"\`]((?:${ICON_SETS.join('|')}):[a-z0-9-]+)['"\`]`, 'g');
// icon="..." と icon: '...' に書かれた名前は、未登録の接頭辞でも拾って、アイコン集の追加漏れとして報告する
const iconPropPattern = /\b(?:icon|[a-z]+Icon)\s*[=:]\s*['"]([a-z0-9-]+:[a-z0-9-]+)['"]/g;

const problems = [];
for (const file of collectSourceFiles(APP_DIR)) {
    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, index) => {
        const names = new Set([...line.matchAll(iconLiteralPattern), ...line.matchAll(iconPropPattern)].map((match) => match[1]));
        for (const name of names) {
            const [prefix, iconName] = name.split(':');
            const iconNames = knownIconNames.get(prefix);
            const location = `${relative(process.cwd(), file)}:${index + 1}`;
            if (iconNames === undefined) {
                problems.push(`${location}: ${name} (Missing development dependency: @iconify-json/${prefix})`);
            } else if (iconNames.has(iconName) === false) {
                problems.push(`${location}: ${name} (Unknown icon)`);
            }
        }
    });
}

if (problems.length > 0) {
    console.error(`Unknown Iconify icons found (${problems.length}):`);
    for (const problem of problems) {
        console.error(`  ${problem}`);
    }
    process.exit(1);
}
