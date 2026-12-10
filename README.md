# AI Card Studio · 长图文转视觉卡片 AI 工作台

面向内容生产的 **长图文转视觉卡片 AI 工作台**，基于 TypeScript 全栈 Monorepo（NestJS + Prisma + React 19 + MCP）。导入一篇 Markdown 长文后，系统通过 AI 生成结构化卡片初稿，在浏览器内完成真实 DOM 测高与装箱分页，再由测高驱动的修版 Agent 迭代优化至排版达标，支持在线精修并一键导出高清 3:4 视觉卡片。

![](docs/images/readme/01-01-cards.png)

## 一、核心场景与技术设计

1. **解决长文视觉化重构痛点**：长篇技术文章或评测往往包含数千字与数十张截图，手工拆解、压缩文案与反复对齐版面耗时极高。工作台将原文结构化拆解并自动转存配图，快速产出适配社交媒体发布的 3:4 多图卡片。
2. **真实环境反馈循环（浏览器测高驱动）**：大语言模型无法准确估算文本与组件的实际渲染高度，按字数估算分页极易溢出或半页留白。本项目将测高前置到浏览器真实渲染环境，让修版 Agent 基于体检报告按块提交增量 Patch，并结合打分与回退机制确保越改越好。
3. **双层协议接入（内置模型 + MCP / Skill）**：除支持 OpenAI 兼容协议接入主流大模型外，还内置单文件打包的 MCP Server 与 Cursor Skill，方便外部 AI 编程工具直接驱动导入、写稿与测高修版。

### 核心能力

1. **文章导入与配图转存**

   支持上传或粘贴 Markdown 正文。后端通过 `markdown-it` 解析为原子内容块，单独剥离图片以便分页定位，并将原文配图下载转存至本地存储，规避图床失效与防盗链；同时按二级、三级标题拆分章节单元，用于后续章节覆盖对账。

   ![](docs/images/readme/01-03-create-dialog.png)

2. **结构化 AI 初稿与章节对账**

   AI 按固定 JSON Schema 输出封面与内页内容块。后端执行代码级防幻觉清洗（清空包含原文未出现实体或数字的图注），并对照原文章节清单查漏补缺，自动追问补写遗漏的核心章节并按原文顺序合并插回。

   ![](docs/images/readme/06-11-chapter-gap.png)

3. **浏览器真实测高与排版体检**

   编辑台在离屏容器中按真实样式测量每个块的渲染高度与底边距，通过装箱算法排入 1080×1440 卡片画布，保证说明文字与配图绑定同页，并输出填充率、溢出页、偏空页及配图缺口体检报告。

   ![](docs/images/readme/01-05-layout-report.png)

4. **测高驱动的修版 Agent**

   修版 Agent 读取体检报告，按块 ID 提交增量 Patch（`replace` / `remove` / `insert` / `setBreak`）。每轮修订后触发真实重测与打分（`layoutScore`），出现劣化时自动回退至历史最优版本（Best-of-N）；偏空页支持代码级自动补图与余量放大。

   ![](docs/images/readme/01-06-before-after.png)

5. **MCP Server 与外部 AI 工具协同**

   内置基于 `@modelcontextprotocol/sdk` 的 MCP 服务，暴露导入文章、获取写稿规范、提交初稿、补写章节、读取浏览器实测排版、增量修版等工具，并通过 esbuild 打包为单文件随 Skill 分发。

   ![](docs/images/readme/08-05-tool-flow.png)

6. **多主题视觉系统**

   内置手帐、暗夜、波普、瑞士、论文 5 套主题与多组强调色，完全通过 CSS 变量切换，编辑台、缩略图、手机预览与最终导出共用同一套 React 渲染组件，所见即所得。

   ![](docs/images/readme/01-07-themes.png)

7. **画布内联精修与 AI 封面生成**

   支持点击文字直接编辑、撤销重做、拖放贴纸与装饰层、给单块写批注并定向重写、按页重新生成，同时追踪人工修改过的页面（`aiSnapshot`），避免被自动重写误覆盖；封面支持调用 Gemini 生成视觉插图。

   ![](docs/images/readme/01-08-inline-edit.png)

8. **浏览器端高清一键导出**

   无需后端无头浏览器，直接在客户端使用 `modern-screenshot` 与 `JSZip` 导出 2160×2880（@2x）高清 PNG 压缩包，导出前自动执行裁切/溢出检测。

   ![](docs/images/readme/01-12-export-zip.png)

## 二、系统架构与工作流

项目采用 `pnpm workspace` 管理的 TypeScript 全栈 Monorepo，包含三个应用与一个三端共享包：

- `packages/shared`（`@rcs/shared`）：三端共享的内容模型、主题配置、排版打分、补丁校验与防幻觉规则。
- `apps/web`：React 19 + Vite 编辑台，负责卡片渲染、离屏 DOM 测高分页、修版 Agent 循环、在线精修与导出。
- `apps/server`：NestJS + Prisma 后端服务，负责鉴权、文章解析与配图转存、数据持久化、大模型/生图调用及外部 Agent 接口。
- `apps/mcp`：stdio MCP Server，将工作台能力封装为工具供 Cursor / Claude / Codex 调用。

![](docs/images/readme/01-13-tech-stack.png)

![](docs/images/readme/01-15-feature-map.png)

![](docs/images/readme/01-16-architecture.png)

核心业务流程：导入文章 → AI 写初稿与章节对账 → 浏览器测高分页 → 修版 Agent 迭代至达标 → 人工精修 → 一键导出。

![](docs/images/readme/01-14-business-flow.png)

## 三、快速运行

> 详细环境配置与常见问题排查请参考 [本地运行指南](docs/LOCAL_SETUP.md)。

### 前置条件

- Node.js >= 20
- pnpm >= 10（可通过 `corepack enable` 启用）
- Docker（用于运行 PostgreSQL；如本机已安装 PostgreSQL 可跳过）
- 一个 OpenAI 兼容协议的 API Key（默认配置为 DeepSeek；仅通过 MCP 由外部 AI 工具写稿时可先留空）
- Gemini API Key（可选，仅在使用 AI 封面生图功能时配置；国内网络可配置 `GEMINI_PROXY`）

### 1. 克隆项目

```bash
git clone https://github.com/duhaoyang0429/ai-card-studio.git
cd ai-card-studio
```

### 2. 安装依赖并配置环境变量

```bash
pnpm install
cp apps/server/.env.example apps/server/.env
```

在 `apps/server/.env` 中配置 `ADMIN_USERNAME`、`ADMIN_PASSWORD`、`JWT_SECRET`；启用内置 AI 时填写 `LLM_API_KEY`（切换模型厂商只需调整 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`）。

### 3. 启动数据库并建表

```bash
docker compose up -d postgres
pnpm --filter @rcs/shared build
pnpm db:push
```

### 4. 启动开发环境

```bash
pnpm dev
```

- 后端 API：`http://localhost:18472`
- 编辑台前端：`http://localhost:18473`

未配置 `LLM_API_KEY` 时，可导入内置示例数据直接体验排版与编辑效果：

```bash
pnpm demo:seed
```

### 5. Docker 部署

确保服务器安全组仅放行 `18472` 端口（切勿暴露 `5432`）：

```bash
cp apps/server/.env.example apps/server/.env
# 生产环境请务必修改：JWT_SECRET、ADMIN_PASSWORD、LLM_API_KEY

docker compose --profile deploy up -d --build
```

部署后通过 `http://<服务器IP>:18472` 访问（单容器同时托管后端 API 与静态前端）。配置域名与反向代理时，请同步更新 `.env` 中的 `CORS_ORIGIN` 与 `WEB_ORIGIN`。

---

## 致谢

本项目基于开源项目 [`yuyuanweb/xhs-ai-creator`](https://github.com/yuyuanweb/xhs-ai-creator) 进行清理与二次开发，特此致谢原作者的开源贡献。
