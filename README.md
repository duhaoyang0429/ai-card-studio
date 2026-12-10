# AI Card Studio · 长图文转视觉卡片 AI 工作台

面向内容生产的 **TypeScript 全栈 Monorepo AI 工作台**（NestJS 11 + Prisma 6 + React 19 + MCP + Vitest）。导入一篇 Markdown 长文后，系统基于历史精修偏好生成结构化卡片初稿，在浏览器真实 DOM 环境中完成离屏测高与装箱分页，再由测高驱动的修版 Agent 结合滑动上下文压缩与 Best-of-N 回退迭代至排版达标，支持在线精修、样本沉淀回流与一键导出高清 PNG 及 GEO/SEO 发布元数据。

![](docs/images/readme/01-01-cards.png)

## 一、核心工程架构与升级亮点

本项目以 `pnpm workspace` 组织三端共享契约（`@rcs/shared`），围绕 **Agent 稳定性、响应时延优化、Context Data 数据飞轮、MCP/Skill 协议协同与工程化测试** 进行了定向升级：

```mermaid
flowchart LR
  MD["Markdown 长文"] --> PARSE["文章解析 + 配图转存"]
  PARSE --> DRAFT["AgentService.draft()<br/>结构化初稿 + 章节对账"]
  subgraph FLYWHEEL["Context Data 数据飞轮"]
    DIFF["Edit Diff 偏好引擎<br/>aiSnapshot vs 人工终稿"] --> DB[("PostgreSQL<br/>StyleSample")]
    DB --> RAG["混合检索器<br/>向量余弦 / 词法自动降级<br/>阈值过滤 + Token 预算截断"]
  end
  RAG -- "注入 Top-K 风格样本与改稿偏好" --> DRAFT
  RAG -- "同步透出偏好上下文" --> MCP["MCP Server + SKILL.md"]
  DRAFT --> DOM["浏览器真实 DOM 测高<br/>+ 装箱分页与体检打分"]
  DOM --> LOOP["修版 Agent 循环<br/>滑动上下文压缩 + Best-of-N 回退"]
  LOOP -- "增量 Patch" --> DOM
  LOOP --> STUDIO["编辑台精修 + 运行诊断面板"]
  STUDIO -- "定稿沉淀" --> DIFF
  STUDIO --> EXPORT["浏览器导出 ZIP<br/>2x PNG + publish-meta.json(JSON-LD) + summary.md"]
```

### 四大定向升级能力

1. **Vitest 自动化测试安全网（零外部 API Key 跑绿）**
   - 覆盖 `@rcs/shared` 补丁校验与防幻觉规则（`applyPatches` / `layoutScore` / `groundedCaption`）、浏览器端装箱分页引擎（`paginate`）、后端初稿清洗与章节对账（`DraftBlocks` / `mergeChapters`）、滑动上下文压缩与 Best-of-N 回退（`context-compactor` / `runner`）、飞轮 Diff 与混合检索（`edit-diff` / `retriever`）、以及 GEO/SEO 导出元数据生成（`publish-meta`）。
2. **修版 Agent 滑动上下文压缩 + 时延/Token 可观测性**
   - 解决多轮修版持续追加全量 `LayoutSnapshot` 导致的上下文线性膨胀：将历史轮次折叠为紧凑状态台账（工具、生效/跳过 Patch、分数变化、余留问题），仅最新一轮保留完整快照与问题页块详情。
   - 后端透出 `draft / step` 真实 `latencyMs` 与 `usage`，前端编辑台新增轻量「运行诊断」浮层，可视化展示总耗时、累计 Token、上下文压缩节省比例、`layoutScore` 收敛轨迹及 Best-of-N 劣化回退状态。
   - 基于仓库真实 14 张卡片初稿样本（`examples/jev-deck-draft.json`）的 5 轮离线基准（`pnpm bench:compaction`）：

     | 轮次 | 旧版全量追加 (字符) | 新版滑动压缩 (字符) | 节省字符 | 压缩率 | 估算省 Token |
     | --- | ---: | ---: | ---: | ---: | ---: |
     | 第 1 轮 | 4,516 | 7,451 | -0 | 0.0% | ~0 |
     | 第 2 轮 | 9,326 | 6,296 | -3,030 | 32.5% | ~1,683 |
     | 第 3 轮 | 14,046 | 5,735 | -8,311 | 59.2% | ~4,617 |
     | 第 4 轮 | 19,092 | 5,353 | -13,739 | 72.0% | ~7,633 |
     | 第 5 轮 | 23,681 | 4,660 | -19,021 | 80.3% | ~10,567 |
     | **5 轮累计** | **70,661** | **29,495** | **-41,166** | **58.3%** | **~22,870** |

     > 第 1 轮新版主动注入问题页完整块以降低 `replace` 丢字段风险；随轮次收敛，上下文体积单调下降，第 5 轮压缩率达 **80.3%**，5 轮累计降低 **58.3%**。

3. **Context Data 数据飞轮（人工精修 Diff 沉淀 + 混合检索与平滑降级）**
   - **写闭环**：利用 `Deck.aiSnapshot`（AI 初稿）与人工精修终稿 `blocks/cover`，在编辑台点击「定稿沉淀」或调用 MCP `finalize_deck_sample` 时，自动计算结构化 Edit Diff（增删改块分布、篇幅增减趋势、封面打磨与组件偏好）并持久化至 `StyleSample` 表（完全兼容 `postgres:16-alpine`，无需额外向量扩展）。
   - **读闭环**：在 `AgentService.draft()` 与外部 `get_draft_brief` 中自动检索 Top-K 历史精修样本与高频改稿偏好；支持配置 OpenAI 兼容 Embeddings API 执行 `0.7*cosine + 0.3*lexical` 混合检索，**未配置 Embedding Key 时零报错平滑降级为本地中英文关键词 Jaccard + Bigram Dice 混合检索**，并强制执行相似度阈值过滤与严格 Token/字符预算截断（防无关样本污染上下文）。
4. **MCP + Skill 双层协议联动 & GEO/SEO 友好导出**
   - MCP Server（`apps/mcp`）同步透出飞轮偏好上下文，并新增 `search_style_samples` 与 `finalize_deck_sample` 工具，打包为单文件 `.cursor/skills/rednote-studio/scripts/rednote-studio-mcp.mjs`，配套更新 `.cursor/skills/rednote-studio/SKILL.md`。
   - 浏览器端导出 ZIP 在保留全部 2160×2880 高清 PNG 的同时，自动附带 `publish-meta.json`（多风格标题候选、1000 字红线摘要、话题标签、逐张卡片语义化 Alt Text 及 Schema.org `Article + ImageObject + ItemList` JSON-LD 结构化元数据）与 `summary.md`。

## 二、核心功能一览

1. **文章导入与配图转存**：`markdown-it` 拆解原子块、自动抓取转存公网图片规避防盗链、按 H2/H3 拆分原文章节单元用于漏写对账。

   ![](docs/images/readme/01-03-create-dialog.png)

2. **AI 初稿清洗与章节对账**：校验图注实体/数字防幻觉，遗漏核心章节自动追问补写并按原文章节序合并。

   ![](docs/images/readme/06-11-chapter-gap.png)

3. **浏览器真实 DOM 测高与装箱分页**：离屏渲染测量每块真实高度与底边距，保证说明段与配图同页绑定，实时输出填充率与体检报告。

   ![](docs/images/readme/01-05-layout-report.png)

4. **测高驱动修版 Agent**：基于实测体检结果按块提交增量 Patch，支持偏空页自动补图、滑动上下文压缩与 Best-of-N 劣化回退。

   ![](docs/images/readme/01-06-before-after.png)

5. **MCP / Skill 工具协同**：Cursor / Claude / Codex 可直接调用工作台完成导入、读规则与飞轮偏好、写稿、实测排版修版与定稿沉淀。

   ![](docs/images/readme/08-05-tool-flow.png)

6. **多主题渲染、内联精修与浏览器端一键导出**：5 套 CSS 变量主题、点击内联改字、撤销重做、AI 封面生图，客户端零无头浏览器导出高清 PNG + GEO/SEO 发布包。

   ![](docs/images/readme/01-07-themes.png)

   ![](docs/images/readme/01-08-inline-edit.png)

   ![](docs/images/readme/01-12-export-zip.png)

## 三、Monorepo 目录结构

- `packages/shared`（`@rcs/shared`）：三端共享的内容模型、主题、排版打分、补丁校验、上下文压缩引擎与飞轮类型契约。
- `apps/web`：React 19 + Vite 6 编辑台（卡片渲染、离屏 DOM 测高分页、修版循环、运行诊断面板与 GEO/SEO 导出）。
- `apps/server`：NestJS 11 + Prisma 6 后端服务（鉴权、文章解析与转存、大模型/生图调用、Context Data 飞轮模块与外部 Agent 接口）。
- `apps/mcp`：基于 `@modelcontextprotocol/sdk` 的 stdio MCP Server（esbuild 单文件打包）。
- `.cursor/skills/rednote-studio/`：配套 Agent Skill 编排文档与单文件 MCP 产物。

![](docs/images/readme/01-13-tech-stack.png)

![](docs/images/readme/01-15-feature-map.png)

![](docs/images/readme/01-16-architecture.png)

![](docs/images/readme/01-14-business-flow.png)

## 四、快速运行与验证

> 详细环境配置与排查步骤可参考 [本地运行指南](docs/LOCAL_SETUP.md)。

### 前置条件

- Node.js >= 20
- pnpm >= 10（如未启用可执行 `corepack enable` 或使用 `corepack pnpm`）
- Docker（运行 `postgres:16-alpine`；本机已有 PostgreSQL 可跳过）
- OpenAI 兼容协议 API Key（默认配置 DeepSeek；仅使用 MCP 外部写稿或跑自动化测试时可不填）
- 可选：`EMBEDDING_MODEL` / `EMBEDDING_API_KEY`（启用飞轮向量混合检索，不填自动降级为关键词检索）；`GEMINI_API_KEY`（AI 封面生图）

### 1. 克隆与安装

```bash
git clone https://github.com/duhaoyang0429/ai-card-studio.git
cd ai-card-studio
pnpm install
cp apps/server/.env.example apps/server/.env
```

在 `apps/server/.env` 中修改 `ADMIN_USERNAME`、`ADMIN_PASSWORD`、`JWT_SECRET`；启用内置 AI 时填写 `LLM_API_KEY`。

### 2. 启动数据库并同步 Schema

```bash
docker compose up -d postgres
pnpm --filter @rcs/shared build
pnpm db:push
```

### 3. 启动开发环境与示例数据

```bash
pnpm dev
```

- 后端 API：`http://localhost:18472`
- 编辑台前端：`http://localhost:18473`

未配置 `LLM_API_KEY` 时可导入内置示例稿直接体验编辑、定稿沉淀与导出：

```bash
pnpm demo:seed
```

### 4. 测试、离线基准与 MCP 打包验证（零 API Key 可跑）

```bash
# 1. 构建三端共享包
pnpm --filter @rcs/shared build

# 2. 全工作区 TypeScript 严格类型检查
pnpm typecheck

# 3. 运行 Vitest 单元测试套件（覆盖分页、补丁校验、初稿清洗、上下文压缩、飞轮 Diff/RAG、GEO 导出）
pnpm test

# 4. 运行真实 14 页样本的修版上下文压缩离线基准
pnpm bench:compaction

# 5. 重新打包单文件 MCP Server
pnpm --filter @rcs/mcp bundle
```

### 5. Docker 部署

确保服务器安全组仅放行 `18472` 端口（切勿暴露 `5432`）：

```bash
cp apps/server/.env.example apps/server/.env
docker compose --profile deploy up -d --build
```

---

## 致谢

本项目基于开源项目 [`yuyuanweb/xhs-ai-creator`](https://github.com/yuyuanweb/xhs-ai-creator) 进行基线清理与定向二次开发，特此致谢原作者的开源贡献。
