# 第一阶段 1.2 轮报告｜先拆再并与语义动作：模型决策的不可约价值

2026-12-13 · AI Card Studio · 全程离线（新增付费模型调用 0 次，费用 0 元）。保留用户全部现有工作区改动及冻结目录 [card-recovery](../card-recovery/)、[card-recovery-v1.1](../card-recovery-v1.1/) 零修改，未提交、未推送。

**核心结论（如实记录负面结论）**
1. **关键前问题已获确定性正面回答——在 `{font, setBreak, finish}` 排版参数空间内，模型确实没有不可约决策价值**：在 [policy-v1.1.json](../card-recovery-v1.1/policy-v1.1.json) 冻结的 3 个数据集（`diag-dev`、`diag-holdout`、`fresh-scifact`）上，确定性「拆组-合并」复合算子 `SplitMerge-B60`（零模型调用、零内容破坏、零初始合格退化）**14/14（100%）全解** `pagination_required_solvable` 分层全部稿件（覆盖 1.1 轮所有 13 份被贪心策略漏解的「先拆再并」稿及 1 份 `Joint-B20` 稿），同时 **24/24（100%）全解** `font_only_solvable` 稿件，单稿耗时 0.5–4 ms、总排版次数 13–60 次。事后深探还在 `fresh-scifact` 原 `unresolved_in_bounded_grid` 的 30 份非图缺口稿中额外检出 3 份更深层 `1p(h4)/2p` 确定性解。因此，**多步非贪心分页仍可确定性求解，排版参数空间内不值得调用大模型**。
2. **产品协议已支持绝大多数语义动作，但当前评测基准存在两点明确前置缺口**：核对 [tools.ts](../../../apps/server/src/llm/tools.ts)、[patches.ts](../../../packages/shared/src/patches.ts)、[runner.ts](../../../apps/web/src/agent/runner.ts) 与 [useAgent.ts](../../../apps/web/src/agent/useAgent.ts) 后确认，生产 `revise_blocks` 已原生支持插原文截图、删图、改/删/插段落及全部 7 种组件补齐，并受 `vetImage`/`structureViolation` 硬约束保护。但面向剩余 **28/60 份**真正触及排版参数天花板的 `fresh-scifact` 稿件（含 24 份需扩写/加组件的偏空章），当前离线评测尚缺：(a) 动态文本/React 组件的真实 DOM 测高接入，以及 (b) 含未用原文细节的多段真实语料与事实忠实度校验器（SciFact 摘要已 100% 写入初稿段落，无多余原文供无幻觉扩写）。
3. **语义动作可归因在线夹具已就绪并经本地桩逐字节核验（在线未测，0 付费调用）**：新建 [card-recovery-semantic-control.mjs](../../../scripts/benchmarks/card-recovery-semantic-control.mjs)，对准 `SplitMerge-B60` 0/4 失败的 `sfshot` 图缺口分层，经本地桩验证 4/4 稿首轮请求 SHA-256 逐字节一致、`vetImage` 拦截非法跨章插图与编造图注、`CARD_RECOVERY_PAID=yes` 付费门禁生效；同时通过实跑暴露出一个高价值混淆点——生产 `runner.ts:210` 在 `settle()` 收尾会再执行一次 `fillWithShots`，使 `layout_only_stub` 仅靠 `font 30` 触发收尾自动补图即解掉 2/4 稿，未来在线对照必须将该收尾钩子纳入同条件控制。

---

## 1 · 基线快照与工作区保护

开工前已将 [policy-v1.1.json](../card-recovery-v1.1/policy-v1.1.json) 记载的全部 40 个源码与基准脚本（`shared`、`layout`、`runner.ts`/`font-recovery.ts`/`repair-memory.ts`/`useAgent.ts`/`useDeckEditor.ts`/`EditorPage.tsx` 及全部 v1.1 夹具）完整快照至 [v1.1-snapshot.json](v1.1-snapshot.json)，逐文件校验 SHA-256 与 `policy-v1.1.json` 100% 吻合。

- 原目录 [evals/benchmarks/card-recovery/](../card-recovery/) 与 [evals/benchmarks/card-recovery-v1.1/](../card-recovery-v1.1/) 零修改。
- 生产代码（`packages/shared/`、`apps/web/src/`、`apps/server/src/`）零修改。
- 本轮全部新增代码与产物位于 [card-recovery-split-merge.mjs](../../../scripts/benchmarks/card-recovery-split-merge.mjs)、[card-recovery-v1.2.mjs](../../../scripts/benchmarks/card-recovery-v1.2.mjs)、[card-recovery-semantic-control.mjs](../../../scripts/benchmarks/card-recovery-semantic-control.mjs)、[card-recovery-v1.2.spec.ts](../../../scripts/benchmarks/__tests__/card-recovery-v1.2.spec.ts) 与独立目录 [evals/benchmarks/card-recovery-v1.2/](.)。

---

## 2 · 离线第一步：确定性「拆组-合并」复合算子（`SplitMerge`）

### 2.1 算子设计与预算口径

`apps/web/src/layout/paginate.ts` 中 `buildGroups()`（第 95 行）把每个 `h2` 标题与紧随其后的最多 3 个非标题块绑定为不可拆分的原子组；且第 78 行规定紧跟 `h2`/`h3` 的段落与图片不响应 `breakHint='break'`。因此单步 `h2=join` 往往因整组过高而无法并入前页，单步 `p=break` 又会短暂拉差 `layoutScore`，导致贪心启发式（`Joint-B20`）漏解。

[card-recovery-split-merge.mjs](../../../scripts/benchmarks/card-recovery-split-merge.mjs) 实现完全通用、零窥探见证解的确定性复合算子 `SplitMerge`：
- 仅依据块流章节结构与初测体检报告中的问题页（`thinPages`/`overflowPages`）分层生成结构候选：
  - Step 0（通用模式）：纯字号方向性邻域搜索（兼容全部 `font_only_solvable`）；
  - Tier 1：单章内部 `h2=join`（参考 `font-recovery.ts` 非单调装箱特性，对 `±2/±4` 双向交错试排）；
  - Tier 2：核心「拆组-合并」复合动作——每章首个合法拆组段落 `p`（打破 `buildGroups` 4 块锁）× 相邻单章 `h2=join`（含前向拆后组并前页、后向拆前组喂后页）；
  - Tier 3：主拆组段落 `p` × 相邻双章 `h2=join` 组合；
  - Tier 4–6：多章 `h2=join` 与次级段落拆点兜底。
- **严格同口径核算**：`totalLayouts = regularMeasures + candidatePreviews`（`regularMeasures` 含初测、自动补图试排及命中后的提交复测 `commitReMeasures`），硬断言永不超预算；同时测试与 v1.1 等预算的 `B=20` 及明确标注的更高预算 `B=40 / 60 / 80 / 160`。

### 2.2 全数据集分预算汇总（对比 1.1 轮 `Joint-B20`）

| 数据集 | 策略 | 新达标 / 初未达标 | 仅字号类 | 需改分页类 | 原未检出新增 | 常规测量(提交复测) | 候选试排 | 总排版 | 均摊/未达标稿 | 模型调用 | 耗时 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `diag-dev` (60) | *v1.1 `Joint-B20` (对照)* | *10/57* | *10/10* | *0/2* | *0/45* | *70 (10)* | *784* | *854* | *14.93* | *0* | *39.35* |
| `diag-dev` (60) | `SplitMerge-B20`（等预算） | 10/57 | 10/10 | 0/2 | 0/45 | 70 (10) | 869 | 939 | 16.42 | 0 | 58.39 |
| `diag-dev` (60) | `SplitMerge-B40`（高预算） | **12/57** | **10/10** | **2/2** | 0/45 | 72 (12) | 1,784 | 1,856 | 32.51 | 0 | 59.26 |
| `diag-dev` (60) | `SplitMerge-B60`（高预算） | **12/57** | **10/10** | **2/2** | 0/45 | 72 (12) | 2,684 | 2,756 | 48.30 | 0 | 91.18 |
| `diag-holdout` (33) | *v1.1 `Joint-B20` (对照)* | *2/33* | *2/2* | *0/2* | *0/29* | *35 (2)* | *518* | *553* | *16.76* | *0* | *17.35* |
| `diag-holdout` (33) | `SplitMerge-B20`（等预算） | 2/33 | 2/2 | 0/2 | 0/29 | 35 (2) | 568 | 603 | 18.27 | 0 | 18.69 |
| `diag-holdout` (33) | `SplitMerge-B40`（高预算） | **4/33** | **2/2** | **2/2** | 0/29 | 37 (4) | 1,180 | 1,217 | 36.88 | 0 | 36.02 |
| `diag-holdout` (33) | `SplitMerge-B60`（高预算） | **4/33** | **2/2** | **2/2** | 0/29 | 37 (4) | 1,760 | 1,797 | 54.45 | 0 | 61.06 |
| `fresh-scifact` (60) | *v1.1 `Joint-B20` (对照)* | *13/56* | *12/12* | *1/10* | *0/34* | *74 (13)* | *802* | *876* | *15.57* | *0* | *56.55* |
| `fresh-scifact` (60) | `SplitMerge-B20`（等预算） | 13/56 | 12/12 | 1/10 | 0/34 | 74 (13) | 829 | 903 | 16.05 | 0 | 75.88 |
| `fresh-scifact` (60) | `SplitMerge-B40`（高预算） | 19/56 | 12/12 | 7/10 | 0/34 | 80 (19) | 1,624 | 1,704 | 30.36 | 0 | 88.52 |
| `fresh-scifact` (60) | `SplitMerge-B60`（高预算） | **22/56** | **12/12** | **10/10** | 0/34 | 83 (22) | 2,351 | 2,434 | 43.39 | 0 | 118.61 |

> 注：所有预算档位在全部 153 份稿件上均保持 `damaged = 0`、`degraded = 0`、`modelCalls = 0`；完整 `B=80/160` 明细见 [split-merge-summary.json](split-merge-summary.json)。在浏览器真实运行中，同一字号下改变 `breakHint` 不改变任何块高，实际 DOM 测高至多 9 档字号，其余均为纯内存 `paginate()`（< 0.1 ms/次）；上表仍按 1.1 轮口径将每次试排严格计入 `totalLayouts`。

### 2.3 全部 14 份 `pagination_required_solvable` 稿件逐稿成败与成本表

| # | 数据集 | 稿件 ID | v1.1 子层 | `Joint-B20` | `SM-B20` | `SM-B40` | `SM-B60` | `SMOnly-B60` | 命中解（字号 + hints） | 命中类型 |
| ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `diag-dev` | `bergn8/nthhl8/xs3vwv` | `break@36` | FAIL(19) | FAIL(19) | **OK(23)** | **OK(23)** | **OK(15)** | `36px`, `p1-1-0:break, h1:join` | 前向拆组-合并 |
| 2 | `diag-dev` | `fuse29/dpyhv1/uqizfj` | `joint` | FAIL(19) | FAIL(19) | **OK(32)** | **OK(32)** | **OK(24)** | `46px`, `p1-1-0:break, h1:join` | 前向拆组-合并 |
| 3 | `diag-holdout` | `o7cinb/ljfbdg/5ce3m0` | `joint` | FAIL(19) | FAIL(19) | **OK(33)** | **OK(33)** | **OK(25)** | `32px`, `p0-1-0:break, h1:join` | 后向拆组-合并 |
| 4 | `diag-holdout` | `z5v4wb/vca8vz/l5cmuf` | `break@36` | FAIL(11) | FAIL(19) | **OK(39)** | **OK(39)** | **OK(31)** | `36px`, `p0-1-0:break, h1:join` | 后向拆组-合并 |
| 5 | `fresh-scifact` | `sf4:285794/21793890/12100963/10482574` | `joint` | FAIL(19) | FAIL(19) | FAIL(39) | **OK(60)** | **OK(52)** | `30px`, `p1-1:break, h1:join, h2:join` | 双章拆组-合并 |
| 6 | `fresh-scifact` | `sf4:53779698/21866916/5094468/34854444` | `joint` | FAIL(19) | FAIL(19) | **OK(30)** | **OK(30)** | **OK(22)** | `34px`, `p1-1:break, h1:join` | 前向拆组-合并 |
| 7 | `fresh-scifact` | `sf4:19482914/1122198/32927401/19522248` | `joint` | FAIL(19) | FAIL(19) | **OK(40)** | **OK(40)** | **OK(32)** | `30px`, `p2-1:break, h2:join` | 前向拆组-合并 |
| 8 | `fresh-scifact` | `sf4:84580585/70895396/8610932/4926049` | `joint` | FAIL(19) | FAIL(19) | FAIL(39) | **OK(60)** | **OK(52)** | `30px`, `p1-1:break, h1:join, h2:join` | 双章拆组-合并 |
| 9 | `fresh-scifact` | `sf4:42421723/18321590/31962403/35087728` | `break@36` | FAIL(12) | FAIL(19) | FAIL(39) | **OK(47)** | **OK(39)** | `36px`, `p1-1:break, h2:join` | 后向拆组-合并 |
| 10 | `fresh-scifact` | `sfimg:6690087/2587396/5339554` | `joint` | FAIL(19) | FAIL(19) | **OK(25)** | **OK(25)** | **OK(17)** | `32px`, `p1-1:break, h1:join` | 前向拆组-合并 |
| 11 | `fresh-scifact` | `sfimg:24211561/406733/8446324` | `joint` | FAIL(19) | FAIL(19) | **OK(26)** | **OK(26)** | **OK(18)** | `30px`, `p1-1:break, h1:join` | 前向拆组-合并 |
| 12 | `fresh-scifact` | `sfimg:24863571/21855837/23237995` | `joint` | FAIL(19) | FAIL(19) | **OK(26)** | **OK(26)** | **OK(18)** | `30px`, `p1-1:break, h1:join` | 前向拆组-合并 |
| 13 | `fresh-scifact` | `sfimg:13106686/28006126/8411251` | `joint` | FAIL(18) | FAIL(19) | **OK(28)** | **OK(28)** | **OK(20)** | `30px`, `p1-1:break, h1:join` | 前向拆组-合并 |
| 14 | `fresh-scifact` | `sfimg:20707861/4784069/19511011` | `joint` | **OK(14)** | **OK(13)** | **OK(13)** | **OK(13)** | **OK(5)** | `34px`, `h1:join` | 单章合并 |

- **逐稿成败统计**：`SM-B20` = 1/14，`SM-B40` = 11/14（78.6%），`SM-B60` = **14/14（100%）**；扣除 8 步纯字号前扫后的 `SMOnly-B60` 单稿仅需 **5–52 次**排版即可 14/14 全解。详见 [pagination-required-per-deck.json](pagination-required-per-deck.json)。

### 2.4 两条典型非贪心轨迹（来自 [traces.json](traces.json)）

1. **`sf4:285794/21793890/12100963/10482574`（4 章跨谷双合并 + 字号联合）**：
   - 初始（`36px`, `{}`）：`score = 19.75`，7 张，`fills = [0.569, 0.879, 0.405, 0.699, 0.502, 0.650]`，5 页偏空 `[0, 2, 3, 4, 5]`；
   - Step 55（`36px`, `{p1-1:break, h1:join, h2:join}`）：`score = 20.56`（**反比初始劣化**，全部 6 页偏空，任何贪心启发式都会在此放弃该分支）；
   - Step 56（`34px`, 同结构）：`score = 14.80`，6 张；
   - Step 57（`32px`, 同结构）：`score = 7.75`，5 张，`fills = [0.652, 0.493, 0.820, 0.949]`；
   - Step 58（`30px`, 同结构）：**`score = 0.00`、`done = true`**，4 张，`fills = [0.838, 0.953, 0.853]`；提交复测后共 `totalLayouts = 60`、0 次模型调用。
2. **`bergn8/nthhl8/xs3vwv`（3 章前向拆组-合并，`break@36`）**：
   - 初始（`36px`, `{}`）：`score = 11.34`，5 张，`fills = [0.913, 0.243, 0.786, 0.543]`；纯字号与单章 `h1:join`/`h2:join` 均无法达标（`h1` 被 `buildGroups` 锁成 `[h1, p1-0-0, p1-1-0]` 塞不进 `P1`）；
   - Step 21（`36px`, `{p1-1-0:break, h1:join}`）：**一步归零 `score = 0.00`、`done = true`**，4 张，`fills = [0.913, 0.786, 0.804]`；共 `totalLayouts = 23`（纯复合模式仅 15 次）、耗时 `0.7 ms`。

---

## 3 · 离线第二步：语义动作缺口清单（只审计产品代码，零修改）

### 3.1 当前产品许可动作与状态副作用审计

依据 [tools.ts](../../../apps/server/src/llm/tools.ts)、[patches.ts](../../../packages/shared/src/patches.ts)、[blocks.ts](../../../packages/shared/src/blocks.ts)、[runner.ts](../../../apps/web/src/agent/runner.ts)、[useAgent.ts](../../../apps/web/src/agent/useAgent.ts)、[useDeckEditor.ts](../../../apps/web/src/editor/useDeckEditor.ts) 与 [overlays.ts](../../../packages/shared/src/overlays.ts)：

| 语义能力 | 产品协议支持现状 | 硬校验 / 约束 | 自动保存 (`persist`) | 撤销历史 (`history`) | `aiSnapshot` 行为 |
| --- | --- | --- | --- | --- | --- |
| **插原文截图** | **已支持**：`revise_blocks op='insert'` (`kind:'image', imageId, text?`)；另 `fillWithShots` 自动对偏空无图页试排 | `vetImage`：必须为 `isShot` 原文图、全篇不重复、不相邻、章节 `sources` 匹配、`groundedCaption` ≤ 40 字且词数有原文依据 | 常规工具调用触发（800ms 防抖）；`fillWithShots` 离屏试排不触发，确认后 `commitTentative()` 触发 | `false`（不入撤销栈；仅 `applyDraft` 入 1 步） | 常规调用经 `adoptAiEdits` 更新；离屏试排不更新，确认后更新 |
| **插原文外新图 / 生图** | **不支持**（迭代工具无搜图/生图原语；`coverArt` 仅作用于封面且不在 `AGENT_TOOLS`） | — | — | — | — |
| **删图** | **已支持**：`revise_blocks op='remove'`（对 `image` 块） | 仅禁止删 `h2` | 触发 (`persist: true`) | `false` | 经 `adoptAiEdits` 移除该块记录 |
| **删改 / 扩写文本** | **已支持**：`revise_blocks op='replace'/'remove'/'insert'`（`p`/`quote`/`ul`/`ol`/`code` 及 `replace h2`） | `structureViolation`：禁删 `h2`、禁改 `h2/h3` 为非标题、禁段内写标题、禁 16 字前缀/`sameFacts` 重复；`copyIssues` 检 AI 腔（无正文事实忠实度硬校验） | 触发 (`persist: true`) | `false` | 经 `adoptAiEdits` 仅更新被改动块 |
| **组件补齐** | **已支持**：`revise_blocks op='insert'/'replace'/'remove'` 支持全部 7 种 `COMPONENT_KINDS`（`steps`/`stats`/`cards`/`callout`/`table`/`flow`/`chart`） | `tidyBlock` 限条目上限（如 `steps≤6`、`table≤8×4`），`chart` 非单数字自动降级 `stats`，`hasContent` 拦空组件 | 触发 (`persist: true`) | `false` | 经 `adoptAiEdits` 更新 |
| **分页意图** | **已支持**：`revise_blocks op='setBreak'`（`join`/`break`/`null`） | `image` 禁 `break`；`paginate.ts:78` 忽略紧跟 `h2/h3` 的 `break`；`RepairMemory` 拦首块 `join` 与同态重提 | 触发 (`persist: true`) | `false` | 经 `adoptAiEdits` 更新（`breakHint` 参与指纹） |
| **全稿参数** | **部分支持**：`adjust_settings` 仅开放 `fontSize`(30–46)、`imageScale`(60–100)、`targetCards`(3–14) | `clampSettings` 截断；未开放 `themeId`/`accentId`/`overlays`/`disabledBlockIds` | 触发 (`persist: true`) | `false` | 不修改 `aiSnapshot`（仅存 `cover`+`blocks`） |
| **封面修改** | **部分支持**：`revise_cover` 仅开放 `title`/`kicker`/`lead`/`chips`/`points`/`note`/`variant` | 未开放 `flow`/`facts`/`stats`/`imageId` | 触发 (`persist: true`) | `false` | 经 `adoptAiCover` 更新 |
| **删整章 / 跨章挪块 / 原子拆段** | **不支持**（`remove h2` 被拒；无 `move` 动作；拆段需 2 补丁且受 16 字去重限制） | 章节结构保护硬规则 | — | — | — |
| **末轮 Best-of-N 回退** | `runner.ts:201` `ctx.restore(best.checkpoint)` | 仅退回至本轮历史最低分检查点 | 触发 (`persist: true`，除非显式 `persist: false`) | `false` | 还原 `checkpointSnapshotsRef` 保存的旧 `aiSnapshot` |

### 3.2 `fresh-scifact` 34 份 `unresolved_in_bounded_grid` 稿件语义需求分布

详见 [fresh-unresolved-semantic-audit.json](fresh-unresolved-semantic-audit.json)，结合穷举深探（`0p/1p/2p break × 全部 interior h2 掩码 × 9 字号`）得到真实边界：

| 类别 | 稿件数（占 60 稿） | 代表特征与实证 | 所需动作 |
| --- | ---: | --- | --- |
| **深层多步分页仍可确定求解**（v1.1 网格漏检） | **3** (5.0%) | `sf5:29399239/...`（1p + `h2,h4 join` @30px）；`sf4:39048693/...`、`sf5:6077214/...`（2p + `h2 join` @40px/30px） | 扩展确定性搜索即可（无需模型） |
| **`imageGap > 0`（图缺口）** | **4** (6.7%) | `sfshot` 4 稿：其中 **2 稿**（`6532806`、`14566771`）在 `font 30` 后可由 `runner.ts:210` 收尾 `fillWithShots` 自动补图直接归零；**1 稿**（`22545779`）需显式 `insertImage` + `SplitMerge`；**1 稿**（`37249641`）插图后仍需文本/组件编辑 | `revise_blocks insert image`（其中 2 稿其实无需模型，1 稿需组合文本/组件） |
| **章节过空（无溢出，全字号/分页后仍含 `h2` 偏空页）** | **21** (35.0%) | 扣除上述 3 份深层分页解后，24 → 21 份；典型如 `sf5` 短章或短摘要章节 | 组件补齐（`callout`/`steps`/`stats`）或依据原文扩写 |
| **章节偏空 + 续页尾巴混合失衡** | **5** (8.3%) | 同一稿同时存在某章挤出短续页、另一章内容不足 | 删短溢出章 + 补齐/组件化偏空章 |
| **纯续页尾巴溢出（`continuation_spill`）** | **1** (1.7%) | 某章略超一页挤出短续页，纯缩字号会让其他页过空 | 精简该章段落文字收回一页 |

> **关键诚实边界**：虽然产品协议（`tools.ts`/`patches.ts`）已支持文本改写与 7 种组件补齐，但面向上述 27+1 份真正需要文本/组件编辑的稿件，当前离线评测系统尚不能直接跑严格可归因的文本/组件在线模型实验，原因有二：(1) 离线测高夹具仅预测固定 `h2/p/image` 字符串，尚不支持动态生成文本与 7 种 React 组件的真实 DOM 测高（需接入真实 `<Measurer>`）；(2) `fresh-scifact` 摘要已 100% 写入初稿段落，无未用原文细节供无幻觉扩写，且生产代码对正文 `replace/insert` 尚无自动事实忠实度校验器。

---

## 4 · 可归因在线实验夹具与本地桩核验（未运行付费调用）

基于第 1 步「确定性复合算子 14/14 全解多步分页」的结论，在线实验目标已切换至**语义动作**，新建独立夹具 [card-recovery-semantic-control.mjs](../../../scripts/benchmarks/card-recovery-semantic-control.mjs)，瞄准 `SplitMerge-B60` 为 `0/4` 的 `fresh-scifact` `image_gap_unfillable_by_font_break`（4 稿）：

- **严格固定项**：冻结 4 稿与原图源、生产 `runAgent` / `applyPatches`（原样启用 `vetImage` 与 `structureViolation`）/ `paginate` / `buildSnapshot` / `isRevisionDone`、`feedbackMode='none'`（零额外首轮提示、零替代建议、零反馈行）、`previewFont=undefined`（关闭 C）、5 轮上限与 `STALE_ROUNDS=2`、相同真实 DOM 测高。
- **唯一切换变量**：决策者（真实模型调用产品许可的语义+布局动作 vs 确定性复合算子）。
- **付费门禁**：未显式设置 `CARD_RECOVERY_PAID=yes` 时直接抛出 `Paid decisions disabled`（实测拦截成功，0 次网络/付费调用）。

### 本地桩核验结果（[semantic-control-stub.json](semantic-control-stub.json)，0 付费调用）

| 组别 | 达标 | 图缺口消除 | 总排版 | 模型/桩步数 | 关键核验结论 |
| --- | ---: | ---: | ---: | ---: | --- |
| `SplitMerge-B60`（确定性基线，仅第 0 轮补图） | 0/4 | 0/4 | 236 | 0 | 确认纯布局参数在无收尾补图时硬顶为 0/4 |
| `layout_only_stub`（走生产 `runAgent`，不调 `insertImage`） | **2/4** | **2/4** | 15 | 11（桩） | **捕获关键混淆**：`font 30` 使首章变薄后，触发 `runner.ts:210` 收尾 `fillWithShots` 自动补图达标！ |
| `semantic_invalid_stub`（跨章插图 + 编造图注/假图 ID） | 0/4 | 0/4 | 12 | 8（桩） | 4/4 首轮均被生产 `vetImage` 拒绝（`补丁被拒绝`），状态零污染 |
| `semantic_valid_stub`（合法 `insertImage` + 简单布局桩） | 2/4 | **4/4** | 18 | 12（桩） | 4/4 消除 `imageGap`；`6532806`/`14566771` 2 步归零；`22545779` 需接 `SplitMerge`（已离线证实插图后 28 次排版可解） |

- **首轮请求逐字节一致核验**：4/4 稿在全部 3 个桩之间 Round-1 序列化请求 SHA-256 **100% 逐字节一致**（`5294a8ff…` / `e867c65c…` / `39bb6cb0…` / `27a95f9b…`），且零泄漏 `当前统一字号`/`可检查 index=`/`近期操作：`。
- **未来取得授权后的运行命令（本轮未执行，默认禁止付费）**：

```powershell
$env:CARD_RECOVERY_PAID = 'yes'
try {
  node scripts/benchmarks/card-recovery-semantic-control.mjs --live deepseek-flash --max-calls 24
} finally {
  Remove-Item Env:CARD_RECOVERY_PAID
}
```

> 特别提醒：若未来要真正用 `sfshot` 做纯语义选图归因，需在对照基线中也对 `SplitMerge` 启用相同的「字号变化后收尾 `fillWithShots`」或改用多张真实语义候选图文章，否则 2/4 稿会归功于 `runner.ts:210` 的确定性补图而非模型语义决策。

---

## 5 · 回归核验、局限性与跨项目迁移

### 5.1 已跑与未跑命令清单

- **已跑并全部通过（退出码 `0`）**：
  ```powershell
  node scripts/benchmarks/card-recovery-v1.2.mjs
  node scripts/benchmarks/card-recovery-semantic-control.mjs
  node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
  node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json --noEmit
  node node_modules/vitest/vitest.mjs run
  ```
  - 类型检查：`apps/web` 与 `packages/shared` 均 **0 错误**。
  - Vitest 全量回归：**18 文件 100/100 通过**（含新增 [card-recovery-v1.2.spec.ts](../../../scripts/benchmarks/__tests__/card-recovery-v1.2.spec.ts) 5 项单测，及全部 1.1 轮中断/恢复/反馈控制单测）。
- **明确未跑**：任何真实付费 LLM 在线调用（`--live`）；以及完整浏览器 React `<Measurer>` 动态组件测高的文本/组件在线实验。

### 5.2 最主要局限

1. **预算换覆盖的权衡**：`SplitMerge` 在等预算 `B=20` 下仅解 1/14，升至 `B=40` 解 11/14、`B=60` 才 14/14 全解（虽在内存分页下仅 ~118 ms/60 稿且零模型费用，但若在真实浏览器中不缓存同字号 DOM 块高，60 次完整 DOM 渲染会有显著延迟；落地生产时应复用同字号块高缓存，把 DOM 测高封顶在 ≤ 9 次）。
2. **合成单图夹具无法代表真实语义选图/改稿**：`fresh-scifact` 的 `sfshot` 每稿只有 1 张单色占位 SVG，且抽象摘要已 100% 在正文中，尚不足以检验模型在「多张真实截图配对 + 忠实原文精简/组件化」上的真实不可约价值。

### 5.3 结论迁移性：卡片项目 vs Python 修图项目

- **可直接迁移到 Python 修图项目的通用原则**：
  1. **「先建确定性复合算子，再问模型价值」的排雷范式**：看似需要「非贪心多步规划」（先变差再变好）的参数组合问题，在低维离散参数空间内优先检验有界确定性复合算子（如修图中的「先降曝光/压高光再提阴影/调色温」联合搜索），常常能以毫秒级、零成本 100% 吸收掉表面上的“模型规划需求”，避免把可确定求解的组合搜索误判为模型不可约价值。
  2. **隐藏收尾钩子造成的归因混淆检查**：如同 `runner.ts:210` 收尾 `fillWithShots` 让不调语义动作的桩白捡 2/4 达标，修图管线里的后处理（自动白平衡/锐化/色域裁切）也必须在对照臂间严格对齐并通过本地桩实测排雷。
  3. **不可约价值的唯一落点判断**：只有当动作涉及**语义理解与内容级判断**（卡片中的图文语义配对、忠实原文精简与结构化组件改写；修图中的主体识别、局部审美取舍、风格意图与不可量化瑕疵判别），且现有可计算评分/参数网格存在硬天花板时，大模型决策才具备不可约价值。
- **仅依赖卡片排版语义、不可直接迁移的细节**：
  - `paginate.ts` `buildGroups` 的 4 块原子组锁、章节 `h2 join` / 段落 `p break` 的前向/后向拆组结构、`vetImage` 的章节 `sources` 对账与 `groundedCaption` 文本溯源规则，均强绑定卡片流式分页引擎与图文稿件结构。

---

## 6 · 下一轮唯一最值得验证的假设

> **唯一假设**：在接入真实 React `<Measurer>` 动态测高与「含未用原文细节和多张真实语义截图」的真实文章评测集上，面对 `SplitMerge-B60`（含收尾自动补图）仍 0% 可解的**内容级失衡稿件**（过长溢出续页、偏空章节、多候选图配对），开放产品原生 `revise_blocks` 语义编辑（删短段落、组件化补齐、语义选图+溯源图注）的模型方案，能否在不违反原文忠实度与 `vetImage`/`copyIssues` 硬约束的前提下，取得显著高于确定性参数搜索天花板（0%）的整题达标率。
