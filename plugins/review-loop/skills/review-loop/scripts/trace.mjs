// 依頼書の要件と検査の対応表。依頼書に書いた要件ごとに「どの検査がそれを見ているか」を突き合わせる。
// nim-agent-team の cloud/controls/trace.mjs を、タスクの JSON に頼らない形にしたもの。
// 実測: 検査を通ったのに読んで見つけた欠陥の大半は、依頼書には書いてあるのに検査が 1 つも無い要件だった。
//
//   node trace.mjs --spec .review-loop/x/task-1-brief.md --tests tests/test_cache.py tests/test_util.py
//   node trace.mjs --spec ... --tests ... --strict     確かめていない要件が 1 つでもあれば終了コード 1
//
// 要件 = 依頼書の箇条書きと表の行（コードブロック・字下げした行・「How to check」「Output format」の節は除く）。
// 検査 = 検査のファイルの assert / expect / need / fail などを含む行とその前後。
// 確かめた対応は <spec>.trace.json に書く（要件の先頭 80 字 → 検査の行に含まれる文字列の配列、
// または { "untestable": "理由" }）。書かれていない要件には、語の重なりで候補の検査を出す。
// 候補が 0 件の要件は、検査が無い可能性が高い。候補があっても本当に見ているとは限らない。
// 日本語の依頼書では、語の重なりは名前・値のバッククォート書きから取る（地の文の日本語は手がかりにならない）。
// 手がかりの語が 1 つしか無い要件は、1 語の一致で候補にする。語が 0 個の要件は候補が出ない（読みで確かめる）。
import { existsSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const strict = argv.includes("--strict");
const specPath = argv[argv.indexOf("--spec") + 1];
const ti = argv.indexOf("--tests");
const testFiles = ti >= 0 ? argv.slice(ti + 1).filter((a) => !a.startsWith("--")) : [];
if (argv.indexOf("--spec") < 0 || !specPath || !testFiles.length) {
  console.error("使い方: node trace.mjs --spec <依頼書.md> --tests <ファイル> [<ファイル> ...] [--strict]");
  process.exit(2);
}

const STOP = new Set(("the a an and or of to in on for with is are be it this that as at by from not no do does must only " +
  "when if then than any all each every other use used using into its your you there their them they has have had can " +
  "one two same more most also after before while which what where who how shown show returns return does should " +
  "self true false none null assert expect test").split(" "));

function requirements(spec) {
  const out = [];
  let fenced = false, skip = false;
  for (const raw of spec.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced || /^( {4}|\t)/.test(line)) continue;
    if (/^#+\s/.test(line)) { skip = /How to check|Output format|Report|出力の形式|確かめ方|検査のされ方|報告|読むファイル/i.test(line); continue; }
    if (skip) continue;
    const bullet = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)$/);
    const row = line.match(/^\|(.+)\|$/);
    if (bullet) out.push(bullet[1].trim());
    else if (row && !/^[\s|:-]+$/.test(row[1])) {
      const cells = row[1].split("|").map((c) => c.trim());
      if (!/^(Name|Route|Element|Purpose|Field|Column|名前|口|経路|要素|目的|項目|列)$/i.test(cells[0])) out.push(cells.join(" | "));
    }
  }
  return out.filter((r) => r.length > 8);
}

function tokens(text) {
  const t = new Set();
  for (const m of text.matchAll(/`([^`]+)`/g)) for (const p of m[1].split(/[\s,()]+/)) {
    if (p.length > 1) t.add(p.toLowerCase());
    for (const q of p.split(".")) if (q.length > 2 && q !== p) t.add(q.toLowerCase());
  }
  for (const m of text.matchAll(/#[\w-]+|\b\d{3}\b|\b[A-Za-z_][\w.-]{3,}\b/g)) {
    const w = m[0].toLowerCase();
    if (!STOP.has(w)) t.add(w);
  }
  return t;
}

const CHECK = /\bassert\w*\b|\bexpect\s*\(|\.(need|fail|throwsCode|is|ok|equal|deepEqual|strictEqual|throws|rejects)\s*\(|\bpytest\.raises\b|\bt\.Error|\bt\.Fatal|\bshould\b/;
function checksOf(src) {
  const lines = src.split(/\r?\n/);
  const out = [];
  lines.forEach((l, i) => { if (CHECK.test(l)) out.push(lines.slice(Math.max(0, i - 1), i + 3).join("\n")); });
  return out;
}

const spec = readFileSync(specPath, "utf8");
const missingFiles = testFiles.filter((f) => !existsSync(f));
if (missingFiles.length) { console.error(`検査のファイルが無い: ${missingFiles.join(", ")}`); process.exit(2); }
const checks = testFiles.flatMap((f) => checksOf(readFileSync(f, "utf8")));
const tracePath = specPath.replace(/\.md$/, "") + ".trace.json";
const trace = existsSync(tracePath) ? JSON.parse(readFileSync(tracePath, "utf8")) : {};

const keyOf = (req) => req.replace(/\s+/g, " ").slice(0, 80);
let unconfirmed = 0, noCandidate = 0, stale = 0, total = 0;
console.log(`== ${specPath}（${testFiles.join(", ")} の中に検査 ${checks.length} 個）`);
const used = new Set();
for (const req of requirements(spec)) {
  total++;
  const key = keyOf(req);
  const entry = Object.entries(trace).find(([k]) => key.startsWith(k) || k.startsWith(key));
  if (entry) {
    used.add(entry[0]);
    const v = entry[1];
    if (v && v.untestable) { console.log(`  検査不能    ${key}\n              (${v.untestable})`); continue; }
    const missing = (Array.isArray(v) ? v : []).filter((s) => !checks.some((c) => c.includes(s)));
    if (!Array.isArray(v) || !v.length || missing.length) {
      stale++;
      console.log(`  古い対応    ${key}\n              これを含む検査が無い: ${JSON.stringify(missing.length ? missing : v)}`);
    } else console.log(`  確認済み    ${key}`);
    continue;
  }
  const rt = tokens(req);
  const scored = checks.map((c) => {
    const ct = tokens(c);
    let s = 0;
    for (const t of rt) if (ct.has(t) || c.toLowerCase().includes(t)) s++;
    return { c, s };
  }).filter((x) => x.s >= Math.max(1, Math.min(2, rt.size))).sort((a, b) => b.s - a.s);
  unconfirmed++;
  if (!scored.length) {
    noCandidate++;
    console.log(`  検査なし?   ${key}`);
  } else {
    const best = scored[0].c.split(/\r?\n/).find((l) => CHECK.test(l)) || scored[0].c;
    console.log(`  候補あり    ${key}\n              (${scored[0].s}) ${best.trim().slice(0, 150)}`);
  }
}
for (const k of Object.keys(trace)) if (!used.has(k)) { stale++; console.log(`  古い対応    どの要件にも当たらない対応: ${k}`); }
console.log(`\n要件 ${total} 個: 確認済み ${total - unconfirmed}、候補あり ${unconfirmed - noCandidate}、` +
  `候補なし（検査が無いらしい）${noCandidate}、古い対応 ${stale}`);
process.exit(stale || (strict && unconfirmed) ? 1 : 0);
