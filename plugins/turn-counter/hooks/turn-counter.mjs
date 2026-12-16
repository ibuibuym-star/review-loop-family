// UserPromptSubmit のフック。セッションごとに利用者の発言を数え、20 往復目と、その後 5 往復ごとに
// 「次のセッションに移った方がいい」と知らせる（利用者の決まり、2026-10-01）。
// 画面には systemMessage で出し、Claude には additionalContext で伝えて返答の頭でも一言言わせる。
// 数はセッションごとに ~/.claude/review-loop/state/turns-<session_id>.json に残す。7 日より古いものは消す。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const FIRST = 20;
const EVERY = 5;

// リポジトリに写した分は --remote-only で登録する。手元では ~/.claude の分が数えるので、
// こちらはクラウドのセッション（CLAUDE_CODE_REMOTE=true）でだけ数え、二重に数えない。
if (process.argv.includes("--remote-only") && process.env.CLAUDE_CODE_REMOTE !== "true") process.exit(0);

let input = "";
for await (const chunk of process.stdin) input += chunk;
let data = {};
try { data = JSON.parse(input || "{}"); } catch { /* 読めなければ数えない */ }
const id = String(data.session_id || "").replace(/[^\w-]/g, "");
if (!id) process.exit(0);

const dir = join(homedir(), ".claude", "review-loop", "state");
mkdirSync(dir, { recursive: true });
const file = join(dir, `turns-${id}.json`);
let turns = 0;
try { turns = JSON.parse(readFileSync(file, "utf8")).turns || 0; } catch { /* 初回 */ }
turns += 1;
writeFileSync(file, JSON.stringify({ turns, at: new Date().toISOString() }));

const week = 7 * 24 * 3600 * 1000;
for (const f of readdirSync(dir)) {
  const p = join(dir, f);
  try { if (Date.now() - statSync(p).mtimeMs > week) rmSync(p); } catch { /* 他のセッションが同時に消した */ }
}

if (turns >= FIRST && (turns - FIRST) % EVERY === 0) {
  console.log(JSON.stringify({
    systemMessage: `この会話は ${turns} 往復になりました。新しいセッションに移ると、文脈が軽くなり精度も保てます。`,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext:
        `This session has reached ${turns} user turns. At the very start of your reply, tell the user in one short ` +
        `Japanese sentence that the conversation is long and starting a new session is recommended, and offer to ` +
        `write a short hand-off (what was done, what is left, key file paths) they can paste into the new session. ` +
        `Then answer their message as usual.`,
    },
  }));
}
