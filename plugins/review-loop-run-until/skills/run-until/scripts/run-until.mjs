#!/usr/bin/env node
// run-until の状態を書く道具。Stop フック（hooks/run-until-stop.mjs）がこの状態を読み、締め切りまで手番を終えさせない。
//
//   node run-until.mjs start --until <18:00 | 2026-12-17T02:00 | 3h | 90m> --ledger <台帳の絶対パス> [--wind-down 30]
//   node run-until.mjs wait      バックグラウンドのワーカーを待つ間、次の 1 回だけ手番を終えてよい
//   node run-until.mjs pause --resume-at <ISO>   利用枠で止まる。再開は予約タスクの新しいセッションが start し直す
//   node run-until.mjs done      全部終わった（最終報告まで書いた）。以後は止めない
//   node run-until.mjs stop      利用者が止めてと言った。以後は止めない
//   node run-until.mjs status    今の状態を出す
//
// 状態は ~/.claude/review-loop/state/run-until-<session_id>.json（RUN_UNTIL_STATE_DIR で差し替え可。テスト用）。
// セッション ID は環境変数 CLAUDE_CODE_SESSION_ID。--session <id> で差し替えられる。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const stateDir = () => process.env.RUN_UNTIL_STATE_DIR || join(homedir(), ".claude", "review-loop", "state");
export const statePath = (sid) => join(stateDir(), `run-until-${String(sid).replace(/[^\w-]/g, "")}.json`);

// 締め切りの書き方: "18:00"（今日。もう過ぎていれば明日）、"3h" / "90m"（今から）、ISO 8601（タイムゾーンが無ければ手元の時刻）。
export function parseDeadline(text, now = new Date()) {
  const s = String(text ?? "").trim();
  let m;
  if ((m = s.match(/^(\d{1,2}):(\d{2})$/))) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (Number(m[1]) > 23 || Number(m[2]) > 59) return null;
    if (d <= now) d.setDate(d.getDate() + 1);
    return d;
  }
  if ((m = s.match(/^(\d+(?:\.\d+)?)\s*(h|m)$/i))) {
    const ms = Number(m[1]) * (m[2].toLowerCase() === "h" ? 3600e3 : 60e3);
    return ms > 0 ? new Date(now.getTime() + ms) : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const fmt = (d) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function opt(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function load(sid) {
  const p = statePath(sid);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

function save(sid, st) {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(statePath(sid), JSON.stringify(st, null, 2));
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

export function main(argv) {
  const [cmd, ...args] = argv;
  const sid = opt(args, "--session") || process.env.CLAUDE_CODE_SESSION_ID;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log("使い方: run-until.mjs start --until <時刻> --ledger <台帳> [--wind-down 分] | wait | pause --resume-at <ISO> | done | stop | status");
    return 0;
  }
  if (!sid) fail("セッション ID が分からない（CLAUDE_CODE_SESSION_ID が無い）。--session <id> で渡す。");

  if (cmd === "start") {
    const now = new Date();
    const deadline = parseDeadline(opt(args, "--until"), now);
    if (!deadline) fail("--until が読めない。例: 18:00 / 3h / 90m / 2026-12-17T02:00");
    if (deadline <= now) fail(`締め切り ${fmt(deadline)} はもう過ぎている。`);
    const ledgerArg = opt(args, "--ledger");
    if (!ledgerArg) fail("--ledger <台帳 progress.md の絶対パス> が要る。");
    const ledger = isAbsolute(ledgerArg) ? ledgerArg : resolve(ledgerArg);
    if (!existsSync(ledger)) fail(`台帳が無い: ${ledger}（review-loop の loop.mjs init を先に流す）`);
    const windDown = Number(opt(args, "--wind-down") ?? 30);
    if (!Number.isFinite(windDown) || windDown < 0) fail("--wind-down は 0 以上の分。");
    const st = {
      version: 1,
      sessionId: sid,
      status: "running",
      deadline: deadline.toISOString(),
      windDownMin: windDown,
      ledger,
      startedAt: now.toISOString(),
      blocks: 0,
      stall: 0,
      lastSig: null,
      waitOnce: false,
      lateNoticed: false,
    };
    save(sid, st);
    console.log(`run-until 開始: 締め切り ${fmt(deadline)}（店じまい ${windDown} 分前から）・台帳 ${ledger}`);
    console.log(`台帳に書く行: 締め切り: ${fmt(deadline)}（run-until、店じまい ${windDown} 分前）`);
    return 0;
  }

  const st = load(sid);
  if (!st) fail(`このセッションの run-until は始まっていない（${statePath(sid)} が無い）。`);

  if (cmd === "status") {
    const left = Math.round((new Date(st.deadline) - new Date()) / 60000);
    console.log(JSON.stringify({ ...st, minutesLeft: left }, null, 2));
    return 0;
  }
  if (cmd === "wait") {
    if (st.status !== "running") fail(`状態が ${st.status} なので wait は要らない。`);
    st.waitOnce = true;
    save(sid, st);
    console.log("次の 1 回だけ手番を終えてよい。ワーカーの通知が来たら続ける。");
    return 0;
  }
  if (cmd === "pause") {
    const at = opt(args, "--resume-at");
    if (!at || Number.isNaN(new Date(at).getTime())) fail("--resume-at <ISO 8601> が要る。");
    st.status = "paused";
    st.resumeAt = new Date(at).toISOString();
    save(sid, st);
    console.log(`止めた（利用枠）。再開の予定 ${fmt(new Date(at))}。このセッションはもう止めない。`);
    return 0;
  }
  if (cmd === "done" || cmd === "stop") {
    st.status = cmd === "done" ? "done" : "stopped";
    st.endedAt = new Date().toISOString();
    save(sid, st);
    console.log(cmd === "done" ? "run-until 終了（完了）。" : "run-until 終了（利用者の取り消し）。");
    return 0;
  }
  fail(`知らない命令: ${cmd}`);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()) {
  process.exit(main(process.argv.slice(2)) ?? 0);
}
