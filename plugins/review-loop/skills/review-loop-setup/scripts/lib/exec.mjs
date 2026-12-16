// 実行ファイルを PATH から探す。導入役の調べ物（probe.mjs）と、外の AI の包みで使う。
// 子プロセスは起動しない（ファイルを見るだけ）。例外は投げない。
import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

function statOrNull(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

// Windows: 拡張子を付けた名前がふつうのファイルとして在るか。
function windowsHit(p) {
  const s = statOrNull(p);
  return s && s.isFile() ? p : null;
}

// Mac・Linux: 名前そのままのファイルで、今の利用者が実行できるか。
function posixHit(p) {
  const s = statOrNull(p);
  if (!s || !s.isFile()) return null;
  try {
    accessSync(p, constants.X_OK);
    return p;
  } catch {
    return null;
  }
}

// name を PATH の前から順に探し、最初に見つけた実体の絶対パスを返す。無ければ null。
export function findExecutable(name, env = process.env, platform = process.platform) {
  try {
    const win = platform === "win32";
    const rawPath = win ? env.PATH || env.Path : env.PATH;
    if (!rawPath) return null;
    // PATH の区切りは引数 platform で決める（実行中の OS ではない）。Windows の PATH は空白を含むフォルダを "…" で囲むことがある。Windows のファイル名に " は使えないので外す。
    const dirs = String(rawPath)
      .split(win ? ";" : ":")
      .map((d) => (win ? d.replace(/"/g, "") : d))
      .filter((d) => d !== "");
    const exts = win
      ? String(env.PATHEXT || DEFAULT_PATHEXT)
          .split(";")
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e !== "")
      : [];
    for (const dir of dirs) {
      try {
        if (win) {
          // 名前がすでに PATHEXT の拡張子で終わる（fakecli.cmd）なら、その名前のままも探す（Windows のコマンド検索と同じ）。
          const named = exts.some((e) => String(name).toLowerCase().endsWith(e));
          for (const ext of named ? ["", ...exts] : exts) {
            const hit = windowsHit(resolve(dir, name + ext));
            if (hit) return hit;
          }
        } else {
          const hit = posixHit(resolve(dir, name));
          if (hit) return hit;
        }
      } catch {
        // 読めないフォルダは飛ばす
      }
    }
    return null;
  } catch {
    return null;
  }
}
