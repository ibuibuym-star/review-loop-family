// check_evidence.py（Astro-Han/karpathy-llm-wiki、MIT）を Node に移植したもの。
// 移植のもとの著作権表示と許諾文（元リポジトリの LICENSE と同じ）:
//
//   MIT License
//   Copyright (c) 2026 Yuhan Lei
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// 移植して変えた点: 引用に日本語の「」を足す。引用の中の数と日付は別に出さない。
// 根拠の場所は wiki の raw/ の下、docs/prior-art/ の下に限る（まとめ は wiki のほかのページも可）。
// 誤りと疑いを分けて返すだけで、終了コードは決めない（CLI の仕事）。ファイルは書き換えない。
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { listPages, META_RE, parseLines, readPage, STATUS_RE } from "./page.mjs";
import { isFile, toPath } from "./paths.mjs";

const INLINE_CODE_RE = /`[^`\n]*`/g;
const LINK_RE = /\[([^\]]*)\]\(([^)]*)\)/g;
const DATE_RE = /\d{4}-\d{2}(?:-\d{2})?/g;
const NUMBER_TOKEN_RE =
  /(?:\d{1,3}(?:,\d{3})+(?:\.\d+)*(?:\s*[KMB%](?![A-Za-z]))?|\d+(?:\.\d+)*(?:\s*[KMB%](?![A-Za-z]))?)(?![A-Za-z])/g;
const SUFFIX_RE = /[KMB%]$/;
const QUOTE_RES = [/"([^"\n]*)"/g, /“([^”\n]*)”/g, /「([^」\n]*)」/g];
const MIN_QUOTE = 15;

const normalize = (s) => s.replace(/\s+/g, " ").trim();
const stripNoise = (s) => s.replace(INLINE_CODE_RE, " ").replace(LINK_RE, "$1");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 数として見るか。小さな整数（42・500）は見ない。
function keepNumber(token) {
  const t = token.trim();
  if (SUFFIX_RE.test(t) || t.includes(",") || t.includes(".")) return true;
  return t.length >= 4;
}

// text の中の日付と数を out に足す。base は text の先頭の、ブロック全体での位置。
// quotes の範囲（15 字以上の引用の中）にある値は、引用として 1 件だけにするので足さない。
function scanNumbers(text, line, base, quotes, out) {
  const inQuote = (pos) => quotes.some((q) => pos >= q.start && pos < q.end);
  for (const m of text.matchAll(DATE_RE)) {
    if (!inQuote(base + m.index)) out.push({ kind: "date", value: m[0], line });
  }
  const rest = text.replace(DATE_RE, (s) => " ".repeat(s.length));
  for (const m of rest.matchAll(NUMBER_TOKEN_RE)) {
    if (keepNumber(m[0]) && !inQuote(base + m.index)) {
      out.push({ kind: "number", value: normalize(m[0]), line });
    }
  }
}

// 連続する本文の行を 1 つのブロックにし、行をまたぐ引用も見つける。
function scanBlock(block, out) {
  let joined = "";
  const starts = block.map((b) => {
    const s = joined.length;
    joined += b.text + " ";
    return s;
  });
  const lineAt = (pos) => {
    let k = 0;
    for (let j = 0; j < starts.length; j++) if (starts[j] <= pos) k = j;
    return k;
  };
  const quotes = [];
  for (const re of QUOTE_RES) {
    for (const m of joined.matchAll(re)) {
      const value = normalize(m[1]);
      if (value.length < MIN_QUOTE) continue;
      const start = m.index + 1;
      quotes.push({ start, end: start + m[1].length, value, pos: m.index });
    }
  }
  for (const q of quotes) out.push({ kind: "quote", value: q.value, line: block[lineAt(q.pos)].line });
  for (let j = 0; j < block.length; j++) {
    scanNumbers(block[j].text, block[j].line, starts[j], quotes, out);
  }
}

// 照らす候補（値と行）を取り出す。頭の欄の 種類・根拠・出典・更新 の欄、状態の印、フェンス、インラインのコードは見ない。
// 頭の欄のそれ以外の > 行は、本文の引用ブロックと同じに扱う。
function extractCandidates(lines, info) {
  const out = [];
  let block = [];
  const flush = () => {
    if (block.length) {
      scanBlock(block, out);
      block = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const inf = info[i];
    const trimmed = lines[i].trim();
    if (inf.fence || inf.status) {
      flush();
      continue;
    }
    if (inf.kind === "header" && (META_RE.test(trimmed) || STATUS_RE.test(trimmed))) {
      flush();
      continue;
    }
    const text = stripNoise(lines[i]);
    const t = text.trim();
    if (!t) {
      flush();
      continue;
    }
    if (t.startsWith(">")) {
      flush();
      const content = normalize(t.replace(/^>\s*/, ""));
      if (content.length >= MIN_QUOTE) out.push({ kind: "quote", value: content, line: i + 1 });
      else scanNumbers(content, i + 1, 0, [], out);
      continue;
    }
    block.push({ line: i + 1, text });
  }
  flush();
  return out;
}

// 根拠の中身は全文（題も、題の直後の > 行の書誌や引用も証拠になる）。
function evidenceText(path) {
  return normalize(readFileSync(path, "utf8").replace(/^﻿/, ""));
}

// 根拠のどれか 1 つに、その値がそのまま含まれるか。数と日付は前後の数字・記号で区切られた形だけを認める
// （2026-11 が 2026-11-30 の一部として通らないように）。
function found(haystack, c) {
  if (c.kind === "quote") return haystack.includes(c.value);
  const right = c.kind === "date" && c.value.length === 7 ? "(?!-\\d{2})" : "";
  const re = new RegExp(`(?<![\\d.,])${escapeRe(c.value)}${right}(?![A-Za-z0-9]|[.,]\\d|%)`);
  return re.test(haystack);
}

function checkValues(root, rel, evidencePaths) {
  const haystacks = evidencePaths.map((p) => evidenceText(p));
  const { lines, info } = parseLines(readFileSync(join(root, ...rel.split("/")), "utf8"));
  const cands = extractCandidates(lines, info).sort((a, b) => a.line - b.line);
  const seen = new Set();
  const out = [];
  for (const c of cands) {
    const key = `${c.kind}\n${c.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (haystacks.some((h) => found(h, c))) continue;
    out.push({
      kind: "資料に無い値",
      file: rel,
      line: c.line,
      detail:
        c.kind === "quote"
          ? `根拠に無い引用「${c.value}」`
          : `根拠に無い値「${c.value}」（${c.kind === "date" ? "日付" : "数"}）`,
    });
  }
  return out;
}

export function checkEvidence(wikiRoot) {
  const root = resolve(wikiRoot);
  const pages = listPages(root);
  const pageSet = new Set(pages);
  const errors = [];
  const suspects = [];
  for (const rel of pages) {
    const page = readPage(root, rel);
    const kind = page.meta.種類;
    const targets = page.meta.根拠;
    if (targets.length === 0) {
      if (kind !== "まとめ") {
        errors.push({ kind: "根拠なし", file: rel, detail: "根拠の欄が無いか空。まとめ 以外のページには根拠が要る" });
      }
      continue;
    }

    const pageAbs = join(root, ...rel.split("/"));
    const unresolved = [];
    const outside = [];
    const evidence = [];
    for (const target of targets) {
      const abs = resolve(dirname(pageAbs), toPath(target));
      if (!isFile(abs)) {
        unresolved.push(target);
        continue;
      }
      evidence.push(abs);
      const inWiki = relative(root, abs).split(sep).join("/");
      const slashed = abs.split(sep).join("/");
      const allowed =
        inWiki.startsWith("raw/") ||
        slashed.includes("/docs/prior-art/") ||
        (kind === "まとめ" && inWiki !== rel && pageSet.has(inWiki));
      if (!allowed) outside.push(target);
    }

    if (unresolved.length) {
      errors.push({ kind: "根拠が解決しない", file: rel, detail: `根拠のファイルが無い: ${unresolved.join("、")}` });
    }
    if (outside.length) {
      errors.push({
        kind: "根拠の場所が外",
        file: rel,
        detail: `根拠が許された場所の外: ${outside.join("、")}（wiki の raw/ の下、docs/prior-art/ の下、まとめ は wiki のほかのページ）`,
      });
    }
    if (unresolved.length) continue;
    suspects.push(...checkValues(root, rel, evidence));
  }
  return { errors, suspects };
}
