# AI Card Studio · M2-P0 低成本多方案试错环境计划

**状态｜待用户确认，尚未开工**　　2026 年 12 月 20 日

本次仅起草计划。收到用户明确确认后，分 **Batch 1 → Batch 2** 两批实施并先跑全量离线验收（零付费调用）；付费效率实测待离线验收全绿后再单独确认启动。

---

## 1. 阶段定位、M1 遗留瓶颈与实验止损线

**核心研究问题**：在 M1 已经打通成功率与安全底线（CAS 乐观锁、双层锁定、`checkpoint`、代码保真）的基础上，能否通过**动态预算治理 + 本地并行沙箱试错 + 紧凑差异对比 + 句柄原子落盘**，在**不牺牲成稿质量与零违规底线**的前提下，显著降低推理轮次与 Token 成本？

本轮直接针对 [M1封板验收报告](evals/benchmarks/exploration/M1封板/验收报告.md) 暴露的两个真实问题：
1. **轮数预算与 Token 预算不协调**：GPT-6.3 在站点生成稿第 7～8 轮已把事实与版面全部改达标，却因累计用量刚过 80K 阈值被提前踢出、没能进入第 10 轮 `commit_only`（综合通过停在按需 `7/8`、全文 `6/8`，修版消耗 `45.7 万 / 39.3 万 Token`）。
2. **多轮串行盲试与单次大改截断**：DeepSeek V4 Pro（关思考）在冻结生成稿上综合通过仅 `0/4`（按需）/ `1/4`（全文），一半撞 80K 预算、一半撞 8192 输出截断，四份稿最终均留有偏空页；且 M1 阶段 Prompt 占总消耗 **97.6%**，主要源于多轮串行试探与重传大上下文。

### 实验验证目标与止损红线（待实测验证，不预设结论）

对照 `M1封板` 同批 8 份初稿（4 篇合成文章 × 固定稿/冻结生成稿）及同口径验收标准：
- **成稿达标率**：保持不低于 M1 封板水平（GPT-6.3 按需维持 `8/8`、综合通过冲击 `8/8`）；
- **效率目标**：平均修版 Token 降低 **~30%**、平均模型请求轮数降低 **~30%**；
- **弱/中模型收益**：提升 DeepSeek V4 Pro 冻结生成稿的正常完成率与综合通过率（M1 基线按需 `0/4`、全文 `1/4`）；
- **安全红线**：锁定违规（内容锁 + 页面锁）与代码篡改 **0 放行**；
- **止损原则**：若 M2-P0 实测无法证明显著效率收益，**不继续堆视觉或审查功能，直接进入 M3 源码讲解模式**。

---

## 2. 优先级切分与功能契约

> 组织方式：外层按 **优先级与依赖顺序** 拆成 **M2-P0 Batch 1** 和 **M2-P0 Batch 2**；内层按 4 个功能模块定死契约，并全部通过独立能力开关控制，支持单变量消融归因。

### M2-P0 Batch 1（P0 · 轻量先验）：动态预算管理与收敛信号

1. **按剩余 Token 动态提前保留提交轮**（开关 `enableDynamicBudget?: boolean`，探索模式默认 `true`）：
   - [exploration.ts](apps/web/src/agent/exploration.ts) 与 [runner.ts](apps/web/src/agent/runner.ts) 维护修版单轮估算成本 `estimatedNextRoundTokens`（取最近一轮实际 `prompt + completion` 与保底值 `10_000` 的较大值）；
   - 在发起下一轮请求前检查：若 `remainingTokens > 0` 且 `remainingTokens <= estimatedNextRoundTokens * 1.25`（或已到第 10 轮），**提前将该轮切换为 `stepPhase = 'commit_only'`**（不再死等第 10 轮），并在前一轮 `todo` 预告「剩余额度即将进入提交轮，请收拢最后一轮修改」；
   - 若本轮开始前剩余额度已耗尽（`<= 0`）且当前尚有至少 1 轮余量、上轮刚完成有效改稿且尚无硬错误，仍严格遵守硬预算边界不超发请求，而是通过前述提前切换机制**在触线前 1 轮留出合法提交机会**。
2. **显式达标早收信号（非强杀）**：
   - 当 `hardErrors === 0` 且 `isLayoutHealthy(snapshot.report) === true` 时，`todo` 在最显眼位置输出收敛提示：「当前硬校验与版面指标已全部达标；如已核对关键事实无遗漏，请本轮直接单独调用 `finish`，避免无意义微调消耗预算」；
   - 严禁通过缩紧总轮数上限或放宽 Finish Gate 来制造“省 Token”假象。
3. **非思考输出截断单块降级**：
   - 针对 DeepSeek 关思考仍触发 `finishReason === 'length'`（8192 输出上限）的问题：截断重试轮次明确提示「上轮因输出过长截断，本轮仅允许修改单个块（最多 1～2 条精简补丁），或优先使用 `split_code` / `preview_variants` 代替手抄重写」。

---

### M2-P0 Batch 2（P0 · 核心沙箱闭环）：批量候选试排 + 紧凑差异对比 + 句柄原子落盘 + `variant` 记忆

1. **产品化 `SplitMerge` 结构搜索算子**：
   - 将 [card-recovery-split-merge.mjs](scripts/benchmarks/card-recovery-split-merge.mjs) 的结构搜索逻辑抽离为共享/前端纯函数模块 `packages/shared/src/split-merge.ts`（或 `apps/web/src/layout/split-merge.ts`），不依赖 benchmark 夹具；
   - 接收 `(blocks, currentSnapshot, measureAtCurrentFont, lockedPages)`，在**当前字号下纯 CPU 零 DOM 耗时（< 2ms）**评估多组 `breakHint`（拆组-合并）候选，并过滤掉破坏 `lockedPages` 的方案，按排版健康度与差异化选出 Top-2 结构候选；可选附加 1 个统一字号微调候选（走离屏测高）。
2. **升级离屏试排为 FIFO 串行队列（`TrialQueue`）**：
   - 在 [useAgent.ts](apps/web/src/agent/useAgent.ts) 中将单槽 `activeTrialRef` 升级为受 `AbortSignal` 与超时保护的串行队列，单次 `preview_variants` 最多执行 **3 次**离屏 DOM 测高，严守**零副作用**（不写正式稿、不触碰自动保存、撤销栈与 `aiSnapshot`），超时或取消严格 fail-closed。
3. **新增 `preview_variants` 工具（探索模式 `work` 阶段开放，`commit_only` 移除）**：
   - 工具入参（在 [tools.ts](apps/server/src/llm/tools.ts) 声明，总候选数上限 `3`）：
     ```ts
     export interface PreviewVariantsArgs {
       /** true 时自动加入 1~2 个 SplitMerge 同字号结构候选（可选字号试探） */
       includeSplitMerge?: boolean;
       /** 可选：模型自定义的 1~3 组候选方案，每组可含 patches 和/或 settings 微调 */
       candidates?: Array<{
         label: string;
         patches?: BlockPatch[];
         settings?: Partial<Pick<DeckSettings, 'fontSize' | 'imageScale' | 'targetCards'>>;
       }>;
       reason: string;
     }
     ```
   - 浏览器沙箱对每个候选依次执行：**内容锁校验 → 应用补丁/结构提示 → 离屏测高与 `paginate()` 产出原始 `LayoutPage[]` → 页面锁校验 → `CodeProtection` 预检**；
   - 内存中为每个通过基础构建的候选登记短句柄 `variantId`（如 `v1_1`、`v1_2`，最多保留最新一批 6 个），同时绑定 `{ canvasVersion, userEditSeq, sourceVersion, candidateDeck, codeProtectionSnapshot, lockOk, codeOk }`。
4. **紧凑候选差异对比表（Candidate Diff Table）**：
   - **严禁返回完整 `LayoutSnapshot`！** `preview_variants` 工具结果只返回极简结构化对比表（单次体积严格控制在 ~1,500–3,000 字符内）：
     ```ts
     export interface VariantSummary {
       variantId: string;
       label: string;
       source: 'split_merge' | 'patches';
       cards: number;
       cardsDelta: number;
       overflowPages: number[];
       thinPages: number[];
       minFill: number;          // 如 0.78
       avgFill: number;
       fontSize: number;
       layoutHealthy: boolean;
       lockOk: boolean;
       codeOk: boolean;
       blockedReason?: string;   // 若触碰锁页或代码保真红线，明确列出原因
       changeBrief: string;      // 如 "改 2 块，调整 b4=break / b7=join"
     }
     ```
5. **句柄原子落盘（复用 `checkpoint` 的 `apply_variant` 动作，零抄写漂移）**：
   - 扩展 M1.3 已有的 `checkpoint` 工具：`action: 'save' | 'restore' | 'apply_variant'`，当 `action === 'apply_variant'` 时必填 `variantId`（`commit_only` 阶段自动禁用）；
   - 应用前严格走 M1.3 统一写入校验流水线：
     1. 校验 `variantId` 存在且绑定的 `canvasVersion / userEditSeq / sourceVersion` 与当前画布 100% 一致（否则返回 `STALE_OBSERVATION`）；
     2. 校验 `lockOk && codeOk`（被标红的候选禁止直接应用），并在提交前再次复核当前内容锁、离屏页面锁与 `userEditSeq`；
     3. 原子提交正式稿、同步更新 `CodeProtection` 快照、递增 `canvasVersion`、重新实测排版，并返回真实落稿变化摘要 `changes`；
     4. 提交成功后立即将上下文中所有旧 `inspect_deck / measure_layout / preview_variants` 标为 `stale`。
6. **补齐 `ExplorationContext` 第 4 类记忆（`variant` 试排候选）**：
   - [exploration-context.ts](packages/shared/src/exploration-context.ts)：未过期的最近一次 `preview_variants` 紧凑对比表可保留在工作集中供跨轮决策；一旦画布发生任意有效写入、`checkpoint(restore)`、`checkpoint(apply_variant)` 或 `sourceVersion` 变化，旧候选立即失效并替换为紧凑过期占位，避免模型引用失效 `variantId`。

---

### M2-P1（条件触发，本轮不动工）与暂缓项

- **M2-P1 · 视觉截图（`capture_page` + 第 5 类 `visual` 记忆）**：仅在 M2-P0 效率实验过线、且确认需要解决「DOM 指标看不出来的视觉审美缺陷」时单立计划启动；本轮不改 `LlmService` 图片消息协议。
- **暂缓 · 多 Agent 独立审查**：继续暂缓至 M3 源码场景再按消融数据决定。

---

## 3. 兼容策略与允许修改的路径白名单

### 兼容红线
1. **旧模式与 M1 基线零破坏**：`mode = 'legacy'`、M1 封板的默认探索行为（可通过关闭 `enableDynamicBudget` / `enablePreviewVariants` 100% 复现 M1 基线）、既有 **308 项单测**、独立 MCP 包、数据库 Schema 均保持完全不变。
2. **不改动数据库结构**：M2-P0 全程在内存与前后端工具契约层完成，无需改动 `schema.prisma`。
3. **独立开关可消融**：`RunOptions` 与 `explore-live.mjs` 支持分别开关 `enableDynamicBudget` 与 `enablePreviewVariants`，确保实验可单独拆解两项贡献。

### 允许修改的文件路径白名单

**Batch 1（动态预算与截断降级）**：
- `packages/shared/src/types/agent.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `scripts/benchmarks/explore-live.mjs`

**Batch 2（沙箱试排、差异对比表、句柄应用与 `variant` 记忆）**：
- `packages/shared/src/types/agent.ts`
- `packages/shared/src/exploration-context.ts`
- `packages/shared/src/index.ts`
- `packages/shared/src/__tests__/exploration-context.spec.ts`
- `apps/web/src/layout/split-merge.ts`（新增，抽离自 `card-recovery-split-merge.mjs`）
- `apps/web/src/layout/__tests__/split-merge.spec.ts`（新增）
- `apps/server/src/llm/tools.ts`
- `apps/server/src/llm/agent.service.ts`
- `apps/server/src/llm/__tests__/explore.spec.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/useAgent.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `scripts/benchmarks/explore-browser.mjs`
- `scripts/benchmarks/explore-live.mjs`
- `scripts/benchmarks/__tests__/explore-dom.mjs`

---

## 4. 验收标准与命令

### 第一步：离线工程验收（每批完成后必跑，零付费调用）
必须新增并跑通以下离线反例与回归测试：
1. **动态提交轮提前触发**：模拟第 7 轮剩余修版额度低于 `1.25 × 上轮用量` 时，第 8 轮自动切入 `commit_only`（服务端移除写入工具、前端拒写），模型在第 8 轮成功 `finish` 而不再像 M1 站点稿那样在第 8 轮前被预算截杀。
2. **达标早收提示 & 截断单块降级**：版面与硬校验全过时 `todo` 给出早收提示；非思考 `length` 截断后重试提示收窄到单块修改。
3. **沙箱试排零副作用**：`preview_variants` 同时试排 `SplitMerge` + 2 组自定义 `patches`，验证正式稿、自动保存、撤销栈与 `canvasVersion` 均零变动，且返回体为紧凑对比表（不含完整 `LayoutSnapshot`）。
4. **句柄安全落盘与并发过期拦截**：
   - `checkpoint(apply_variant, variantId)` 正常原子生效并更新 `CodeProtection`，旧 `preview_variants` 在上下文中立即标 `stale`；
   - 试排后用户手改画布或加锁，再调 `apply_variant` 被 `STALE_OBSERVATION` / `LOCKED_PAGE_VIOLATION` 准确拒收，正式稿零写入；
   - 候选方案若改坏受保护代码或破坏页面锁，`preview_variants` 对比表标 `codeOk: false / lockOk: false`，强行调用 `apply_variant` 被硬拒绝；
   - 离屏队列超时或取消严格 fail-closed 零写入。
5. **真实 Edge DOM 回归（`explore-dom.mjs`）**：在真实浏览器测高下跑通 `preview_variants(includeSplitMerge: true)` 一次性解决偏空/续页并经 `apply_variant` 原子提交，同时验证锁页候选被精准标红拒收。

标准离线命令（`ds_run_and_triage`，`offline: true`）：
1. `shared`
2. `typecheck`
3. `test`（既有 308 项 + M2 新增测试全绿，0 失败）
4. `build`
5. `node scripts/benchmarks/__tests__/explore-dom.mjs`

### 第二步：受控效率真测对照（离线全绿并经用户确认后执行）
只读复用 `M1封板` 同批 8 份初稿（4 份固定稿 + 4 份冻结生成稿），分别在 **GPT-6.3 Astra** 与 **DeepSeek V4 Pro（关思考）** 上对照 `M1封板基线` vs `M2-P0（动态预算 + 批量试排）`，如实核对：
- 正常提交率与综合通过率（验证 GPT 站点稿预算截杀清零、DeepSeek 生成稿完成率提升）；
- 平均修版 Token 与平均模型调用次数降幅（核对 30% 目标，并视结果按止损线决定开 M2-P1 视觉截图或直接进 M3 源码讲解模式）。

---

## 附录　已完成里程碑索引

- **M1 封板（已完成并归档）**：实现提交 `5ab2b9d`（308 项单测全绿、三层 CAS、双层锁定与 UI、`checkpoint`、`sourceVersion`、PostgreSQL 并发实库验证）、封板验收提交 `3622a47`（见 [M1封板/验收报告.md](evals/benchmarks/exploration/M1封板/验收报告.md)）。
- **P0 32 条消融闭环**：提交 `f248847`（见 [逐稿对照.html](evals/benchmarks/exploration/2026-12-19T11-20-35-513Z/逐稿对照.html)）。
