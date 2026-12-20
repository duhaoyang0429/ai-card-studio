# AI Card Studio · M1 工程验收与 M1.3 安全提交记录

**状态｜M1 工程与本轮评测完成，暂不全量切换探索模式**

[最终验收报告](evals/benchmarks/exploration/M1封板/验收报告.md) · [交互式逐稿对照](evals/benchmarks/exploration/M1封板/逐稿对照.html) · [可复核汇总](evals/benchmarks/exploration/M1封板/汇总.json)

Batch A、Batch B 均已完成，原阶段未调用付费模型。Batch B 已在隔离 PostgreSQL 测试库验收并发 CAS、完整 HTTP 409、锁持久化和旧表升级，随后清理测试库。

后续收尾已补齐编辑台锁定、解锁和失效锁管理，带锁稿从现稿开始保护修版，独立 MCP 分发包已同步。308 项单测、6 项 Edge DOM 回归、生产编辑台交互回归、独立 MCP stdio 测试及构建通过。编辑台交互和 MCP 分发包测试使用本地模拟 HTTP 服务。

经单独授权，最终评测完成 48 条主对照和 4 条指定任务，累计 237 次模型请求。按需探索综合通过 DeepSeek 4/8、GPT 7/8，冻结生成稿分别为 0/4 和 3/4。保留无锁稿原偏好，优先处理 Token 预算与提交轮协调、输出截断后的缩小修改范围。尚未启动 M2。

下文保留原 M1.3 分批设计、路径范围与验收标准，供回溯。

---

## 1. 阶段目标与要堵死的 5 类真漏洞

M1.1 / M1.2 + P0 已通过 GPT-6.3 主对照（生成稿提交 `3/8 → 8/8`）及 32 条消融验证。**M1.3** 目标是补齐端到端并发一致性、双层锁定与安全试错恢复，同时堵死评审暴露的 5 个真实丢稿/绕过漏洞：

| 真实漏洞 / 反例 | M1.3 v2 根治方案 |
| --- | --- |
| 1. **MCP TOCTOU 假乐观锁**：若提交时服务端现读 `deck.version`，仍会覆盖 MCP 思考期间用户的手改 | `get_deck / brief / layout` 透出 `deckVersion`，MCP 写入接口必须携带最初读取时的 `expectedVersion` |
| 2. **外部更新静默抹掉本地未保存输入**：[EditorPage.tsx](apps/web/src/pages/EditorPage.tsx#L25) 收到 `useExternalRevision` 通知后无条件重挂 `<Workspace>` | 将外部更新处理下沉至 `Workspace` 内，按 `saved / pending|saving|error / agent.running / conflict` 四态分支，绝不丢弃本地未保存输入并支持冲突态复制/保留本地备份 |
| 3. **页面锁存在多条绕过路径**：邻页 `h2=join` 穿透锁页、`applyDraft()` 覆盖初稿、外部 MCP 写入、旧模式写入、离屏试排期间并发修改或超时降级 | 建立统一「生成候选稿 → 内容锁 → 离屏试排 → 页面锁（校验原始 `LayoutPage[]`）→ 复核 `canvasVersion / userEditSeq` → 原子提交」主干道；离屏超时/取消严格 fail-closed 绝不降级直写；外部写入对带页面锁稿件显式拒绝 |
| 4. **`checkpoint(restore)` 遗漏 `CodeProtection` 内部状态**：[patches.ts](packages/shared/src/patches.ts#L203) 的 `recordSplit()` 会持续修改分组映射 | 检查点同时保存画布快照、`aiSnapshot`、`CodeProtection` 分组与行数快照、`userEditSeq` 与 `sourceVersion`；恢复时保留当前锁定状态，不可借恢复解除用户后加的锁 |
| 5. **`AllExceptionsFilter` 吞掉 409 详情 + `sourceVersion` 闭环缺失**：[all-exceptions.filter.ts](apps/server/src/common/all-exceptions.filter.ts#L24) 丢弃冲突载荷，共享契约用 `ReadObservation` 且前后未共享哈希 | 保留结构化 `409` 冲突详情贯穿 `AllExceptionsFilter → ApiError → useDeckEditor`；前后端复用同一确定性 `computeSourceVersion()`，写入 `ReadObservation`，素材变化立即失效旧证据、已读清单与检查点 |

---

## 2. 共享契约与字段定义

### 2.1 数据库模型（[schema.prisma](apps/server/prisma/schema.prisma)）
`model Deck` 增量新增三列（带安全默认值，存量数据零迁移破坏）：
- `version Int @default(1)`
- `lockedBlockIds Json @default("[]")`（运行时校验为去重 `string[]`）
- `lockedPages Json @default("[]")`（运行时校验为合法 `LockedPageSpec[]`）

### 2.2 共享类型（`@rcs/shared`）
1. **[deck.ts](packages/shared/src/types/deck.ts)**：
   ```ts
   export interface LockedPageSpec {
     id: string;
     /** 锁定时展示页码（0-based 正文页）；允许锁定页随前页增删整体顺移，校验以页内块序列与布局签名为准 */
     pageIndex: number;
     /** 锁定页有序块 ID 列表（非空） */
     blockIds: string[];
     /** 锁定时渲染度量键（fontSize|imageScale|themeId|marker） */
     metricsKey: string;
     /** 锁定时页内图片缩放比例（容差 1e-3） */
     imageScales?: Record<string, number>;
   }
   ```
   - `Deck` 新增：`version: number`（读兼容旧夹具缺省为 `1`）、`lockedBlockIds: string[]`（缺省 `[]`）、`lockedPages: LockedPageSpec[]`（缺省 `[]`）。
2. **[agent.ts](packages/shared/src/types/agent.ts)**：
   - `DraftBrief`、`ExternalLayout`、`DraftImportResult`、`ExternalReviseResult` 新增 `deckVersion: number`；
   - `DeckConflictDetails`：`{ code: 'DECK_VERSION_CONFLICT'; expectedVersion: number; currentVersion: number }`；
   - `ReadObservation` 成功分支的 `data` 新增可选 `sourceVersion?: string`；
   - `AgentToolName` 新增 `'checkpoint'`。
3. **运行期计数语义**：
   - `canvasVersion`：运行期单调递增（任何有效写入或 `checkpoint(restore)` 均递增）；
   - `userEditSeq`：用户编辑、撤销、重做、增删锁定均递增（省略无独立用途的 `agentMutationSeq`）。

---

## 3. 分批实施设计（Batch A → Batch B）

### Batch A（M1.3-1 · P0）：数据库 CAS、MCP 版本透传、409 全链路与前端防丢稿

1. **服务端原子 CAS 与 409 结构化响应**：
   - [all-exceptions.filter.ts](apps/server/src/common/all-exceptions.filter.ts)：当 `HttpException` 响应体含结构化 `details`（如 `code: 'DECK_VERSION_CONFLICT', expectedVersion, currentVersion`）时，在返回体 `data` 中透出（兼容原有 `{ code, data, message }` 壳结构，不破坏非冲突错误响应）。
   - [decks.service.ts](apps/server/src/decks/decks.service.ts) 与 [decks.controller.ts](apps/server/src/decks/decks.controller.ts)：
     - `DeckPatch` 新增 `expectedVersion?: number`、`lockedBlockIds?: string[]`、`lockedPages?: LockedPageSpec[]`（补齐运行时结构校验，非法锁定结构返回 400）；
     - 每次更新原子 `version: { increment: 1 }`；
     - `PATCH /decks/:id` 当提供 `expectedVersion` 时走 `prisma.deck.updateMany({ where: { id, version: expectedVersion, article: { userId } }, data: { ..., version: { increment: 1 } } })`，`count === 0` 时区分 `404` 与 `409 ConflictException({ message, code: 'DECK_VERSION_CONFLICT', expectedVersion, currentVersion })`；
     - **保护边界明确**：浏览器 `useDeckEditor` 与所有外部 MCP 写入接口（`import / supplement / revise`）**强制携带 `expectedVersion`**；外部写入端点 DTO（[agent.controller.ts](apps/server/src/llm/agent.controller.ts)）显式校验 `expectedVersion` 为正整数，仅保留内部纯单测/无版本旧脚本对 `DecksService.update()` 的可选兼容。
2. **MCP 全链路版本透传**：
   - [external-draft.service.ts](apps/server/src/llm/external-draft.service.ts)：`brief()`、`layout()` 返回 `deckVersion: deck.version`；`importDraft()`、`supplement()`、`revise()` 接收调用方最初读取时的 `expectedVersion` 并直接传给 `decks.update()`（**禁止在提交瞬间现读覆盖**），成功后返回新 `deckVersion`。
   - [apps/mcp/src/api.ts](apps/mcp/src/api.ts)、[index.ts](apps/mcp/src/index.ts)、[layout.ts](apps/mcp/src/layout.ts)：`get_deck / get_draft_brief / get_layout` 输出 `deckVersion`，`import_draft / supplement_draft / revise_deck` 工具参数透传 `expectedVersion`（遇到 409 返回明确冲突提示，要求外部 Agent 重新读取）。
3. **前端串行保存、409 解析与外部更新四态冲突保护**：
   - [client.ts](apps/web/src/api/client.ts)：`ApiError` 新增 `readonly details?: unknown`（保留 `body.data`），前端可精确识别 `DECK_VERSION_CONFLICT`、`expectedVersion` 与 `currentVersion`。
   - [useDeckEditor.ts](apps/web/src/editor/useDeckEditor.ts) & [history.ts](apps/web/src/editor/history.ts)：
     - `DeckSnapshot` 纳入 `lockedBlockIds` 与 `lockedPages`；
     - 维护 `serverVersionRef` 与单飞串行保存队列（任意时刻最多 1 个 `PATCH` 在途，在途新改动标 `dirty` 待前序落盘返回新 `version` 后顺次发出）；
     - 扩展 `SaveState = 'saved' | 'pending' | 'saving' | 'error' | 'conflict'`，记录 `conflict?: { expectedVersion?: number; currentVersion?: number; reason: 'http_409' | 'external_revision' }`，并提供 `copyLocalDraft()`（一键复制当前本地未保存 JSON/文本备份）与 `reloadLatest()`；
     - 维护并透出 `userEditSeq`（用户改稿、撤销、重做、增删锁均递增）。
   - [EditorPage.tsx](apps/web/src/pages/EditorPage.tsx)、[useExternalRevision.ts](apps/web/src/editor/useExternalRevision.ts)、[CardStudio.tsx](apps/web/src/components/CardStudio.tsx)、[SaveStatus.tsx](apps/web/src/components/studio/SaveStatus.tsx)：
     - 将 `useExternalRevision` 联动到 `Workspace` 内部的 `saveState` 与 `agent.running`：
       - `saved`（且 Agent 未运行）→ 自动重载最新稿；
       - `pending / saving / error` → **保留本地稿**，切入 `conflict` 状态，不自动重挂；
       - `agent.running` → 中止本轮 Agent 执行，保留当前现场并切入 `conflict`；
       - `conflict` → 保持冲突态等待用户选择「复制本地备份」或「重载最新稿」。

---

### Batch B（M1.3-2 / M1.3-3 / M1.3-4 · P0/P1）：双层锁定、显式 `checkpoint` + 代码保护恢复、`sourceVersion` 闭环与截断诊断

1. **双层锁定与统一候选稿校验（M1.3-2 · P0）**：
   - 新增 `packages/shared/src/locks.ts`（并从 `packages/shared/src/index.ts` 导出）：
     - `metricsKeyOfSettings(settings)`（前后端与 [useDeckLayout.ts](apps/web/src/layout/useDeckLayout.ts) 统一复用）；
     - `checkContentLocks(beforeBlocks, patches, lockedBlockIds, lockedPages)`：静态拦截针对锁定块或锁定页成员块的 `replace / remove / setBreak / split_code`；
     - `checkPageLocks(beforeBlocks, afterBlocks, afterPages: LayoutPage[], afterSettings, lockedPages)`：**直接校验原始 `LayoutPage[]`**（保留 `imageScales`），核验 `metricsKey` 一致、锁页成员块内容逐字一致、存在一页其有序 `blockIds` 完全匹配（允许整页随前页顺移）且 `imageScales` 偏差 ≤ `0.001`。
   - **覆盖全部写入入口，无绕过路径**：
     - 浏览器探索模式所有写工具（`revise_blocks / split_code / adjust_settings / revise_cover / checkpoint(restore)`）走统一流水线：`生成候选稿 → 内容锁校验 → 离屏试排产出 LayoutPage[] → 页面锁校验 → 复核 canvasVersion & userEditSeq → 原子提交`；
     - **离屏超时或取消严格 fail-closed**：绝不降级为直接写入正式稿；
     - **`applyDraft()` 锁保护**：带内容锁或页面锁的稿件在重生成初稿时不得绕过锁（带锁稿件显式拒绝覆盖或要求先解锁）；
     - **旧模式（`legacy`）锁保护**：若稿件存在内容锁或页面锁，旧模式修版同样执行写入前锁定拦截（不破坏无锁稿件的既有全部旧测试）；
     - **外部 MCP 写入锁保护**（[external-draft.service.ts](apps/server/src/llm/external-draft.service.ts)）：服务端 `importDraft / supplement / revise` 校验内容锁；对于带 `lockedPages` 且服务端无法执行 DOM 离屏试排的稿件，直接拒绝修改并返回明确错误（`DECK_HAS_LOCKED_PAGES`）；
     - **写入前校验担责安全，Finish Gate 担责最终复核**：`ExplorationRun.finish()` 追加 `LOCK_VIOLATION` 硬校验。
   - **上下文置顶**：[exploration-context.ts](packages/shared/src/exploration-context.ts) 将 `lockedBlockIds` 与 `lockedPages` 写入 `Pinned Constraints`，`inspect_deck` 返回当前锁定清单。

2. **显式 `checkpoint` 工具 + `CodeProtection` 完整状态恢复（M1.3-3 · P1）**：
   - [patches.ts](packages/shared/src/patches.ts) 为 `CodeProtection` 新增 `snapshot(): CodeProtectionSnapshot` 与 `restore(snap: CodeProtectionSnapshot): void`（完整深拷贝 `groups` 与 `lengths`）。
   - [tools.ts](apps/server/src/llm/tools.ts) 在 `EXPLORE_TOOLS` 新增 `checkpoint({ action: 'save' | 'restore', checkpointId?, label? })`；第 10 轮 `commit_only` 阶段自动移除。
   - 检查点结构：`{ id, label, canvasVersion, userEditSeq, sourceVersion, blocks, cover, settings, aiSnapshot, codeProtection }`（每次运行含自动 `cp_initial` 最多 5 个）。
   - `restore` 硬校验：① 检查点存在；② `currentUserEditSeq === cp.userEditSeq`（绝不覆盖用户后续手改）；③ `currentSourceVersion === cp.sourceVersion`（素材未变）；④ 经由统一候选稿流水线通过当前 `lockedBlockIds` 与 `lockedPages` 校验（恢复时**保留当前锁定状态**，不可借恢复解除用户后加的锁）；⑤ 成功恢复后递增 `canvasVersion`、恢复 `CodeProtection` 快照、重新实测排版，并在 `ExplorationContext` 将旧 `inspect_deck / measure_layout` 标为 `stale`。

3. **`sourceVersion` 全链路闭环与截断代码块诊断（M1.3-4 · P1）**：
   - [article-index.ts](packages/shared/src/article-index.ts) 导出前后端共用的纯确定性哈希 `computeSourceVersion(article)`（不依赖 Node 专有加密模块，前后端输出完全一致），挂载到 `ArticleIndex.sourceVersion`。
   - [source-observation.ts](apps/server/src/llm/source-observation.ts) 每次 `outline_source / read_source` 在 `ReadObservation.data` 中返回 `sourceVersion`。
   - [exploration-context.ts](packages/shared/src/exploration-context.ts) 与 [runner.ts](apps/web/src/agent/runner.ts) / [exploration.ts](apps/web/src/agent/exploration.ts)：检测到 `sourceVersion` 变化时，自动失效旧来源证据工作集、已读清单与旧检查点；若模型请求途中素材版本变化，禁止基于旧素材提交修改并返回 `needs_input`。
   - **初稿截断代码块只读提示**：若画布某 `code` 块未绑定完整原文且以 `… / ...` 结尾并匹配某原文代码块前缀，在 `inspect_deck` 与问题块元信息附加只读字段 `truncatedFromSourceUnit`（不改变 `excerpt_allowed` 硬门禁）。

---

## 4. 允许修改的完整文件路径白名单

### Batch A 白名单（M1.3-1）
- `apps/server/prisma/schema.prisma`
- `packages/shared/src/types/deck.ts`
- `packages/shared/src/types/agent.ts`
- `packages/shared/src/index.ts`
- `apps/server/src/common/all-exceptions.filter.ts`
- `apps/server/src/decks/decks.service.ts`
- `apps/server/src/decks/decks.controller.ts`
- `apps/server/src/decks/__tests__/decks-cas.spec.ts`（新增）
- `apps/server/src/llm/agent.controller.ts`
- `apps/server/src/llm/external-draft.service.ts`
- `apps/server/src/llm/__tests__/external-cas.spec.ts`（新增）
- `apps/mcp/src/api.ts`
- `apps/mcp/src/index.ts`
- `apps/mcp/src/layout.ts`
- `apps/web/src/api/client.ts`
- `apps/web/src/api/endpoints.ts`
- `apps/web/src/editor/history.ts`
- `apps/web/src/editor/useDeckEditor.ts`
- `apps/web/src/editor/useExternalRevision.ts`
- `apps/web/src/editor/__tests__/useDeckEditor.spec.ts`（新增）
- `apps/web/src/components/studio/SaveStatus.tsx`
- `apps/web/src/components/CardStudio.tsx`
- `apps/web/src/pages/EditorPage.tsx`

### Batch B 白名单（M1.3-2 / M1.3-3 / M1.3-4）
- `packages/shared/src/article-index.ts`
- `packages/shared/src/locks.ts`（新增）
- `packages/shared/src/patches.ts`
- `packages/shared/src/exploration-context.ts`
- `packages/shared/src/index.ts`
- `packages/shared/src/__tests__/locks.spec.ts`（新增）
- `packages/shared/src/__tests__/patches.spec.ts`
- `packages/shared/src/__tests__/exploration-context.spec.ts`
- `apps/server/src/llm/tools.ts`
- `apps/server/src/llm/agent.service.ts`
- `apps/server/src/llm/source-observation.ts`
- `apps/server/src/llm/external-draft.service.ts`（补齐锁拦截分支）
- `apps/server/src/llm/__tests__/explore.spec.ts`
- `apps/web/src/layout/useDeckLayout.ts`
- `apps/web/src/agent/repair-memory.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/useAgent.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `apps/web/src/agent/__tests__/runner.spec.ts`
- `scripts/benchmarks/explore-browser.mjs`
- `scripts/benchmarks/__tests__/explore-dom.mjs`
- 以及上述模块对应的既有测试夹具更新（仅补齐新增默认字段，不削弱旧断言）。

---

## 5. 必过反例清单与验收命令

### 必须全部覆盖的 10 个核心反例测试
1. **双客户端并发基于版本 15 提交**：恰好 1 个成功升至 `16`，另 1 个收到 `409 Conflict`（含 `expectedVersion: 15, currentVersion: 16`），数据库保持 `16`。
2. **409 贯穿完整 HTTP 链路**：经过 `AllExceptionsFilter` → `client.ts` `ApiError.details`，前端准确拿到 `code / expectedVersion / currentVersion`。
3. **MCP 读取后用户先保存**：MCP 携旧 `expectedVersion=15` 提交被 `409` 拒绝，绝不覆盖用户第 `16` 版。
4. **防抖期间收到外部更新**：`pending / saving / error` 状态下本地未保存输入完整保留并切入 `conflict`；`agent.running` 时中止执行并保留现场。
5. **真实分页锁页穿透反例**：锁定第 1 页 `[h1, p1]`，仅把第 2 页 `h2` 设为 `join` 或改全稿 `fontSize`，经真实 `paginate()` 离屏校验被 `LOCKED_PAGE_VIOLATION` 拦住，正式稿零写入；而整页随前页增删顺移且页内组成与布局不变时允许通过。
6. **离屏试排并发修改与超时/取消**：试排途中用户手改或加锁，候选稿作废且正式稿零写入；离屏测量超时/取消时严格 fail-closed，绝不降级直写。
7. **带锁稿件重生成初稿与外部写入**：`applyDraft()` 不得绕过锁；外部 MCP 修改带页面锁稿件被服务端拒绝。
8. **`checkpoint(save) → split_code → checkpoint(restore) → 再次 split_code → finish`**：`CodeProtection` 状态完整恢复，拼回原文 100% 一致；且恢复不覆盖用户后续手改（`STALE_USER_EDIT`）也不解除后加的锁。
9. **素材版本变化闭环**：原文读取后 `sourceVersion` 变化，旧证据、已读清单与检查点自动失效；请求途中素材变更禁止基于旧素材写入。
10. **初稿截断代码块诊断**：`TR-109,cedar,slate-04,compa…` 标出 `truncatedFromSourceUnit`，不错误阻断 `excerpt_allowed` 提交。

### 标准验收命令（每批结束后均通过 `ds_run_and_triage`，`offline: true`，零付费调用）
1. `db:generate`（Prisma Client 生成）
2. `shared`（构建 `@rcs/shared`）
3. `typecheck`（全仓类型检查）
4. `test`（既有 240 项 + M1.3 全量新增单测 0 失败）
5. `build`（前后端与 MCP 生产构建）
6. **Batch B 额外必跑**：真实 Edge DOM 回归 `node scripts/benchmarks/__tests__/explore-dom.mjs`（验证真实渲染引擎下的锁页反例与 `checkpoint` 恢复）。
7. **可选本地 PostgreSQL 并发 CAS 实库验证**（若本机 PostgreSQL 服务已启动，在独立测试库执行双连接并发 `updateMany` 与存量行默认列升级核验；仍保持零付费模型调用）。

---

## 附录　历史阶段存档索引

- **M1-P0 攻坚与 32 条消融闭环（已完成并归档）**：实现提交 `f719195`，GPT-6.3 主对照见 [P0实测复盘.md](evals/benchmarks/exploration/2026-12-19T10-25-14-794Z/P0实测复盘.md)（生成稿 `3/8 → 8/8`、固定稿 `6/8 → 8/8`），32 条消融报告见 [逐稿对照.html](evals/benchmarks/exploration/2026-12-19T11-20-35-513Z/逐稿对照.html)（提交 `f248847`）。
- **历史 `/ship` 收尾摘要试点**：见 `git show f719195:PLAN.md`。
