// 試しの課題 rename の採点器。node check.mjs <作業フォルダ> <答えのファイル>。答えのファイルは見ない。
// 合格なら終了コード 0、不合格なら理由を標準出力に書いて 1。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

function listFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}

async function main(work) {
  const problems = [];
  for (const f of listFiles(work)) {
    if (readFileSync(f, "utf8").includes("sumAll")) problems.push(`sumAll の文字が残っている: ${relative(work, f)}`);
  }
  const lib = await import(pathToFileURL(join(work, "lib.mjs")).href);
  if (typeof lib.total !== "function") problems.push("lib.mjs に total が無い");
  if ("sumAll" in lib) problems.push("lib.mjs に sumAll がまだ書き出されている");
  if (typeof lib.total === "function" && lib.total([4, 5]) !== 9) problems.push(`total([4, 5]) は ${lib.total([4, 5])}。期待は 9`);
  const mod = await import(pathToFileURL(join(work, "main.mjs")).href);
  for (const [xs, want] of [[[1, 2, 3], "合計: 6"], [[], "合計: 0"]]) {
    const got = mod.report(xs);
    if (got !== want) problems.push(`report(${JSON.stringify(xs)}) は ${JSON.stringify(got)}。期待は ${JSON.stringify(want)}`);
  }
  if (problems.length > 0) {
    console.log(problems.join("\n"));
    return 1;
  }
  console.log("合格");
  return 0;
}

try {
  process.exitCode = await main(process.argv[2]);
} catch (e) {
  console.log(`採点でエラー: ${e?.message ?? e}`);
  process.exitCode = 1;
}
