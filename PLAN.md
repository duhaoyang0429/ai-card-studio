# AI Card Studio · M1-P0 攻坚计划（v2 · 基于 GPT-6.3 同稿实测重排）

**状态｜P0-1 至 P0-4 已实施，离线验收和 GPT-6.3 同稿实测已完成**　　2026 年 12 月 19 日

用户已明确授权离线全绿后执行付费测试。保留原验收目标，结果见 [P0 实测复盘](evals/benchmarks/exploration/2026-12-19T10-25-14-794Z/P0实测复盘.md)。本次未实施 P1，未切换产品默认模式。

审查后补入 [浏览器评测桥接](scripts/benchmarks/explore-browser.mjs)，确保阶段、预算和保真策略实际传到浏览器与服务端。历史基线能核实的是首次**尝试**写入，新版本另记首次**有效**写入。两者分列。最终离线 231 项测试与 4 项真实 DOM 回归通过。当前环境只有 `ds_run_and_triage` 的描述文件，直接使用仓库固定版本 pnpm 10.11.0 执行等价检查。

---

## 1. 核心目标与待验证命题

**核心研究问题**：在底层模型已经是高能力强模型（如 `gpt-6.3-astra`）的情况下，我们提供的观测、工具原语、上下文管理与确定性反馈机制，还能带来多少真实的任务完成率与交付可靠性增益？

基于 [GPT-6.3 同稿对照实测](evals/benchmarks/exploration/GPT6.3同稿对照.md) 与 [DeepSeek 实测结论](evals/benchmarks/exploration/实测结论.md)，我们将原本偏重弱模型兜底的优先级，重排为**连强 GPT 都会真实撞墙的四项最高杠杆改造**：

| 真实实测证据（GPT-6.3 / DeepSeek Pro 同稿） | 本轮要验证的 Harness 假设 |
| --- | --- |
| GPT-6.3 全文生成稿仍需等到第 5 轮、按需组拖到第 6～7 轮才首次写入；站点稿 2 次因 80K 累计预算（含初稿）耗尽而失败 | 直接提供问题页完整块 + 批量查页 + 修版预算独立核算，能否把首次写入前移至第 1～2 轮并显著降低修版 Token 消耗？ |
| GPT-6.3 在 3/8 次生成稿中于第 10 轮改完且版面达标，却因「10 轮硬上限 + 必须单独调用 `finish`」失去提交机会，最终正常完成仅 3/8 | 在严格保持总计 10 轮上限不变的前提下，显式划分「编辑窗口 + 保留提交轮」，能否把已改好稿件的正常提交率拉升且不牺牲门禁严谨性？ |
| Pro 改坏 Python 返回值（字典→元组），GPT 虽可手动无损拆 50 行代码，但当前 Finish Gate 无法区分「合理节选」与「篡改代码逻辑」；`revise_blocks` 不回传真实落稿 Diff | 提供 `split_code` 按行原样切片 + 双契约代码保真校验（允许节选 vs 全文保留）+ 真实落稿 Diff 回传，能否在强弱模型上都建立确定性内容底线？ |
| 评分脚本漏读 `ComponentBlock` 的 `entry.label` 且正则句式过窄，导致 GPT 正确成稿被误判 2 次 | 修复评分脚本并新旧双口径并列报告，确保评测信号真实可信。 |

---

## 2. 四项 P0 改造 + 一项轻量 P1 兼容

### P0-1　消除「查页税」与预算耦合（最优先）

- **问题页完整块直出**：[exploration-context.ts](packages/shared/src/exploration-context.ts) 复用 [extractProblemBlocks](packages/shared/src/context-compactor.ts)，在每轮最新 `state` 消息中按页给出问题类型、页号、块 ID 与完整块 JSON（优先级：溢出页 > 偏空页 > 文案问题页）；健康页仍保持紧凑摘要。
  - 保留 `MAX_EXPLORATION_CHARS = 64_000` 上限与 `ToolTurnGroup` 原子配对；超限时按整块降级并显式注明未展开的 `blockId` 与 `inspect_deck` 重读提示；
  - 对大代码块额外附带 `lineCount` 与合法切分范围，禁止把截断片段标为全文。
- **批量查页支持**：[tools.ts](apps/server/src/llm/tools.ts) 与 [exploration.ts](apps/web/src/agent/exploration.ts) 为 `inspect_deck` 增加可选 `pageIndexes?: number[]`（向后兼容原 `pageIndex?: number`），允许模型单次查看多页减少轮次浪费；仍受单轮 `18,000` 字符读取配额与 `offset / nextOffset` 分页保护。
- **硬错误与软建议口径统一**：[exploration.ts](apps/web/src/agent/exploration.ts) 与 [agent.service.ts](apps/server/src/llm/agent.service.ts) 在 `todo` 中显式分区：
  - `[必须修复·硬阻断]`：正文为空、内容溢出/裁切、超平台张数上限、代码保真失败；
  - `[可选优化·不阻断提交]`：偏空页、建议张数、配图与文案优化（允许说明遗留问题后提交，独立业务评分仍照常扣分）。
- **修版预算独立核算**：[runner.ts](apps/web/src/agent/runner.ts) 与 [agent.ts](packages/shared/src/types/agent.ts) 在 `AgentRunTelemetry` 中分别记录 `draftUsage`、修版累计 `revisionPromptTokens / revisionCompletionTokens` 与总用量；探索模式新增 `maxRevisionTokens`（默认 `80_000`，仅计修版，不再被初稿吞掉额度），保留显式传入 `maxTotalTokens` 的原有语义以便单变量对照。

### P0-2　解除「10 轮上限 ↔ 单独 `finish`」死结（保留提交窗口）

- **严格同轮数下的两阶段窗口**（总轮数维持 `MAX_EXPLORE_ROUNDS = 10`，保证与改前严格公平对比，通过配置开关 `reserveFinalCommitRound?: boolean` 控制，探索模式默认 `true`）：
  - **第 1～9 轮（编辑与查证窗口）**：正常开放全部探索与编辑工具；第 9 轮在 `todo` 中明示「本轮为最后一次改稿机会，第 10 轮仅用于核验并提交 `finish`」。
  - **第 10 轮（保留提交轮 / `commit_only`）**：
    - [agent.service.ts](apps/server/src/llm/agent.service.ts) 根据请求中的阶段标记（`stepPhase?: 'work' | 'commit_only'`，可选兼容旧调用方）收窄工具集——**移除所有写入类工具**（`revise_blocks` / `revise_cover` / `adjust_settings` / `split_code`），仅保留只读核验工具与 `finish`；
    - 浏览器端同步做二次防御：若模型仍尝试调用写入工具，直接返回明确错误（`已进入最终提交轮，禁止继续写入，请核对当前画布并单独调用 finish`）；
    - 若模型在第 10 轮调用 `finish` 且通过 Finish Gate，正常返回 `completed`；若未通过硬校验或未调用 `finish`，保留成稿并返回 `needs_input` / `budget_exhausted`，**绝不自动判成功**。

### P0-3　双契约代码保真 + `split_code` 原样切片 + 真实落稿 Diff

- **源码代码块索引与运行内追踪**：
  - [article-index.ts](packages/shared/src/article-index.ts) 补充 `codeBlocks` 原文索引（记录源块 ID、语言与按原换行符拆分的原始行数组）；
  - 探索模式启动时，对当前稿中能唯一匹配原文的 `code` 块在运行内存内建立受保护代码组映射（`groupId → { sourceCodeId, originalLines, mode, memberBlockIds }`），**不改动数据库 Schema**；来源不明或初稿已为节选的块标记为未绑定完整原文，仅保护本轮相对初始输入不被静默篡改。
- **新增 `split_code(blockId, afterLines)` 工具**（仅探索模式开放）：
  - 入参：`blockId: string`，`afterLines: number[]`（1-based 严格递增，`1 <= line < totalLines`）；
  - 浏览器直接从当前 `code` 块原样切片生成新块（保留缩进、空行、CRLF/LF 换行符与 `lang`），校验目标存在性、手改版本与切点合法性，整批生效或整批拒绝；
  - 切分后更新受保护代码组的 `memberBlockIds` 映射并自动重新测高分页，支持对切片继续二次切分。
- **双契约代码保真校验（接入 Finish Gate）**：
  - 支持任务级策略 `codeFidelity?: 'excerpt_allowed' | 'verbatim_full'`（默认 `excerpt_allowed`；完整代码讲解与固定溢出题可显式指定 `verbatim_full`）：
    - `verbatim_full`：按最终可见块顺序拼回每个受保护代码组的全部代码行，与基准原文逐字比对，发现丢失、重复、乱序、禁用隐藏或内容改写时由 Finish Gate 拒收并返回首个差异行（保留空行作为运行时严格口径，历史评测另输出忽略空行的可比口径）；
    - `excerpt_allowed`：允许节选，但每个保留下来的代码片段必须是原始代码的**连续原样行子序列**（禁止像 Pro 那样修改返回值/条件表达式），且发生节选时需保留省略标注；若出现逻辑改写直接由 Finish Gate 拒收。
- **`revise_blocks` 真实落稿 Diff 回传**：
  - 保留原有 `applied / skipped` 字段不变；
  - 在 [patches.ts](packages/shared/src/patches.ts) / [runner.ts](apps/web/src/agent/runner.ts) 真实画布应用前、后读取生效块（以清洗、去重与确认后的最终状态为准，绝不把模型请求参数或未提交暂写当作成功结果），追加可选字段 `changes: Array<{ op, blockId, newBlockId?, before?, after? }>`；
  - 全部跳过或内容无实际变化时明确回报无变化；用户拒绝/取消/版本冲突不回报成功；`changes` 计入单轮 `18,000` 字符额度，超限时优先保留变更块 ID、变化前后精简片段及重查提示。

### P0-4　修复评测脚本盲区（双口径透明输出）

- [explore-cases.mjs](scripts/benchmarks/explore-cases.mjs)：
  - 修复 `prose(deck)` 遗漏 `e.label` 的 Bug（与 [ComponentBlock.tsx](apps/web/src/render/ComponentBlock.tsx) 实际渲染字段 100% 对齐：`text / label / items / entries.{label,title,text,value} / rows`）；
  - 放宽缓存边界与重印积分中过窄的单一句式正则（覆盖「把当前秒数加上 45 秒」「后续读取不会延长有效期」等等价正确表述），禁止把合理换句式判错；
  - 评测输出同时记录 **`legacyKeyFact`（原规则口径）** 与 **`keyFact`（修复口径）**，确保前后批次严格可核对。

### P1 轻量兼容（顺手补齐，不扩主线复杂度）

- [llm.service.ts](apps/server/src/llm/llm.service.ts) 与 [agent.ts](packages/shared/src/types/agent.ts)：
  - 透传可选 `reasoningTokens`（同时兼容 OpenAI `usage.completion_tokens_details.reasoning_tokens` 与 DeepSeek 字段，不记录思考正文，不重复累加至 `completionTokens`）；
  - 兼容 GPT 推理模型请求参数（支持按环境变量或模型前缀选用 `max_completion_tokens` 与省略 `temperature`，避免切回 GPT 时需要改代码）；
  - 保留 DeepSeek 思考耗尽截断时的单次临时关思考重试兜底（不统一调高 `MAX_OUTPUT_TOKENS`，不改本地 `.env`）。

---

## 3. 兼容策略与允许修改的路径白名单

### 兼容红线
1. **旧模式零破坏**：默认 `mode = 'legacy'`、原有 5 工具、`Best-of-N` 回退、`fillWithShots`、初稿热启动、手改保护、语义确认卡及既有全部离线测试必须 100% 保持通过。
2. **本轮不做**：不改 Prisma 数据库 Schema（数据库 CAS 与双层锁定留给下一阶段 M1.3）、不重写分页算法、不接 Tree-sitter/视觉截图/独立审查 Subagent。
3. **能力可开关**：`injectProblemBlocks`、`reserveFinalCommitRound`、`codeFidelity`、`maxRevisionTokens` 均作为可选参数注入，便于消融实验单变量拆解。

### 允许修改的文件路径白名单（Codex 实施范围）
- **共享层（`@rcs/shared`）**：
  - `packages/shared/src/types/agent.ts`
  - `packages/shared/src/article-index.ts`
  - `packages/shared/src/patches.ts`
  - `packages/shared/src/exploration-context.ts`
  - `packages/shared/src/index.ts`
  - `packages/shared/src/__tests__/exploration-context.spec.ts`
  - `packages/shared/src/__tests__/patches.spec.ts`
- **服务端（`apps/server`）**：
  - `apps/server/src/llm/tools.ts`
  - `apps/server/src/llm/llm.service.ts`
  - `apps/server/src/llm/agent.controller.ts`
  - `apps/server/src/llm/agent.service.ts`
  - `apps/server/src/llm/__tests__/explore.spec.ts`
  - `apps/server/src/llm/__tests__/finish-contract.spec.ts`
- **前端 Agent 层（`apps/web`）**：
  - `apps/web/src/api/endpoints.ts`
  - `apps/web/src/agent/exploration.ts`
  - `apps/web/src/agent/runner.ts`
  - `apps/web/src/agent/useAgent.ts`
  - `apps/web/src/agent/__tests__/explore-runner.spec.ts`
  - `apps/web/src/agent/__tests__/runner.spec.ts`
- **评测脚本（`scripts/benchmarks`）**：
  - `scripts/benchmarks/explore-cases.mjs`
  - `scripts/benchmarks/explore-live.mjs`
  - `scripts/benchmarks/explore-paired.mjs`
  - `scripts/benchmarks/explore-report.mjs`
  - `scripts/benchmarks/__tests__/*`（如需新增评测脚本单测）

---

## 4. 验收命令与受控对照方案

### 第一步：离线工程验收（Codex 实施后必跑，零付费调用）
按顺序通过 `ds_run_and_triage` 执行以下全部检查，退出码均为 0 且无新增异常警告：
1. `shared`（`pnpm --filter @rcs/shared build`）
2. `typecheck`（`pnpm typecheck`）
3. `test`（`pnpm test` —— 覆盖 P0-1 问题块直出/超限降级/批量查页、P0-2 第 10 轮 `commit_only` 收窄与拒写、P0-3 `split_code` 切片/CRLF/二次切分/双契约保真拒收/落稿 Diff 回传、P0-4 卡片 `label` 与等价表述评分、以及全部既有测试）
4. `build`（`pnpm build`）
5. 本地脚本化离线回归：使用 Edge 真实 DOM 测高 + 脚本化假模型复现「148.8% 代码溢出用 `split_code` 无损通过」「改坏代码逻辑被 Finish Gate 拦回」「第 9 轮改完、第 10 轮 `commit_only` 正常提交」「遗漏 17 积分从落稿 Diff 中可见」。

### 第二步：付费真测对照（按用户授权在离线全绿后执行）
只读复用已冻结的 **4 份生成稿 + 4 道固定题**（逐份校验 `draftHash`，不覆盖历史数据），优先以 **GPT-6.3（`gpt-6.3-astra`）为主模型**，按需补跑 **DeepSeek Pro** 做跨模型对照：

| 组别 | 环境配置 | 核心验证问题 |
| --- | --- | --- |
| **A（改前基线）** | 已有历史冻结基线（改前探索模式，8 次生成稿 + 8 次固定稿） | GPT-6.3 在改前环境下的真实表现基线（生成稿 3/8 完成、首次写入第 5～7 轮） |
| **B（P0 完整 Harness · 按需）** | 启用 P0-1 ~ P0-4，按需查原文 | 在同等 10 轮上限下，P0 改造能否让 GPT-6.3 显著提早动手、降低 Token、拉高生成稿正常完成率？ |
| **C（P0 完整 Harness · 全文）** | 启用 P0-1 ~ P0-4，直接提供完整原文（无原文读取工具） | 当 GPT-6.3 已拿到完整原文时，问题块直出 + 保留提交轮 + `split_code` + 代码保真门禁 + 落稿 Diff 带来多少净增益？ |

### 提议的验收门槛（开工前锁定）
1. **GPT-6.3 冻结生成稿（8 次 = 4 按需 + 4 全文）**：
   - 正常完成率（`completed`）从基线 **3/8 提升至 ≥ 6/8**，其中不再出现「第 10 轮改好却因无提交轮失败」的情况；
   - 首次有效写入轮次中位数从 **第 5 轮前移至 ≤ 第 2 轮**；
   - 站点路由稿在独立修版预算 + 消除查页税下，不再因无谓查页耗尽预算。
2. **4 道固定题（含 `verbatim_full` 窗口聚合代码）**：
   - 窗口聚合代码（`verbatim_full` 契约）通过 `split_code` 或原样拆分达到 **完整原行拼回 + 零溢出 + 正常提交**；
   - 夜间重印积分、站点路由、缓存边界均满足成品事实核对、完整排版达标且摘要与正文不冲突。
3. **透明审计**：全部超时、429、拒收、退化均保留在分母中，同时报告 `legacyKeyFact` 与 `keyFact` 双口径，不做小样本过度外推。

---

## 附录　历史试点原文

<details>
<summary>展开旧版收尾摘要计划。其批准、文件范围和流程仅适用于该试点。</summary>

````markdown
# /ship 试点 · 在运行诊断中展示模型收尾摘要

**用户已批准。** 试点验证一条已有工具调用从服务端契约到浏览器展示的路径，保留工作区原有改动。官方独立 API 密钥的鉴权和计费链路另行实测验收。

## 用户可见结果

修版结束后，展开编辑器顶栏的「运行诊断与时延统计」。若模型提供了有效摘要，面板在统计卡片下方显示「模型收尾摘要」。顶栏状态、排版达标判定和回退提示继续由 Runner 决定。

## 数据契约

| 环节 | 约定 |
| --- | --- |
| 服务端 | 沿用 `AGENT_TOOLS` 中 `finish` 的必填字符串参数 `summary` 和共享类型 `FinishArgs`。保留现有 `/step` 响应与工具结果。 |
| 浏览器 | `AgentToolCall.args` 为 `unknown`。仅从本轮实际执行成功的 `finish` 中读取字符串，多个有效摘要取最后一个。去掉首尾空白，连续空白合为一个空格。超过 200 个 Unicode 码点时取前 199 个并追加 `…`。 |
| 运行诊断 | 在 `AgentRunTelemetry` 增加可选字段 `finishSummary?: string`。仅在本次正常收尾的 `phase === 'done'` 快照中写入，兼容旧快照。即便同轮已达标，也保留有效摘要。 |
| 异常与回退 | 参数解析失败、字段缺失、类型不符或空白时忽略摘要，保留原有工具处理逻辑。手动停止、保护用户编辑而终止、未调用 `finish` 或 `rolledBackToBest` 为真时省略字段，隐藏整段。每次运行重新开始采集。 |
| 展示与隐私 | 用 React 纯文本节点渲染并允许长串换行，不解析 HTML 或 Markdown。摘要仅供当前运行查看，不新增日志、持久化、模型请求或外发。 |

## 允许修改的文件

- `packages/shared/src/types/agent.ts` 新增可选诊断字段。
- `apps/web/src/agent/runner.ts` 在工具执行后提取摘要，在 `settle` 完成回退判定后附到最终快照。
- `apps/web/src/components/studio/AgentTelemetry.tsx` 展示摘要，按需在 `apps/web/src/studio.css` 补充局部换行样式。
- `apps/server/src/llm/__tests__/finish-contract.spec.ts` 验证工具声明，`apps/web/src/agent/__tests__/runner.spec.ts` 用模拟响应验证上述分支。保留已有测试和未提交修改。

## 验收

1. 通过 `ds_run_and_triage` 依次执行 `pnpm --filter @rcs/shared build`、`pnpm typecheck`、`pnpm test`、`pnpm build`。确认契约与 Runner 用例实际运行，成功且无新增警告时诊断层 API 调用数为 0。
2. 用本地模拟响应检查面板。正常摘要应可读，含标签的文本按原文显示，长串不撑破面板。触发回退或重新运行且无摘要时，面板不显示旧摘要。无需在线评测。
3. Gemini 对照执行前基线检查本次差异、验收结果、用时与用量。若同一问题连续两轮失败，停止重试并汇总两轮诊断。
````

</details>
