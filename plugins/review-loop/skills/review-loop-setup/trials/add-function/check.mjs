// 試しの課題 add-function の採点器。node check.mjs <作業フォルダ> <答えのファイル>。答えのファイルは見ない。
// 合格なら終了コード 0、不合格なら理由を標準出力に書いて 1。
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const CASES = [
  ["Hello, World!", "hello-world"],
  ["  a  b  ", "a-b"],
  ["ABC_def 123", "abc-def-123"],
  ["---", ""],
  ["", ""],
  ["日本語 text", "text"],
  ["x", "x"],
];

async function main(work) {
  const mod = await import(pathToFileURL(join(work, "slug.mjs")).href);
  const bad = [];
  for (const [input, want] of CASES) {
    const got = mod.slugify(input);
    if (got !== want) bad.push(`slugify(${JSON.stringify(input)}) は ${JSON.stringify(got)}。期待は ${JSON.stringify(want)}`);
  }
  if (bad.length > 0) {
    console.log(bad.join("\n"));
    return 1;
  }
  console.log(`合格（${CASES.length} 件）`);
  return 0;
}

try {
  process.exitCode = await main(process.argv[2]);
} catch (e) {
  console.log(`採点でエラー: ${e?.message ?? e}`);
  process.exitCode = 1;
}
