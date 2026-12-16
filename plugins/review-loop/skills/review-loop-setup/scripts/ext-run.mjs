// 外の AI（codex・gemini・agy・claude など）を、review-loop の実装役・レビュアーとして 1 回だけ呼ぶ包み。
// 使い方: node ext-run.mjs --cli <名前> --mode read|edit --cwd <作業フォルダ> [--model <モデル>] [--timeout <時間>] [--profiles <設定>] [--prompt-file <依頼文>]
// 依頼文は --prompt-file（UTF-8）から読み、無ければ標準入力から読む。CLI ごとの呼び方は cli-profiles.json に書く。
// 終了コード: 0 成功 / 1 使い方・設定の誤り / 2 そのほかの失敗 / 3 空の答え / 10 枠切れ / 11 未ログイン / 12 時間切れ / 13 未対応 / 14 見つからない
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutable } from "./lib/exec.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === "win32";
const OPTIONS = new Set(["--cli", "--mode", "--cwd", "--model", "--timeout", "--profiles", "--prompt-file"]);
const DEFAULT_TIMEOUT_SEC = { read: 600, edit: 1500 };
const TIMEOUT_UNIT = { s: 1, m: 60, h: 3600 };
const MAX_TIMEOUT_SEC = 6 * 3600;
const CMD_LINE_LIMIT = 8191; // cmd.exe が /c の後ろで受け付ける上限（外側の " を含む全体）
const WIN_EXE_LINE_LIMIT = 32000; // CreateProcess の上限 32767 字に余裕を見た値
const TAIL_CHARS = 2000;

let current = null; // 今動いている CLI（SIGINT・SIGTERM のときに木ごと止める）

class ExtError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
// 使い方・設定の誤り（終了コード 1）
const usage = (message) => new ExtError(1, message);

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// --name 値 の並びを読む。知らない引数・値の無い引数は 1。
function parseArgs(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (!OPTIONS.has(name)) throw usage(`知らない引数: ${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw usage(`${name} に値が無い`);
    if (value.trim() === "") throw usage(`${name} の値が空（空白だけも不可）`);
    opt[name.slice(2)] = value;
  }
  return opt;
}

// 単位なしは秒。1 秒以上 6 時間以下。既定は read 600 秒、edit 1500 秒。
function parseTimeout(text, mode) {
  if (text === undefined) return DEFAULT_TIMEOUT_SEC[mode];
  const m = /^(\d+)(s|m|h)?$/.exec(text);
  if (!m) throw usage(`--timeout の形が違う（数字に s・m・h を付ける。例: 600、10m、1h）: ${text}`);
  const sec = Number(m[1]) * (TIMEOUT_UNIT[m[2]] ?? 1);
  if (sec < 1 || sec > MAX_TIMEOUT_SEC) throw usage(`--timeout は 1 秒以上 6 時間以下: ${text}`);
  return sec;
}

function readStdin() {
  return new Promise((ok, ng) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", ng);
  });
}

async function readPrompt(file) {
  if (file !== undefined) {
    const p = resolve(file);
    try {
      return readFileSync(p, "utf8");
    } catch {
      throw usage(`--prompt-file を読めない: ${p}`);
    }
  }
  if (process.stdin.isTTY) throw usage("依頼文が無い（--prompt-file で渡すか、標準入力から渡す）");
  return readStdin();
}

// 設定ファイルは最初に見つかった 1 つだけ: --profiles → EXT_RUN_PROFILES → 家の設定 → 同梱のひな形。
function loadProfiles(explicit) {
  let file = null;
  if (explicit !== undefined) {
    file = resolve(explicit);
  } else if (process.env.EXT_RUN_PROFILES) {
    file = resolve(process.env.EXT_RUN_PROFILES);
  } else {
    const home = join(homedir(), ".claude", "review-loop", "cli-profiles.json");
    const bundled = join(HERE, "..", "templates", "cli-profiles.json");
    if (existsSync(home)) file = home;
    else if (existsSync(bundled)) file = bundled;
  }
  if (file === null) throw usage("設定ファイルが無い（--profiles か EXT_RUN_PROFILES で指すか、ひな形を置く）");
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw usage(`設定ファイルを読めない、または JSON が壊れている: ${file}`);
  }
  if (!isObject(doc) || !isObject(doc.profiles)) throw usage(`設定ファイルの形が違う（profiles が無い）: ${file}`);
  return doc.profiles;
}

function strList(value, what) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string")) throw usage(`設定の ${what} は文字列の配列にする`);
  return value;
}

function compilePatterns(prof, kind) {
  const pats = isObject(prof.patterns) ? prof.patterns : {};
  return strList(pats[kind], `patterns.${kind}`).map((s) => {
    try {
      return new RegExp(s, "i");
    } catch {
      throw usage(`設定の patterns.${kind} の正規表現が壊れている: ${s}`);
    }
  });
}

// 設定と引数から、実体・引数・標準入力の中身を決める。
function buildPlan(opt, profiles, cwd, prompt) {
  if (!has(profiles, opt.cli)) throw new ExtError(13, `設定に無い CLI: ${opt.cli}`);
  const prof = profiles[opt.cli];
  if (!isObject(prof)) throw usage(`設定の形が違う: ${opt.cli}`);
  if (typeof prof.command !== "string" || prof.command === "") throw usage(`設定の command が無い: ${opt.cli}`);
  if (prof.patterns !== undefined && !isObject(prof.patterns)) throw usage(`設定の patterns は物にする: ${opt.cli}`);
  const pr = prof.prompt;
  if (!isObject(pr) || (pr.via !== "stdin" && pr.via !== "arg")) throw usage(`設定の prompt.via は stdin か arg: ${opt.cli}`);
  const promptArgs = strList(pr.args, "prompt.args");
  if (pr.via === "arg" && !promptArgs.some((a) => a.includes("{prompt}"))) {
    throw usage(`prompt.via が arg なのに prompt.args に {prompt} が無い: ${opt.cli}`);
  }
  // 設定の誤りは、未対応（13）や見つからない（14）より先に確かめる（終了コードの表の順）。
  const quota = compilePatterns(prof, "quota");
  const auth = compilePatterns(prof, "auth");
  if (!isObject(prof.modes)) throw usage(`設定の modes は物にする: ${opt.cli}`);
  if (!has(prof.modes, opt.mode)) throw new ExtError(13, `設定に無いモード: ${opt.cli} の ${opt.mode}`);
  const mode = prof.modes[opt.mode];
  if (!isObject(mode)) throw usage(`設定の形が違う: ${opt.cli} の ${opt.mode}`);
  const modeArgs = strList(mode.args, `modes.${opt.mode}.args`);
  if (mode.platform !== undefined && !isObject(mode.platform)) throw usage(`設定の modes.${opt.mode}.platform は物にする: ${opt.cli}`);
  const platformArgs = mode.platform !== undefined && has(mode.platform, process.platform)
    ? strList(mode.platform[process.platform], `modes.${opt.mode}.platform`)
    : [];
  let modelArgs = [];
  if (opt.model !== undefined) {
    if (prof.model === undefined) throw usage(`この CLI の設定に model が無いので --model は使えない: ${opt.cli}`);
    modelArgs = strList(prof.model, "model");
  }
  // 置き換えは 1 回だけ。置き換えた後の文字列には当てない（依頼文の中の {cwd} はそのまま残る）。
  const vars = { cwd, model: opt.model, prompt };
  const fill = (s) =>
    s.replace(/\{(cwd|model|prompt)\}/g, (_, k) => {
      if (vars[k] === undefined) throw usage(`設定が {${k}} を使うが --${k} が無い`);
      return vars[k];
    });
  const args = [...modeArgs, ...platformArgs, ...modelArgs, ...promptArgs].map(fill);

  const command = prof.command;
  const exe = isAbsolute(command)
    ? (isFile(command) ? command : null)
    : findExecutable(command, process.env, process.platform);
  if (exe === null) throw new ExtError(14, `CLI の実体が見つからない: ${command}`);

  return {
    exe,
    args,
    stdinText: pr.via === "stdin" ? prompt : undefined,
    quota,
    auth,
    label: opt.cli,
  };
}

// cmd.exe に渡す 1 つの引数: C の実行時ライブラリの決まりで "…" に囲み、cmd の特殊文字の前に ^ を足す。
function cQuote(arg) {
  const body = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${body}"`;
}
const caret = (s) => s.replace(/[()%!^"<>&|]/g, "^$&");

function startChild(exe, args, cwd, usesStdin) {
  const stdio = [usesStdin ? "pipe" : "ignore", "pipe", "pipe"];
  const ext = extname(exe).toLowerCase();
  if (WIN && (ext === ".cmd" || ext === ".bat")) {
    if (args.some((a) => /["\r\n]/.test(a))) {
      throw usage("Windows の .cmd・.bat には \" や改行を含む引数を渡せない（依頼文は標準入力で渡すよう設定を直す）");
    }
    // 実体は本物の " で囲む。^ で守ると cmd が引用として扱わず、空白で切ってしまう（空白を含むフォルダで失敗する）。
    const line = [`"${exe}"`, ...args.map((a) => caret(cQuote(a)))].join(" ");
    if (`"${line}"`.length > CMD_LINE_LIMIT) {
      throw usage("コマンド行が長すぎる（依頼文は標準入力で渡すよう設定を直す）");
    }
    const comspec = process.env.ComSpec || join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    return spawn(comspec, ["/d", "/s", "/c", `"${line}"`], {
      cwd,
      env: process.env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio,
    });
  }
  if (WIN) {
    // 実体と各引数を引用した後の長さで数える（起動せずに 1）。
    const len = [exe, ...args].reduce((n, s) => n + cQuote(s).length + 1, 0);
    if (len > WIN_EXE_LINE_LIMIT) throw usage("コマンド行が長すぎる（依頼文は標準入力で渡すよう設定を直す）");
  }
  return spawn(exe, args, { cwd, env: process.env, shell: false, windowsHide: true, detached: !WIN, stdio });
}

// CLI のプロセスの木ごと止める。
function killTree(child) {
  const pid = child.pid;
  if (!pid) return;
  if (WIN) {
    try {
      execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // 既に終わっていれば何もしない
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 既に終わっている
      }
    }
  }
}

// CLI を動かして、終わるか時間切れになるまで待つ。
function execute(child, stdinText, timeoutMs) {
  return new Promise((done) => {
    const out = [];
    const err = [];
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current = null;
      done(result);
    };
    current = child;
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (e) => finish({ spawnError: e }));
    child.on("close", (code) => finish({ timedOut: false, code, out: Buffer.concat(out), err: Buffer.concat(err) }));
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinText === undefined ? undefined : Buffer.from(stdinText, "utf8"));
    }
    timer = setTimeout(() => {
      killTree(child);
      for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy();
      finish({ timedOut: true, err: Buffer.concat(err) });
    }, timeoutMs);
  });
}

const fail = (code, reason, err = Buffer.alloc(0)) => ({ code, reason, err });

// 結果を終了コードに分ける（上から順に決める）。
function judge(res, plan, timeoutSec) {
  if (res.spawnError) {
    if (res.spawnError.code === "ENOENT") return fail(14, `CLI の実体が見つからない（起動時の ENOENT）: ${plan.label}`);
    return fail(2, `CLI を起動できなかった: ${res.spawnError.message}`);
  }
  if (res.timedOut) return fail(12, `時間切れ（${timeoutSec} 秒）で止めた`, res.err);
  const outText = res.out.toString("utf8");
  const errText = res.err.toString("utf8");
  const ok = res.code === 0;
  if (ok && outText.trim() !== "") return { code: 0, out: res.out, err: res.err };
  const hay = `${outText}\n${errText}`;
  if (plan.quota.some((re) => re.test(hay))) return fail(10, "枠切れと判定（上限・quota の表示）", res.err);
  if (plan.auth.some((re) => re.test(hay))) return fail(11, "未ログインと判定（ログインを求める表示）", res.err);
  if (ok) return fail(3, "CLI は 0 で終わったが答えが空", res.err);
  return fail(2, `CLI が失敗した（終了コード ${res.code}）`, res.err);
}

async function main(argv) {
  const opt = parseArgs(argv);
  if (!opt.cli) throw usage("--cli が要る");
  if (opt.mode !== "read" && opt.mode !== "edit") throw usage("--mode は read か edit だけ");
  if (!opt.cwd) throw usage("--cwd が要る");
  const cwd = resolve(opt.cwd);
  if (!isDir(cwd)) throw usage(`--cwd のフォルダが無い: ${cwd}`);
  const timeoutSec = parseTimeout(opt.timeout, opt.mode);
  const prompt = await readPrompt(opt["prompt-file"]);
  if (prompt.trim() === "") throw usage("依頼文が空");
  const profiles = loadProfiles(opt.profiles);
  const plan = buildPlan(opt, profiles, cwd, prompt);

  const onSignal = (sig) => {
    if (current) killTree(current);
    writeSync(2, `ext-run: 中断された（${sig}）\n`);
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const child = startChild(plan.exe, plan.args, cwd, plan.stdinText !== undefined);
  const res = await execute(child, plan.stdinText, timeoutSec * 1000);
  const outcome = judge(res, plan, timeoutSec);
  if (outcome.code === 0) {
    process.stdout.write(outcome.out);
    if (outcome.err.length > 0) process.stderr.write(outcome.err);
    return 0;
  }
  const tail = Array.from(outcome.err.toString("utf8")).slice(-TAIL_CHARS).join("");
  process.stderr.write(`ext-run: ${outcome.reason}\n${tail}${tail && !tail.endsWith("\n") ? "\n" : ""}`);
  return outcome.code;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    if (e instanceof ExtError) {
      process.stderr.write(`ext-run: ${e.message}\n`);
      process.exitCode = e.code;
    } else {
      process.stderr.write(`ext-run: 想定外の失敗: ${e?.message ?? e}\n`);
      process.exitCode = 2;
    }
  },
);
