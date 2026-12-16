// 変異テスト。合格した成果物を 1 か所ずつ機械的に壊し、それでも検査が通る変異（生き残り）を一覧にする。
// 手で作った陰性対照は「思いついた壊し方」しか試せない。生き残りは検査の穴の候補。
// 生き残りが全部穴とは限らない（動きの変わらない変異もある）ので、一覧を読んで検査を足すか判断する。
//
// nim-agent-team の cloud/controls/mutate.mjs から持ってきて、どのプロジェクトでも使えるようにした。
//
//   node <skill>/scripts/mutate.mjs --file src/cache.js --test "npm test"
//   node <skill>/scripts/mutate.mjs --file src/cache.py --test "python -m pytest tests/test_cache.py -q" --max 40
//
// 既定（その場で壊す）: 対象のファイルを 1 変異ずつ書き換えて検査を流し、必ず元に戻す。1 本ずつ順に流す。
//   途中で落ちても、次に起動したとき <file>.mutate-backup から元に戻す。
// --copy a,b,c: 指定したものを .review-loop/mutants/ に写して並列に流す。検査は環境変数 TARGET_DIR の
//   ディレクトリから成果物を読む作りであること（nim-agent-team の検査の形）。
//
// --target  プロジェクトのディレクトリ（既定 .） --max 試す変異の数（既定 60。多ければ一様に間引く）
// --jobs    並列数（--copy のときだけ。既定 3）  --timeout 1 変異あたりの秒数（既定 300）
// --lines   a-b だけを壊す                       --env K=V 検査に渡す環境変数（繰り返し可）
// 壊し方は JavaScript / Python / C 系に共通の演算子が中心（=== → !==、and/or ではなく && / || など）。
// Python では「! を消す」「=== →」が当たらないので、変異の数が少なく出る。0 件なら --lines で範囲を確かめる。
import { spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const opt = { target: ".", max: 60, jobs: 3, timeout: 300, env: {}, copy: null };
for (let i = 0; i < args.length; i++) {
  const k = args[i], v = args[i + 1];
  if (k === "--file") { opt.file = v; i++; }
  else if (k === "--test") { opt.test = v; i++; }
  else if (k === "--target") { opt.target = v; i++; }
  else if (k === "--max") { opt.max = Number(v); i++; }
  else if (k === "--jobs") { opt.jobs = Number(v); i++; }
  else if (k === "--timeout") { opt.timeout = Number(v); i++; }
  else if (k === "--lines") { const [a, b] = v.split("-").map(Number); opt.lines = [a, b]; i++; }
  else if (k === "--env") { const j = v.indexOf("="); opt.env[v.slice(0, j)] = v.slice(j + 1); i++; }
  else if (k === "--copy") { opt.copy = v.split(",").map((s) => s.trim()).filter(Boolean); i++; }
  else { console.error(`知らない引数: ${k}`); process.exit(2); }
}
if (!opt.file || !opt.test) { console.error("--file と --test は必須"); process.exit(2); }
if (!opt.copy) opt.jobs = 1;

const TARGET = resolve(opt.target);
const FILE = join(TARGET, opt.file);
const BACKUP = FILE + ".mutate-backup";
// 前回の実行が途中で落ちていたら、壊れたままのファイルを元に戻してから始める。
if (existsSync(BACKUP)) {
  copyFileSync(BACKUP, FILE);
  rmSync(BACKUP);
  console.error(`途中で止まった実行の控えから ${opt.file} を元に戻した`);
}
// 改行は保ったまま行に分ける（CRLF のファイルでも行末を指す正規表現が当たるように）。
const src = readFileSync(join(TARGET, opt.file), "utf8");
const EOL = src.includes("\r\n") ? "\r\n" : "\n";
const lines = src.split(/\r?\n/);

// ---- 壊し方（1 変異 = 1 行の 1 か所） ----
const OPS = [
  { name: "=== → !==", re: /===/g, to: "!==" },
  { name: "!== → ===", re: /!==/g, to: "===" },
  { name: "&& → ||", re: /&&/g, to: "||" },
  { name: "|| → &&", re: /\|\|/g, to: "&&" },
  { name: "true → false", re: /\btrue\b/g, to: "false" },
  { name: "false → true", re: /\bfalse\b/g, to: "true" },
  { name: ">= → >", re: />=/g, to: ">" },
  { name: "<= → <", re: /<=/g, to: "<" },
  { name: "< → <=", re: /(?<![<=!])<(?![=<])(?=\s)/g, to: "<=" },
  { name: "> → >=", re: /(?<=\s)(?<![=>-])>(?![=>])/g, to: ">=" },
  { name: "await を消す", re: /\bawait\s+/g, to: "" },
  { name: "! を消す", re: /!(?=[\w($.])/g, to: "" },
  { name: "encodeURIComponent → 素通し", re: /\bencodeURIComponent\(/g, to: "String(" },
  { name: "数 +1", re: /(?<![\w.$#&])([1-9]\d{0,6})(?![\w.;])/g, to: (m) => String(Number(m) + 1) },
];
// Python だけの演算子。ほかの言語では文字列の中の英単語まで壊してしまうので .py に限る。
if (/\.py$/i.test(opt.file)) OPS.push(
  { name: "and → or", re: /\band\b/g, to: "or" },
  { name: "or → and", re: /\bor\b/g, to: "and" },
  { name: "True → False", re: /\bTrue\b/g, to: "False" },
  { name: "False → True", re: /\bFalse\b/g, to: "True" },
  { name: "not を消す", re: /\bnot\s+/g, to: "" },
  { name: "== → !=", re: /(?<![=!<>])==(?!=)/g, to: "!=" },
  { name: "!= → ==", re: /!=(?!=)/g, to: "==" },
);

function inScriptRanges() {
  if (!/\.html?$/i.test(opt.file)) return null;
  const ok = new Set();
  let inside = false;
  lines.forEach((l, i) => {
    if (/<script\b/i.test(l) && !/<\/script>/i.test(l)) { inside = true; return; }
    if (/<\/script>/i.test(l)) { inside = false; return; }
    if (inside) ok.add(i);
  });
  return ok;
}
const scriptOnly = inScriptRanges();

function skipLine(l, i) {
  const t = l.trim();
  if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("<!--")) return true;
  if (/\.py$/i.test(opt.file) && (t.startsWith("#") || /^(from|import)\s/.test(t))) return true;
  if (/^(import|export\s+\{)/.test(t)) return true;
  if (scriptOnly && !scriptOnly.has(i)) return true;
  if (opt.lines && (i + 1 < opt.lines[0] || i + 1 > opt.lines[1])) return true;
  return false;
}

const mutants = [];
lines.forEach((l, i) => {
  if (skipLine(l, i)) return;
  // 行末コメントの中は壊さない
  const code = l.replace(/\s\/\/.*$/, "");
  for (const op of OPS) {
    for (const m of code.matchAll(op.re)) {
      const rep = typeof op.to === "function" ? op.to(m[0]) : op.to;
      const mutated = l.slice(0, m.index) + rep + l.slice(m.index + m[0].length);
      if (mutated.trim() !== l.trim()) mutants.push({ line: i + 1, op: op.name, before: l.trim(), after: mutated.trim(), text: mutated });
    }
  }
  // 文を 1 つ消す（; で終わる 1 行の文。宣言は消すと構文や参照が壊れるだけなので除く）
  const t = l.trim();
  if (/;$/.test(t) && !/^(const|let|var|function|class|import|export|return\b|\}|case\b|default\b)/.test(t)
      && (t.match(/[({[]/g) || []).length === (t.match(/[)}\]]/g) || []).length) {
    mutants.push({ line: i + 1, op: "文を消す", before: t, after: "（消した）", text: l.replace(/\S.*$/, "/* mutant: deleted */") });
  }
});

// 一様に間引く（同じ行ばかりにならないように）
let chosen = mutants;
if (mutants.length > opt.max) {
  const step = mutants.length / opt.max;
  chosen = Array.from({ length: opt.max }, (_, k) => mutants[Math.floor(k * step)]);
}

function runTest(dir) {
  return new Promise((res) => {
    const p = spawn(opt.test, { shell: true, cwd: TARGET, env: { ...process.env, ...opt.env, TARGET_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    const t = setTimeout(() => { p.kill(); res({ code: -9, out: out + "\n[時間切れ]" }); }, opt.timeout * 1000);
    p.on("close", (code) => { clearTimeout(t); res({ code, out }); });
  });
}

const OUT = join(TARGET, ".review-loop");
const WORK = join(OUT, "mutants");
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

function mutatedText(m) {
  const ls = src.split(/\r?\n/);
  ls[m.line - 1] = m.text;
  const out = ls.join(EOL);
  // 元と同じ中身の変異は、必ず「生き残り」に数えられてしまう。計器の故障として止める。
  if (out === src) throw new Error(`[検査の道具の故障] 変異 L${m.line} [${m.op}] でファイルが変わらない`);
  return out;
}

// --copy のとき: 写しを作って返す。その場で壊すとき: 対象のファイルを書き換え、TARGET を返す。
function stage(name, m) {
  if (!opt.copy) {
    writeFileSync(FILE, m === undefined ? src : mutatedText(m));
    return TARGET;
  }
  const dir = join(WORK, name);
  for (const p of opt.copy) if (existsSync(join(TARGET, p))) cpSync(join(TARGET, p), join(dir, p), { recursive: true });
  if (m !== undefined) writeFileSync(join(dir, opt.file), mutatedText(m));
  return dir;
}
function restore() {
  if (opt.copy || !existsSync(BACKUP)) return;
  copyFileSync(BACKUP, FILE);
  rmSync(BACKUP);
}
if (!opt.copy) {
  copyFileSync(FILE, BACKUP);
  process.on("exit", restore);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { restore(); process.exit(130); });
}

const base = await runTest(stage("baseline"));
if (base.code !== 0) {
  console.error("[検査の道具の故障] 壊す前の成果物が検査に通らない。このままでは変異の結果に意味が無い");
  console.error(base.out.split(/\r?\n/).slice(-8).join("\n"));
  process.exit(2);
}

console.log(`${opt.file}: 変異 ${mutants.length} 個のうち ${chosen.length} 個を流す（並列 ${opt.jobs}）`);
const results = new Array(chosen.length);
let next = 0;
async function worker() {
  while (next < chosen.length) {
    const k = next++;
    const m = chosen[k];
    const r = await runTest(stage(`m${k}`, m));
    // 2 は計器の故障（harness error）。生き残りにも噛んだにも数えない。
    results[k] = { ...m, status: r.code === 0 ? "SURVIVED" : r.code === 2 ? "ERROR" : "killed", code: r.code,
                   tail: r.out.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ") };
    rmSync(join(WORK, `m${k}`), { recursive: true, force: true });
  }
}
await Promise.all(Array.from({ length: opt.jobs }, worker));
stage("restored");

// 生き残りは 1 件ずつ単独で流し直して確かめる。最初の一括実行では store.mjs が 165 件中 162 件生き残りと出た。
// 主因は検査のコマンドの書き損じ（`\&\&` が cmd.exe で区切りとして解釈され、最後の検査の結果だけを見ていた）で、
// 同じ条件を後から再現できなかった分もある。2 回とも通ったものだけを生き残りとする。
for (const [k, res] of results.entries()) {
  if (res.status !== "SURVIVED") continue;
  const again = await runTest(stage(`recheck${k}`, chosen[k]));
  rmSync(join(WORK, `recheck${k}`), { recursive: true, force: true });
  if (again.code !== 0) results[k] = { ...res, status: again.code === 2 ? "ERROR" : "killed", flaky: true, code: again.code };
}
restore();

const survived = results.filter((r) => r.status === "SURVIVED");
const errors = results.filter((r) => r.status === "ERROR");
const killed = results.length - survived.length - errors.length;
const flaky = results.filter((r) => r.flaky).length;
console.log(`噛んだ ${killed} / 生き残り ${survived.length} / 道具の故障 ${errors.length}` +
  (flaky ? `（うち ${flaky} 個は並列の実行でだけ生き残った）` : ""));
for (const s of survived) console.log(`  生き残り L${s.line} [${s.op}]\n    前: ${s.before.slice(0, 140)}\n    後: ${s.after.slice(0, 140)}`);
const report = join(OUT, `mutation-${opt.file.replace(/[\\/]/g, "_")}.json`);
writeFileSync(report, JSON.stringify({ file: opt.file, test: opt.test, env: opt.env, found: mutants.length, results }, null, 2));
console.log(`報告: ${report}`);
rmSync(WORK, { recursive: true, force: true });
process.exit(survived.length ? 1 : 0);
