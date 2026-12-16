// 空の wiki を作る。既にあるファイルは書き換えず skipped に入れる。git: true のときだけ git init する。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const FILES = [
  ["index.md", "# 目録\n"],
  ["log.md", "# log\n"],
  ["sources.txt", "# 資料置き場（wiki から見た相対パス。1 行に 1 つ。# から後は注釈）\n"],
  ["raw/experiences/.gitkeep", ""],
];

export function initWiki(dir, { git = false } = {}) {
  const created = [];
  const skipped = [];
  for (const [rel, content] of FILES) {
    const abs = join(dir, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    if (existsSync(abs)) {
      skipped.push(rel);
      continue;
    }
    writeFileSync(abs, content, { flag: "wx" });
    created.push(rel);
  }
  if (git && !existsSync(join(dir, ".git"))) {
    execFileSync("git", ["init"], { cwd: dir });
  }
  return { created, skipped };
}
