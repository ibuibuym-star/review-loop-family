// パスの小さな部品。structure.mjs と evidence.mjs が使う。読むだけで、ファイルは書き換えない。
import { statSync } from "node:fs";

// ファイルか。無い・読めないときは false。
export function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// フォルダか。無い・読めないときは false。
export function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// リンク先をファイルの場所にする。# から後ろを外し、%xx を戻す（戻せなければそのまま）。
export function toPath(target) {
  const noHash = target.split("#")[0];
  try {
    return decodeURIComponent(noHash);
  } catch {
    return noHash;
  }
}
