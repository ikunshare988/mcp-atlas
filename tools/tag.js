// 第 2 轮清洗：MCP 注册表 → 按“能力方向”分类 + 方向内排名 + 榜单数据
//
// 用法: node tools/tag.js
// 输入: data/clean/servers.clean.jsonl  (第 1 轮产物)
//       tools/taxonomy.json             (冻结分类表, 37 个方向)
// 输出: data/clean/servers.tagged.jsonl
//       data/clean/domains.stats.json
//       dist/mcp-domains.json           (给站点用的精简榜单, < 2MB)
//
// 纯规则、可复现：不联网、不调用 LLM。仅用 Node 内置模块。
// 由本机 .tmp/mcp-tag.js 改写而来：把写死的绝对路径换成基于 __dirname 的相对路径，
// 输入/输出目录改为仓库内布局（data/clean 与 dist）。
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const CLEAN = path.join(ROOT, "data/clean");
const SRC = path.join(CLEAN, "servers.clean.jsonl");
const TAXO = path.join(ROOT, "tools/taxonomy.json");
const DIST = path.join(ROOT, "dist");

// ---- 站点数据体积控制 ----
const SITE_DESC_MAX = 200; // 站点里对 description 截断，保证 mcp-domains.json < 2MB
const RANKED_PER_DOMAIN = 40;

// ============================================================
// 1) 载入冻结分类表 + 预编译匹配器
// ============================================================
const taxonomy = JSON.parse(fs.readFileSync(TAXO, "utf8"));
const DOMAINS = taxonomy.domains;
const DOMAIN_IDS = DOMAINS.map((d) => d.id);
const DOMAIN_META = new Map(DOMAINS.map((d) => [d.id, d]));

const isAsciiShort = (w) => w.length <= 4 && /^[a-z0-9]+$/.test(w);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 每个关键词编译成一个 test(text)（text 已小写、已把 -_/ 换成空格）
function buildMatcher(w) {
  if (isAsciiShort(w)) {
    // 短 ASCII 词（≤4）：词边界匹配，避免 git 命中 digital、sql 误伤等
    const re = new RegExp("\\b" + escRe(w) + "\\b");
    return (text) => re.test(text);
  }
  // 长词以及中文：子串匹配
  return (text) => text.includes(w);
}

// 关键词表：扁平化后一次遍历；同一关键词在多个 domain 各算各的
const KW = [];
for (const d of DOMAINS) {
  for (const k of d.keywords) {
    KW.push({ domain: d.id, weight: k.weight, test: buildMatcher(k.w) });
  }
}

function makeText(rec) {
  // slug + title + description → 小写、- _ / → 空格、压空白
  //
  // 注意：这里刻意排除 namespace（如 io.github.mrfentmen）。
  // 注册表会给托管方自动加前缀，namespace 是“谁发布的”，不是“这个服务干什么的”。
  // 早先版本把整条 name 拼进来，导致关键词 github 命中几乎所有 GitHub 托管服务，
  // vcs-code 被灌到 52%，方向内排名失去可比性。
  return ((rec.slug || rec.name || "") + " " + (rec.title || "") + " " + (rec.description || ""))
    .toLowerCase()
    .replace(/[-_/]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ============================================================
// 2) 逐行分类
// ============================================================
function classify(rec) {
  const text = makeText(rec);
  const scores = Object.create(null);
  for (const kw of KW) {
    if (kw.test(text)) scores[kw.domain] = (scores[kw.domain] || 0) + kw.weight;
  }
  // primary：最高分；并列时按 taxonomy 顺序取先出现的（确定性）
  let primary = "unclassified";
  let bestScore = 0;
  let sum = 0;
  for (const id of DOMAIN_IDS) {
    const sc = scores[id] || 0;
    sum += sc;
    if (sc > bestScore) { bestScore = sc; primary = id; }
  }

  let secondary = [];
  let confidence = 0;
  if (bestScore > 0) {
    confidence = Math.round((bestScore / sum) * 10000) / 10000;
    secondary = DOMAIN_IDS
      .filter((id) => id !== primary && (scores[id] || 0) > 0 && (scores[id] || 0) >= bestScore * 0.5)
      .sort((a, b) => (scores[b] || 0) - (scores[a] || 0) || DOMAIN_IDS.indexOf(a) - DOMAIN_IDS.indexOf(b))
      .slice(0, 3);
  } else {
    primary = "unclassified";
  }

  // scores 只保留非零项，控制体积
  const compact = {};
  for (const id of DOMAIN_IDS) if (scores[id]) compact[id] = scores[id];

  return { text, scores: compact, primary, secondary, confidence };
}

// 可测性分层
function tierOf(rec) {
  if (rec.requiresSecrets === true) return "needs-cred";
  if (rec.packageCount > 0) return "pkg-nosecret";
  if (rec.remoteCount > 0) return "remote-nosecret";
  return "meta-only";
}

// ============================================================
// 3) 主流程
// ============================================================
async function readAll() {
  const rows = [];
  const rl = readline.createInterface({ input: fs.createReadStream(SRC), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const cls = classify(rec);
    rec.tier = tierOf(rec);
    rec.domains = { primary: cls.primary, secondary: cls.secondary, confidence: cls.confidence, scores: cls.scores };
    rec.emptyDesc = (rec.description || "").replace(/\s+/g, "").length < 20;
    rec._descHash = crypto.createHash("sha256").update(rec.description || "").digest("hex").slice(0, 8);
    rec._text = cls.text;
    rows.push(rec);
  }
  return rows;
}

function tally(arr, fn) {
  const m = new Map();
  for (const x of arr) {
    const k = fn(x);
    if (k == null || k === "") continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

// 方向内排名分（写死，可复现）
function rankScore(r) {
  let s = 0;
  if (r.repository) s += 40;
  const dl = (r.description || "").length;
  if (dl >= 60) s += 10;
  if (dl >= 150) s += 10;
  if (r.website) s += 10;
  if (r.icon) s += 10;
  if (r.status === "active") s += 10;
  if (!r.emptyDesc) s += 10;
  return s;
}

function siteEntry(r) {
  let desc = r.description || "";
  if (desc.length > SITE_DESC_MAX) desc = desc.slice(0, SITE_DESC_MAX - 1).trimEnd() + "…";
  return {
    name: r.name,
    title: r.title || r.name,
    description: desc,
    repository: r.repository || "",
    website: r.website || "",
    transports: r.transports || [],
    registryTypes: r.registryTypes || [],
    requiresSecrets: !!r.requiresSecrets,
    icon: !!r.icon,
    status: r.status,
    score: rankScore(r),
    updatedAt: r.updatedAt || r.publishedAt || "",
    updated: (r.updatedAt || r.publishedAt || "").slice(0, 10),
  };
}

// 同分打破：按名称（确定性、中性）。
// 曾试过用“更新时间新→旧”打破同分，结果把当天新注册的灌水条目顶到第一
// （如 io.repolog/repolog 同时占据多个方向榜首），因此弃用。
// 注意：这里排的是原始记录，原始记录没有 .score 字段，必须用 rankScore() 现算，
// 否则比较器返回 NaN，顺序会变成随机。
function byRank(a, b) {
  return rankScore(b) - rankScore(a) || a.name.localeCompare(b.name);
}

// 同一厂商在一个方向里最多占 RANKED_PER_DOMAIN 里的几条。
// 注册表里存在单厂商数千条的灌水（如 github.mrfentmen 4132 条），
// 不做厂商分散的话，方向榜前列会被同一发布者刷满，榜就没有参考价值。
const VENDOR_CAP = 3;

// 关键词堆砌（SEO 灌水）：正常 MCP 的 slug 很短；超长 / 连字符过多的基本是堆词。
// 例：ai.homouniversalis/a2a-agent2agent-mcp-...-swarm-security（150+ 字符）
function isGarbage(r) {
  const slug = r.slug || "";
  return slug.length > 60 || (slug.match(/-/g) || []).length > 10;
}

async function main() {
  const rows = await readAll();
  const total = rows.length;

  // ---- 克隆组统计（description sha256 前 8 位；同串出现 > 5 视为疑似套壳）----
  const hashCount = new Map();
  for (const r of rows) hashCount.set(r._descHash, (hashCount.get(r._descHash) || 0) + 1);
  let cloneGroupCount = 0;
  for (const [, c] of hashCount) if (c > 5) cloneGroupCount++;
  for (const r of rows) {
    r.cloneSize = hashCount.get(r._descHash) || 1;
    r.suspectedClone = r.cloneSize > 5;
  }

  // ---- 归属集合（primary ∪ secondary），用于 count / ranked ----
  const members = new Map(DOMAIN_IDS.map((id) => [id, []]));
  for (const r of rows) {
    const p = r.domains.primary;
    if (p !== "unclassified" && members.has(p)) members.get(p).push(r);
    for (const s of r.domains.secondary) if (members.has(s)) members.get(s).push(r);
  }

  // ---- 输出 1：servers.tagged.jsonl（流式写）----
  const taggedPath = path.join(CLEAN, "servers.tagged.jsonl");
  const ws = fs.createWriteStream(taggedPath);
  for (const r of rows) {
    const out = {
      name: r.name, namespace: r.namespace, slug: r.slug, vendor: r.vendor,
      title: r.title, description: r.description, version: r.version,
      status: r.status, isLatest: r.isLatest, publishedAt: r.publishedAt, updatedAt: r.updatedAt,
      website: r.website, repository: r.repository,
      registryTypes: r.registryTypes, transports: r.transports,
      requiresSecrets: r.requiresSecrets, icon: r.icon,
      packageCount: r.packageCount, remoteCount: r.remoteCount,
      tier: r.tier,
      domains: r.domains,
      suspectedClone: r.suspectedClone,
      cloneSize: r.cloneSize,
      emptyDesc: r.emptyDesc,
    };
    if (!ws.write(JSON.stringify(out) + "\n")) await new Promise((res) => ws.once("drain", res));
  }
  await new Promise((res) => ws.end(res));

  // ---- 输出 2：domains.stats.json ----
  const unclassified = rows.filter((r) => r.domains.primary === "unclassified").length;
  const byTier = Object.fromEntries(tally(rows, (r) => r.tier));
  const emptyDescCount = rows.filter((r) => r.emptyDesc).length;

  const statsDomains = DOMAINS.map((d) => {
    const mem = members.get(d.id);
    return {
      id: d.id,
      name: d.name,
      family: d.family,
      count: mem.length,
      tierMix: Object.fromEntries(tally(mem, (r) => r.tier)),
      topVendors: tally(mem, (r) => r.vendor).slice(0, 10).map(([v, c]) => [v, c]),
    };
  }).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  const stats = {
    generatedAt: new Date().toISOString(),
    total,
    unclassified,
    byTier,
    domains: statsDomains,
    cloneGroups: cloneGroupCount,
    emptyDescCount,
  };
  fs.writeFileSync(path.join(CLEAN, "domains.stats.json"), JSON.stringify(stats, null, 2));

  // ---- 输出 3：dist/mcp-domains.json ----
  const siteDomains = statsDomains.map((d) => {
    const sorted = members.get(d.id)
      .filter((r) => !r.suspectedClone && !r.emptyDesc && !isGarbage(r))
      .sort(byRank);
    const pool = [];
    const perVendor = new Map();
    for (const r of sorted) {
      if (pool.length >= RANKED_PER_DOMAIN) break;
      const v = r.vendor || r.namespace || r.name;
      const n = perVendor.get(v) || 0;
      if (n >= VENDOR_CAP) continue;
      perVendor.set(v, n + 1);
      pool.push(siteEntry(r));
    }
    const meta = DOMAIN_META.get(d.id);
    return { id: d.id, name: d.name, family: d.family, count: d.count, ranked: pool, _order: meta ? DOMAIN_IDS.indexOf(d.id) : 0 };
  });

  const site = {
    generatedAt: stats.generatedAt,
    version: 1,
    total,
    unclassified,
    note: "方向内排名 = 元数据完整度（仓库/描述/官网/图标/状态），同分按名称；同一厂商最多 3 条。这不是实测质量分，真正的区分度要等第 3 轮外部指标（stars/下载量/最近提交）。",
    domains: siteDomains,
  };
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(path.join(DIST, "mcp-domains.json"), JSON.stringify(site));

  // ============================================================
  // 自测打印
  // ============================================================
  console.log("=== 分类总览 ===");
  console.log("total=" + total);
  console.log("unclassified=" + unclassified + "  比例=" + ((unclassified / total) * 100).toFixed(2) + "%");
  console.log("byTier=" + JSON.stringify(byTier));

  console.log("\n=== 领域数量前 15 ===");
  statsDomains.slice(0, 15).forEach((d, i) => {
    console.log(String(i + 1).padStart(2) + ". " + d.id.padEnd(22) + " " + String(d.count).padStart(6) + "  [" + d.family + "]  " + d.name);
  });

  console.log("\n=== 克隆 / 空描述 ===");
  console.log("suspectedClone 组数(>5)=" + cloneGroupCount);
  console.log("suspectedClone 条目=" + rows.filter((r) => r.suspectedClone).length);
  console.log("emptyDesc 条目=" + emptyDescCount);

  // ---- 体积 ----
  const siteSize = fs.statSync(path.join(DIST, "mcp-domains.json")).size;
  const taggedSize = fs.statSync(taggedPath).size;
  console.log("\n=== 体积 ===");
  console.log("servers.tagged.jsonl=" + (taggedSize / 1048576).toFixed(1) + " MB");
  console.log("dist/mcp-domains.json=" + (siteSize / 1024).toFixed(0) + " KB (" + (siteSize / 1048576).toFixed(2) + " MB)");
}

main().catch((e) => {
  console.error("[tag] 失败:", e);
  process.exit(1);
});
