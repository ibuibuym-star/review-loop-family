// 導入役の調べ物: この PC に何が入っているかを JSON で 1 つ標準出力に書く。
// ファイルを見るだけ。ネットワークに出ない・子プロセスを起動しない。
// 使い方: node probe.mjs
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { arch, homedir, release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutable } from "./lib/exec.mjs";

const AI_NAMES = ["codex", "gemini", "agy", "claude", "qwen"];
const COMPUTE_NAMES = ["gh", "gcloud", "kaggle", "modal"];

// ログインの手がかりになる設定の置き場（ファイルかフォルダ）。
// ~ は家のフォルダ、%APPDATA% は appdata（空なら使わない）。
function configPaths(name, home, appdata) {
  const h = (...p) => join(home, ...p);
  const a = (...p) => (appdata ? join(appdata, ...p) : null);
  const table = {
    codex: [h(".codex", "auth.json")],
    gemini: [h(".gemini", "oauth_creds.json")],
    agy: [h(".gemini", "antigravity-cli")],
    claude: [h(".claude.json")],
    qwen: [h(".qwen")],
    gh: [h(".config", "gh", "hosts.yml"), a("GitHub CLI", "hosts.yml")],
    gcloud: [h(".config", "gcloud"), a("gcloud")],
    kaggle: [h(".kaggle", "kaggle.json"), h(".config", "kaggle", "kaggle.json")],
    modal: [h(".modal.toml")],
  };
  return table[name].filter((p) => p !== null);
}

function probeCli(name, { env, platform, home, appdata }) {
  const path = findExecutable(name, env, platform);
  const configFound = configPaths(name, home, appdata).some((p) => existsSync(p));
  return { found: path !== null, path, configFound };
}

// WindowsApps にあれば Windows のストアの身代わり。
// python3 と python の両方を探し、身代わりでない物があればそれを選ぶ（両方とも本物なら python3 を先に）。
// 両方とも身代わりなら、身代わりの python3（無ければ python）を返して storeAlias: true。
function probePython(env, platform) {
  const hits = ["python3", "python"].map((n) => findExecutable(n, env, platform)).filter((p) => p !== null);
  if (hits.length === 0) return { found: false, path: null, storeAlias: false };
  const isAlias = (p) => p.split(/[\\/]/).slice(0, -1).some((f) => f.toLowerCase() === "windowsapps");
  const path = hits.find((p) => !isAlias(p)) ?? hits[0];
  return { found: true, path, storeAlias: isAlias(path) };
}

// ~/.claude/skills/ の直下で SKILL.md を持つフォルダの名前（名前順）。
function listSkills(home) {
  const dir = join(home, ".claude", "skills");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      try {
        return statSync(join(dir, n)).isDirectory() && statSync(join(dir, n, "SKILL.md")).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

export function probe({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const appdata = env.APPDATA || "";
  const ctx = { env, platform, home, appdata };
  return {
    os: { platform, release: release(), arch: arch() },
    node: { version: process.version },
    home,
    python: probePython(env, platform),
    ai: Object.fromEntries(AI_NAMES.map((n) => [n, probeCli(n, ctx)])),
    compute: Object.fromEntries(COMPUTE_NAMES.map((n) => [n, probeCli(n, ctx)])),
    skills: listSkills(home),
  };
}

// 同じファイルか（シンボリックリンクを実体に直して比べる。Mac の /var は /private/var へのリンク）。
function sameFile(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

// 直接流されたときだけ JSON を出す。
const isMain = Boolean(process.argv[1]) && sameFile(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  process.stdout.write(JSON.stringify(probe(), null, 2) + "\n");
}
