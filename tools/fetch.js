// 第 0 步：抓取官方 MCP Registry 全量快照 → data/servers.raw.jsonl
//
// 用法: node tools/fetch.js
// 输入: 无（公开 API，无鉴权）
// 输出: data/servers.raw.jsonl （每行一条原始 server 记录 {"server":{...},"_meta":{...}}）
//
// 纯 Node 内置模块（Node >= 18 自带全局 fetch）。游标分页：
//   - limit 官方上限为 100，传 >100 会返回 HTTP 422
//   - 下一页游标取自响应 metadata.nextCursor，直到其为空
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "data");
const OUT = path.join(OUT_DIR, "servers.raw.jsonl");

const BASE = "https://registry.modelcontextprotocol.io/v0.1/servers";
const PAGE_SIZE = 100; // 官方上限，切勿超过
const MAX_RETRY = 5;   // 单页最多重试次数

fs.mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带重试与指数退避地取一页；429 / 5xx 视为可重试
async function fetchPage(cursor) {
  const url = new URL(BASE);
  url.searchParams.set("limit", String(PAGE_SIZE));
  if (cursor) url.searchParams.set("cursor", cursor);

  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (res.status === 429 || res.status >= 500) {
        throw new Error("HTTP " + res.status);
      }
      if (!res.ok) {
        const body = await res.text();
        throw new Error("HTTP " + res.status + " " + body.slice(0, 200));
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
      const backoff = Math.min(30000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
      console.error(
        "[fetch] cursor=" + (cursor || "-") + " 第 " + attempt + "/" + MAX_RETRY + " 次失败: " + e.message +
          "；" + backoff + "ms 后重试"
      );
      if (attempt < MAX_RETRY) await sleep(backoff);
    }
  }
  throw lastErr;
}

async function main() {
  const ws = fs.createWriteStream(OUT);
  // 流式写：写缓冲满时 await drain，避免把全量数据堆在内存
  const write = (line) =>
    new Promise((resolve) => {
      if (ws.write(line)) resolve();
      else ws.once("drain", resolve);
    });

  let cursor = null;
  let pages = 0;
  let total = 0;
  const startedAt = Date.now();

  for (;;) {
    const data = await fetchPage(cursor);
    const servers = Array.isArray(data.servers) ? data.servers : [];
    for (const item of servers) {
      await write(JSON.stringify(item) + "\n");
      total++;
    }
    pages++;
    const next = data.metadata && data.metadata.nextCursor;
    console.log(
      "[fetch] 第 " + pages + " 页: +" + servers.length + " 条, 累计 " + total + " 条, nextCursor=" + (next || "(空)")
    );
    if (!next) break;
    cursor = next;
  }

  await new Promise((res) => ws.end(res));
  const sizeMb = (fs.statSync(OUT).size / 1048576).toFixed(1);
  const secs = ((Date.now() - startedAt) / 1000).toFixed(0);
  console.log("[fetch] 完成: 共 " + pages + " 页 / " + total + " 条, 用时 " + secs + "s, 写入 " + OUT + " (" + sizeMb + " MB)");
}

main().catch((e) => {
  console.error("[fetch] 失败:", e);
  process.exit(1);
});
