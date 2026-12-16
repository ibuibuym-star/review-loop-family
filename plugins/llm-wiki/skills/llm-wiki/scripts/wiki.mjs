#!/usr/bin/env node
// wiki の CLI。check（点検の報告）と init（空の wiki を作る）。Node の標準ライブラリだけ。
// 終了コード: 0 は正常（check は誤りが 0 件のとき）、1 は check で誤りが 1 件以上、2 は引数の誤り、3 は実行中の想定外の失敗。
// check は報告だけで、ファイルを書き換えない。init は lib/init.mjs が作る。
import { existsSync, statSync } from "node:fs";
import { checkEvidence } from "./lib/evidence.mjs";
import { checkStructure } from "./lib/structure.mjs";
import { initWiki } from "./lib/init.mjs";

const USAGE = `使い方:
  node wiki.mjs check <wiki のフォルダ>
      wiki を点検する。誤りと疑いを 1 件 1 行で出し、最後に「誤り N・疑い M」を出す。ファイルは書き換えない。
  node wiki.mjs init <フォルダ> [--git]
      空の wiki を作る（フォルダが無ければ作る）。既にあるファイルは書き換えず「あった」で出す。
      --git を付けると git init する。--git はフォルダの前でも後でもよい。
  node wiki.mjs --help（-h でも同じ）
      この使い方を出す。

終了コード:
  0  正常。check は誤りが 0 件のとき（疑いは終了コードに効かない）
  1  check で誤りが 1 件以上ある
  2  引数の誤り（知らないコマンド、フォルダが無い、知らないオプションなど）
  3  実行中の失敗（検査や init が途中で止まった）
`;

const HINT = "使い方は node wiki.mjs --help で見られる。";

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function argError(msg) {
  process.stderr.write(`${msg}\n${HINT}\n`);
  return 2;
}

// 誤りと疑いの並び: file の文字列の昇順、同じなら line の昇順（line が無いものは 0）。同じなら元の順（sort は安定）。
const byPlace = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.line ?? 0) - (b.line ?? 0);

// 1 件 1 行。line があるときは file:line、無いときは file だけ。
const formatFinding = (sev) => (f) =>
  `${sev} ${f.kind} ${f.file}${f.line == null ? "" : `:${f.line}`} — ${f.detail}`;

function runCheck(folder) {
  const ev = checkEvidence(folder);
  const st = checkStructure(folder);
  const errors = [...ev.errors, ...st.errors].sort(byPlace);
  const suspects = [...ev.suspects, ...st.suspects].sort(byPlace);
  const out = [...errors.map(formatFinding("誤り")), ...suspects.map(formatFinding("疑い"))];
  out.push(`誤り ${errors.length}・疑い ${suspects.length}`);
  process.stdout.write(out.map((l) => `${l}\n`).join(""));
  return errors.length > 0 ? 1 : 0;
}

function runInit(folder, git) {
  const { created, skipped } = initWiki(folder, { git });
  const out = [...created.map((p) => `作った: ${p}`), ...skipped.map((p) => `あった: ${p}`)];
  process.stdout.write(out.map((l) => `${l}\n`).join(""));
  return 0;
}

function main(args) {
  if (args.length === 0) return argError("引数が無い。check か init を指定する。");

  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    return 0;
  }

  const opts = args.filter((a) => a.startsWith("--"));
  for (const o of opts) {
    if (o !== "--git") return argError(`知らないオプション: ${o}`);
  }
  const git = opts.includes("--git");

  const positional = args.filter((a) => !a.startsWith("--"));
  const [cmd, folder, ...extra] = positional;
  if (cmd === undefined) return argError("コマンドが無い。check か init を指定する。");
  if (cmd !== "check" && cmd !== "init") return argError(`知らないコマンド: ${cmd}`);
  if (extra.length > 0) return argError(`余分な引数: ${extra.join(" ")}`);
  if (folder === undefined || folder.trim() === "") return argError(`${cmd} にフォルダが無い。`);

  if (cmd === "check") {
    if (!isDir(folder)) return argError(`フォルダが無い、またはフォルダではない: ${folder}`);
    return runCheck(folder);
  }

  if (existsSync(folder) && !isDir(folder)) return argError(`フォルダではない: ${folder}`);
  return runInit(folder, git);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`実行中のエラー:\n${e?.stack ?? String(e)}\n`);
  process.exitCode = 3;
}
