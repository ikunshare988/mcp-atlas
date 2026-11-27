// 第 1 轮清洗：原始全量快照 → 去重 + 规范化 + 统计
//
// 用法: node tools/clean.js
// 输入: data/servers.raw.jsonl   (每行一条原始 server 记录)
// 输出: data/clean/servers.clean.jsonl  (每个 name 保留最优一条, 75k 级别)
//       data/clean/stats.json           (关键计数与分布)
//
// 由本机 .tmp/mcp-clean.js 改写而来：输入改为 data/servers.raw.jsonl，
// 输出目录改为 data/clean，去掉站点预览子集（该产物仅在原站点项目内使用）。
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "data/servers.raw.jsonl");
const OUT = path.join(ROOT, "data/clean");
fs.mkdirSync(OUT, { recursive: true });

const OFFICIAL = "io.modelcontextprotocol.registry/official";

// ---- 小工具 ----
const s = (v) => (v == null ? "" : String(v));
function cleanText(v, max) {
  let t = s(v).replace(/\s+/g, " ").trim();
  if (max && t.length > max) t = t.slice(0, max - 1).trimEnd() + "…";
  return t;
}
function cleanUrl(v) {
  let u = s(v).trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) return u; // 保留原样，不猜
  try {
    const x = new URL(u);
    return (x.origin + x.pathname).replace(/\/+$/, "");
  } catch {
    return u;
  }
}
// io.github.owner/repo -> namespace=io.github.owner, slug=repo
function splitName(name) {
  const i = name.indexOf("/");
  const ns = i >= 0 ? name.slice(0, i) : name;
  const slug = i >= 0 ? name.slice(i + 1) : "";
  // 去掉常见顶层后缀，得到更可读的 vendor，如 io.github.owner -> github.owner
  const vendor = ns.replace(/^(io|com|ai|org|dev|net|app|xyz|co)\./i, "");
  return { namespace: ns, slug, vendor };
}

const tally = (arr, fn) => {
  const m = new Map();
  for (const x of arr) {
    const k = fn(x);
    if (k == null || k === "") continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};

// ---- 逐行流式处理（内存只保留每个 name 的最优一条）----
const best = new Map();
const rejects = { noName: 0, badJson: 0, deleted: 0, superseded: 0 };
let total = 0;

function score(row) {
  // 同 name 多条时：优先 isLatest，其次 publishedAt 新
  return (row.isLatest ? 1e15 : 0) + Date.parse(row.publishedAt || 0) / 1000 || 0;
}

async function pass() {
  const rl = readline.createInterface({
    input: fs.createReadStream(SRC),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    total++;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      rejects.badJson++;
      continue;
    }
    const sv = row.server || row;
    const meta = (row._meta && row._meta[OFFICIAL]) || {};
    const name = cleanText(sv.name, 200);
    if (!name) {
      rejects.noName++;
      continue;
    }
    const status = cleanText(meta.status) || "unknown";
    if (status === "deleted") {
      rejects.deleted++;
      continue;
    }

    const packages = Array.isArray(sv.packages) ? sv.packages : [];
    const remotes = Array.isArray(sv.remotes) ? sv.remotes : [];
    const { namespace, slug, vendor } = splitName(name);

    const registryTypes = [...new Set(packages.map((p) => s(p.registryType)).filter(Boolean))].sort();
    const transports = [
      ...new Set([
        ...remotes.map((r) => s(r.type)),
        ...packages.map((p) => s(p.transport && (p.transport.type || p.transport))),
      ].filter(Boolean)),
    ].sort();
    const requiresSecrets =
      packages.some((p) => (p.environmentVariables || []).some((e) => e && e.isSecret)) ||
      remotes.some((r) => (r.headers || []).some((h) => h && h.isSecret));

    const rec = {
      name,
      namespace,
      slug,
      vendor,
      title: cleanText(sv.title, 160) || slug || name,
      description: cleanText(sv.description, 600),
      version: cleanText(sv.version, 60),
      status,
      isLatest: meta.isLatest === true,
      publishedAt: cleanText(meta.publishedAt, 40),
      updatedAt: cleanText(meta.updatedAt, 40),
      website: cleanUrl(sv.websiteUrl),
      repository: cleanUrl(sv.repository && sv.repository.url),
      registryTypes,
      transports,
      requiresSecrets,
      icon: Array.isArray(sv.icons) && sv.icons.length > 0,
      packageCount: packages.length,
      remoteCount: remotes.length,
      _score: score({ isLatest: meta.isLatest === true, publishedAt: meta.publishedAt }),
    };

    const prev = best.get(name);
    if (!prev) best.set(name, rec);
    else {
      rejects.superseded++;
      if (rec._score > prev._score) best.set(name, rec);
    }
  }
}

async function main() {
  await pass();

  const all = [...best.values()];
  for (const r of all) delete r._score;

  // 排序：先 active，再名字，保证输出稳定可复现
  all.sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === "active" ? -1 : 1));

  const active = all.filter((r) => r.status === "active");

  // 1) 干净全量
  const ws = fs.createWriteStream(path.join(OUT, "servers.clean.jsonl"));
  for (const r of all) ws.write(JSON.stringify(r) + "\n");
  await new Promise((res) => ws.end(res));

  // 2) 统计
  const stats = {
    generatedAt: new Date().toISOString(),
    source: "registry.modelcontextprotocol.io /v0.1/servers (snapshot)",
    rawRows: total,
    uniqueServers: all.length,
    activeServers: active.length,
    rejects,
    fields: {
      withDescription: all.filter((r) => r.description).length,
      withTitleBesidesName: all.filter((r) => r.title && r.title !== r.slug).length,
      withRepository: all.filter((r) => r.repository).length,
      withWebsite: all.filter((r) => r.website).length,
      withIcon: all.filter((r) => r.icon).length,
      requiresSecrets: all.filter((r) => r.requiresSecrets).length,
    },
    byStatus: tally(all, (r) => r.status),
    byRegistryType: tally(all, (r) => r.registryTypes[0] || "(none)"),
    byTransport: tally(all, (r) => r.transports[0] || "(none)"),
    shape: {
      remoteOnly: all.filter((r) => r.remoteCount > 0 && r.packageCount === 0).length,
      packageOnly: all.filter((r) => r.packageCount > 0 && r.remoteCount === 0).length,
      both: all.filter((r) => r.packageCount > 0 && r.remoteCount > 0).length,
      neither: all.filter((r) => r.packageCount === 0 && r.remoteCount === 0).length,
    },
    topVendors: tally(all, (r) => r.vendor).slice(0, 30),
    topRegistryBaseNamespaces: tally(all, (r) => r.namespace).slice(0, 20),
  };
  fs.writeFileSync(path.join(OUT, "stats.json"), JSON.stringify(stats, null, 2));

  console.log("rawRows=" + total + " unique=" + all.length + " active=" + active.length);
  console.log("rejects=" + JSON.stringify(rejects));
  console.log("byStatus=" + JSON.stringify(stats.byStatus));
  console.log("byTransport=" + JSON.stringify(stats.byTransport));
  console.log("byRegistryType=" + JSON.stringify(stats.byRegistryType));
  console.log("size_clean_mb=" + (fs.statSync(path.join(OUT, "servers.clean.jsonl")).size / 1048576).toFixed(1));
}

main().catch((e) => {
  console.error("[clean] 失败:", e);
  process.exit(1);
});
