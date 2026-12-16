// review-loop の司令塔が使う小道具。git のリポジトリの中で流す。
//
//   node loop.mjs init <name>
//       .review-loop/<name>/ を作り（.git/info/exclude に足すので git には載らない）、台帳 progress.md を用意してパスを出す。
//   node loop.mjs snap
//       作業ツリーの今の中身（未追跡のファイルも含む・無視するファイルは除く）を git の tree にして、その名前を出す。
//       コミットもブランチも作らない。ワーカーを出す前に取り、BASE として台帳に書く。
//   node loop.mjs review <workspace> <BASE> [--protect "tests/**,*.test.js"] [--allow "src/cache.js,src/util/**"]
//       BASE から今までの差分を <workspace>/review-<n>.diff に書き、パスと変わったファイルを出す。
//       --protect に当たるファイルが変わっていたら、または --allow の外のファイルが変わっていたら終了コード 1。
//       ワーカーが検査を書き換えて通す道と、頼んでいないファイルに手を出す道をここで塞ぐ。
//
// 着想は obra/superpowers（MIT、LICENSE-superpowers）の sdd-workspace と review-package。
// あちらはワーカーにコミットさせるが、こちらのワーカーはコマンドを流せないので、tree で前後を取る。
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const git = (args, env) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } }).trimEnd();

function repoRoot() {
  try {
    return git(["rev-parse", "--show-toplevel"]);
  } catch {
    console.error("git のリポジトリの中ではない。review-loop は前後を取るのに git を使う（先に `git init` する）。");
    process.exit(2);
  }
}

function snapshot() {
  const root = repoRoot();
  const gitDir = resolve(root, git(["rev-parse", "--git-dir"]));
  const tmp = join(tmpdir(), `review-loop-index-${process.pid}`);
  // 本物の index を写してから足すと、変わっていないファイルを読み直さずに済む。
  if (existsSync(join(gitDir, "index"))) copyFileSync(join(gitDir, "index"), tmp);
  try {
    const env = { GIT_INDEX_FILE: tmp };
    execFileSync("git", ["add", "-A", "--", "."], { cwd: root, env: { ...process.env, ...env }, stdio: "ignore" });
    return git(["write-tree"], env);
  } finally {
    rmSync(tmp, { force: true });
  }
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
  // 「/」を含まない型（*.test.js など）は、どの深さのファイル名にも当てる。
  return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}
const globs = (s) => (s ? s.split(",").map((g) => g.trim()).filter(Boolean).map(globToRegex) : []);

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "init") {
  const name = rest[0];
  if (!name || !/^[\w.-]+$/.test(name)) { console.error("使い方: node loop.mjs init <名前>  （英数字と . _ - だけ）"); process.exit(2); }
  const root = repoRoot();
  const exclude = join(resolve(root, git(["rev-parse", "--git-dir"])), "info", "exclude");
  mkdirSync(join(exclude, ".."), { recursive: true });
  const cur = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!/^\/?\.review-loop\/?$/m.test(cur)) appendFileSync(exclude, (cur && !cur.endsWith("\n") ? "\n" : "") + ".review-loop/\n");
  const ws = join(root, ".review-loop", name);
  mkdirSync(ws, { recursive: true });
  const ledger = join(ws, "progress.md");
  if (!existsSync(ledger)) writeFileSync(ledger, `# review-loop 台帳 — ${name}\n\n`);
  console.log(ws.split("\\").join("/"));
} else if (cmd === "snap") {
  console.log(snapshot());
} else if (cmd === "review") {
  const [ws, base] = rest;
  if (!ws || !base) { console.error("使い方: node loop.mjs review <WS> <BASE> [--protect 型] [--allow 型]"); process.exit(2); }
  const flag = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : ""; };
  const protect = globs(flag("--protect"));
  const allow = globs(flag("--allow"));
  const head = snapshot();
  const names = git(["diff", "--name-status", base, head]);
  const files = names ? names.split("\n").map((l) => l.split("\t").pop()) : [];
  const n = readdirSync(ws).filter((f) => /^review-\d+\.diff$/.test(f)).length + 1;
  const out = join(ws, `review-${n}.diff`);
  writeFileSync(out, [
    `# 差分 ${n}: ${base.slice(0, 10)}..${head.slice(0, 10)}`,
    "", "## 変わったファイル", names || "（変更なし）",
    "", "## 行数", git(["diff", "--stat", base, head]),
    "", "## 差分", git(["diff", "-U10", base, head]), "",
  ].join("\n"));
  console.log(`差分:     ${out.split("\\").join("/")}`);
  console.log(`今の tree: ${head}`);
  console.log(`変更:     ${files.length ? files.join(", ") : "（なし）"}`);
  const touched = files.filter((f) => protect.some((r) => r.test(f)));
  const outside = allow.length ? files.filter((f) => !allow.some((r) => r.test(f))) : [];
  if (touched.length) console.log(`守るファイルが変わった: ${touched.join(", ")}`);
  if (outside.length) console.log(`--allow の外: ${outside.join(", ")}`);
  if (!files.length) console.log("変更なし: 実装役は何も変えていない");
  process.exit(touched.length || outside.length || !files.length ? 1 : 0);
} else {
  console.error("使い方: node loop.mjs init <名前> | snap | review <WS> <BASE> [--protect 型] [--allow 型]");
  process.exit(2);
}
