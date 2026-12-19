# 第一阶段 1.1 轮复验 · 卡片中断恢复与等预算决策对照

2026-12-13 · AI Card Studio · 全程离线（新增付费模型调用 0 次，费用 0 元）。保留第一阶段源码基线与冻结结果目录 [card-recovery](../card-recovery/) 零修改，未提交、未推送。

**核心结论**
1. **生产中断回归已修复并通过双层实测**：修复了 `fillWithShots`、`FontRecovery`、`useAgent`、`useDeckEditor` 与 `EditorPage` 的中断残留与状态竞态。外部探针 `验收-卡片取消.mjs` 中工作区 B 的取消与超时均恢复为 `h2,p`（`restoredOriginal: true`）；95 项 Vitest 单测（17 文件）及 10 项真实无头 Edge DOM React 19 适配层检查全部通过，确认临时图不写入自动保存、撤销历史与 `aiSnapshot`，且旧任务不会回滚用户手改或重启后的新任务。
2. **受限排版任务上确定性搜索大幅覆盖当前规则+C，并揭示“先拆再并”盲区**：在等预算（`B=6 / 10 / 20` 总排版次数）对照中，纯字号搜索 `FontOnly-B10` 在诊断开发集（10/10）、诊断留出集（2/2）与冻结去重 SciFact 新集（12/12）上 100% 解决所有仅靠字号可解的稿件，零模型调用、耗时 9–30 ms。事后扩展检查器在原 SHP 两批数据上额外检出 4 稿需 `p break + h2 join` 才能达标的稿件，证实原 36 组合网格并非穷尽；在冻结 SciFact 新集 60 稿中检出 10 稿必须改分页才可解（含 4 稿带内嵌图），其中 `Joint-B20` 独有解决 1 稿（`h1 join + 34px`），其余 9 稿均为多步非贪心“先拆再并”组合。
3. **当前受限动作集下不值得用大模型替代字号/简单分页搜索**：对 `{font, setBreak, finish}` 动作空间，常规调字号与简单章节合并应交由确定性隔离搜索完成；模型的潜在价值仅存在于“先拆再并”类非贪心多步分页决策，以及走出受限动作集后的语义改写、组件补齐与语义选图。单变量失败反馈对照夹具已就绪并经本地桩逐字节核验，**在线模型效果保持未测**。

---

## 1 · 基线保护与源码快照

开工前已将第一阶段工作区全部 45 个相关文件（含 `card-recovery/policy.json` 记载的 `BC` 全部模块、`shared`、未跟踪模块 `font-recovery.ts`/`repair-memory.ts`、`useAgent.ts`、全部基准脚本及编辑器适配层）完整保存至 [phase1-snapshot.json](phase1-snapshot.json)，并逐文件校验 SHA-256 与 [policy.json](../card-recovery/policy.json) 100% 吻合。

- 原目录 [evals/benchmarks/card-recovery/](../card-recovery/) 全部文件未改动（`policy.json` SHA-256 核验未变）。
- `packages/shared/` 与 `apps/web/src/layout/` 未改动，外部脚本 `验收-卡片直接试排.mjs` 依赖校验通过。
- 本轮所有新数据与报告均输出至独立目录 [evals/benchmarks/card-recovery-v1.1/](.)。

---

## 2 · 生产可靠性回归：复现、修复与双层验证

### 2.1 外部探针 `验收-卡片取消.mjs` 修复前后对照

| 组别 | 中断类型 | 修复前 blocks / restoredOriginal / restores | 修复后 blocks / restoredOriginal / restores | 测量次数（后） |
| --- | --- | --- | --- | ---: |
| A（冻结基线） | `cancel` | `h2,p` / `true` / 1 | `h2,p` / `true` / 1 | 3 |
| B（工作区） | `cancel` | `h2,p,image` / `false` / 0（**回归失败**） | `h2,p` / `true` / 1（**通过**） | 2 |
| B（工作区） | `timeout` | `h2,p,image` / `false` / 0（**回归失败**） | `h2,p` / `true` / 1（**通过**） | 2 |

### 2.2 根因与修复设计

审计覆盖了 [runner.ts](../../../apps/web/src/agent/runner.ts)、[font-recovery.ts](../../../apps/web/src/agent/font-recovery.ts)、[useAgent.ts](../../../apps/web/src/agent/useAgent.ts)、[useDeckEditor.ts](../../../apps/web/src/editor/useDeckEditor.ts) 与 [EditorPage.tsx](../../../apps/web/src/pages/EditorPage.tsx)，定位并修复了以下五类可靠性问题：

1. **自动补图优先离屏隔离试排（零触碰正式稿）**：在 [EditorPage.tsx](../../../apps/web/src/pages/EditorPage.tsx) 启用 `useAgent(..., { isolatedTrial: true })` 并挂载独立离屏 `<Measurer key={agent.trial.id} />`。`fillWithShots` 优先通过 `previewPatches` 在隔离通道完成真实 DOM 测高、分页与打分；试排变差、取消、超时或期间用户改稿时，正式 `editor.deck`、自动保存、撤销栈与 `aiSnapshot` 均**完全不被触碰**。
2. **无隔离退回路径的版本守卫与禁落盘暂写**：对未注入 `previewPatches` 的调用方（如 `验收-卡片取消.mjs` 或独立 runner 测试），`fillWithShots` 使用 `try/finally` + `checkpointKey` 深值版本守卫——仅当当前稿仍等于本次暂写版本（`checkpointKey(ctx.checkpoint()) === afterPatchKey`）时才撤销为 `before`，绝不回滚用户手改或新任务结果。同时在 [useDeckEditor.ts](../../../apps/web/src/editor/useDeckEditor.ts) 支持 `{ persist?: boolean }`，暂写期间 `persist: false` 且不更新 `aiSnapshot`，仅在复测通过后通过 `commitTentative()` 统一更新 `aiSnapshot` 并触发落盘；[font-recovery.ts](../../../apps/web/src/agent/font-recovery.ts) 亦升级为整稿 `checkpointKey` 守卫。
3. **React 19 异步批处理与测量等待器防晚到测量**：原 `useAgent.applyPatches` 在 `setDeck(updater)` 内部写局部变量 `outcome`，在 React 19 异步批处理下返回值可能滞后；原 `dirtyRef` 无法区分“React 尚未提交新 deck 的旧 settled”与“新 deck 测高落定”。新版使用 `liveDeckRef` 同步推导当前批次结果，并以 `staleDeckRef` 严格要求 `layout.settled && deck !== staleDeckRef.current` 才放行 `measure()`；同时在 `stop()` 与卸载时立即清理定时器、取消等待器并同步撤销己方未确认暂写。
4. **单调 `runId` 隔离停止后立即重启**：`useAgent` 以 `activeRunRef` 取代全局 `userStop` 布尔值，每次 `start()` 分配独立 `runId`；旧任务的晚到测量、异常回调、状态推送与回滚均无法污染新任务的稿件与 UI 状态。
5. **保留合法中间退化（先拆再并）**：保留 `STALE_ROUNDS = 2` 与最佳检查点机制，第 1 轮 `setBreak(b, 'break')` 导致分数从 `8.77 → 9.20` 变差时不被阻断，第 2 轮 `setBreak(B, 'join')` 顺利达标归零。

### 2.3 验证边界清单：真实浏览器实测 vs 模拟夹具验证

| 验证层级 | 工具与环境 | 覆盖场景 | 实测结果 | 详细证据 |
| --- | --- | --- | --- | --- |
| **真实浏览器 DOM 实测** | Headless Edge 159 + Vite 打包真实 React 19 + `useDeckEditor`（真实 800ms 防抖自动保存）+ `useDeckLayout` + `useAgent` + 真实 `<Measurer>` + 本地 HTTP SVG 慢图/挂起图 | 10 项：隔离试排变好 / 变差 / 慢图(>800ms)取消 / 挂起超时 / 试排期间用户手改 / 同步 `stop()+start()` 重启 / 晚到 `onMeasure` 忽略 / 原地退回模式取消、超时与用户手改不回滚 | **10/10 通过**（`autosave`、`aiSnapshot`、`canUndo` 全量断言） | [editor-adapter-browser-check.mjs](../../../scripts/benchmarks/editor-adapter-browser-check.mjs) · [browser-adapter-check.json](browser-adapter-check.json) |
| **外部回归探针** | 真实 `runner` + `shared.applyPatches` + 内存稿件模拟测量 | A 取消、B 取消、B 超时 | **3/3 通过**（`EXIT: 0`） | `../Agent项目深化/验收-卡片取消.mjs` |
| **Vitest 模拟夹具单测** | Vitest 3.1.1（Node 环境，生产 `paginate`/`buildSnapshot` + 模拟 `AgentContext`） | 17 文件 95 项（含新增 9 项中断/用户改稿/重启/先拆再并/单变量反馈隔离测试 + 3 项反馈 diff 断言测试） | **95/95 通过** | [interruption-recovery.spec.ts](../../../apps/web/src/agent/__tests__/interruption-recovery.spec.ts) · [card-recovery-feedback-control.spec.ts](../../../scripts/benchmarks/__tests__/card-recovery-feedback-control.spec.ts) |
| **静态类型与构建** | `tsc --noEmit`（Web + Shared）与 Vite 内存构建 | 全仓类型与前端打包 | **0 错误** | 命令复核见第 6 节 |

> 仍未覆盖的真实端到端环节：完整 `EditorPage` + 后端真实 PostgreSQL 持久化 + 真实外网图床加载与人工视觉验收（本地浏览器实测使用 `127.0.0.1` 本地 HTTP SVG 与 `fetch` 拦截验证自动保存载荷）。

---

## 3 · 等预算对照实验与任务分层

### 3.1 诊断集与冻结新样本集分离

原开发集（60 稿）与原留出集（33 稿）在第一阶段复核中均已用于诊断，本轮严格归入**诊断集**（`diag-dev`、`diag-holdout`）。另从本地已校验 SHA-256 的 BeIR SciFact 语料（`corpus.parquet` SHA-256 与 `sources.json` 一致）按固定种子 `20261213` 构造 **60 份全新去重稿件**（`fresh-scifact`，含 230 篇互异 `_id` 摘要，与 SHP 279 帖零重叠），在运行任何策略前冻结至 [policy-v1.1.json](policy-v1.1.json)：

- `multi-section-text`（30 稿）：4 章混长短文本，每章按句切分为 2–3 段，自然支持 `h2 join`、`p break` 与字号联合调整。
- `with-images-embedded`（15 稿）：3 章含 1–2 张真实 SVG 尺寸内嵌图（在无头 Edge 中实测 `heights`/`tails`/`pictures`/`grows`），触发 `paginate.ts` 的图文绑定、缩图与余量放大。
- `with-images-unused`（5 稿）：3 章初始无图、原文带 1 张未用截图（`imagesMin = 1`，触发 `fillWithShots` 与 `imageGap` 边界检验）。
- `five-short-chapters`（10 稿）：5 个短章节，检验多章偏空合并需求。

### 3.2 独立事后检查器分层（策略决策结束后执行，不暴露给任何策略）

事后检查器除覆盖原 9 字号 × 内部 `h2 join` 掩码外，还扩展覆盖有界单段 `p break` + 内部 `h2 join` 组合。**未在有界网格中检出解的稿件统一记为 `unresolved_in_bounded_grid`，不判定为“绝对无解”。**

| 数据集 | 稿件数 | 初始合格 (`initially_passing`) | 仅调字号可解 (`font_only_solvable`) | 必须改分页可解 (`pagination_required_solvable`) | 有界网格未检出 (`unresolved_in_bounded_grid`) | 共享 DOM 实测 | 事后检查排版 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `diag-dev`（SHP 诊断开发） | 60 | 3 | 10（近4档 9，远档 1） | **2**（36px 仅改分页 1，分页+字号 1） | 45 | 3,267 | 6,708 |
| `diag-holdout`（SHP 诊断留出） | 33 | 0 | 2（近4档 0，远档 2） | **2**（36px 仅改分页 1，分页+字号 1） | 29 | 1,809 | 4,280 |
| `fresh-scifact`（冻结新集） | 60 | 4 | 12（近4档 5，远档 7） | **10**（36px 仅改分页 1，分页+字号 9） | 34（含 4 稿 `imageGap` 受限） | 7,294 | 15,049 |

> **关键发现（反证 36 组合网格的局限）**：原第一阶段 36 组合检查器把 `diag-dev` 的 `bergn8/nthhl8/xs3vwv`、`fuse29/dpyhv1/uqizfj` 和 `diag-holdout` 的 `o7cinb/ljfbdg/5ce3m0`、`z5v4wb/vca8vz/l5cmuf` 全部标为不可行，本轮扩展检查器证实这 4 稿均可通过 `p break + h1 join`（先拆再并）在许可动作内完全达标。

### 3.3 等预算对照表（所有策略同初稿、同约束、同验收、0 破坏、0 初始合格退化）

所有总排版次数均严格按 `totalLayouts = regularMeasures + candidatePreviews` 核算（`regularMeasures` 包含初测、步测、回退复测及提交复测 `commitReMeasures`；所有策略新增 `modelCalls` 均为 0）。

#### (A) 诊断开发集 `diag-dev`（60 稿，初始未达标 57 稿）

| 策略 | 新达标 | 仅字号类达标 | 需改分页类达标 | 常规测量（含提交复测） | 候选试排 | 总排版 | 均摊/未达标稿 | 模型调用 | 耗时 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `Rule-B` | 1/57 | 1/10 | 0/2 | 89 (0) | 0 | 89 | 1.51 | 0 | 56.41 |
| `Rule-C` | 9/57 | 9/10 | 0/2 | 97 (8) | 191 | 288 | 5.00 | 0 | 65.52 |
| `FontOnly-B6` | **9/57** | 9/10 | 0/2 | 69 (9) | 209 | **278** | 4.82 | 0 | 12.35 |
| `Joint-B6` | 6/57 | 6/10 | 0/2 | 66 (6) | 213 | 279 | 4.84 | 0 | 16.10 |
| `FontOnly-B10` | **10/57** | **10/10** | 0/2 | 70 (10) | 399 | **469** | 8.18 | 0 | 18.59 |
| `Joint-B10` | 10/57 | 10/10 | 0/2 | 70 (10) | 408 | 478 | 8.33 | 0 | 22.86 |
| `Joint-B20` | 10/57 | 10/10 | 0/2 | 70 (10) | 784 | 854 | 14.93 | 0 | 39.35 |
| *参考：第一阶段 Flash-B / C（固定序列）* | *0 / 9* | *0 / 9* | *0 / 0* | *115 (0) / 124 (9)* | *0 / 194* | *115 / 318* | *1.96 / 5.53* | *0 (旧录121)* | *36.9 / 64.2* |
| *参考：第一阶段 Pro-B / C（固定序列）* | *0 / 9* | *0 / 9* | *0 / 0* | *102 (0) / 111 (9)* | *0 / 203* | *102 / 314* | *1.74 / 5.46* | *0 (旧录114)* | *21.9 / 38.5* |

#### (B) 诊断留出集 `diag-holdout`（33 稿，初始未达标 33 稿）

| 策略 | 新达标 | 仅字号类达标 | 需改分页类达标 | 常规测量（含提交复测） | 候选试排 | 总排版 | 均摊/未达标稿 | 模型调用 | 耗时 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `Rule-B` | 0/33 | 0/2 | 0/2 | 54 (0) | 0 | 54 | 1.64 | 0 | 27.98 |
| `Rule-C` | 1/33 | 1/2 | 0/2 | 55 (1) | 116 | 171 | 5.18 | 0 | 31.57 |
| `FontOnly-B6` | 0/33 | 0/2 | 0/2 | 33 (0) | 132 | 165 | 5.00 | 0 | 4.96 |
| `Joint-B6` | 0/33 | 0/2 | 0/2 | 33 (0) | 132 | 165 | 5.00 | 0 | 7.28 |
| `FontOnly-B10` | **2/33** | **2/2** | 0/2 | 35 (2) | 258 | **293** | 8.88 | 0 | 9.17 |
| `Joint-B10` | 2/33 | 2/2 | 0/2 | 35 (2) | 262 | 297 | 9.00 | 0 | 9.78 |
| `Joint-B20` | 2/33 | 2/2 | 0/2 | 35 (2) | 518 | 553 | 16.76 | 0 | 17.35 |

#### (C) 冻结去重新样本集 `fresh-scifact`（60 稿，初始未达标 56 稿，初始合格 4 稿）

| 策略 | 新达标 | 仅字号类达标 | 需改分页类达标 | 常规测量（含提交复测） | 候选试排 | 总排版 | 均摊/未达标稿 | 模型调用 | 耗时 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `Rule-B` | 0/56 | 0/12 | 0/10 | 88 (0) | 0 | 88 | 1.50 | 0 | 73.59 |
| `Rule-C` | 5/56 | 5/12 | 0/10 | 93 (5) | 167 | 260 | 4.57 | 0 | 90.66 |
| `FontOnly-B6` | 5/56 | 5/12 | 0/10 | 66 (5) | 212 | 278 | 4.89 | 0 | 19.42 |
| `Joint-B6` | 4/56 | 4/12 | 0/10 | 65 (4) | 215 | 280 | 4.93 | 0 | 21.25 |
| `FontOnly-B10` | 12/56 | **12/12** | 0/10 | 73 (12) | 396 | **469** | 8.30 | 0 | 30.17 |
| `Joint-B10` | 12/56 | 12/12 | 0/10 | 73 (12) | 413 | 486 | 8.61 | 0 | 31.84 |
| `Joint-B20` | **13/56** | **12/12** | **1/10** | 74 (13) | 802 | 876 | 15.57 | 0 | 56.55 |

### 3.4 策略独有的成功例与失败例

1. **`FontOnly-B6` 胜过 `Joint-B6`（预算过紧时的探索挤出效应）**：
   - `diag-dev` 的 `mekj49/2vtwi5/u2qf7b`（4.95 → 0，`40px`）等 3 稿及 `fresh-scifact` 带图稿 `sfimg:22428640/7640058/21561474`（24.05 → 0，`32px`）。在仅剩 4 次试排额度时，`Joint-B6` 分出 1–2 次试探 `h2 join`，挤掉了距离 ±4 px 的字号；升至 `B=10` 后两者追平。
2. **`Rule-C` 胜过 `FontOnly-B6` 的唯一孤例（路径位移效应，预算放宽至 B10 即被反超）**：
   - `diag-holdout` 的 `d4rute/frrnk5/vy7lnu`（44.36 → 0，`30px`）：规则前两轮把字号降到 `32px`，随后 C 的 `-2` 命中 `30px`（共 6 次排版）；`FontOnly-B6` 从 `36px` 出发 4 步止于 `32px` 未命中。但在 `B=10` 下 `FontOnly-B10` 用 7 次排版同时拿下该稿与 `ctl3b9/idpagz/kvsuon`（42px），`Rule-C` 仍漏解后者。
3. **`FontOnly-B10` / `Joint-B10` 相对 `Rule-C` 的系统性优势**：
   - 在 `fresh-scifact` 上比 `Rule-C` 多修好 7 稿（如 `sf4:18207615/13481880/41781905/45276789`，`30px` 达标，共 8 次排版），原因在于 `Rule-C` 被锁定在停滞态字号的 `±2/±4` 窄窗内，无法触及 6–10 px 外的可行字号。
4. **`Joint-B20` 独有成功例（必须改分页+字号联合决策，纯字号不可解）**：
   - `fresh-scifact` 带图稿 `sfimg:20707861/4784069/19511011`（5.20 → 0，需 `h1=join` 且 `fontSize=34`，14 次排版命中）。任何纯字号搜索（即使穷举全部 9 档）均无法解决。
5. **所有确定性策略共同失败例（结构与动作边界限制）**：
   - **非贪心“先拆再并”多步分页**（共 13 稿：`diag-dev` 2 稿、`diag-holdout` 2 稿、`fresh-scifact` 9 稿，代表例 `bergn8/nthhl8/xs3vwv` 与 `sf4:42421723/18321590/31962403/35087728`，见证解分别为 `{p1-1-0: break, h1: join, 36px}` 与 `{p1-1: break, h2: join, 36px}`）：`paginate.ts` 的 `buildGroups` 将标题与紧随其后的最多 3 段绑定为原子组，必须先用 `p break` 拆出段落（该中间步常导致 `layoutScore` 持平或变差），再 `h2 join` 才能达标；以单步分数驱动的启发式搜索会过早压低该分支优先级。
   - **许可动作边界限制（`with-images-unused` 5 稿）**：1 稿（`sfshot:23393712/...`）由 `fillWithShots` 自动补图成功消除图缺口，另 4 稿因首章不偏空或补图后分数未改善而保留 `imageGap = +1`；在仅开放 `{font, setBreak, finish}` 的受限动作下不可能消除 `imageGap`，必须依赖 `revise_blocks` 的 `insert image` 语义决策。
   - **其余有界网格未检出稿（`fresh-scifact` 30 稿）**：在 30–46 px 与有界分页组合内仍存在偏空/溢出/张数失衡，超出纯布局参数调整上限，需要文本删改、扩写或组件化改写。

---

## 4 · 单变量具体失败反馈对照（已准备并经本地桩核验，在线未测）

针对第一阶段 B 同时改变“首轮提示、执行拦截、失败反馈、替代建议”四项变量的混淆问题，本轮在生产 `RepairMemory` / `runAgent` 中新增可控 `feedbackMode: 'none' | 'specific-only'`，并构建独立对照脚本 [card-recovery-feedback-control.mjs](../../../scripts/benchmarks/card-recovery-feedback-control.mjs)：

- **严格固定项**：两组完全相同的首轮输入（无首轮字号/首块额外提示）、完全相同的 `RepairMemory` 执行拦截与历史台账格式（拦截时历史台账统一记通用 `'动作未生效'`）、相同的停机规则（5 轮、连续 2 轮未胜最佳、Best-of-N 回退）、关闭 C（`previewFont: undefined`）、关闭替代块建议（无 `可检查 index=...`）。
- **唯一下一轮切换项**：两组从完全相同的第 1 轮真实失败状态进入第 2 轮时，实验组仅在最新待办末尾追加单行具体动作反馈（如 `近期操作：setBreak h0=join（正文首块没有上一页可并入）`）。
- **本地桩核验结果**（[feedback-control-stub.json](feedback-control-stub.json)，开发集前 10 稿，9 稿初始未达标，**0 付费调用**）：
  - `fixed_repeat_stub`（固定复放旧 Flash 动作）：9/9 稿第 1 轮请求 SHA-256 逐字节一致，9/9 稿第 2 轮仅差单行 `近期操作：...`；两组 `repeatedProposals = 8`、`executedRepeats = 0`（重复提案与重复执行严格分列）。
  - `feedback_responsive_stub`（仅在看到 `近期操作：` 时切换动作的本地桩）：9/9 稿第 1 轮一致、9/9 稿第 2 轮单变量差异；验证指标管线能准确捕捉到 `repeatedProposals` 由 `8 → 0`、`fixed` 由 `0 → 1`，且 `executedRepeats` 保持 `0`。

### 下一轮可独立检验的模型假设（在线效果保持未测）

- **唯一假设**：在关闭 C、关闭替代建议、固定首轮输入、拦截策略与 5 轮预算的前提下，真实模型从同一个第 1 轮失败状态继续决策时，仅增加“具体动作失败反馈（`近期操作：...`）”能否比不给该反馈的对照组显著降低 `repeatedProposals`（连续重复提案数），并提升初始未达标稿的最终 `isRevisionDone` 达标率。
- **未来取得授权后的运行方式**（默认禁止付费，当前未执行）：

```powershell
$env:CARD_RECOVERY_PAID = 'yes'
try {
  node scripts/benchmarks/card-recovery-feedback-control.mjs --live deepseek-flash --limit 10 --max-calls 90
} finally {
  Remove-Item Env:CARD_RECOVERY_PAID
}
```

---

## 5 · 工程判断：当前受限排版任务是否值得用大模型？

| 任务类别 | 样本占比（冻结 SciFact 60 稿） | 推荐执行方式 | 依据 |
| --- | ---: | --- | --- |
| 初始已合格 | 4/60 (6.7%) | 零改动直出 | 测高验收即停 |
| 仅调字号可解 | 12/60 (20.0%) | **确定性隔离试排（不用模型）** | `FontOnly-B10` 12/12 全解，0 费用、30 ms，远胜无搜索规则与固定单步模型 |
| 简单 `h2 join + 字号` 可解 | 1/60 (1.7%) | **确定性联合搜索（不用模型）** | `Joint-B20` 零费用解决 |
| 多步非贪心“先拆再并” | 9/60 (15.0%) | **优先改进确定性结构搜索，其次作为模型增量试金石** | 当前规则与贪心启发式均 0/9；可优先加入“拆组-合并”复合算子，再对照真实模型是否能低步数命中 |
| 超出 `{font, setBreak}` 的图缺口与语义改稿 | 34/60 (56.7%) | **必须依赖模型（且需开放语义编辑与选图动作）** | 纯排版参数搜索存在硬天花板；这才是卡片修版 Agent 真正值得投入模型算力的主战场 |

---

## 6 · 本轮已执行的全部复核命令

```powershell
node '../Agent项目深化/验收-卡片取消.mjs'
node '../Agent项目深化/验收-卡片直接试排.mjs'
node node_modules/vitest/vitest.mjs run
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json --noEmit
node scripts/benchmarks/editor-adapter-browser-check.mjs
node scripts/benchmarks/card-recovery-v1.1.mjs --freeze
node scripts/benchmarks/card-recovery-feedback-control.mjs --limit 10
```

全部命令均以退出码 `0` 通过；[phase1-snapshot.json](phase1-snapshot.json)、[policy-v1.1.json](policy-v1.1.json)、[summary.json](summary.json)、[diag-dev.jsonl](diag-dev.jsonl)、[diag-holdout.jsonl](diag-holdout.jsonl)、[fresh-scifact.jsonl](fresh-scifact.jsonl)、[browser-adapter-check.json](browser-adapter-check.json) 与 [feedback-control-stub.json](feedback-control-stub.json) 均已落盘待总指挥独立复核。
