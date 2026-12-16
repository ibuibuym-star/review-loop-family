// 実装役が足した・変えた行のうち、どの検査も実行しなかった行を並べる。git のリポジトリの中で流す。
//
//   node newcov.mjs <BASE> --test "tests/a.test.mjs,tests/b.test.mjs" [--include "lib/**,src/**"]
//
// BASE は loop.mjs snap で取った tree。今の作業ツリーとの差分から、足された行（.js / .mjs / .cjs）を拾う。
// 検査は node --test --experimental-test-coverage で流す（素の node スクリプトの検査もそのまま流せる）。
// 実行されなかった足した行があれば終了コード 1。検査が落ちたら終了コード 2。
// 一度も読み込まれなかったファイル（ブラウザで動く public/ の JS など）は「読み込まれず」と出す。その分は読みで確かめる。
// 分かるのは「行が実行されたか」だけで、結果を確かめたかではない。変異テストより粗く、ずっと速い。
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = args[0];
const tests = (opt("--test") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!base || base.startsWith("--") || !tests.length) {
  console.error('使い方: node newcov.mjs <BASE> --test "tests/a.test.mjs,..." [--include "lib/**"]');
  process.exit(2);
}

function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}
const include = (opt("--include") ?? "").split(",").map((g) => g.trim()).filter(Boolean).map(globToRegex);

const git = (a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trimEnd();
const root = git(["rev-parse", "--show-toplevel"]);

// 今の作業ツリー（未追跡のファイルも含む）を tree にして、BASE と比べる。
const loop = join(dirname(fileURLToPath(import.meta.url)), "loop.mjs");
const now = execFileSync(process.execPath, [loop, "snap"], { cwd: root, encoding: "utf8" }).trim();
const diff = git(["-C", root, "diff", "-U0", "--no-color", base, now]);

const added = new Map(); // 相対パス → 足された行番号の集合
let file = null;
for (const line of diff.split("\n")) {
  if (line.startsWith("+++ ")) {
    const p = line.slice(4).replace(/^b\//, "");
    file = p !== "/dev/null" && /\.(m|c)?js$/.test(p) && (!include.length || include.some((r) => r.test(p))) ? p : null;
    if (file) added.set(file, new Set());
  } else if (file && line.startsWith("@@")) {
    const m = /\+(\d+)(?:,(\d+))?/.exec(line);
    const start = Number(m[1]), count = m[2] === undefined ? 1 : Number(m[2]);
    for (let n = start; n < start + count; n++) added.get(file).add(n);
  }
}
for (const [p, s] of added) if (!s.size) added.delete(p);
if (!added.size) {
  console.log("BASE から足された JS の行は無い（--include で絞った後）");
  process.exit(0);
}

const lcov = join(tmpdir(), `newcov-${process.pid}.lcov`);
const run = spawnSync(process.execPath, [
  "--test", "--experimental-test-coverage",
  "--test-reporter=dot", "--test-reporter-destination=stdout",
  "--test-reporter=lcov", `--test-reporter-destination=${lcov}`,
  ...tests,
], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
if (run.status !== 0) {
  rmSync(lcov, { force: true });
  console.error(`検査が落ちた（終了コード ${run.status}）。カバレッジを読む前に直す`);
  process.exit(2);
}

// lcov の SF は cwd からの相対パスか絶対パス（Windows なら区切りが \）。区切りを揃え、一致か後ろの一致で突き合わせる。
const norm = (p) => p.replace(/\\/g, "/").toLowerCase();
const hits = new Map(); // 正規化した絶対パス → (行 → 回数)
let cur = null;
for (const line of readFileSync(lcov, "utf8").split(/\r?\n/)) {
  if (line.startsWith("SF:")) hits.set((cur = norm(line.slice(3))), new Map());
  else if (cur && line.startsWith("DA:")) {
    const [n, c] = line.slice(3).split(",").map(Number);
    hits.get(cur).set(n, c);
  }
}
rmSync(lcov, { force: true });

let bad = 0;
for (const [p, lines] of added) {
  const key = [...hits.keys()].find((k) => k === norm(p) || k.endsWith("/" + norm(p)));
  if (!key) {
    console.log(`${p}: 読み込まれず（足した行 ${lines.size}）。読むかブラウザの検査で確かめる`);
    continue;
  }
  const da = hits.get(key);
  const miss = [...lines].filter((n) => da.get(n) === 0).sort((a, b) => a - b);
  if (!miss.length) { console.log(`${p}: 足した行 ${lines.size} 行すべて実行された`); continue; }
  bad += miss.length;
  const ranges = [];
  for (const n of miss) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === n - 1) last[1] = n; else ranges.push([n, n]);
  }
  console.log(`${p}: 足した行のうち ${miss.length} 行が一度も実行されなかった: ${ranges.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(" ")}`);
}
process.exit(bad ? 1 : 0);
