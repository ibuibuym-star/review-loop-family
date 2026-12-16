// 試しの課題（trials/）を外の AI に解かせて採点する。導入役（review-loop-setup）が名簿に書く前に使う。
// 使い方:
//   node trial.mjs --cli <名前> [--model <モデル>] [--only <id,id>] [--timeout <時間>] [--profiles <設定>] [--trials-dir <フォルダ>] [--json <出力>] [--keep]
//   node trial.mjs --install-bin
// 結果は標準出力に JSON を 1 つ書く（課題が落ちても終了コード 0）。使い方の誤りは終了コード 1。
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TRIALS = join(HERE, "..", "trials");
const BUNDLED_PROFILES = join(HERE, "..", "templates", "cli-profiles.json");
const VALUE_OPTS = new Set(["--cli", "--model", "--only", "--timeout", "--profiles", "--trials-dir", "--json"]);
const FLAG_OPTS = new Set(["--keep", "--install-bin"]);
const TIMEOUT_UNIT = { s: 1, m: 60, h: 3600 };
const MAX_TIMEOUT_SEC = 6 * 3600;
const DEFAULT_TIMEOUT_SEC = 300;
const EXTRA_WAIT_MS = 60000; // ext-run 自身の時間切れの後に、包みが止まるまでの余裕
const CHECK_TIMEOUT_MS = 60000;
const MAX_BUFFER = 16 * 1024 * 1024;
const DETAIL_CHARS = 500;
const KIND_OF_CODE = new Map([
  [10, "quota"],
  [11, "auth"],
  [12, "timeout"],
  [13, "unsupported"],
  [14, "notfound"],
]);
const STOP_KINDS = new Set(["quota", "auth", "unsupported", "notfound"]);

class UsageError extends Error {}
const usage = (message) => new UsageError(message);

// --名前 値 と --フラグ の並びを読む。知らない引数・値の無い引数は使い方の誤り。
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (FLAG_OPTS.has(name)) {
      o[name.slice(2)] = true;
      continue;
    }
    if (!VALUE_OPTS.has(name)) throw usage(`知らない引数: ${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw usage(`${name} に値が無い`);
    if (value.trim() === "") throw usage(`${name} の値が空（空白だけも不可）`);
    o[name.slice(2)] = value;
    i++;
  }
  return o;
}

// ext-run と同じ形。単位なしは秒。1 秒以上 6 時間以下。
function parseTimeout(text) {
  const m = /^(\d+)(s|m|h)?$/.exec(text);
  if (!m) throw usage(`--timeout の形が違う（数字に s・m・h を付ける。例: 600、10m、1h）: ${text}`);
  const sec = Number(m[1]) * TIMEOUT_UNIT[m[2] ?? "s"];
  if (sec < 1 || sec > MAX_TIMEOUT_SEC) throw usage(`--timeout は 1 秒以上 6 時間以下: ${text}`);
  return sec;
}

// 名簿の表を壊さないよう、欄の中の | と改行を置き換える。
const cell = (v) => String(v).replace(/\|/g, "/").replace(/[\r\n]+/g, " ");
const tail = (text) => Array.from(String(text ?? "")).slice(-DETAIL_CHARS).join("").trim();
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// --json の置き場は、課題を流す前に確かめる（全部流した後に書けないと結果を失うため）。
function checkJsonTarget(file) {
  if (isDir(file)) throw usage(`--json の置き場がフォルダを指している: ${file}`);
  if (!isDir(dirname(file))) throw usage(`--json の親フォルダが無い: ${dirname(file)}`);
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 設定ファイル: --profiles → 環境変数 EXT_RUN_PROFILES → 家の設定 → 同梱のひな形（ext-run と同じ順）。
function profilesPath(explicit) {
  if (explicit !== undefined) return resolve(explicit);
  if (process.env.EXT_RUN_PROFILES) return resolve(process.env.EXT_RUN_PROFILES);
  const home = join(homedir(), ".claude", "review-loop", "cli-profiles.json");
  if (existsSync(home)) return home;
  return BUNDLED_PROFILES;
}

// 設定が読めないときは「流せない」にする（名簿の欄を書くための値なので、落とさない）。
function runsCommands(cli, file) {
  try {
    const doc = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    const profiles = doc?.profiles;
    if (!profiles || !Object.prototype.hasOwnProperty.call(profiles, cli)) return false;
    return profiles[cli]?.runsCommands === true;
  } catch {
    return false;
  }
}

// 課題のフォルダを id の名前順に読む。
function listTrials(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .map((id) => {
      const trialDir = join(dir, id);
      const meta = JSON.parse(readFileSync(join(trialDir, "trial.json"), "utf8").replace(/^﻿/, ""));
      if (meta.mode !== "read" && meta.mode !== "edit") throw new Error(`課題 ${id} の mode は read か edit だけ`);
      return { id, dir: trialDir, mode: meta.mode, timeoutSec: meta.timeoutSec };
    });
}

// 1 つの課題を解かせて採点する。CLI には作業フォルダの写しだけを見せる。
function runTask(t, o) {
  const sec = o.timeoutSec ?? (typeof t.timeoutSec === "number" ? t.timeoutSec : DEFAULT_TIMEOUT_SEC);
  const tmp = mkdtempSync(join(tmpdir(), "rl-trial-"));
  const work = join(tmp, "work");
  const answer = join(tmp, "answer.md");
  cpSync(join(t.dir, "work"), work, { recursive: true });

  const args = [
    join(HERE, "ext-run.mjs"),
    "--cli", o.cli,
    "--mode", t.mode,
    "--cwd", work,
    "--timeout", `${sec}s`,
    "--prompt-file", join(t.dir, "prompt.md"),
  ];
  if (o.model !== undefined) args.push("--model", o.model);
  if (o.profiles !== undefined) args.push("--profiles", o.profiles);

  const t0 = Date.now();
  const run = spawnSync(process.execPath, args, {
    env: process.env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    timeout: sec * 1000 + EXTRA_WAIT_MS,
  });
  writeFileSync(answer, run.stdout ?? "", "utf8");

  let exitCode = run.status;
  if (run.error?.code === "ETIMEDOUT") exitCode = 12;
  let kind;
  let pass = false;
  let detail;
  if (exitCode === 0) {
    const chk = spawnSync(process.execPath, [join(t.dir, "check.mjs"), work, answer], {
      env: process.env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      maxBuffer: MAX_BUFFER,
      timeout: CHECK_TIMEOUT_MS,
    });
    pass = chk.status === 0 && !chk.error;
    kind = pass ? "pass" : "fail";
    detail = tail(`${chk.stdout ?? ""}${chk.stderr ?? ""}${chk.error ? chk.error.message : ""}`);
  } else {
    kind = KIND_OF_CODE.get(exitCode) ?? "fail";
    detail = tail(`${run.stderr ?? ""}${run.error ? run.error.message : ""}`);
  }
  const seconds = Math.round((Date.now() - t0) / 100) / 10;

  const result = { id: t.id, mode: t.mode, exitCode, kind, pass, seconds, detail };
  if (o.keep) {
    result.workDir = work;
  } else {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // 消せなければそのまま（子プロセスが掴んでいることがある）
    }
  }
  return result;
}

// 結果の状態。枠切れ・未ログイン・未対応・見つからないを先に見る。
function statusOf(results, passed, total) {
  const has = (k) => results.some((r) => r.kind === k);
  if (has("quota")) return "使えない（枠切れ）";
  if (has("auth")) return "使えない（未ログイン）";
  if (has("unsupported")) return "未対応";
  if (has("notfound")) return "見つからない";
  return passed === total && total > 0 ? "使える" : "試験が要る";
}

// --install-bin: 包みと exec.mjs を ~/.claude/review-loop/bin/ に写す。設定は無いときだけ写す。
function installBin() {
  const base = join(homedir(), ".claude", "review-loop");
  const bin = join(base, "bin");
  mkdirSync(join(bin, "lib"), { recursive: true });
  const copied = [];
  const kept = [];
  const files = [
    [join(HERE, "ext-run.mjs"), join(bin, "ext-run.mjs")],
    [join(HERE, "lib", "exec.mjs"), join(bin, "lib", "exec.mjs")],
  ];
  for (const [src, dst] of files) {
    copyFileSync(src, dst);
    copied.push(dst);
  }
  const cfg = join(base, "cli-profiles.json");
  if (existsSync(cfg)) {
    kept.push(cfg);
  } else {
    copyFileSync(BUNDLED_PROFILES, cfg);
    copied.push(cfg);
  }
  process.stdout.write(`${JSON.stringify({ bin, copied, kept }, null, 2)}\n`);
}

function main(argv) {
  const o = parseArgs(argv);
  if (o["install-bin"]) {
    if (Object.keys(o).length !== 1) throw usage("--install-bin は他の引数と一緒に使えない");
    installBin();
    return;
  }
  if (typeof o.cli !== "string") throw usage("--cli が要る");
  if (o.json !== undefined) checkJsonTarget(resolve(o.json));
  const timeoutSec = o.timeout !== undefined ? parseTimeout(o.timeout) : undefined;
  const all = listTrials(resolve(o["trials-dir"] ?? DEFAULT_TRIALS));
  let picked = all;
  if (o.only !== undefined) {
    const want = o.only.split(",").map((s) => s.trim()).filter((s) => s !== "");
    if (want.length === 0) throw usage("--only に課題の id が無い");
    for (const id of want) if (!all.some((t) => t.id === id)) throw usage(`無い課題の id: ${id}`);
    picked = all.filter((t) => want.includes(t.id));
  }

  const opts = { cli: o.cli, model: o.model, profiles: o.profiles, timeoutSec, keep: o.keep === true };
  const results = [];
  for (const t of picked) {
    const r = runTask(t, opts);
    results.push(r);
    if (STOP_KINDS.has(r.kind)) break;
  }
  const total = picked.length;
  const passed = results.filter((r) => r.pass).length;
  const status = statusOf(results, passed, total);
  const date = today();
  const runs = runsCommands(o.cli, profilesPath(o.profiles));
  const modelPart = o.model !== undefined ? ` --model ${cell(o.model)}` : "";
  const row = `| \`${cell(o.cli)}\` | \`node "$HOME/.claude/review-loop/bin/ext-run.mjs" --cli ${cell(o.cli)}${modelPart} --mode <read/edit> --cwd <作業フォルダ> --prompt-file <依頼文>\` | ${cell(o.cli)} の枠 | ${runs ? "流せる" : "流せない"} | 試しの課題 ${passed}/${total} 合格（${date}、${process.platform}） | ${status} |`;

  const out = {
    cli: o.cli,
    model: o.model ?? null,
    platform: process.platform,
    date,
    results,
    passed,
    total,
    status,
    row,
  };
  const text = `${JSON.stringify(out, null, 2)}\n`;
  // 先に標準出力へ出す（ファイルへの書き込みが失敗しても結果を失わない）。
  process.stdout.write(text);
  if (o.json !== undefined) {
    try {
      writeFileSync(resolve(o.json), text, "utf8");
    } catch (e) {
      throw usage(`--json に書けなかった（結果は標準出力に出した）: ${e?.message ?? e}`);
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    process.stderr.write(`trial: ${e.message}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`trial: 想定外の失敗: ${e?.message ?? e}\n`);
    process.exitCode = 2;
  }
}
