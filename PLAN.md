# AI Card Studio · M4 编辑台 AI 创作助手与独立技术审查面板计划

**状态｜待用户确认，尚未开工**　　2026 年 12 月 21 日

本次仅起草计划。收到用户明确确认后，单批实施并先跑全量离线验收（含真实 Edge 浏览器界面回归，零付费模型调用）。

---

## 1. 阶段定位与产品目标

M1–M3 已经打通底层 Agent Harness、三层 CAS/双层锁、以及 Java + TypeScript 多语言源码引擎与隔离式审查 Sub-Agent（`CodeReviewService`）。M4 是**产品形态收官阶段**，补齐最后两块面向真实用户的交互拼图：
1. **把隔离审查 Sub-Agent 真正接进产品主流程**：在编辑台右侧新增「**独立技术审查**」可视化工作流（源码模式专属）——用户点击运行 → 展示带源码行号依据的结构化 `ReviewIssue` → 一键定位到画布对应块/页 → 勾选认可条目 → 一键交给主 Agent 在独立预算下先修技术事实再重排，从产品架构上彻底解耦 M3.1.2 发现的「80K 尾轮事实 vs 排版冲突」；
2. **对话式局部改稿助手（文章 & 源码通用）**：支持用户用自然语言指挥 Agent 局部改稿（如“第 3 页加个例子，保留锁定页”“把偏空页优化一下”），支持实时展示可折叠的工具执行轨迹、随时停止、以及**整轮 AI 改动一键撤销**。

**产品极简原则**：
- 默认界面简洁直观，不暴露内部工程术语；工具执行轨迹默认折叠、按需展开（方便开发者与面试演示查看）；
- **零数据库变更、零服务端新路由**（100% 复用既有 `POST /agent/decks/:deckId/step`、`observe`、`review` 与三层 CAS / 双层锁定基础设施）。

---

## 2. 契约设计与核心机制

### 2.1 `RunOptions` 与永驻任务约束（[runner.ts](apps/web/src/agent/runner.ts)、[exploration.ts](apps/web/src/agent/exploration.ts)、[exploration-context.ts](packages/shared/src/exploration-context.ts)）

1. **`RunOptions` 新增 3 个可选字段**：
   ```ts
   /** 用户自然语言改稿指令（对话式助手 / 审查选中条目修订），作为永驻任务约束保留 */
   userDirective?: string;
   /** 已有稿件的局部改稿跳过 api.draft()，直接进入 explore 修订循环 */
   skipDraft?: boolean;
   /** 从独立审查面板发起修订时注入的已勾选 ReviewReport */
   initialReviewReport?: ReviewReport;
   ```
2. **永驻任务约束（防 64K 压缩丢失 & 防跳过指令早收）**：
   - 当 `userDirective?.trim()` 非空时：
     - `runAgent` 在 `explore` 模式下将该指令拼入 `ExplorationContext` 的 `pinned` 任务约束（永不被 64K 历史压缩淘汰），并在 `ExplorationRun.todo()` 顶部明确提示当前必须完成的用户要求；
     - `ExplorationRun` 记录 `hasWritten`（任意有效画布写入后置 `true`）：**存在 `userDirective` 且 `!this.hasWritten` 时，禁止发出 `suggestFinish` 早收提示**，避免模型看到当前版面健康就直接 `finish` 而忽略用户的改稿指令；
     - 当 `skipDraft === true` 时，即使初始草稿非空也绝不触发 `api.draft()`，直接测量当前画布并进入 `explore` 修订循环。
3. **审查意见一键转修**：
   - 当传入 `initialReviewReport` 时，在 Round 1 前将其写入 `explore.context.recordCheckpointReview(initialReviewReport)` 并调用 `explore.setPendingReview(initialReviewReport)`，使主 Agent 第 1 轮即可见到 `[优先核验·独立审查]`，且拥有完整的 10 轮 / 80K 独立预算完成「事实修订 → 排版收束」。

### 2.2 `useAgent` 对话指令入口与整轮一键撤销（[useAgent.ts](apps/web/src/agent/useAgent.ts)）

1. **`UseAgentResult` 扩展**：
   ```ts
   export interface AgentDecisionEntry {
     round: number;
     tool: string;
     status: 'executed' | 'blocked';
     changed: boolean;
     reason?: string;
   }
   ```
   - 新增 `instruct: (directive: string, opts?: { model?: string; reviewReport?: ReviewReport }) => void`；
   - 新增 `decisions: AgentDecisionEntry[]`（记录当前/最近一次运行的工具决策轨迹，新运行开始时清空）；
   - 新增 `lastRunChanged: boolean`（标识最近一次 `instruct()` 是否实际修改了画布，供面板提示是否可一键撤销）。
2. **单快照整轮撤销（兼容既有 `Undo/Redo` 且不误触发并发冲突）**：
   - `instruct()` 强制以 `mode: 'explore'`、`skipDraft: true` 启动 `runAgent`；
   - 仅在本次 `instruct()` 运行的**第一次实际落盘画布改动时**，向 `updateDeck(..., { history: true })` 写入 **1 条**撤销快照（同轮后续多次补丁仍传 `{ history: false }`）；
   - 因为 `updateAgentDeck` 走 `edit(false)`，此举**不递增 `userEditSeq`**（绝不误判为用户手改导致自身中断），同时用户按一次 `Ctrl/Cmd+Z` 或点面板「撤销上次 AI 改动」即可把整轮多步修改一次还原。

### 2.3 编辑台右侧「AI 助手」页签与交互面板

1. **Dock 集成**（[CardStudio.tsx](apps/web/src/components/CardStudio.tsx)、[Inspector.tsx](apps/web/src/components/studio/Inspector.tsx)）：
   - `InspectorTab` 扩展为 `'style' | 'page' | 'stuff' | 'assistant'`；
   - 在右侧 Dock 栏新增 `{ tab: 'assistant', icon: 'generate', label: 'AI 助手' }`；
   - `CardStudio` 透传 `article`、`agent`、`history`、`save`、以及画布定位回调 `onJumpToTarget({ pageIndex?: number; blockId?: string })`（按 `blockId` 在 `layout.pages` 中反查真实页码并 `goTo(pageIdx + 1, 'smooth', true)` + `setSelectedId(blockId)`；无 `blockId` 但有 `pageIndex` 时直接跳至对应正文页）。
2. **新增 `apps/web/src/components/studio/AssistantPanel.tsx` 与样式（[studio.css](apps/web/src/studio.css)）**：
   - **顶部安全状态条**：显示当前锁定保护数量（如 `已锁定 2 块 · 1 页，AI 自动保护`）以及「撤销上次改动」按钮（调用 `history.undo()`，仅 `!agent.running && history.canUndo` 时可点）；若处于 `save.conflict`，禁用发起新审查与新指令并提示先解决保存冲突。
   - **模块 A · 独立技术审查（仅 `isCodeSource(article)` 展示）**：
     - 可选审查重点输入框（`focus`）+ 「运行独立技术审查」按钮（调用 `agentApi.review`，加载态显示进度并支持取消）；
     - 展示 `ReviewReport`：`verdict` 标签（`审查通过` / `发现 N 处待核验`）、`summary`、透明 Token 消耗（`usage`）、以及过期提醒（当当前 `explorationKey(deck)` 与发起审查时不一致，提示「稿件已变更，建议重新审查」）；
     - 逐条展示 `ReviewIssue`：勾选框（默认勾选 `critical` / `major`）、严重度徽章、源码行号标签（如 `L20–L24`）、「定位」按钮（高亮并滚动到对应块/页）、`claim` / `evidence` / `suggestion`；
     - 「按选中意见让 AI 修订（已选 K 条）」按钮：组装只含已勾选 `issues` 的 `ReviewReport` 与清晰 `userDirective`，调用 `agent.instruct(...)`。
   - **模块 B · 对话式局部改稿（文章 & 源码通用）**：
     - 展示本次会话的指令记录（用户输入 + AI 状态/最终 `finishSummary` 或 `note` + **默认折叠的「执行轨迹（N 步）」**详情，展开显示 `round / tool / status / changed / reason`）；
     - 2～3 个上下文感知的快捷指令胶囊（如“优化当前页表达”“解决偏空页并保护已锁定页”“核对本页源码引用”）；
     - 多行输入框（支持 `Ctrl/Cmd + Enter` 发送）+ 「发送指令」/ 运行中「停止」按钮。

---

## 3. 允许修改的文件路径白名单

- `packages/shared/src/exploration-context.ts`
- `packages/shared/src/__tests__/exploration-context.spec.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/useAgent.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `apps/web/src/agent/__tests__/use-agent.spec.ts`（新增，或复用既有 `useAgent` 单测文件）
- `apps/web/src/components/studio/AssistantPanel.tsx`（新增）
- `apps/web/src/components/studio/Inspector.tsx`
- `apps/web/src/components/CardStudio.tsx`
- `apps/web/src/studio.css`
- `scripts/benchmarks/__tests__/studio-assistant.mjs`（新增，真实 Edge 浏览器本地 mock 接口端到端回归）

---

## 4. 验收标准与命令（全程离线，零付费调用）

必须新增并跑通以下测试与端到端回归：
1. **指令永驻与防早收单测（`exploration-context.spec.ts`、`explore-runner.spec.ts`）**：
   - 64K 极限上下文压测下，`pinned` 中的 `userDirective` 完整保留不丢失；
   - `skipDraft: true` 跳过 `api.draft()` 直接进入 `explore` 循环；
   - 存在 `userDirective` 且尚未改稿时，即使当前版面健康也**不发出 `suggestFinish`**；
   - 传入 `initialReviewReport` 时，第 1 轮 `todo` 顶部出现 `[优先核验·独立审查]`，改稿后自动清空且工作集审查折叠为 `stale`。
2. **`useAgent.instruct` 整轮撤销与轨迹单测（`use-agent.spec.ts`）**：
   - 验证 `instruct()` 强制走 `explore` + `skipDraft: true`，实时收集 `decisions`；
   - 连续执行 2 次 `revise_blocks` 后，撤销栈只新增 **1 条**快照，调用 1 次 `undo()` 完整回到指令前画布，且运行期间 `userEditSeq` 不被错误递增。
3. **真实 Edge 生产构建界面回归（`scripts/benchmarks/__tests__/studio-assistant.mjs`，走本地 mock 服务端，0 付费模型调用）**：
   - 打开源码稿件编辑台 → 切到右侧「AI 助手」页签 → 点击「运行独立技术审查」展示 2 条模拟 `issues`（含行号与严重度）→ 点击「定位」验证画布跳至对应页并选中目标块 → 仅勾选第 1 条点击「按选中意见让 AI 修订」→ 验证请求携带勾选意见、锁定块未被改写、工具轨迹可展开查看 → 点击「撤销上次改动」验证画布完整回滚。

标准离线命令（`ds_run_and_triage`，`offline: true`）：
1. `shared`
2. `typecheck`
3. `test`（既有 457 项 + M4 新增单测全绿，0 失败）
4. `build`
5. `node scripts/benchmarks/__tests__/studio-assistant.mjs`
6. `node scripts/benchmarks/__tests__/explore-dom.mjs`

---

## 附录　已完成里程碑索引

- **M3.2 TypeScript 单文件源码支持**：提交 `6f2100f`（457 项单测、真实 WASM 解析本项目 `runner.ts`/`exploration-context.ts`/`BlockView.tsx`、Edge DOM 10/10 回归通过）。
- **M3.1.2 三模型审查门禁配对实测**：提交 `31574f8`（三模型 24 条 100% 正常提交、验证强模型知识点正交互效应 `+0pp → +5pp → +10pp`）。
- **M3.1.1 检查点双触发审查门禁**：实现 `a4f90e1`、复测 `73d75ae`。
- **M3.1 Java 单文件源码讲解模式**：Batch 1 `1243dba`、Batch 2 `30af92c`（PostgreSQL 实库升级同步）、16 条实测 `2b2504a`。
- **M2-P0 低成本多方案试排**：实现 `510bb6b`、效率对照与止损 `a38eda6`。
- **M1 Agent Harness 地基与安全锁**：实现 `5ab2b9d`、封板验收 `3622a47`。
