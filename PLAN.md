# AI Card Studio · M3.1.1 检查点单次审查门禁与状态打靶试排计划（修订版 v2）

**状态｜待用户确认，尚未开工**　　2026 年 12 月 20 日

本次已按终审意见完成全部 P0 / P1 修订。收到用户明确确认后，单批实施并先跑全量离线验收（零付费调用）；离线全绿后再用 M3.1 冻结的 4 份 Java 生成初稿跑 **8 条单变量配对消融**（`enableAutoReviewGate=false` vs `true`），独立归档验证自动审查门禁的增量价值。

---

## 1. 问题来源与架构定位

对照 [M3.1 源码讲解实测报告](evals/benchmarks/exploration/M3.1源码讲解实测/验收报告.md) 及其 3 批原始轨迹，存在两项可核实的客观现象：
1. **被动元工具零采纳**：在 `review=on` 的 8 条轨迹、54 个 `work` 轮中，`delegate_review` 全部暴露且 0 Schema 报错，但真实模型**主动调用次数为 `0/54`**；并且 16 条轨迹里工作轮调用 `finish` 为 **0 次**，8/8 冻结生成稿均持续工作直至 `commit_only` 轮才交稿（4 条 `review=on` 生成稿最终修版用量均在 `81,792–85,230` Token，已贴近/微超 `80,000` 预算）。
2. **偏空页未触达试排工具**：生成稿无溢出率高，但 15/16 条轨迹仍留有 `thinPages`（偏空页），尚未被有效引导调用 `preview_variants(includeSplitMerge=true)`。

**与旧版 M1 强控制的本质区分（三条不变原则）**：
1. **审查只提供证据，由主 Agent 决策**：绝不自动改稿、绝不回滚；主 Agent 认同就改，认为误报可说明理由后再次 `finish`；
2. **自动审查最多一次，杜绝循环返工**：无论是否发现问题，单次运行最多自动触发 1 次；若模型已在工作轮主动调用过 `delegate_review`，门禁自动隐身退位；
3. **确定性硬校验与技术审查分离**：硬门禁仍只由物理溢出、锁、`CodeProtection` 与 `verifyCodeGrounding` 承担；自动审查异常或预算不足时采用可审计的放行/跳过策略。

---

## 2. 精确机制契约

### 2.1 独立能力开关（零破坏默认行为）

- 在 [runner.ts](apps/web/src/agent/runner.ts) 的 `RunOptions` 中新增独立开关 **`enableAutoReviewGate?: boolean`（默认 `false`）**，并在 [explore-browser.mjs](scripts/benchmarks/explore-browser.mjs) 的透传白名单与 [explore-live.mjs](scripts/benchmarks/explore-live.mjs) 中完整透传该开关，与既有 `enableDelegateReview`（控制是否暴露 `delegate_review` 工具，源码模式仍默认 `true`）解耦；
- 这样既不会在评测证实收益前默认增加生产付费请求，也让实验组与对照组能在完全相同的工具集下，单独隔离评估自动审查门禁的增量价值。

### 2.2 双触发条件 · 共享单次自动审查名额与统一预算准入

共享同一个 `explore.delegateReviewCalls === 0` 名额（手动调用过或自动触发过任一分支后，均置为 `>= 1`，不再触发第二次自动审查），仅在 `enableAutoReviewGate === true && Boolean(api.review) && isCodeSource(opts.source)` 时生效。

**A、B 统一预算准入（预估审查自身消耗）**：
- 设 `ESTIMATED_REVIEW_TOKENS = 8_000`（单次 Java 隔离审查的保守估算消耗），`est = Math.max(lastRoundRevisionTokens, 10_000)`；
- **准入底线（A、B 共用）**：仅当 `remaining > ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25)` 时才允许触发自动审查，尽可能为「审查自身消耗 + 1 个可写修稿轮 + 1 个提交轮」预留空间；余额不满足该底线时直接跳过并记录 `AUTO_REVIEW_SKIPPED_BUDGET`（不强行调用）。

1. **触发条件 A（工作轮提前 `finish` 触发）**：
   - 模型在工作轮（`!commitOnly && round < maxRounds`）调用 `finish`，且全部确定性硬校验（`hardErrors`、内容锁、页面锁）通过；
   - 满足 `explore.delegateReviewCalls === 0` 与上述统一预算准入底线；
   - 若余额不满足准入底线，跳过审查并记录 `AUTO_REVIEW_SKIPPED_BUDGET`，正常完成；若处于 `commitOnly` 或第 10 轮且此前未触发，记录 `AUTO_REVIEW_SKIPPED_FINAL_ROUND`，正常完成。
   - **执行结果分支（审查返回后必须重新检查剩余预算）**：
     - `verdict === 'pass' && issues.length === 0`：当场直接 `completed`（零多余轮次），`onDecision` 记录 `status: 'executed', reason: 'AUTO_REVIEW_PASS'`；
     - 存在 `issues`（或 `verdict !== 'pass'`）：
       - 先扣除本次审查真实用量并重新评估 `remainingTokens()` 及下一轮 `planRound(round + 1, remaining, nextLastUsage)`；
       - **若已无修稿空间**（`remainingTokens() <= 0` 或下一轮将直接进入 `commitOnly`）：**不丢弃已通过全部确定性硬校验的交稿结果**，保留 `completed` 交稿，记录 `status: 'executed', reason: 'AUTO_REVIEW_NO_EDIT_BUDGET'` 并在退出 `note` 与遥测中诚实列出未处理的审查意见摘要；
       - **若仍有可写轮空间**：拦截本次 `finish`（**不累加 `explore.rejects` 硬错误拒收计数**），将 `turn.replies[0].content` 替换为退回载荷 `{ ok: false, reviewTriggered: true, report, hint }`，记录 `status: 'executed', reason: 'AUTO_REVIEW_ISSUES'`，由主 Agent 自主核验改稿或反驳后再次 `finish`；
     - 审查抛错：执行并发检查后 fail-open 放行健康稿，记录 `status: 'executed', reason: 'AUTO_REVIEW_FAILED'` 并在退出 `note` 中诚实标注。

2. **触发条件 B（进入最后可写轮前的预留检查点触发 —— 解决“持续工作直到 `commit_only` 才交稿”的主流轨迹）**：
   - 依据 `ExplorationRun.planRound(round, remaining, lastUsage)`：
     - 正常 `commitOnly`：`round === MAX_EXPLORE_ROUNDS`（10）或 `remaining <= ceil(est * 1.25)`；
     - 正常 `lastEdit`：`round === MAX_EXPLORE_ROUNDS - 1`（9）或 `remaining <= ceil(est * 2.25)`；
     - **触发条件 B 窗口（在发起本轮 `api.step` 之前检查）**：当 `explore.delegateReviewCalls === 0`、`!commitOnly`、`round <= MAX_EXPLORE_ROUNDS - 2`（至少剩余 2 轮：本轮可写 + 后续提交轮），满足统一预算准入底线 `remaining > ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25)`，且满足以下任一预留上限：
       - `round === MAX_EXPLORE_ROUNDS - 2`（第 8 轮），或
       - `remaining <= Math.ceil(est * 2.25) + ESTIMATED_REVIEW_TOKENS`（预计即将进入 `lastEdit`，尽可能为「审查 + 修改 + 提交」预留机会）；
     - 若窗口已触及但余额不满足统一准入底线，则跳过审查并记录 `AUTO_REVIEW_SKIPPED_BUDGET`（每运行仅记一次，避免重复打印）。
   - **执行与注入流程（审查返回后必须重新检查余额）**：
     - 立即占用自动审查名额并调用 `api.review(deckId, currentCanvas)`；
     - 审查返回后执行完整并发校验与透明 Token 记账，然后通过 `explore.context.recordCheckpointReview(report)` 将审查结论写入工作集；
     - **审查后余额复检**：
       - **若 `remainingTokens() <= 0`**：**严禁继续发送本轮 `api.step`**，立即按 `status: 'budget_exhausted'` 退出，并在 `note` 与遥测中诚实记录未处理的审查意见；
       - **若 `remainingTokens() > 0`**：重新计算本轮 `budget = explore.planRound(round, remainingTokens(), lastUsage)`；若审查真实消耗偏大导致本轮已落入 `commitOnly`（无修稿空间），记录 `AUTO_REVIEW_NO_EDIT_BUDGET` 并在 `todo` 中诚实标注未处理审查意见后按 `commitOnly` 提交；否则照常进入本轮可写 `api.step`，主 Agent 立刻看到 `issues`，尽可能预留修改与提交机会！
     - 审查抛错：执行并发检查后 fail-open，记录 `status: 'executed', reason: 'AUTO_REVIEW_FAILED'`，继续本轮正常 `api.step`。

### 2.3 并发保护、Token 记账与事件类型修正（全部 P1）

1. **精准并发保护（消除同轮改稿误判 & 补齐异常分支）**：
   - 手动 `delegate_review`：记录发起该次工具调用时的画布键 `priorKey` 与 `priorEdits = edits()`，返回后（含 `catch` 异常分支）比较 `explorationKey(ctx.checkpoint()) !== priorKey || edits() !== priorEdits`，**不再用整轮开头的 `requestKey`**，彻底避免同轮先 `revise_blocks` 再 `delegate_review` 被误判为用户手改；
   - 自动审查（触发 A 与触发 B）：发起前捕获 `reviewKey = explorationKey(ctx.checkpoint())` 与 `reviewEdits = edits()`，返回后与 `catch` 异常放行前**均强制检查** `aborted()`、`sourceChanged(report?.sourceVersion)` 以及 `explorationKey(ctx.checkpoint()) !== reviewKey || edits() !== reviewEdits`，任一变化立即停机保护现场。
2. **精确轮次 Token 记账**：
   - 将 [runner.ts](apps/web/src/agent/runner.ts) 中 `telemetry.rounds.push(roundMetric)` 调整为保留当前轮 `roundMetric` 引用（或在触发 A 完成后回填 `roundMetric.usage = mergeTokenUsage(roundMetric.usage, report.usage)`），同时确保触发 B 的 `report.usage` 同样累加进 `telemetry.revisionPromptTokens / revisionCompletionTokens`、`totalPromptTokens / totalCompletionTokens` 与当前轮 `roundMetric.usage`，杜绝轮次账目遗漏自动审查用量。
3. **事件状态类型对齐**：
   - 所有新增审查事件统一沿用 `onDecision.status` 既有枚举 `'executed'`（拒绝使用未定义的 `'applied'`），通过 `reason` 区分：`AUTO_REVIEW_PASS`、`AUTO_REVIEW_ISSUES`、`AUTO_REVIEW_NO_EDIT_BUDGET`、`AUTO_REVIEW_FAILED`、`AUTO_REVIEW_SKIPPED_BUDGET`、`AUTO_REVIEW_SKIPPED_FINAL_ROUND`。

### 2.4 `ExplorationContext` 审查记忆修复与 64K 预算保底（P0 #2 + P1）

在 [exploration-context.ts](packages/shared/src/exploration-context.ts) 中完成三项精确修复：
1. **在通用 `succeeded()` 判断之前优先识别拦截式 `finish` 审查**：
   - 在 `record()` 遍历 `group.assistant.toolCalls` 时，**先于 `if (!succeeded(call, parsed)) return;`** 单独判断：
     `call.name === 'finish' && parsed?.reviewTriggered === true && hasValidReviewReport(parsed.report)`（仅校验内层 `report` 的 `verdict/issues/summary`，不受外层 `ok: false` 拦截）；
   - 命中后登记 `this.review = { round: this.turns.length, index: i }`，保证该结论在后续多轮只读操作中持续留在工作集，并在画布发生任意有效写入或 `sourceVersion` 变化时正确折叠为 `STALE_REVIEW`（同时保持 `ToolTurnGroup` 完整配对）。
2. **支持触发 B 的检查点独立审查记忆（`recordCheckpointReview(report)`）**：
   - `this.review` 类型扩展为 `{ round: number; index: number } | { standalone: string } | 'stale'`；
   - 触发 B 在 `api.step` 之前调用 `explore.context.recordCheckpointReview(report)` 写入 `{ standalone: JSON.stringify(report) }`，不破坏任何 `ToolTurnGroup` 配对；`build()` 将其注入工作集，发生任意画布写入或 `sourceVersion` 变化时同样由 `expireReview()` 置为 `'stale'`。
3. **64K 字符极限预算下优先保留精简 `issues` 摘要（防止静默丢弃）**：
   - 在 `build()` 组装工作集时，将有效 `this.review` 放在高优先级（优先于旧源码证据与旧台账）；若完整审查 JSON 仍超剩余字符预算，自动降级为精简 `issues` 摘要（仅保留 `verdict`、`summary` 与每条 `{ severity, blockId, sourceLines, claim, suggestion }` 截断版），绝不在 64K 极限下静默丢失未处理审查意见。

### 2.5 偏空页状态打靶试排提示（修正 `reason`、`lastEdit` 与 `layoutTodo` 冲突）

在 [exploration.ts](apps/web/src/agent/exploration.ts) 中：
- 追踪 `triedPreview`（`preview_variants` 成功执行后置 `true`，画布有效改动后重置 `false`）；
- **触发条件**：`enablePreviewVariants === true`、`!commitOnly && !lastEdit`（排除 `lastEdit`，保证拿到候选后至少还有 1 个可写轮执行 `apply_variant`）、`violations.length === 0`、`snapshot.report.thinPages.length > 0` 且 `!this.triedPreview`；
- **消除与 `layoutTodo` 的建议冲突**：当该打靶提示生效时，传入 `layoutTodo` 的快照将 `thinPages` 置空（与现有屏蔽 `overflowPages` 方式一致），避免同轮同时出现「先补图扩写、最后并页」和「优先试排并页」两条矛盾指令；
- **精确提示文案**：
  > `当前无硬错误，但 index 为 ${thinPages.join('、')} 的页偏空。建议调用 preview_variants({includeSplitMerge:true, reason:"优化偏空页"})。优先考虑 layoutHealthy、lockOk、codeOk 均为 true 的候选，确认内容合理后再应用。没有合适候选可以保留原稿。`

---

## 3. 允许修改的文件路径白名单

- `packages/shared/src/exploration-context.ts`
- `packages/shared/src/__tests__/exploration-context.spec.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `scripts/benchmarks/explore-browser.mjs`
- `scripts/benchmarks/explore-live.mjs`
- `scripts/benchmarks/m3-java-report.mjs`

---

## 4. 验收标准与命令

### 第一步：离线工程验收（零付费调用，必须全绿）

必须新增并跑通以下离线反例与回归单测：
1. **触发 A（早交稿自动审查）**：
   - `enableAutoReviewGate=true`、工作轮首次 `finish` 通过硬校验 → 自动调 `api.review`；`pass` + `issues=[]` 当轮直接完成，零多余 `api.step`，且 `telemetry.rounds` 与 `revisionTokens` 均准确记入审查用量；
   - 返回 `issues` 时拦截 `finish`（`ok: false, reviewTriggered: true`），**再经过 2 轮只读操作（`read_source`/`inspect_deck`）审查结论依然保留在工作集中**，改稿后立即标 `stale`，二次 `finish` 绝不再拦（含“不改稿直接反驳后二次 `finish` 放行”反例）。
2. **触发 B（迟迟不交稿、pre-`lastEdit` 预留检查点触发）**：
   - 模拟模型从未主动调用 `delegate_review`、持续修改直至逼近 `lastEdit`（第 8 轮或余额落入 `(8000 + 1.25 * est, 8000 + 2.25 * est]`）：在发起该轮 `api.step` 前自动触发 1 次审查，`recordCheckpointReview` 注入工作集并在多轮只读中保持、改稿后标 `stale`，模型在该可写轮修复并在后续 `commit_only` 正常提交；
   - 验证反例（`est = 10,000`、余额 `16,000 <= 8,000 + 12,500`）：直接跳过触发 B 并记录 `AUTO_REVIEW_SKIPPED_BUDGET`；
   - 验证审查后余额耗尽（`remaining <= 0`）：触发 B 禁止继续发 `api.step` 并按 `budget_exhausted` 退出且记录未处理意见；触发 A 在审查后已无修稿空间时保留已通过硬校验的 `completed` 交稿并记录 `AUTO_REVIEW_NO_EDIT_BUDGET`；
   - 验证模型已在工作轮主动调用过 `delegate_review` 时，触发 A 与触发 B 均不重复触发。
3. **64K 上下文极限压测与并发保护**：
   - 在 `exploration-context.spec.ts` 中构造超过 64K 字符预算的源码证据与历史，验证有效审查结论不会静默丢失，至少完整保留精简 `issues` 摘要；
   - 同轮先 `revise_blocks` 再手动 `delegate_review` 正常执行，**不误判为用户手改**；
   - 审查进行中发生真实用户手改（`edits()` 变化）或 `sourceVersion` 变化时（含审查抛错的 `catch` 分支），立即停机保护现场；
   - 审查服务抛错且无并发修改时 fail-open 正常放行并记录 `AUTO_REVIEW_FAILED`。
4. **偏空页打靶提示**：
   - 无硬错误、非 `commitOnly` 且非 `lastEdit`、存在 `thinPages` 时，输出带 `reason:"优化偏空页"` 的新提示，且 `todo` 中**不再出现** `layoutTodo` 的旧偏空页建议；`lastEdit` 轮与调用过 `preview_variants` 后的同一画布均不输出该提示。
5. **离线演练补齐迟交稿通路**：
   - 在 `explore-live.mjs --java --delegate-review on --auto-review-gate both --concurrency 2` 离线演练中：两组均暴露主动 `delegate_review` 工具、脚本模型均**不主动调用** `delegate_review`，断言实验组（`auto-review-gate=on`）通过触发 B 准确触发 1 次自动审查、对照组（`auto-review-gate=off`）零次触发（0 付费请求）。

标准离线命令（`ds_run_and_triage`，`offline: true`）：
1. `shared`
2. `typecheck`
3. `test`（既有 422 项 + M3.1.1 新增单测全绿，0 失败）
4. `build`
5. `node scripts/benchmarks/explore-live.mjs --java --delegate-review on --auto-review-gate both --concurrency 2`（离线演练 0 请求）

### 第二步：受控同初稿配对消融（离线全绿并经用户确认后执行）

严格复用 `2026-12-20T10-54-10-048Z` 已冻结的 4 份 Java 生成初稿（零次 `draft` 请求，`draftHash` 逐条校验一致），在 `deepseek-flash`（`--thinking disabled`）上跑 **8 条配对轨迹**：

| 实验条件 | 对照组（`auto-review-gate=off`） | 实验组（`auto-review-gate=on`） |
|---|---|---|
| 冻结初稿（4 份） | 相同 | 相同 |
| 主动审查工具（`enableDelegateReview`） | 开启 | 开启 |
| 自动审查门禁（`enableAutoReviewGate`） | **关闭** | **开启** |
| 偏空页提示 | 开启 | 开启 |

独立归档至 `evals/benchmarks/exploration/M3.1.1审查门禁对照/`（绝不覆盖 `M3.1源码讲解实测/`），并在报告中分项统计：**主动调用率、自动审查覆盖率（拆列触发 A / 触发 B）、符合条件的触发率、各跳过原因计数、真实抓错/误报/返工情况、4 维独立业务指标、偏空页与总 Token 成本**，绝不将历史 `0/54` 主动调用率直接与自动触发覆盖率混比。

---

## M3.1.2 补充修订：审查优先于偏空页打靶 + 三模型配对复测

**状态｜已确认实施（今日收官，明日进入 M3.2）**　　2026 年 12 月 20 日

针对 [M3.1.1 实测报告](evals/benchmarks/exploration/M3.1.1审查门禁对照/验收报告.md) 暴露的两处具体工程干扰（`todo` 第 1 行的偏空页 `previewHint` 抢走了本应修复 3 条 `major` 事实错误的可写轮；`commit_only` 轮模型调用了只读工具 `inspect_deck` 漏掉 `finish`），做最小精准修复并跑三模型对照：

1. **审查意见最高优先级（[exploration.ts](apps/web/src/agent/exploration.ts)、[runner.ts](apps/web/src/agent/runner.ts)）**：
   - `ExplorationRun` 追踪当前未过期的 `pendingReview`（当手动 `delegate_review`、触发 A 或触发 B 返回 `verdict !== 'pass'` 且 `issues.length > 0` 时登记；画布发生有效改动或 `sourceVersion` 变化时清空）；
   - 当存在未过期 `pendingReview` 且 `!commitOnly` 时：
     - **屏蔽偏空页 `previewHint`**（事实纠错优先于排版微调，不抢戏）；
     - 在 `todo` **第 1 行**输出醒目指令：`[优先核验·独立审查] 上次独立审查返回 needs_fix（共 N 条，其中 critical/major M 条）：...。请优先对照源码调用 revise_blocks 修正确认属实的事实越界或遗漏，先不要做偏空页试排；如确认某条属误报，可在 finish summary 中说明源码依据。`
2. **强化 `commit_only` 显式指令**：
   - 不删减 `COMMIT_ONLY_TOOLS`（保持旧单测兼容），在 `commitOnly` 轮 `todo` 第 1 行明确提示：`[最终提交轮·仅调用 finish] 当前为最后一轮，禁止继续调用 inspect_deck / read_source / measure_layout 或任何写入工具，否则任务将以未提交失败；请立即基于当前画布单独调用 finish。`
3. **三模型同初稿配对实测（[explore-live.mjs](scripts/benchmarks/explore-live.mjs)、[m3-java-report.mjs](scripts/benchmarks/m3-java-report.mjs)）**：
   - 允许 `--java --live --draft-run` 与 `--gpt63-host` 组合运行，并在 `runs.json` 落盘每条轨迹的 `roundUsages`（使当前轮 `roundMetric.usage` 回填可从 live 归档直接复核）；
   - 复用 `2026-12-20T10-54-10-048Z` 的 4 份冻结 Java 生成初稿（0 次 `draft` 请求），依次实测 **DeepSeek Flash（关思考）**、**DeepSeek V4 Pro（关思考）**、**GPT-6.3 Astra（服务商默认配置）** 共 3 模型 × 4 案 × `auto-review-gate=off/on` = **24 条配对轨迹**，独立归档至 `evals/benchmarks/exploration/M3.1.2三模型审查门禁对照/`。

**允许修改路径白名单**：
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `scripts/benchmarks/explore-live.mjs`
- `scripts/benchmarks/m3-java-report.mjs`

---

## 附录　已完成里程碑索引

- **M3.1 封板（Java 单文件源码讲解，已完成并归档）**：Batch 1 `1243dba`、Batch 2 `30af92c`（422 项单测、真实 PostgreSQL 实库升级同步）、16 条双开关实测归档 `2b2504a`（见 [M3.1源码讲解实测/验收报告.md](evals/benchmarks/exploration/M3.1源码讲解实测/验收报告.md)）。
- **M2-P0 封板（低成本多方案试排，已完成并止损归档）**：实现提交 `510bb6b`、32 条双模型效率对照归档 `a38eda6`（见 [M2-P0效率对照/验收报告.md](evals/benchmarks/exploration/M2-P0效率对照/验收报告.md)）。
- **M1 封板（Agent Harness 地基与安全锁，已完成并归档）**：实现提交 `5ab2b9d`、封板验收归档 `3622a47`（见 [M1封板/验收报告.md](evals/benchmarks/exploration/M1封板/验收报告.md)）。
