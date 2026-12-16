#!/usr/bin/env node
// review-loop-compact.mjs — 文脈が圧縮された直後（SessionStart の source が "compact"）に、
// 動いている review-loop の台帳の場所と末尾を出す。標準出力は Claude の文脈に入る。
//
// 圧縮のあと、会話に入っていた手順は要約され、長いスキルの本文は頭の 5,000 トークンしか戻らない
// （code.claude.com/docs/en/skills、2026-12-16 確認）。台帳はディスクに残るが、読み直す保証が無いので、ここで指す。
//
// 登録: プラグインの hooks/hooks.json で登録する（SessionStart の matcher は "compact"）。
// 動いているループが無い・何か失敗した、のどちらも何も出さずに終わる（終了コード 0）。止める役ではなく、思い出させる役なので。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const RECENT_MS = 3 * 24 * 60 * 60 * 1000; // 3 日より前に触った台帳は、終わったループとみなす。
const TAIL = 15;

function main() {
  // --remote-only: クラウドのセッションでだけ動く（プロジェクトに写した分。手元では ~/.claude の分が動くので二重にしない）。
  if (process.argv.includes("--remote-only") && process.env.CLAUDE_CODE_REMOTE !== "true") return;
  let input = {};
  try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return; }
  if (input.source !== "compact") return;
  try { runUntil(input); } catch { /* run-until の分が失敗しても review-loop の分は出す */ }

  // cwd から上へたどって、.review-loop のある所を探す（git のルートで止まる）。
  let dir = input.cwd || process.cwd();
  let ws = null;
  for (;;) {
    if (existsSync(join(dir, ".review-loop"))) { ws = join(dir, ".review-loop"); break; }
    if (existsSync(join(dir, ".git"))) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!ws) return;

  const now = Date.now();
  const ledgers = readdirSync(ws, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(ws, e.name, "progress.md"))
    .filter((p) => existsSync(p))
    // 終わったループ（references/ledger.md の `ループ終了:`、古い版の `完了の選択:`）は出さない。
    .filter((p) => !/^(ループ終了|完了の選択):/m.test(readFileSync(p, "utf8")))
    .map((p) => ({ p, t: statSync(p).mtimeMs }))
    .filter((x) => now - x.t < RECENT_MS)
    .sort((a, b) => b.t - a.t);
  if (!ledgers.length) return;

  const lines = readFileSync(ledgers[0].p, "utf8").replace(/\r\n/g, "\n").trimEnd().split("\n");
  const out = [
    "[review-loop] 圧縮の前に review-loop のループが動いていた。続ける前に、台帳を最後まで読み直すこと:",
    `  ${ledgers[0].p.replace(/\\/g, "/")}`,
    ...(ledgers.length > 1 ? [`  （ほかにも最近の台帳が ${ledgers.length - 1} 個ある: ${ledgers.slice(1).map((x) => x.p.replace(/\\/g, "/")).join(", ")}）`] : []),
    "review-loop の SKILL.md の「必ず守ること」に従う（コードは書かない、全テストを自分で流す、非公開の検査の中身を渡さない、起動の行を先に書く）。",
    `台帳の最後の ${Math.min(TAIL, lines.length)} 行:`,
    ...lines.slice(-TAIL).map((l) => `  ${l}`),
  ];
  process.stdout.write(out.join("\n") + "\n");
}

// run-until が動いているセッションなら、締め切り・決まり・許可の範囲を思い出させる（台帳の 許可:/使用: の行は圧縮で抜けやすい）。
function runUntil(input) {
  const sid = String(input.session_id || "").replace(/[^\w-]/g, "");
  if (!sid) return;
  const dir = process.env.RUN_UNTIL_STATE_DIR || join(homedir(), ".claude", "review-loop", "state");
  const file = join(dir, `run-until-${sid}.json`);
  if (!existsSync(file)) return;
  const st = JSON.parse(readFileSync(file, "utf8"));
  if (st.status !== "running") return;
  const d = new Date(st.deadline);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  let perms = [];
  try {
    perms = readFileSync(st.ledger, "utf8").replace(/\r\n/g, "\n").split("\n").filter((l) => /^(許可|不許可|使用):/.test(l)).slice(-20);
  } catch { /* 台帳が読めない */ }
  const out = [
    `[run-until] このセッションは締め切り ${hhmm} まで止まらずに回している（店じまいは ${st.windDownMin ?? 30} 分前から）。`,
    "続ける前に review-loop-run-until:run-until スキルの「必ず守ること」と「事前の許可」を読み直すこと。",
    "手番を終えてよいのは wait・pause・done の後だけ。push・公開・課金は台帳の 許可: の範囲でだけ行う。",
    ...(perms.length ? ["台帳の許可と使用:", ...perms.map((l) => `  ${l}`)] : ["台帳に 許可: の行は無い（聞くべき操作は全部 保留: に書く）。"]),
  ];
  process.stdout.write(out.join("\n") + "\n");
}

try { main(); } catch { /* 思い出させる役なので、失敗しても黙って通す */ }
