# AI Card Studio 第一轮 1.2 轮交回总指挥摘要

2026-12-13 · 全程离线（新增付费模型调用 0 次，费用 0 元）· 生产代码与旧评测目录 `card-recovery/`、`card-recovery-v1.1/` 零修改，未提交、未推送。开工前已保存 40 文件源码快照至 `evals/benchmarks/card-recovery-v1.2/v1.1-snapshot.json`（与 `policy-v1.1.json` 逐文件 SHA-256 100% 吻合）。

---

## 1. 核心结论：多步非贪心分页仍可确定求解，排版参数空间内模型确实无用

- **关键前问题答案：能全解。** 在 `policy-v1.1.json` 冻结的 3 个数据集（`diag-dev`、`diag-holdout`、`fresh-scifact`）上，确定性「拆组-合并」复合算子 `SplitMerge-B60`（零模型调用、零内容破坏、零初始合格退化）**14/14（100%）全解** `pagination_required_solvable` 分层的全部稿件（覆盖 1.1 轮被所有贪心策略漏解的全部 13 份「先拆再并」稿 + 1 份 `Joint-B20` 稿），同时 **24/24（100%）全解** `font_only_solvable` 稿件，整集耗时 61–119 ms。
- 事后穷举深探（`0p/1p/2p break × 全 interior h2 掩码 × 9 字号`）还在 `fresh-scifact` 原 `unresolved_in_bounded_grid` 的 30 份非图缺口稿中额外检出 **3 份**更深层 `1p(h4)/2p` 确定性解。
- **诚实负面结论**：在 `{font, setBreak, finish}` 排版参数空间内，哪怕是「先拆再并」这类非贪心多步分页，大模型也没有不可约决策价值；模型的潜在价值只存在于**语义编辑动作空间**（插图、删改/扩写文本、组件补齐）。

---

## 2. 确定性复合算子逐稿成败与成本表（全部 14 份 `pagination_required_solvable`）

> 口径与 1.1 轮严格一致：`totalLayouts = regularMeasures + candidatePreviews`（含初测、自动补图试排与提交复测）；`SM-B20` 为等预算对照，`SM-B40 / SM-B60` 为显式标注的更高预算，`SMOnly-B60` 为去掉 8 步纯字号前扫后的纯复合消融；全表 `modelCalls = 0`、`damaged = 0`。

| # | 数据集 | 稿件 ID | v1.1 子层 | `Joint-B20` | `SM-B20` | `SM-B40` | `SM-B60` | `SMOnly-B60` | 命中解（字号 + hints） |
| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `diag-dev` | `bergn8/nthhl8/xs3vwv` | `break@36` | FAIL(19) | FAIL(19) | OK(23) | **OK(23)** | OK(15) | `36px`, `p1-1-0:break, h1:join` |
| 2 | `diag-dev` | `fuse29/dpyhv1/uqizfj` | `joint` | FAIL(19) | FAIL(19) | OK(32) | **OK(32)** | OK(24) | `46px`, `p1-1-0:break, h1:join` |
| 3 | `diag-holdout` | `o7cinb/ljfbdg/5ce3m0` | `joint` | FAIL(19) | FAIL(19) | OK(33) | **OK(33)** | OK(25) | `32px`, `p0-1-0:break, h1:join` |
| 4 | `diag-holdout` | `z5v4wb/vca8vz/l5cmuf` | `break@36` | FAIL(11) | FAIL(19) | OK(39) | **OK(39)** | OK(31) | `36px`, `p0-1-0:break, h1:join` |
| 5 | `fresh-scifact` | `sf4:285794/21793890/12100963/10482574` | `joint` | FAIL(19) | FAIL(19) | FAIL(39) | **OK(60)** | OK(52) | `30px`, `p1-1:break, h1:join, h2:join` |
| 6 | `fresh-scifact` | `sf4:53779698/21866916/5094468/34854444` | `joint` | FAIL(19) | FAIL(19) | OK(30) | **OK(30)** | OK(22) | `34px`, `p1-1:break, h1:join` |
| 7 | `fresh-scifact` | `sf4:19482914/1122198/32927401/19522248` | `joint` | FAIL(19) | FAIL(19) | OK(40) | **OK(40)** | OK(32) | `30px`, `p2-1:break, h2:join` |
| 8 | `fresh-scifact` | `sf4:84580585/70895396/8610932/4926049` | `joint` | FAIL(19) | FAIL(19) | FAIL(39) | **OK(60)** | OK(52) | `30px`, `p1-1:break, h1:join, h2:join` |
| 9 | `fresh-scifact` | `sf4:42421723/18321590/31962403/35087728` | `break@36` | FAIL(12) | FAIL(19) | FAIL(39) | **OK(47)** | OK(39) | `36px`, `p1-1:break, h2:join` |
| 10 | `fresh-scifact` | `sfimg:6690087/2587396/5339554` | `joint` | FAIL(19) | FAIL(19) | OK(25) | **OK(25)** | OK(17) | `32px`, `p1-1:break, h1:join` |
| 11 | `fresh-scifact` | `sfimg:24211561/406733/8446324` | `joint` | FAIL(19) | FAIL(19) | OK(26) | **OK(26)** | OK(18) | `30px`, `p1-1:break, h1:join` |
| 12 | `fresh-scifact` | `sfimg:24863571/21855837/23237995` | `joint` | FAIL(19) | FAIL(19) | OK(26) | **OK(26)** | OK(18) | `30px`, `p1-1:break, h1:join` |
| 13 | `fresh-scifact` | `sfimg:13106686/28006126/8411251` | `joint` | FAIL(18) | FAIL(19) | OK(28) | **OK(28)** | OK(20) | `30px`, `p1-1:break, h1:join` |
| 14 | `fresh-scifact` | `sfimg:20707861/4784069/19511011` | `joint` | **OK(14)** | **OK(13)** | OK(13) | **OK(13)** | OK(5) | `34px`, `h1:join` |

- **全集成本（`SplitMerge-B60`）**：
  - `diag-dev`（60 稿）：12/57 达标（仅字号 10/10、需分页 2/2），总排版 2,756（均摊 48.30/未达标稿），91.2 ms，0 模型调用；
  - `diag-holdout`（33 稿）：4/33 达标（仅字号 2/2、需分页 2/2），总排版 1,797（均摊 54.45），61.1 ms，0 模型调用；
  - `fresh-scifact`（60 稿）：22/56 达标（仅字号 12/12、需分页 10/10），总排版 2,434（均摊 43.39），118.6 ms，0 模型调用。

---

## 3. 具体非贪心跨谷轨迹

以 `fresh-scifact` 4 章稿 `sf4:285794/21793890/12100963/10482574` 为例（完整轨迹见 `evals/benchmarks/card-recovery-v1.2/traces.json`）：
1. **初始**（`36px`, `{}`）：`score = 19.75`，7 张，`fills = [0.569, 0.879, 0.405, 0.699, 0.502, 0.650]`，5 页偏空 `[0, 2, 3, 4, 5]`；
2. **Step 55**（`36px`, `{p1-1:break, h1:join, h2:join}`）：`score = 20.56`（**先恶化**，6 页全偏空，贪心策略必然放弃）；
3. **Step 56–57**（同复合结构 `34px → 32px`）：`score = 14.80 → 7.75`（6 张 → 5 张）；
4. **Step 58**（同复合结构 `30px`）：**`score = 0.00`、`done = true`**，4 张，`fills = [0.838, 0.953, 0.853]`；含初测与提交复测合计 `totalLayouts = 60`、0 次模型调用。

---

## 4. 语义动作缺口清单（只审计生产代码，不放松约束）

- **生产协议已支持**（`apps/server/src/llm/tools.ts`、`packages/shared/src/patches.ts`、`apps/web/src/agent/runner.ts`）：
  - 插原文截图：`revise_blocks op='insert'` (`kind:'image', imageId, text?`)，受 `vetImage` 硬校验（仅限 `isShot` 原文图、禁重复/相邻、章节 `sources` 匹配、`groundedCaption` ≤ 40 字）；
  - 删图：`revise_blocks op='remove'`（对 `image` 块）；
  - 删改/扩写文本：`revise_blocks op='replace'/'remove'/'insert'`（`p`/`quote`/`ul`/`ol`/`code` 及 `replace h2`），受 `structureViolation` 与 `copyIssues` 约束；
  - 组件补齐：`revise_blocks` 原生支持全部 7 种 `COMPONENT_KINDS`（`steps`/`stats`/`cards`/`callout`/`table`/`flow`/`chart`）。
- **生产协议不支持 / 缺口**：删整章（`remove h2` 被拒）、跨章挪块（无 `move`）、原子拆段、引入/生成原文外新图、`adjust_settings` 调主题/装饰、`revise_cover` 改 `flow`/`facts`/`stats`/`imageId`，且正文 `replace/insert` 缺少类似 `groundedCaption` 的自动事实忠实度校验。
- **状态副作用**（`useAgent.ts`、`useDeckEditor.ts`、`overlays.ts`）：常规 `revise_blocks`/`revise_cover` 均 `history: false`（不入撤销栈，仅 `applyDraft` 入 1 步）、`persist: true`（800ms 防抖自动保存）并经 `adoptAiEdits`/`adoptAiCover` 更新 `aiSnapshot`；`adjust_settings` 不改 `aiSnapshot`；`fillWithShots` 在 `EditorPage` 启用 `isolatedTrial: true` 后离屏试排零触碰正式稿/自动保存/历史/`aiSnapshot`，仅确认变好后 `commitTentative()` 才落盘并更新 `aiSnapshot`。
- **`fresh-scifact` 34 份 `unresolved_in_bounded_grid` 语义需求分布**：
  - 深层多步分页仍可确定求解（v1.1 网格漏检）：**3 份**；
  - `imageGap > 0` 图缺口：**4 份**（其中 2 份 `font 30` 后可由 `runner.ts:210` 收尾 `fillWithShots` 自动补图解决，1 份需显式 `insertImage + SplitMerge`，1 份插图后仍需文本/组件编辑）；
  - 章节偏空需补组件/扩写：**21 份**；
  - 章节偏空 + 续页尾巴混合失衡：**5 份**；
  - 纯续页尾巴溢出需精简文本：**1 份**。
- **评测基建与语料缺口（阻断当前全开放文本/组件在线实验）**：离线测高仅支持固定 `h2/p/image` 字符串，尚不支持动态生成文本与 7 种 React 组件的真实 DOM 测高（需接真实 `<Measurer>`）；且 `fresh-scifact` 摘要已 100% 写入初稿段落，无未用原文细节供无幻觉扩写。

---

## 5. 可归因在线实验夹具与本地桩核验（未运行付费调用）

- 已新建 `scripts/benchmarks/card-recovery-semantic-control.mjs`，基于第 1 步负面结论将在线实验切换至语义动作（瞄准 `SplitMerge-B60` 为 `0/4` 的 `sfshot` 图缺口 4 稿），严格固定首轮输入、`feedbackMode='none'`、`C OFF`、5 轮/2 轮停滞规则与生产 `vetImage`。
- **本地桩核验结果**（`evals/benchmarks/card-recovery-v1.2/semantic-control-stub.json`，0 付费调用）：
  - 4/4 稿首轮序列化请求 SHA-256 **100% 逐字节一致**、零提示/替代建议/反馈泄漏；
  - `semantic_invalid_stub`（跨章插图 + 编造图注/假图 ID）4/4 被生产 `vetImage` 拦截（`补丁被拒绝`），状态零污染；
  - `CARD_RECOVERY_PAID=yes` 付费门禁实测有效（`paidGateBlocked: true`）；
  - **关键排雷发现**：`layout_only_stub` 在生产 `runAgent` 内不调 `insertImage`，仅靠 `font 30` 使首章变薄、触发 `runner.ts:210` 收尾 `fillWithShots` 即达标 **2/4**——未来在线对照必须将该收尾钩子在对照臂间严格对齐，否则会产生归因混淆。

---

## 6. 回归结果、主要局限与跨项目迁移

- **回归全通过**：`tsc --noEmit`（Web + Shared）0 错误；Vitest 全量 **18 文件 100/100 通过**（含新增 `scripts/benchmarks/__tests__/card-recovery-v1.2.spec.ts` 5 项单测）。
- **最主要局限**：`SplitMerge` 需从等预算 `B=20` 升至 `B=60` 才能 14/14 全解（生产落地应缓存同字号 DOM 块高，将真实 DOM 测高封顶在 ≤ 9 次）；`sfshot` 单张占位 SVG 与全量入稿摘要无法替代真实多图语义文章评测。
- **可迁移至 Python 修图项目的结论**：
  1. **「先建确定性复合算子，再问模型价值」**：参数空间内看似非贪心的多步联动（如修图中先压高光再提阴影/调色温），应先用有界确定性复合算子排雷，避免把组合搜索误判为模型不可约价值；
  2. **隐藏后处理钩子的本地桩排雷**：与 `runner.ts:210` 收尾自动补图同理，修图管线的自动白平衡/锐化/色域裁切必须在对照臂间严格对齐，防止归因混淆；
  3. **不可约价值的唯一边界**：仅当任务落入语义理解/内容级决策（超越可计算目标函数与参数网格的硬天花板）时，模型决策才可能具备不可约价值。
- **仅依赖卡片排版语义的结论**：`paginate.ts` `buildGroups` 4 块原子组锁、前向/后向 `p break + h2 join` 拆组机制、`vetImage` 章节 `sources` 对账与 `groundedCaption` 溯源校验。

---

## 7. 报告路径与复现命令（明确已跑 / 未跑）

- **主报告**：`evals/benchmarks/card-recovery-v1.2/README.md`
- **本摘要文件**：`evals/benchmarks/card-recovery-v1.2/HANDOFF.md`
- **支撑数据**：同目录下 `v1.1-snapshot.json`、`split-merge-summary.json`、`pagination-required-per-deck.json`、`fresh-unresolved-semantic-audit.json`、`semantic-control-stub.json`、`traces.json`。
- **已跑且全通过（退出码 0）**：
  ```powershell
  node scripts/benchmarks/card-recovery-v1.2.mjs
  node scripts/benchmarks/card-recovery-semantic-control.mjs
  node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
  node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json --noEmit
  node node_modules/vitest/vitest.mjs run
  ```
- **明确未跑**：任何付费在线模型调用（需授权后设置 `$env:CARD_RECOVERY_PAID='yes'` 再运行 `--live deepseek-flash --max-calls 24`）；以及接入真实浏览器 React `<Measurer>` 动态组件测高的文本/组件在线实验。

---

## 8. 下一轮唯一最值得验证的假设

> **在接入真实 React `<Measurer>` 动态测高与「含未用原文细节 + 多张真实候选截图」的文章评测集上，针对 `SplitMerge-B60`（含同条件收尾自动补图）仍 0% 可解的内容级失衡稿件，开放生产 `revise_blocks` 语义编辑（删短溢出段、补齐组件、语义选图与溯源图注）的模型方案，能否在严格满足原文事实忠实度与 `vetImage`/`copyIssues` 硬约束的前提下，取得显著高于确定性参数搜索天花板（0%）的整题达标率。**
