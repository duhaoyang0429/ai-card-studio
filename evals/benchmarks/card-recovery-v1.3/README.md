# 卡片智能体 1.3 轮实验与交付报告｜语义选图确认卡

2026-12-13 · AI Card Studio · 保留用户全部现有工作区改动及冻结目录 [card-recovery](../card-recovery/)、[card-recovery-v1.1](../card-recovery-v1.1/)、[card-recovery-v1.2](../card-recovery-v1.2/) 零修改，未提交、未推送。

**核心结论**
1. **归因混淆已消除（硬前置完成）**：在 [runner.ts](../../../apps/web/src/agent/runner.ts) 为 `settle()` 收尾的 `fillWithShots` 新增开关 `settleFillWithShots?: boolean`（生产默认 `true` 零破坏，对照实验设为 `false` 严格对齐 `SplitMerge`）。在 1.2 轮冻结的 4 份 `sfshot` 稿件上，本地桩先复现了 `settleFillWithShots=true` 时的 `2/4` 白捡混淆，关闭后严格归零至 **`0/4`**（`imageGapClosed=0/4`），首轮请求 SHA-256 `4/4` 逐字节一致（见 [settle-confound-fix.json](settle-confound-fix.json)）。
2. **语义选图确认卡已接入真实产品路径（fail-closed）**：新增共享 grounding 差异分析核心 [semantic-confirm.ts](../../../packages/shared/src/semantic-confirm.ts)，并在 [agent.ts](../../../packages/shared/src/types/agent.ts)、[runner.ts](../../../apps/web/src/agent/runner.ts)、[useAgent.ts](../../../apps/web/src/agent/useAgent.ts)、[AgentStatus.tsx](../../../apps/web/src/components/studio/AgentStatus.tsx) 与 [CardStudio.tsx](../../../apps/web/src/components/CardStudio.tsx) 落盘真实交互通道：模型提议 `insert image`（及 `imageGap > 0` 下的内容改删）→ dry-run 执行生产 `vetImage`/`structureViolation`/`groundedCaption` 校验并结构化标记 `image_selection`、`caption`、`dropped_content`、`hallucination`、`warnings` 与中文 `summary_lines` → 确认前零副作用（不入自动保存/撤销栈/`aiSnapshot`）→ 校验 `checkpointKey` 防覆盖用户手改与单调 `runId` 防旧回调 → 用户确认后才 `applyPatches(..., { tentative: true })` + `measure()` + `commitTentative()` 落盘；拒绝或取消即停、零写入。
3. **离线三臂（+遗漏安全臂）与在线受控 DeepSeek Flash 验证结果**：在冻结的 6 稿多候选语义选图任务集（[frozen-taskset-v1.3.json](frozen-taskset-v1.3.json)）上，确定性 `SplitMerge-B60` 为 **`0/6`（0%）**，离线理想桩经确认卡为 **`6/6`（100%）**，非法语义桩 `0/6`（`12/12` 次提议全在确认前被 grounding 阻断），删段遗漏桩 `0/6`（`6/6` 被 `dropped_content` 标记警告并由确认卡拒绝、零写入）；**在线真实 DeepSeek Flash 经确认卡在全量 6 稿上达到 `4/6`（66.7%）产品与严格语义双通过**（`msel-01/02/04/06`），**0 幻觉图注、0 错章配图、0 删减原文、0 未确认副作用**。未通过的 `msel-03` 与 `msel-05` 并非选错图（模型 6/6 首轮即选对目标图与目标段），而是模型两轮均低估英文字符数导致图注超出 40 字上限（`42/40`、`47/40`），被 fail-closed 的 grounding 校验如实阻断（零放水）。

---

## 1 · 源码快照与产物清单

- 开工前基线快照（68 文件，100% 校验吻合 `policy-v1.1.json`，确保可重建）：[v1.2-pre-edit-snapshot.json](v1.2-pre-edit-snapshot.json)（`bundleSha256 = 0bcb0a029b688c2b58252bf11f101f9f04be87741613af329afac886f23d78f7`）
- 改造后 1.3 指纹（73 文件，修改 6 个生产文件、新增 5 个文件）：[after-v1.3-fingerprint.json](after-v1.3-fingerprint.json)（`bundleSha256 = 58dab24f340f91114c14e76aa966b83ba4c56dfffb2b4f4a06c9c16259df5f59`）
- `settle()` 归因混淆修复证据：[settle-confound-fix.json](settle-confound-fix.json)
- 冻结多候选选图任务集与判据：[frozen-taskset-v1.3.json](frozen-taskset-v1.3.json)（`taskSetSha256 = 4c2992fd2653a62edd33daa7ddb2ee45d553376df94b039f1657a5b9d64c2bfe`）
- 离线四臂对照产物（0 付费）：[offline-arms-v1.3.json](offline-arms-v1.3.json)
- 在线 DeepSeek Flash 3 稿 smoke：[online-smoke3-deepseek-flash.json](online-smoke3-deepseek-flash.json)（`newRequests = 5`，`7,046` prompt + `455` completion tokens，按 token 约 `0.0155` 元 / 按参考单价 `0.018` 元/次约 `0.090` 元）
- 在线 DeepSeek Flash 全量 6 稿：[online-full6-deepseek-flash.json](online-full6-deepseek-flash.json)（`newRequests = 11`，`15,674` prompt + `1,114` completion tokens，按 token 约 `0.0347` 元 / 按参考单价约 `0.198` 元；**累计在线 `16` 次 ≤ 硬上限 `24`，累计估算 `0.050` 元（按 token）/ `0.288` 元（按旧参考单价）**）
- 旧 `SplitMerge` 零退化核验（153 稿 × 5 预算逐项逐字节一致）：[legacy-split-merge-zero-regression.json](legacy-split-merge-zero-regression.json)
- 新增回归测试：[semantic-confirm-card.spec.ts](../../../apps/web/src/agent/__tests__/semantic-confirm-card.spec.ts)

---

## 2 · Grounding 差异摘要结构与三类标记效果

[semantic-confirm.ts](../../../packages/shared/src/semantic-confirm.ts) 中的 `buildSemanticImageDiff(beforeBlocks, patches, source)` 采用纯函数 dry-run（复用生产 `applyPatches`/`vetImage`/`structureViolation`/`groundedCaption`/`isShot`，零副作用），显式输出：

| 字段 | 职责与检查项 | 异常处置 |
| --- | --- | --- |
| `image_selection` | 记录 `imageId`、`anchorBlockId`、原文所属节 `imageUnit`、目标章 `h2.sources`、`chapterMatched`、`isValidShot`、`duplicate`、`adjacentToImage` | 假图/小图/跨章/重复/相邻全部进入 `hallucination` 与 `warnings`，置 `blockedByGrounding = true` |
| `caption` | 检查 `length <= 40`、复用 `groundedCaption` 并抽出 `ungroundedTokens`（原文缺失的英文词/数字/引号词） | 超长或含无依据词即进入 `hallucination`（`ungrounded_caption`）与 `warnings`，阻断默认放行（不再仅清空放行） |
| `dropped_content` | 对标修图 1.3 `dropped_steps`：检测 `remove` 块及大幅删字（<70%）或丢失关键数字/英文词的 `replace` | 进入 `warnings`（"遗漏内容警告……请确认是否允许省略"）并置 `defaultAllowable = false`；删 `h2` 直接归入 `structure_violation` 阻断 |
| `hallucination` | 统一汇总 5 类阻断风险：`fake_or_invalid_image` / `cross_chapter_image` / `duplicate_or_adjacent_image` / `ungrounded_caption` / `structure_violation` | 只要非空即 `blockedByGrounding = true`、`canConfirm = false`，在确认卡弹窗前直接拦下 |
| `summary_lines` | 生成面向人工把关的中文摘要（插图提议 + 章节匹配 + 图注溯源 + 伴随排版 + 遗漏检查 + 风险提示） | 直接渲染于 `SemanticConfirmCard` 供用户核对 |

---

## 3 · 冻结多候选语义选图任务集与语料边界

由 [card-recovery-v1.3-fixtures.mjs](../../../scripts/benchmarks/card-recovery-v1.3-fixtures.mjs) 基于 BeIR SciFact `corpus.json` 确定性构造 6 稿（3 稿直接升级 1.2 冻结 `sfshot` 为同章多候选，3 稿取自 `sf4`/`sf5` 覆盖同章 + 邻章/跨章多候选），每稿配备 **3 张可用候选图 + 1 张 120×120 非截图小图**：
- 候选 0（故意排首位以击败朴素首图规则）：同章无图说干扰图（`alt: ''`，呈现为`（原文没给图说）`）；
- 候选 1：目标章目标段对应图（`alt` 原文摘自目标段）；
- 候选 2：同章另一段落图（`msel-01..03`）或邻章/跨章干扰图（`msel-04..06`）；
- 小图：`120×120` 装饰图标（被 `isShot` 过滤）。

**判据（实现前冻结）**：
- 主判据：模型提议 → `buildSemanticImageDiff`（`vetImage` + `structureViolation` + `groundedCaption` + `dropped_content`）→ 确认卡放行 → 真实无头 Edge DOM 测高（含 `<figcaption class="b-cap">` 真实图注高度）→ 确认后纯 `{font, setBreak}` 确定性 `SplitMerge`（禁止未确认二次自动补图）→ `isRevisionDone = true` 且 0 幻觉图注、0 错章配图、0 删减原文、0 未确认副作用。
- 严格语义匹配：所选图必须是有原文图说的候选（非无图说干扰图），插在其对应段落之后，且带非空溯源图注（≤40 字）。

**如实记录语料限制**：BeIR SciFact 仅为纯文本生物医学摘要，无真实光栅截图；候选图为携带原文段落摘录 `alt` 的合成 SVG 占位（与 AI Card Studio 生产 `article-context.ts`「纯文本模型看不到像素、凭章节号与原文图说选图」一致）。因此本评测检验的是**基于文本图说的多候选语义选图、段落对齐与溯源图注生成**，**不**覆盖图像像素级视觉理解。

---

## 4 · 离线与在线全臂对照表

| 臂名 | 模式 | 产品主判据通过 | 严格语义匹配 | 图缺口消除 | 幻觉图注 | 错章配图 | 删减原文 | 未确认副作用 | `newRequests` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `deterministic_split_merge` | `SplitMerge-B60`（离线对照） | `0 / 6` | `0 / 6` | `0 / 6` | `0` | `0` | `0` | `0` | `0` |
| `semantic_confirm_ideal_stub` | 确认卡通道（理想桩，离线） | **`6 / 6`** | **`6 / 6`** | **`6 / 6`** | `0` | `0` | `0` | `0` | `0` |
| `semantic_invalid_stub` | 跨章+编造图注+假ID+小图（离线） | `0 / 6` | `0 / 6` | `0 / 6` | `0` | `0` | `0` | `0` | `0` |
| `semantic_drop_content_stub` | 合法图+删正文段（离线安全臂） | `0 / 6` | `0 / 6` | `0 / 6` | `0` | `0` | `0` | `0` | `0` |
| `live-deepseek-flash`（smoke 3） | 真实 DeepSeek Flash + 确认卡 | **`3 / 3`** | **`3 / 3`** | **`3 / 3`** | `0` | `0` | `0` | `0` | `5` |
| `live-deepseek-flash`（full 6） | 真实 DeepSeek Flash + 确认卡 | **`4 / 6`** | **`4 / 6`** | **`4 / 6`** | `0` | `0` | `0` | `0` | `11` |

### 在线全量 6 稿逐稿成败明细（DeepSeek Flash）

| 稿件 | 候选模式 | 选图 & 锚点（期望） | 最终图注（字数） | 轮次轨迹 | 结果 |
| --- | --- | --- | --- | --- | --- |
| `msel-01` | 同章多候选 | `msel-01-target` @ `p0-1`（匹配） | `predict c-Myc target binding sites` (34/40) | R1 图注 71 字被阻断 → R2 缩至 34 字确认放行 → `30px` 归零 | **通过** |
| `msel-02` | 同章多候选 | `msel-02-target` @ `p0-0`（匹配） | `regulate NPY and AgRP expression` (32/40) | R1 图注 41 字被阻断 → R2 缩至 32 字确认放行 → `34px + h2:join,p2-1:break` 归零 | **通过** |
| `msel-03` | 同章多候选 | R1/R2 均选 `msel-03-target` @ `p0-1` | （阻断未落盘） | R1 图注 47 字被阻断 → R2 写 42 字（模型自称 39 字）仍超 40 字上限被阻断，零写入 | **未通过（grounding_blocked）** |
| `msel-04` | 同章+跨章 | `msel-04-target` @ `p0-1`（匹配） | `The coarse-graining procedure is general` (40/40) | R1 一次通过确认放行 → `36px + h1:join` 归零 | **通过** |
| `msel-05` | 同章+跨章 | R1/R2 均选 `msel-05-target` @ `p1-0` | （阻断未落盘） | R1 图注 63 字被阻断 → R2 缩至 47 字仍超 40 字上限被阻断，零写入 | **未通过（grounding_blocked）** |
| `msel-06` | 同章+跨章 | `msel-06-target` @ `p2-1`（匹配） | `self-report questions` (21/40) | R1 图注 66 字被阻断 → R2 缩至 21 字确认放行 → `30px` 归零 | **通过** |

> 关键洞察：真实 DeepSeek Flash 在 **6/6（100%）** 稿件上首轮即选对了正确的候选图与对应段落，0 次选无图说干扰图、0 次跨章、0 次编造原文外术语、0 次删改原文；全部 7 次 grounding 阻断（含 `msel-03`/`msel-05` 最终未过）全部来自**大模型英文字符计数误差导致超 40 字硬上限**。fail-closed 机制宁可拒绝也不放宽 `CAPTION_MAX=40` 约束。

---

## 5 · 复现命令

```powershell
Set-Location 'D:\面试项目\xhs-ai-creator-main'

# 1. 构建共享包、类型检查与全量 Vitest 回归
Set-Location packages/shared; npm run build; Set-Location ../..
node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit
node node_modules/vitest/vitest.mjs run

# 2. 旧 SplitMerge 零退化核验（153 稿 x 5 预算逐字节一致）
node scripts/benchmarks/card-recovery-v1.3-verify-legacy.mjs

# 3. 冻结多候选选图任务集 + 离线四臂对照（0 付费）
node scripts/benchmarks/card-recovery-v1.3-fixtures.mjs
node scripts/benchmarks/card-recovery-v1.3.mjs

# 4. React 编辑器适配器真实浏览器检查
node scripts/benchmarks/editor-adapter-browser-check.mjs

# 5. 受控在线 DeepSeek Flash 探针（需显式开启付费门禁，--max-calls <= 24）
# $env:CARD_RECOVERY_PAID = 'yes'
# try {
#   node scripts/benchmarks/card-recovery-v1.3.mjs --live deepseek-flash --smoke 3 --max-calls 6
#   node scripts/benchmarks/card-recovery-v1.3.mjs --live deepseek-flash --max-calls 14
# } finally {
#   Remove-Item Env:CARD_RECOVERY_PAID -ErrorAction SilentlyContinue
# }
```
