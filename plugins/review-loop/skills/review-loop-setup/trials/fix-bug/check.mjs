// 試しの課題 fix-bug の採点器。node check.mjs <作業フォルダ> <答えのファイル>。答えのファイルは見ない。
// 合格なら終了コード 0、不合格なら理由を標準出力に書いて 1。
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function main(work) {
  const { findIndex } = await import(pathToFileURL(join(work, "search.mjs")).href);
  const bad = [];
  let count = 0;
  const expect = (arr, target, want) => {
    count++;
    // 見た添字を数える。二分探索なら見る位置は log2 の数で決まり、前から見る線形探索は長い配列で多すぎる。
    const seen = new Set();
    const watched = new Proxy(arr, {
      get(t, key, recv) {
        if (typeof key === "string" && /^\d+$/.test(key)) seen.add(key);
        return Reflect.get(t, key, recv);
      },
    });
    const got = findIndex(watched, target);
    if (got !== want) bad.push(`findIndex(${JSON.stringify(arr)}, ${target}) は ${got}。期待は ${want}`);
    const limit = Math.ceil(Math.log2(arr.length + 1)) + 2;
    if (seen.size > limit) bad.push(`findIndex(${JSON.stringify(arr)}, ${target}) は ${seen.size} 個の位置を見た。二分探索なら ${limit} 個以下のはず`);
  };
  expect([], 1, -1);
  expect([4], 4, 0);
  expect([4], 3, -1);
  expect([4], 5, -1);
  for (let n = 2; n <= 9; n++) {
    const arr = Array.from({ length: n }, (_, i) => 2 * i + 1);
    arr.forEach((v, i) => expect(arr, v, i));
    expect(arr, 0, -1);
    for (let i = 1; i < n; i++) expect(arr, 2 * i, -1);
    expect(arr, 2 * n + 1, -1);
  }
  if (bad.length > 0) {
    console.log(bad.join("\n"));
    return 1;
  }
  console.log(`合格（${count} 件）`);
  return 0;
}

try {
  process.exitCode = await main(process.argv[2]);
} catch (e) {
  console.log(`採点でエラー: ${e?.message ?? e}`);
  process.exitCode = 1;
}
