# AI Card Studio · Skill-CoE P0 历史修版轨迹分析与失败归因计划

**状态｜已按用户选定口径执行 P0（独立实验分支 `exp/skill-coe-p0-20261223`）**　　2026 年 12 月 23 日

> **P0 阶段边界铁律**：只做历史真实模型轨迹的分层提取、确定性失败归因与脱敏辅助归纳；**不修改任何生产代码（`apps/`、`packages/` 零改动），不生成新版 Skill，不重新执行付费修版实验**。最终依据归因数据判断 Skill-CoE（P1～P4）是否值得继续推进。

---

## 1. 数据范围与分层统计口径

严格按「版本里程碑 × 任务域 × Agent 模式 × 模型」分层统计；**同一冻结初稿（相同 `draftHash`）的重复运行或不同策略臂运行归入同一初稿簇（Draft Cluster），绝不计作独立样本**。

### 1.1 核心数据层（Core）
- **`S0_cache_80`（缓存成本对照正式轨迹，提交 `61ea4af`）**：
  - 批次：`batches.json` 中 `repeat ∈ {1, 2}` 的 4 个正式批次（`2026-12-23T10-56-25-026Z`、`2026-12-23T10-57-20-964Z`、`2026-12-23T10-58-52-796Z`、`2026-12-23T10-59-33-476Z`）。
  - 规模：**80 条真实轨迹**，对应 **10 份独立冻结源码初稿**（7 Java + 3 TypeScript/TSX，`generated-explore`，`deepseek-flash`，`thinking=disabled`，80K 修版预算，`delegateReview=true, autoReviewGate=false`，4 种上下文窗口策略 A/B/C/D × 2 轮顺序反转）。

### 1.2 补充数据层（Supplementary，M1～M4 正式封板批次）
- **`S1_M4_multilang`（M4 多语言双模型封板对照，`7aa8a14`）**：4 个正式批次共 **20 条轨迹**（`deepseek-flash` 10 条 vs `gpt-6.3-astra` 10 条），与 `S0_cache_80` 共用同一批 **10 份独立冻结源码初稿**，提供同初稿跨模型可行解上界参照。
- **`S2_M3_1_2_tri_model_gate`（M3.1.2 三模型审查门禁对照，`31574f8`）**：6 个正式批次共 **24 条轨迹**（`deepseek-flash` / `deepseek-v4-pro` / `gpt-6.3-astra` × `autoReviewGate` on/off），对应 **4 份独立冻结 Java 初稿**。
- **`S3_M3_1_1_review_gate`（M3.1.1 审查门禁对照，`73d75ae`）**：2 个正式批次共 **8 条轨迹**（`deepseek-flash` × `autoReviewGate` on/off），对应上述 **4 份冻结 Java 初稿**（M3.1.2 审查优先强化前版本）。
- **`S4_M3_1_java`（M3.1 源码讲解实测，`2b2504a`）**：`primaryBatches` 3 个正式批次共 **16 条轨迹**（`deepseek-flash` × 4 固定缺陷初稿 `explore` + 4 生成初稿 `generated-explore` × `delegateReview` on/off），对应 **8 份独立 Java 初稿**。
- **`S5_M2_P0_variants`（M2-P0 效率对照，`a38eda6`）**：4 个正式批次共 **32 条轨迹**（`deepseek-v4-pro` / `gpt-6.3-astra` × 4 固定图文初稿 + 4 生成图文初稿 × `explore` 16 条 / `full` 对照 16 条），对应 **8 份独立图文初稿**。
- **`S6_M1_harness`（M1 封板，`3622a47`）**：排除 `directed: true` 安全演练后的 6 个自然批次共 **48 条轨迹**（`deepseek-v4-pro` / `gpt-6.3-astra` × 8 图文初稿 × `explore` 16 条 / `full` 16 条 / `legacy` 16 条）。

### 1.3 排除清单（全部登记进 `excludedBatches` 并校验目录全覆盖）
1. **无效试跑 / 封板前调试冒烟**：`61ea4af` 的 `repeat=0` 批次（`2026-12-23T10-55-03-615Z`，动态画布版本适配器缺陷试跑）、`M3.1` 的 `extraBatches`（`2026-12-20T10-51-26-163Z`）、以及 `evals/benchmarks/exploration/2026-12-19T*` 未纳入 M1 封板的 16 个早期标定/冒烟目录（其中 `2026-12-19T09-07-47-080Z` 仅作为 M1/M2 冻结初稿源，不计修版轨迹）。
2. **定向脚本安全演练**：M1 中 `directed: true` 的 2 个批次（`2026-12-20T07-23-39-938Z`、`2026-12-20T07-29-14-095Z`，共 4 条 `locked-edit` / `checkpoint-return` 定向指令演练）。
3. **离线模拟与浏览器脚本演练**：所有 `*-offline` 运行、`explore-dom.mjs`、`studio-assistant.mjs`、`studio-locks.mjs`。
4. **未合入主干的改代码分支实验**：`065dd68`（`codex/archive-capacity-ablation-20261221`）修改了 90% 容量阈值与初稿提示，不混入主干基线统计，仅在报告中引用其离线物理像素核算作为超限案例可行解旁证。

---

## 2. 提取字段、失败分类体系与缺失信息标记

### 2.1 逐条轨迹确定性提取字段
- **元信息与簇键**：`traceId`、`stratumId`、`milestone`、`batchId`、`caseId`、`taskDomain`（`article` / `code-java` / `code-ts`）、`agentMode`（`explore` / `full` / `legacy`）、`draftOrigin`（`frozen-generated` / `fixed-fixture`）、`draftClusterKey`（`draftHash`）、`model`、`condition`、`delegateReview`、`autoReviewGate`。
- **初始排版与语义基线（`initial`）**：`cards`、`overflowPages`、`thinPages`、`fills`、`hardPass`、`layoutHealthy`、以及源码模式的 `knowledgeCoverage`、`sourceRefAccuracy`、`honestMissingAnnotation`、`groundingOk`（图文模式为 `keyFact`）。
- **工具调用与时机序列**：总轮数、工作轮/提交轮数、逐轮工具序列、`firstEffectiveWriteRound`、有效落盘次数 `commits`、按操作类型聚合的块变更统计（`insert`/`replace`/`remove`/`setBreak`/`split_code`，仅统计块类型与计数，**不落盘正文或源码原文**）。
- **重复查询与无效操作**：重复 `read_source`（同 `unit+offset`）、重复无写入间隔的同页 `inspect_deck`、调用 `preview_variants` 后未执行 `apply_variant`、无效/被拒/零变化写入（`status === 'invalid' | 'blocked'` 或 `changed === false`）、冗余 `measure_layout`、被拒 `finish`（`rejectedFinish`）、触发 `repeats >= 2` 熔断。
- **终稿质量与初终稿差分（`final` & `delta`）**：`exit`、`hardPass`、`layoutHealthy`、溢出页消除数、偏空页净变化、知识点新增数 vs **修订误删数（`lostKnowledgeKeys`）**、保真与溯源校验结果。
- **Token 消耗、缓存与成本**：`promptTokens`、`cachedPromptTokens`、`completionTokens`、`totalTokens`、超 80K 阈值量、物理请求数及估算美元成本。
- **显式缺失标记（`missingFields`，禁止模型推测补全）**：
  - `assistant_reasoning_or_text`（未保存模型思考或自然语言回复）；
  - `uncommitted_patch_payload`（存在 `invalid`/`blocked`/`changed=false` 写入时，原始尝试补丁参数未持久化）；
  - `preview_variants_io`（调用过 `preview_variants` 时，入参候选与返回的 `VariantSummary[]` 对比表未持久化）；
  - `finish_summary_text`（`61ea4af` 压缩归档未保留 `finish.summary` 文本）。

### 2.2 七类失败与低效归因标签（支持主因 + 次因多标签）
1. `delayed_edit_repeated_reading`（反复读取原文/画布，迟迟不修改）—— **适合 Skill 优化**
2. `overflow_without_code_split`（已知含代码块页面溢出，未尝试有效拆分）—— **适合 Skill 优化**
3. `budget_spent_on_minor_or_noop`（无效试排/重复查看/零变化补丁/次要微调耗尽预算或触发重复熔断）—— **适合 Skill 优化**
4. `knowledge_or_fidelity_omission_after_edit`（修版后遗漏/误删关键知识点，或改块后漏标代码节选/破坏溯源保真且未触发审查核验）—— **值得验证**
5. `tool_capability_limitation`（工具本身能力或回执形态受限，如源码稿 `preview_variants` 全簇 0 采纳、大补丁 JSON 解析失效等）—— **优先改工具**
6. `pagination_infeasible`（结合同 `draftHash` 簇跨运行/跨模型上界检验：同簇任一运行达成即证伪“算法无解”；全簇包括强模型均未达成时标记 `cluster_unsolved_layout` 并核查物理填充与块结构约束）—— **优先改算法**
7. `output_truncated`（`finishReason === 'length'` 或输出截断导致工具参数损坏）—— **单独分析原因**

---

## 3. 在线 DeepSeek Flash 脱敏辅助归因与 Codex 复核契约

1. **隐私与脱敏硬门禁**：发往 DeepSeek Flash 的分析请求仅允许包含脱敏结构化统计与轨迹动作摘要（数值指标、页码、块类型、布尔校验键名、工具序列与错误码），**严禁包含任何稿件正文句子、源码片段、凭据或截图**；发送前通过正则与字段白名单校验。
2. **有界调用与进化成本计量**：使用 `apps/server/.env` 中的 `deepseek-flash`（`thinking: disabled`，JSON 输出，`--max-calls 6` 硬上限），将所有辅助分析请求的输入/命中/输出 Token 与美元费用写入 `evolutionCost` 账本。
3. **Codex 独立复核**：对确定性统计、DeepSeek Flash 归因输出及最终《失败归因报告》执行独立核查，确认无独立样本虚增、无凭空推测缺失决策过程、策略问题与工具/算法问题边界清晰。

---

## 4. 允许新增的文件路径与验收命令（零生产代码改动）

### 允许路径（`allowed_paths`）
- `PLAN.md`
- `scripts/benchmarks/p0-attribution-core.mjs`
- `scripts/benchmarks/p0-trajectory-attribution.mjs`
- `scripts/benchmarks/__tests__/p0-trajectory-attribution.spec.ts`
- `evals/benchmarks/exploration/P0策略归因/experience-dataset.json`
- `evals/benchmarks/exploration/P0策略归因/llm-attribution.json`
- `evals/benchmarks/exploration/P0策略归因/失败归因报告.md`

### 验收命令
1. `ds_run_and_triage`（`project_id: "xhs"`, `task: "test"`, `offline: true`）
2. `ds_run_and_triage`（`project_id: "xhs"`, `task: "typecheck"`, `offline: true`）
3. `node scripts/benchmarks/p0-trajectory-attribution.mjs --check`
4. `git diff --name-only main -- apps packages`（输出必须为空，确保生产代码 0 修改）
