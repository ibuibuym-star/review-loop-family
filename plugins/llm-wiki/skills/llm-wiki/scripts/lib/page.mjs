// wiki のページを読む部品。ページは <題材>/<名前>.md の形。
// 頭の欄は最初の「# 」見出しの直後に続く > の行（空行は飛ばす）。フェンスとインラインのコードの中のリンクは数えない。
// 改行は CRLF でも LF でも同じに扱う。読むだけで、ファイルは書き換えない。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
export const STATUS_RE = /^>\s*\*\*状態:/;
export const META_RE = /^>\s*(種類|根拠|出典|更新)\s*:\s*(.*)$/;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const LINK_RE = /\[([^\]]*)\]\(([^)]*)\)/g;

// 行ごとの種類を決める。kind は "title" | "header" | "body"、fence は囲みの中（囲みの行も含む）、
// status は状態の印の行（続く > の行も含む）。
export function parseLines(text) {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const info = lines.map(() => ({ kind: "body", fence: false, status: false }));
  let state = "before_title";
  let fenceChar = null;
  let fenceLen = 0;
  let inStatus = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar) {
      info[i].fence = true;
      const m = FENCE_CLOSE_RE.exec(line);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) fenceChar = null;
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      info[i].fence = true;
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      inStatus = false;
      // フェンスの開きの行は > でない行なので、頭の欄はここで終わる。
      if (state === "after_title" || state === "header") state = "body";
      continue;
    }
    const t = line.trim();
    if (state === "before_title") {
      if (line.startsWith("# ")) {
        info[i].kind = "title";
        state = "after_title";
      }
      continue;
    }
    if (state === "after_title") {
      if (!t) continue;
      state = t.startsWith(">") ? "header" : "body";
    }
    if (state === "header") {
      if (t.startsWith(">")) {
        info[i].kind = "header";
        continue;
      }
      state = "body";
    }
    if (inStatus && t.startsWith(">")) {
      info[i].status = true;
      continue;
    }
    inStatus = false;
    if (STATUS_RE.test(t)) {
      info[i].status = true;
      inStatus = true;
    }
  }
  return { lines, info };
}

// リンクの先。"(先 "題")" の題は外す。"(<先>)" の形は < と > を外した中身（空白があってよい）。
// # 以降と %xx は外さず、書かれたとおりに返す（解決するときだけ evidence.mjs で外す・戻す）。
export function targetOf(raw) {
  const s = raw.trim();
  if (s.startsWith("<")) {
    const close = s.indexOf(">");
    if (close > 0) return s.slice(1, close);
  }
  return s.split(/\s+/)[0] ?? "";
}

// Markdown リンクを数える。フェンスの中は見ず、インラインのコードは空白にしてから探す。
function linksOf(lines, info) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (info[i].fence) continue;
    const scan = lines[i].replace(INLINE_CODE_RE, " ");
    for (const m of scan.matchAll(LINK_RE)) {
      out.push({ text: m[1], target: targetOf(m[2]), line: i + 1 });
    }
  }
  return out;
}

export function listPages(wikiRoot) {
  const pages = [];
  for (const dirent of readdirSync(wikiRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".") || dirent.name === "raw") continue;
    for (const f of readdirSync(join(wikiRoot, dirent.name), { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith(".md")) pages.push(`${dirent.name}/${f.name}`);
    }
  }
  return pages.sort();
}

export function readPage(wikiRoot, relPath) {
  const text = readFileSync(join(wikiRoot, ...relPath.split("/")), "utf8");
  const { lines, info } = parseLines(text);

  const meta = { 種類: undefined, 根拠: [], 出典: undefined, 更新: undefined };
  let seenRaw = false;
  for (let i = 0; i < lines.length; i++) {
    if (info[i].kind !== "header" || STATUS_RE.test(lines[i].trim())) continue;
    const m = META_RE.exec(lines[i].trim());
    if (!m) continue;
    const [, key, value] = m;
    if (key === "根拠") {
      if (seenRaw) continue;
      seenRaw = true;
      meta.根拠 = [...value.matchAll(LINK_RE)].map((x) => targetOf(x[2]));
    } else if (meta[key] === undefined) {
      meta[key] = value.trim();
    }
  }

  const body = lines.filter((_, i) => info[i].kind !== "header").join("\n");
  const links = linksOf(lines, info);
  return { path: relPath, meta, body, links };
}
