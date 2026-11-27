# mcp-atlas

把官方 **MCP Registry** 的公开快照，清洗成一份“按能力方向分类的 MCP 服务榜单数据”。

数据来源：[registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io/v0.1/servers)（公开、无鉴权）。

## 这是什么

一份可复现的数据清洗流水线（零 npm 依赖，纯 Node 内置模块）。它抓取官方注册表的全量服务列表，去重、规范化，再用一套冻结的关键词表把每个服务归到 37 个“能力方向”之一，并输出一份可直接给前端用的精简榜单文件。

> 方向内排名 = 元数据完整度（是否有仓库/描述/官网/图标/活跃状态），同分按名称排序，同一厂商最多 3 条。**这不是实测质量分**，真正的区分度要留到后续引入外部指标（stars / 下载量 / 最近提交）。

## 流水线三段

```
官方 Registry API
      │  tools/fetch.js   (游标分页抓全量快照)
      ▼
data/servers.raw.jsonl                每行一条原始 server 记录
      │  tools/clean.js   (去重 + 规范化 + 统计)
      ▼
data/clean/servers.clean.jsonl        每个 name 保留最优一条
data/clean/stats.json                 关键计数与分布
      │  tools/tag.js     (按方向分类 + 方向内排名)
      ▼
data/clean/servers.tagged.jsonl       带方向标签的全量
data/clean/domains.stats.json         各方向统计
dist/mcp-domains.json                 站点用精简榜单（< 2MB）
```

`tools/taxonomy.json` 是**冻结的分类表**：37 个方向，version 1。分类是纯规则、可复现的，不联网、不调用 LLM。

## 如何本地跑

需要 Node ≥ 18（脚本用全局 `fetch`；CI 用 20）。

```bash
node tools/fetch.js   # 抓全量快照 -> data/servers.raw.jsonl
node tools/clean.js   # 去重规范化   -> data/clean/servers.clean.jsonl + stats.json
node tools/tag.js     # 分类与排名   -> data/clean/servers.tagged.jsonl + domains.stats.json + dist/mcp-domains.json
```

三个脚本都从**仓库根目录**解析 `data/`、`tools/`、`dist/`（基于各自 `__dirname`），在哪一级目录执行都行。

## 关于 Actions 与费用

工作流见 `.github/workflows/refresh.yml`：

- **手动触发**：`workflow_dispatch`，带一个 `skip_fetch` 布尔输入，可只重跑 clean+tag。
- **定时触发**：`schedule` 每 6 小时一次（`0 */6 * * *`）。
- 用 `concurrency: refresh` 防重入，前一次未结束则排队而非取消。

费用：**公有仓库的 GitHub 托管 runner 免费且不限量**。但工作流跑得太频会触发平台滥用限制，所以这里默认“手动 + 每 6 小时一次”，不做更密的轮询。每次运行只把 `dist/mcp-domains.json`、`data/clean/domains.stats.json`、`data/clean/stats.json` 这几个小文件提交回仓库；几十上百 MB 的 jsonl 被 `.gitignore` 排除，不入库。

## 体积与仓库约定

- `data/servers.raw.jsonl`、`data/clean/*.jsonl` 一律不进版本库（见 `.gitignore`）。
- 入库的只有三个小 JSON 产物，方便直接读取/托管。
