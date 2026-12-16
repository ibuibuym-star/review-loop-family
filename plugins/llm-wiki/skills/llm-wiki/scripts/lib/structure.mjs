// wiki の形を見る。目録（index.md）と各ページの食い違い、リンクの壊れ、孤立、資料の取り込み漏れ、目録の長さ、ページの置き方。
// 誤り（errors）と疑い（suspects）に分けて返すだけで、ファイルは書き換えない。終了コードは決めない（CLI の仕事）。
// 点検の考え方は Astro-Han/karpathy-llm-wiki（MIT）の Lint の節から借りた。コードは移植していない。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { listPages, parseLines, readPage, targetOf } from "./page.mjs";
import { isDir, isFile, toPath } from "./paths.mjs";

const EXTERNAL_RE = /^(?:https?:|mailto:)/i;
const INDEX_DATE_RE = /（更新 (\d{4}-\d{2}-\d{2})）/;
// log の「新しいこと無し:」の後ろの、最初の空白までのトークン（パスの候補）。
const LOG_SKIP_RE = /^## \[\d{4}-\d{2}-\d{2}\] 取り込み \| 新しいこと無し: (\S+)/;
const INDEX_LIMIT = 200;
const WIKI_FILES = new Set(["index.md", "log.md"]);

const toSlash = (p) => p.split(sep).join("/");
const splitLines = (text) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r?\n/);

// # から後ろ（節の名前）を外す。
const beforeHash = (target) => target.split("#")[0];

// 絶対パスを wiki からの相対パス（/ 区切り）にする。
const relOf = (root, abs) => toSlash(relative(root, abs));

// ページのあるフォルダ（dir）から見たリンク先を、wiki からの相対パスにする。
const fromDir = (root, dir, target) => relOf(root, resolve(dir, toPath(target)));

const pageDir = (root, rel) => dirname(join(root, ...rel.split("/")));

// 頭の欄の「根拠:」の行の行番号（page.mjs が meta.根拠 にする最初の行）。無ければ 0。
// page.mjs の links は根拠の行のリンクも含むので、壊れたリンクの検査ではこの行を飛ばす。
function evidenceLine(root, rel) {
  const { lines, info } = parseLines(readFileSync(join(root, ...rel.split("/")), "utf8"));
  for (let i = 0; i < lines.length; i++) {
    if (info[i].kind === "header" && /^>\s*根拠\s*:/.test(lines[i].trim())) return i + 1;
  }
  return 0;
}

// 目録の項目。`- [題](相対パス) — 要約（更新 YYYY-MM-DD）` の行を見る。
function indexItems(root) {
  const idx = join(root, "index.md");
  if (!isFile(idx)) return [];
  const items = [];
  splitLines(readFileSync(idx, "utf8")).forEach((line, i) => {
    if (!line.startsWith("- [") || !line.includes("](")) return;
    const start = line.indexOf("](") + 2;
    const close = line.indexOf(")", start);
    const target = targetOf(close < 0 ? line.slice(start) : line.slice(start, close));
    if (!beforeHash(target) || EXTERNAL_RE.test(target)) return;
    const m = INDEX_DATE_RE.exec(line);
    items.push({ file: fromDir(root, root, target), date: m ? m[1] : undefined, line: i + 1 });
  });
  return items;
}

// フォルダの下の .md を深さを問わず集める。
function collectMd(dir, add) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, d.name);
    if (d.isDirectory()) collectMd(abs, add);
    else if (d.isFile() && d.name.endsWith(".md")) add(abs);
  }
}

// 資料: wiki の raw/ の下の全 .md と、sources.txt の各フォルダの直下の .md。
// 行が指すフォルダが無い（フォルダでないものを含む）行は、missing に行のフォルダの文字列を足す。
function sourcesOf(root, missing) {
  const out = new Set();
  const rawDir = join(root, "raw");
  if (isDir(rawDir)) collectMd(rawDir, (abs) => out.add(relOf(root, abs)));
  const list = join(root, "sources.txt");
  if (isFile(list)) {
    for (const line of splitLines(readFileSync(list, "utf8"))) {
      const folder = beforeHash(line).trim();
      if (!folder) continue;
      const dirAbs = resolve(root, folder);
      if (!isDir(dirAbs)) {
        missing.push(folder);
        continue;
      }
      for (const d of readdirSync(dirAbs, { withFileTypes: true })) {
        if (d.isFile() && d.name.endsWith(".md")) out.add(relOf(root, join(dirAbs, d.name)));
      }
    }
  }
  return out;
}

// log の「新しいこと無し:」の後ろのトークンを、パスとして読む。前後の ` , ; を外し、末尾の . も外す。
// ./ と ../ の先頭は残す（パスの一部なので）。.md の点は残る（末尾が md だから）。
function logPath(token) {
  let s = token.replace(/^[`,;]+/, "");
  if (!/^\.\.?\//.test(s)) s = s.replace(/^\.+/, "");
  return s.replace(/[`,;.]+$/, "");
}

// log.md の「新しいこと無し」の見出しに書かれた資料。取り込み漏れから除く。
function loggedAsNew(root) {
  const out = new Set();
  const log = join(root, "log.md");
  if (!isFile(log)) return out;
  for (const line of splitLines(readFileSync(log, "utf8"))) {
    const m = LOG_SKIP_RE.exec(line.trimEnd());
    if (m) out.add(relOf(root, resolve(root, logPath(m[1]))));
  }
  return out;
}

// 置き方の誤り: wiki の直下の .md は index.md・log.md だけ。題材のフォルダの下（1 段）の .md がページで、
// そのさらに下（2 段以上）の .md は誤り。raw/ の下（wiki の直下の raw）と . で始まるフォルダの下は見ない。
function misplacedFiles(root) {
  const out = [];
  const walk = (dirAbs, parts) => {
    for (const d of readdirSync(dirAbs, { withFileTypes: true })) {
      if (d.isDirectory()) {
        if (d.name.startsWith(".") || (parts.length === 0 && d.name === "raw")) continue;
        walk(join(dirAbs, d.name), [...parts, d.name]);
      } else if (d.isFile() && d.name.endsWith(".md")) {
        const ok = parts.length === 0 ? WIKI_FILES.has(d.name) : parts.length === 1;
        if (ok) continue;
        const file = [...parts, d.name].join("/");
        const where = parts.length === 0 ? "wiki の直下には index.md・log.md だけ置く" : "入れ子は 1 段まで";
        out.push({
          kind: "置き方の誤り",
          file,
          detail: `ページは <題材>/<名前>.md に置く（${where}）: ${file}`,
        });
      }
    }
  };
  walk(root, []);
  return out;
}

export function checkStructure(wikiRoot) {
  const root = resolve(wikiRoot);
  const pages = listPages(root);
  const pageData = new Map(pages.map((p) => [p, readPage(root, p)]));
  const errors = [];
  const suspects = [];

  // 置き方
  errors.push(...misplacedFiles(root));

  // 目録と、ページ・項目の食い違い
  const itemOf = new Map();
  for (const it of indexItems(root)) if (!itemOf.has(it.file)) itemOf.set(it.file, it);
  for (const p of pages) {
    if (!itemOf.has(p)) {
      errors.push({ kind: "目録に無い", file: p, detail: `目録（index.md）に項目が無い: ${p}` });
    }
  }
  for (const it of itemOf.values()) {
    if (!isFile(join(root, ...it.file.split("/")))) {
      errors.push({
        kind: "目録だけにある",
        file: it.file,
        detail: `目録に項目があるが、ファイルが無い: ${it.file}（index.md ${it.line} 行）`,
      });
    }
  }
  for (const p of pages) {
    const it = itemOf.get(p);
    if (!it) continue;
    const pageDate = pageData.get(p).meta.更新;
    let why = null;
    if (!it.date) why = "目録の項目に（更新 …）が無い";
    else if (!pageDate) why = "ページに 更新 の欄が無い";
    else if (it.date !== pageDate) why = `目録は ${it.date}、ページは ${pageDate}`;
    if (why) errors.push({ kind: "更新の食い違い", file: p, detail: `更新日が合わない: ${p}（${why}）` });
  }

  // リンクの壊れ（根拠の欄は見ない。根拠はタスク 1 の検査が見る）
  for (const p of pages) {
    const dir = pageDir(root, p);
    const evLine = evidenceLine(root, p);
    for (const l of pageData.get(p).links) {
      if (l.line === evLine) continue;
      if (EXTERNAL_RE.test(l.target) || !beforeHash(l.target)) continue;
      if (!isFile(resolve(dir, toPath(l.target)))) {
        errors.push({
          kind: "壊れたリンク",
          file: p,
          line: l.line,
          detail: `リンク先のファイルが無い: ${l.target}（${p} の ${l.line} 行）`,
        });
      }
    }
  }

  // 孤立: ほかのページからリンクされていないページ（index.md・log.md からは数えない。自分へのリンクも数えない）
  const linked = new Set();
  for (const p of pages) {
    const dir = pageDir(root, p);
    const pg = pageData.get(p);
    for (const t of [...pg.links.map((l) => l.target), ...pg.meta.根拠]) {
      if (EXTERNAL_RE.test(t) || !beforeHash(t)) continue;
      const rel = fromDir(root, dir, t);
      if (rel !== p) linked.add(rel);
    }
  }
  for (const p of pages) {
    if (!linked.has(p)) suspects.push({ kind: "孤立", file: p, detail: `ほかのページからリンクされていない: ${p}` });
  }

  // 取り込み漏れ: 資料のうち、どのページの根拠からも指されないもの。資料置き場のフォルダが無いものも疑い。
  const cited = new Set();
  for (const p of pages) {
    const dir = pageDir(root, p);
    for (const t of pageData.get(p).meta.根拠) {
      if (beforeHash(t)) cited.add(fromDir(root, dir, t));
    }
  }
  const logged = loggedAsNew(root);
  const missing = [];
  const sources = sourcesOf(root, missing);
  for (const folder of missing) {
    suspects.push({
      kind: "取り込み漏れ",
      file: folder,
      detail: `資料置き場のフォルダが無い（フォルダでないものを含む。sources.txt の行）: ${folder}`,
    });
  }
  for (const s of [...sources].sort()) {
    if (!cited.has(s) && !logged.has(s)) {
      suspects.push({ kind: "取り込み漏れ", file: s, detail: `資料がどのページの根拠にも無い: ${s}` });
    }
  }

  // 目録が長い（行数は改行で割った数。末尾の改行の後の空は数えない）
  const idx = join(root, "index.md");
  if (isFile(idx)) {
    const lines = splitLines(readFileSync(idx, "utf8"));
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (lines.length > INDEX_LIMIT) {
      suspects.push({
        kind: "目録が長い",
        file: "index.md",
        detail: `目録が ${lines.length} 行で、${INDEX_LIMIT} 行を超えた（${INDEX_LIMIT} 行は目安で、実測ではない）`,
      });
    }
  }

  return { errors, suspects };
}
