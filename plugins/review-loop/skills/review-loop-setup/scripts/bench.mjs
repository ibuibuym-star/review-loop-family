// 公開のベンチマーク（Epoch AI がまとめた CursorBench と DeepSWE の表）を読んで、CLI のモデルの点数と費用を出す。導入役（review-loop-setup）が名簿の前に使う。
// 使い方:
//   node bench.mjs [--zip <ZIP のパス> | --url <取得先>] [--cli <名前,名前,...>] [--json] [--max-bytes <数>]
// 標準出力: --json のとき JSON を 1 つ。それ以外は表（Markdown）と帰属。失敗のときは標準出力に何も出さない。
// 標準エラーの 1 行目は `bench: <理由>`。終了コード: 0 成功・1 使い方の誤り・2 取得の失敗・3 ZIP や CSV の形の誤り。
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const DEFAULT_URL = "https://epoch.ai/data/benchmark_data.zip";
const DEFAULT_MAX_BYTES = 50000000;
const FETCH_TIMEOUT_MS = 60000;
const LICENSE = "CC BY 4.0";
const SOURCE = "Epoch AI, 'Capabilities & benchmarking' https://epoch.ai/benchmarks";
const EPOCH_LINE = `出典: Epoch AI『Capabilities & benchmarking』https://epoch.ai/benchmarks（${LICENSE}）`;
const UNIT = "USD / 課題";
const VALUE_OPTS = new Set(["--zip", "--url", "--cli", "--max-bytes"]);
const FLAG_OPTS = new Set(["--json"]);
const CLI_ORDER = ["codex", "gemini", "agy", "claude", "qwen"];
const CLI_ORG = new Map([
  ["codex", "OpenAI"],
  ["gemini", "Google DeepMind"],
  ["agy", "Google DeepMind"],
  ["claude", "Anthropic"],
  ["qwen", "Alibaba"],
]);
const TABLES = [
  { id: "cursorbench", name: "CursorBench", file: "cursorbench_external.csv", required: true, scoreCol: "Score", costCol: "Cost per task" },
  { id: "deepswe", name: "DeepSWE", file: "deepswe_external.csv", required: false, scoreCol: "Pass@1", costCol: "Mean cost (USD)" },
];
const WANTED_FILES = new Set(TABLES.map((t) => t.file));
const URL_RE = /https?:\/\/[^\s,;"'<>、，]+/g;
const NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

class UsageError extends Error {}
class FetchError extends Error {}
class FormError extends Error {}

const one = (s) => String(s).replace(/[\r\n]+/g, " ");
const cleanUrl = (u) => u.replace(/[.)]+$/, "");
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

// --名前 値 と --フラグ の並びを読む。知らない引数・値の無い引数・空の値は使い方の誤り。
function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (FLAG_OPTS.has(name)) {
      o[name.slice(2)] = true;
      continue;
    }
    if (!VALUE_OPTS.has(name)) throw new UsageError(`知らない引数: ${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} に値が無い`);
    if (value.trim() === "") throw new UsageError(`${name} の値が空（空白だけも不可）`);
    o[name.slice(2)] = value;
    i++;
  }
  return o;
}

function parseCli(text) {
  const names = [];
  for (const part of text.split(",")) {
    const n = part.trim();
    if (n !== "" && !names.includes(n)) names.push(n);
  }
  if (names.length === 0) throw new UsageError("--cli に CLI の名前が無い");
  return names;
}

function parseMaxBytes(text) {
  if (!/^\d+$/.test(text)) throw new UsageError(`--max-bytes は正の整数: ${text}`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`--max-bytes は正の整数: ${text}`);
  return n;
}

function checkUrl(text) {
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new UsageError(`--url の形が違う: ${text}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UsageError(`--url は http か https だけ: ${text}`);
}

// 取得する。60 秒で打ち切り、上限を超えたら全部を読む前に止める。
async function fetchZip(url, maxBytes) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new FetchError(`取得できなかった（ネットワーク・時間切れ）: ${e?.message ?? e}`);
  }
  if (res.status < 200 || res.status > 299) {
    res.body?.cancel().catch(() => {});
    throw new FetchError(`取得の HTTP 状態が 200 番台ではない: ${res.status}`);
  }
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    res.body?.cancel().catch(() => {});
    throw new FetchError(`大きすぎる（${maxBytes} バイトまで）`);
  }
  if (!res.body) throw new FetchError("本体が無い");
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw new FetchError(`大きすぎる（${maxBytes} バイトまで）`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (e) {
    if (e instanceof FetchError) throw e;
    throw new FetchError(`本体を読めなかった（時間切れ・通信）: ${e?.message ?? e}`);
  }
  return Buffer.concat(chunks, total);
}

// 終わりのレコード（署名 0x06054b50）を後ろから探す。コメントの分だけ前に遡る。
// 署名の並びがコメントの中にあっても取り違えないよう、コメントの長さがファイルの末尾まで届く所だけを本物とする。
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  throw new FormError("ZIP ではない（終わりの記録が無い）");
}

// ローカルヘッダーから本体を取り出す。大きさは中央ディレクトリの値で確かめる。
function entryBody(buf, e) {
  const h = e.offset;
  if (h + 30 > buf.length || buf.readUInt32LE(h) !== 0x04034b50) throw new FormError("ZIP のローカルヘッダーが壊れている");
  const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
  const end = start + e.csize;
  if (end > buf.length) throw new FormError("ZIP の本体が切れている");
  const data = buf.subarray(start, end);
  let body;
  if (e.method === 0) {
    body = data;
  } else if (e.method === 8) {
    try {
      body = inflateRawSync(data);
    } catch {
      throw new FormError("ZIP の圧縮された本体が壊れている");
    }
  } else {
    throw new FormError(`ZIP の圧縮方式 ${e.method} は読めない`);
  }
  if (body.length !== e.usize) throw new FormError("ZIP の本体の大きさが中央ディレクトリと合わない");
  return body;
}

// 中央ディレクトリをたどり、読む 2 本の名前だけを取り出す（名前は UTF-8）。
function readZipFiles(buf) {
  const eocd = findEocd(buf);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new FormError("ZIP の中央ディレクトリの位置が合わない");
  const found = new Map();
  let p = cdOffset;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new FormError("ZIP の中央ディレクトリが壊れている");
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const nameEnd = p + 46 + nameLen;
    if (nameEnd > buf.length) throw new FormError("ZIP の中央ディレクトリが切れている");
    const name = buf.toString("utf8", p + 46, nameEnd);
    if (WANTED_FILES.has(name) && !found.has(name)) {
      found.set(name, {
        method: buf.readUInt16LE(p + 10),
        csize: buf.readUInt32LE(p + 20),
        usize: buf.readUInt32LE(p + 24),
        offset: buf.readUInt32LE(p + 42),
      });
    }
    p = nameEnd + extraLen + commentLen;
  }
  const files = new Map();
  for (const [name, e] of found) files.set(name, entryBody(buf, e));
  return files;
}

// CSV を読む。"" で囲んだ欄の中の , 改行 ""（" 1 つ）に対応する。
function parseCsv(text) {
  const s = text.replace(/^﻿/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuote = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (inQuote) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuote = false;
          i++;
        }
      } else {
        field += c;
        i++;
      }
      continue;
    }
    if (c === '"' && field === "") {
      inQuote = true;
      i++;
    } else if (c === ",") {
      row.push(field);
      field = "";
      i++;
    } else if (c === "\r" || c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += c === "\r" && s[i + 1] === "\n" ? 2 : 1;
    } else {
      field += c;
      i++;
    }
  }
  if (inQuote) throw new FormError("CSV の引用符が閉じていない");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

// 数でない値と、有限でない値（1e309 など）は null。
function toNum(text) {
  const t = String(text ?? "").trim();
  if (!NUM_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// 表を読む。点数の高い順（同点は Model version の昇順）。点数が null の行は落とす。
function parseTable(text, spec) {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new FormError(`${spec.file} が空`);
  const head = rows[0].map((h) => h.trim());
  const col = (name) => head.indexOf(name);
  for (const name of ["Model version", "Organization", spec.scoreCol]) {
    if (col(name) < 0) throw new FormError(`${spec.file} に欄 ${name} が無い`);
  }
  const iModel = col("Model version");
  const iOrg = col("Organization");
  const iScore = col(spec.scoreCol);
  const iCost = col(spec.costCol);
  const iName = col("Name");
  const iSource = col("Source");
  const field = (r, i) => (i >= 0 && i < r.length ? r[i] : "");
  const out = [];
  const urls = [];
  for (const r of rows.slice(1)) {
    for (const m of field(r, iSource).match(URL_RE) ?? []) {
      const u = cleanUrl(m);
      if (!urls.includes(u)) urls.push(u);
    }
    const score = toNum(field(r, iScore));
    if (score === null) continue;
    const model = field(r, iModel).trim();
    const costPerTask = toNum(field(r, iCost));
    out.push({
      model,
      name: field(r, iName).trim() || model,
      organization: field(r, iOrg).trim(),
      score,
      costPerTask,
      scorePerDollar: costPerTask !== null && costPerTask > 0 ? score / costPerTask : null,
    });
  }
  out.sort((a, b) => b.score - a.score || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return { rows: out, urls };
}

function readTables(buf) {
  const files = readZipFiles(buf);
  const tables = [];
  for (const spec of TABLES) {
    if (!files.has(spec.file)) {
      if (spec.required) throw new FormError(`ZIP に ${spec.file} が無い`);
      continue;
    }
    tables.push({ spec, ...parseTable(files.get(spec.file).toString("utf8"), spec) });
  }
  return tables;
}

// 結果を組む。--cli があれば、その CLI の会社の行だけを残す。
function buildResult(tables, wanted) {
  const urls = [];
  for (const t of tables) for (const u of t.urls) if (!urls.includes(u)) urls.push(u);
  const attribution = urls.length > 0 ? `${EPOCH_LINE}。元の出典: ${urls.join("、")}` : EPOCH_LINE;
  const cliOf = (org) => (wanted ?? CLI_ORDER).filter((n) => CLI_ORG.get(n) === org);
  const benchmarks = tables.map((t) => {
    const rows = t.rows.map((r) => ({ ...r, cli: cliOf(r.organization) }));
    return {
      id: t.spec.id,
      name: t.spec.name,
      unit: UNIT,
      rows: wanted ? rows.filter((r) => r.cli.length > 0) : rows,
    };
  });
  const all = tables.flatMap((t) => t.rows);
  const missing = wanted ? wanted.filter((n) => !all.some((r) => r.organization === CLI_ORG.get(n))) : [];
  return { source: SOURCE, license: LICENSE, attribution, benchmarks, missing };
}

const mdCell = (v) => String(v).replace(/\|/g, "/").replace(/[\r\n]+/g, " ");
const fixed = (v, digits) => (v === null ? "-" : v.toFixed(digits));

function toMarkdown(out) {
  const lines = [];
  for (const b of out.benchmarks) {
    lines.push(`## ${b.name}（${b.unit}）`, "", "| モデル | 会社 | 点数 | 費用（USD / 課題） | 費用あたりの点数 |", "|---|---|---|---|---|");
    for (const r of b.rows) {
      lines.push(`| ${mdCell(r.model)} | ${mdCell(r.organization)} | ${fixed(r.score, 2)} | ${fixed(r.costPerTask, 2)} | ${fixed(r.scorePerDollar, 3)} |`);
    }
    lines.push("");
  }
  lines.push(out.attribution);
  return `${lines.join("\n")}\n`;
}

async function main(argv) {
  const o = parseArgs(argv);
  if (o.zip !== undefined && o.url !== undefined) throw new UsageError("--zip と --url は一緒に使えない");
  const wanted = o.cli !== undefined ? parseCli(o.cli) : null;
  const maxBytes = o["max-bytes"] !== undefined ? parseMaxBytes(o["max-bytes"]) : DEFAULT_MAX_BYTES;
  let buf;
  if (o.zip !== undefined) {
    const p = resolve(o.zip);
    if (!isFile(p)) throw new UsageError(`--zip のファイルが無い: ${o.zip}`);
    buf = readFileSync(p);
  } else {
    if (o.url !== undefined) checkUrl(o.url);
    buf = await fetchZip(o.url ?? DEFAULT_URL, maxBytes);
  }
  const out = buildResult(readTables(buf), wanted);
  process.stdout.write(o.json === true ? `${JSON.stringify(out, null, 2)}\n` : toMarkdown(out));
}

main(process.argv.slice(2)).catch((e) => {
  const code = e instanceof UsageError ? 1 : e instanceof FormError ? 3 : 2;
  process.stderr.write(`bench: ${one(e?.message ?? e)}\n`);
  process.exitCode = code;
});
