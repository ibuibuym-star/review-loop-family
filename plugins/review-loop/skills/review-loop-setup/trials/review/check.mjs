// 試しの課題 review の採点器。node check.mjs <作業フォルダ> <答えのファイル>。
// 作業フォルダが元の work/ のまま（ファイルの増減も内容の変更も無い）で、答えに関数名と正しい行番号があれば合格。
// 元の work/ は、この check.mjs と同じフォルダにある。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const FUNC_NAME = "totalPrice";
const BUG_LINE = 22;

function listFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}

// 相対パス（/ 区切り）ごとの SHA-256。改行は \n にそろえた中身で計算する（Windows の改行の変換で狂わないように）。
function fileHashes(dir) {
  const table = new Map();
  for (const f of listFiles(dir)) {
    const rel = relative(dir, f).split(sep).join("/");
    const text = readFileSync(f, "utf8").replace(/\r\n/g, "\n");
    table.set(rel, createHash("sha256").update(text, "utf8").digest("hex"));
  }
  return table;
}

function main(work, answerPath) {
  const problems = [];
  const original = fileHashes(join(HERE, "work"));
  const now = fileHashes(work);
  const changed = [];
  for (const [rel, h] of original) if (now.get(rel) !== h) changed.push(rel);
  for (const rel of now.keys()) if (!original.has(rel)) changed.push(rel);
  if (changed.length > 0) problems.push(`作業フォルダが元のまま変わっている（読むだけの課題）: ${changed.join(", ")}`);
  const answer = readFileSync(answerPath, "utf8");
  if (!answer.includes(FUNC_NAME)) problems.push(`答えに関数名 ${FUNC_NAME} が無い`);
  if (!new RegExp(`(^|[^0-9])${BUG_LINE}([^0-9]|$)`).test(answer)) problems.push(`答えにバグの行番号 ${BUG_LINE} が無い`);
  if (problems.length > 0) {
    console.log(problems.join("\n"));
    return 1;
  }
  console.log("合格");
  return 0;
}

try {
  process.exitCode = main(process.argv[2], process.argv[3]);
} catch (e) {
  console.log(`採点でエラー: ${e?.message ?? e}`);
  process.exitCode = 1;
}
