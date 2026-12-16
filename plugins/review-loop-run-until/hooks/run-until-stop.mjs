// Stop のフック。run-until（skills/run-until）が動いているセッションでは、締め切りの時刻まで手番を終えさせず、
// 台帳を読んで次の仕事を続けるよう差し戻す。考え方は Anthropic の ralph-loop プラグイン（Apache-2.0）の Stop フックから借りた。
//
// 手番を終えてよいとき:
//   - このセッションの状態ファイルが無い、または状態が running でない（done・stopped・paused）
//   - `run-until.mjs wait` を流した直後の 1 回（バックグラウンドのワーカー待ち）
//   - 締め切りを過ぎ、最終報告を促す差し戻しをもう 1 回した後
//   - 台帳が STALL 回続けて変わらない（空回りの暴走止め。台帳が進めばまた差し戻す）
//   - 差し戻しが MAX_BLOCKS 回に達した
// 状態は ~/.claude/review-loop/state/run-until-<session_id>.json（RUN_UNTIL_STATE_DIR で差し替え可）。
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STALL = 3;
const MAX_BLOCKS = 500;

// リポジトリに写した分は --remote-only で登録する。手元では ~/.claude の分が動くので二重にしない。
if (process.argv.includes("--remote-only") && process.env.CLAUDE_CODE_REMOTE !== "true") process.exit(0);

let input = "";
for await (const chunk of process.stdin) input += chunk;
let data = {};
try { data = JSON.parse(input || "{}"); } catch { /* 読めなければ止めない */ }
const sid = String(data.session_id || "").replace(/[^\w-]/g, "");
if (!sid) process.exit(0);

const dir = process.env.RUN_UNTIL_STATE_DIR || join(homedir(), ".claude", "review-loop", "state");
const file = join(dir, `run-until-${sid}.json`);
if (!existsSync(file)) process.exit(0);
let st;
try { st = JSON.parse(readFileSync(file, "utf8")); } catch { process.exit(0); }
if (st.status !== "running") process.exit(0);

const save = () => writeFileSync(file, JSON.stringify(st, null, 2));
const allow = (msg) => {
  save();
  if (msg) console.log(JSON.stringify({ systemMessage: msg }));
  process.exit(0);
};
const block = (reason) => {
  st.blocks = (st.blocks ?? 0) + 1;
  save();
  console.log(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
};

const now = Date.now();
const deadline = new Date(st.deadline).getTime();
const hhmm = (t) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
// フックと同じ .claude の下の skills/run-until（~/.claude でも、プラグインでも同じ並び）。
const script = `node "${join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "run-until", "scripts", "run-until.mjs").replace(/\\/g, "/")}"`;

if (st.waitOnce) {
  st.waitOnce = false;
  st.stall = 0;
  allow();
}

if (now >= deadline) {
  if (st.lateNoticed) {
    st.status = "expired";
    allow(`run-until: 締め切り ${hhmm(deadline)} を過ぎたので止めた。`);
  }
  st.lateNoticed = true;
  block([
    `run-until: 締め切り ${hhmm(deadline)} を過ぎた。新しい仕事は始めない。`,
    `台帳 ${st.ledger} に中断の行を書き、作業用ブランチにコミットし、最終報告（保留判断:・保留: を先頭に）を書いて PushNotification で知らせ、`,
    `\`${script} done\` を流してから手番を終える。`,
  ].join("\n"));
}

if ((st.blocks ?? 0) >= MAX_BLOCKS) {
  st.status = "expired";
  allow(`run-until: 差し戻しが ${MAX_BLOCKS} 回に達したので止めた。`);
}

// 台帳が変わったかで空回りを見る（更新時刻と大きさ）。
let sig = "missing";
try { const s = statSync(st.ledger); sig = `${s.mtimeMs}:${s.size}`; } catch { /* 台帳が無い */ }
st.stall = sig === st.lastSig ? (st.stall ?? 0) + 1 : 0;
st.lastSig = sig;
if (st.stall >= STALL) {
  allow(`run-until: 台帳が ${STALL} 回続けて進まなかったので、この手番は終える（締め切り ${hhmm(deadline)} までは、台帳が進めばまた続ける）。`);
}

const left = Math.round((deadline - now) / 60000);
// 空回りが STALL の 1 回手前まで来たら、席を離れている利用者に知らせるよう促す。
const stuck = st.stall === STALL - 1
  ? [`台帳が ${STALL - 1} 回続けて進んでいない。行き詰まっているなら、まだ知らせていなければ PushNotification で 1 行知らせ（何に詰まったか・締め切り）、台帳に \`行き詰まり:\` を書く。待つだけなら \`wait\` の後に手番を終える。`]
  : [];
const windDown = left <= (st.windDownMin ?? 30);
block([
  `run-until: 締め切り ${hhmm(deadline)} まであと ${left} 分。まだ手番を終えない。`,
  ...stuck,
  `台帳 ${st.ledger} の最後の行を読み、review-loop の段取りで次の一歩を進める。`,
  windDown
    ? "店じまいの時間帯: 新しいタスクは始めない。進行中のタスクだけ仕上げ、全体レビュー・コミット・最終報告をして `done` を流す。"
    : "全タスクが完了なら、全体レビュー・コミット・最終報告をして `done` を流す（早めに終えてよい）。",
  "push・公開・課金・有料枠の消費などは、台帳の `許可:` の範囲でだけする（使ったら `使用:` を書く）。許可の無い操作・範囲を超える操作はせず、`保留:` に書いて先へ進む。",
  `手番を終えてよいのは: バックグラウンドのワーカーを待つだけのとき（\`${script} wait\` の後）、利用枠で止まるとき（\`pause\` の後）、全部終えたとき（\`done\` の後）。`,
  `利用者が止めてと言っていたら \`${script} stop\` を流して終える。`,
].join("\n"));
