# 从开源工具到生产级 AI 卡片工作台：测试安全网、滑动上下文压缩、Context Data 数据飞轮与 Eval 排障全记录

跑通开源项目 [`yuyuanweb/xhs-ai-creator`](https://github.com/yuyuanweb/xhs-ai-creator) 的核心底座后，我围绕**工程测试安全网、上下文压缩与可观测性、Context Data 数据飞轮、MCP/GEO 闭环**以及**评估驱动排障**五个方向，对这个“长图文转视觉卡片 AI 工作台”（`AI Card Studio`）做了一轮完整的二次开发与实测迭代。

先说清楚边界：原开源基线（`47a8cc4`）本身已经搭好了一套很扎实的底座——包括浏览器离屏真实 DOM 测高与装箱分页、测高驱动的 ReAct 工具调用修版循环、`applyPatches` 补丁护栏，以及一套 8 工具的跨进程 MCP 同步机制。但在按生产级标准审视并实际高频使用后，原版暴露出四个典型的工程短板：
- **零自动化测试**：横跨 `packages/shared`、`apps/web`、`apps/server` 的 Monorepo 连 `test` 脚本都没有，动分页、补丁护栏或初稿清洗全靠肉眼点页面；
- **多轮修版上下文线性膨胀**：每轮都把完整 `LayoutSnapshot` 往 `messages[]` 里硬追加，5 轮累计超 7 万字符，且缺少耗时与 Token 可观测性；
- **人工精修数据白白流失**：数据库里其实同时存着 AI 初稿（`Deck.aiSnapshot`）和人工终稿（`blocks`），但改完就结束了，下次写同类长文照样犯老毛病；
- **通道割裂与评估缺位**：外部 MCP 吃不到历史精修偏好，导出 ZIP 只有纯 PNG 对搜索与 GEO 是黑盒，更缺少离线基准和真实 LLM A/B 评测，换模型或调策略全凭体感。

这篇文章按真实的 Git 演进时间线，完整复盘我是如何一步步补齐工程底座、在真实评测里踩出隐蔽 Bug 并完成排障闭环的。最终核心收益一览：

| 演进维度 | 改造前（开源基线 `47a8cc4`） | 改造后（最终版本 `fe24a52`） | 对应核心 Commit |
| :--- | :--- | :--- | :--- |
| **自动化安全网** | 零单元测试，重构核心算法无防回归保障 | 接入 Vitest，最终沉淀 **10 文件 / 44 项离线单测**（零 API Key，1.39s 全绿） | `b1bd225` → `fe24a52` |
| **上下文压缩与诊断** | 每轮全量追加快照，5 轮超 **70,661 字符**，无耗时/Token 监控 | 三段式确定性滑动压缩 + 编辑台诊断面板；5 轮总体积 **-58.3%**（第 5 轮 **-80.3%**，省 ~22,870 Token） | `ffa7870` |
| **Context Data 飞轮** | `aiSnapshot` 与人工终稿闲置，无 RAG 与偏好复用 | 人工定稿自动算 Edit Diff 沉淀 `StyleSample` + 向量/词法自适应混合 RAG + 1200 字防污染预算 | `26fa8b5` |
| **MCP 与 GEO 闭环** | 8 工具 MCP 吃不到飞轮；导出仅纯 PNG | MCP 扩至 **10 工具**打通飞轮读写 + `SKILL.md` 同步；零成本随包导出 `publish-meta.json`（含 JSON-LD） | `ed07ddc` |
| **多场景 Eval 与排障** | 无离线评估套件、无去偏 Judge、无实测 A/B | 6 场景离线评估（综合分 **95.1**，护栏 **19/19**）+ 位置交换去偏 Judge；真测抓出 URL 污染 Bug，飞轮命中 **0 → 2/2**、覆盖率 **62.2% → 100%** | `bfc563f` → `fe24a52` |

---

## 一、先铺安全网：吃透底座与 23 项零 Key 离线单测

接手项目后，我没有一上来就急着加 RAG 或改修版循环，而是先清理了基线推广素材（Commit `47a8cc4`），随后第一时间在 Monorepo 里接入 Vitest 补齐核心不变量的单元测试（Commit `b1bd225`）。

原因很现实：后续要大改 `apps/web/src/agent/runner.ts` 和 `apps/server/src/llm/agent.service.ts`，而原项目里最值钱的恰恰是一批确定性护栏代码——一旦重构时悄悄破坏了某条边界规则，靠人工点页面极难发现。

这一步零外部 API Key 补齐了 **4 组共 23 个基础单测**（随着后续特性推进，最终扩展至 **10 个文件 / 44 项单测**）：
1. **排版打分与文案体检**（`packages/shared/src/__tests__/layout.spec.ts`）：锁死 `layoutScore()` 的连续偏空缺口惩罚（`溢出×10 + 偏空×2 + 缺口深度×10 + 超限8 + 偏离目标2 + 图缺口×1`）、`isLayoutHealthy()` 二元达标条件与 `copyIssues()` AI 腔检查（豁免 `code` 块）；
2. **修版补丁防越权护栏**（`packages/shared/src/__tests__/patches.spec.ts`）：锁死禁删 `h2` 章节标题、60% 事实重叠（`sameFacts()`）防换壳重复组件、禁跨章节借图与相邻双图、图注超 40 字或含原文无依据实体时的幻觉清空，以及 `skipped[]` 精确报错回报；
3. **浏览器装箱分页算法**（`apps/web/src/layout/__tests__/paginate.spec.ts`）：锁死 `ATTACHES_UP` 图文原子组同页绑定、章节标题开新页、图片微缩防溢出（`SHRINK_MAX`）与偏空页合并；
4. **后端初稿清洗与漏章对账**（`apps/server/src/llm/__tests__/draft-blocks.spec.ts`）：锁死 `DraftBlocks.normalize()` 清洗、`uncovered()` 漏写核心节识别、补章 ID 防冲突及 `mergeChapters()` 按原文顺序插回。

有了这层 1 秒就能跑完的安全网，后面动核心上下文和检索链路心里就稳多了。

---

## 二、治上下文膨胀：三段式滑动窗口压缩与时延可观测性

搭好安全网后，第一个动手治理的是修版 Agent 的上下文体积与可观测性问题（Commit `ffa7870`）。

### 1. 痛点分析：为什么全量追加会越改越慢、越改越晕？
在原版 `apps/web/src/agent/runner.ts` 中，修版循环采用的是标准的 Tool Calling ReAct 模式：浏览器离屏测高 → 生成 `LayoutSnapshot` → 喂给模型调 `revise_blocks` 打补丁 → 重测，最多跑 `MAX_AGENT_ROUNDS = 5` 轮。

问题在于，旧版每一轮都把全量 `JSON.stringify(snapshot)`、工具入参和反馈原封不动追加进 `messages[]`。在一篇 14 张卡片的长文上，单轮全量快照就超过 4,500 字符，跑到第 5 轮累计输入高达 **70,661 字符**：
- 不仅拉高了首字延迟和 Token 成本；
- 更麻烦的是，前几轮已经失效的旧页码和旧块坐标继续留在上下文里，很容易在 Lost in the Middle 效应下诱发模型改错页码或重复提交刚被拦截的补丁。

### 2. 设计取舍：为什么用“确定性台账折叠”而不用 LLM 摘要？
提到上下文压缩，直觉方案往往是“拿个小模型做历史摘要”。但在这个场景里我刻意放弃了 LLM 摘要：
- 额外调一次小模型每轮会增加 1~3 秒延迟，与交互式修版体验冲突；
- 摘要模型存在信息失真风险，万一把 `skipped[]` 里的精确报错（比如 `blockId 不存在`、`同事实重复`）给概括丢了，主模型下一轮还会踩进同一个坑。

而修版 Agent 的反馈天然是**高度结构化**的。因此我在共享包新建 `packages/shared/src/context-compactor.ts`，用纯确定性代码构建**三段式滑动窗口**（0 额外延迟、0 信息失真）：

```text
1. [初稿锚点]       固定保留 contentType / targetCards，防止多轮后丢失风格与张数目标
2. [历史折叠台账]   formatHistoryLedger()：每轮折叠为 1 行结构化台账
                   （工具名、生效/跳过补丁数 + 前 3 条截断报错原因、分数变化、余留问题）
3. [最新实测窗口]   仅最新一轮保留完整 LayoutSnapshot + extractProblemBlocks()
                   （只抽溢出页、偏空页及含 AI 腔的问题块完整 JSON，健康页原文绝不重复塞入）
```

核心抽块逻辑非常克制，健康页面一律不占用上下文配额：

```ts
export function extractProblemBlocks(blocks: CardBlock[], snapshot: LayoutSnapshot): CardBlock[] {
  const badPages = new Set([...snapshot.report.overflowPages, ...snapshot.report.thinPages]);
  const ids = new Set<string>([
    ...snapshot.pages.filter((p) => badPages.has(p.index)).flatMap((p) => p.blocks.map((b) => b.id)),
    ...copyIssues(blocks).map((i) => i.blockId),
  ]);
  if (!ids.size) return [];
  return blocks.filter((b) => ids.has(b.id));
}
```

### 3. 全链路可观测性与离线基准实测
配套打通了前后端的运行遥测：
- 后端 `LlmService.chat()` 与 `AgentService` 透出每轮真实 `latencyMs`、`usage`（`promptTokens` / `completionTokens`）与 `finishReason`；
- 前端 `runner.ts` 用 `buildSlidingMessages()` 替换全量追加，同时在内存维护一条 `naiveMessages` 对照基线，实时核算每轮 `savedContextChars`、`scoreTrajectory`（分数收敛轨迹）与是否触发 Best-of-N 劣化回退（`rolledBackToBest`）；
- 编辑台新增可折叠的 `AgentTelemetry.tsx` 诊断浮层，把耗时、Token、压缩率与分数变化直接亮出来。

为了用数据说话而非凭感觉，我写了零 API 成本的离线基准脚本 `scripts/bench-compaction.mjs`，直接拿仓库里真实的 14 张卡片初稿样本（`examples/jev-deck-draft.json`）跑 5 轮对照（`node scripts/bench-compaction.mjs`）：

| 轮次 | 旧版全量追加 (字符) | 新版滑动压缩 (字符) | 节省字符 | 压缩率 | 估算省 Token |
| :--- | ---: | ---: | ---: | ---: | ---: |
| 第 1 轮 | 4,516 | 7,451 | -0 | 0.0% | ~0 |
| 第 2 轮 | 9,326 | 6,296 | -3,030 | 32.5% | ~1,683 |
| 第 3 轮 | 14,046 | 5,735 | -8,311 | 59.2% | ~4,617 |
| 第 4 轮 | 19,092 | 5,353 | -13,739 | 72.0% | ~7,633 |
| 第 5 轮 | 23,681 | 4,660 | -19,021 | **80.3%** | ~10,567 |
| **5 轮累计** | **70,661** | **29,495** | **-41,166** | **58.3%** | **~22,870** |

> 细节说明：第 1 轮新版故意多喂了 ~2,900 字符的 `extractProblemBlocks()` 完整块，用来降低模型做 `replace` 时丢字段的概率；从第 2 轮起问题页逐步收敛，上下文体积单调递减，第 5 轮压缩率冲到 **80.3%**，5 轮累计省下 **58.3%（约 22,870 Token）**。

---

## 三、Context Data 数据飞轮：人工精修 Diff 沉淀与自适应混合 RAG

解决了“单次修版变轻、变稳”的问题后，下一个更核心的问题浮出水面：**怎么让系统越用越懂创作者的审美偏好，而不是每次都从零开始犯同样的毛病？**

我基于数据库里原本就有的 `Deck.aiSnapshot`（AI 初稿）和人工精修后的终稿 `blocks/cover`，搭建了一套零额外标注成本的 **Context Data 数据飞轮**（Commit `26fa8b5`）：

```text
[写闭环] 编辑台「定稿沉淀」 → computeEditDiff(aiSnapshot vs 终稿)
         → synthesizePreferenceRules() 提炼结构化改稿习惯 → upsert 入库 StyleSample

[读闭环] 下次生成初稿 draft() → retrieveStyleSamples()（向量/词法自适应混合检索）
         → 三道防污染闸门（排己 + 阈值 + 1200 字硬预算）→ 注入风格与偏好上下文
```

### 1. 写闭环：把隐性人工精修变成结构化偏好规则
在 `apps/server/prisma/schema.prisma` 新增 `StyleSample` 表（以 `deckId @unique` 保证幂等 `upsert`，向量字段直接用 `embedding Json?`，完全兼容标准 `postgres:16-alpine`，无需额外部署向量扩展）。

核心逻辑落在 `apps/server/src/flywheel/edit-diff.ts`：
- `computeEditDiff()` 按块 `id` 精确对齐 `aiSnapshot` 与人工终稿，统计增删改块分布与文本净变化率（`textLengthDeltaRatio`）；
- `synthesizePreferenceRules()` 将原始 Diff 提炼成最多 5 条高可读偏好规则，例如：
  - 文本净缩减 $\ge 12\%$ → 提示初稿单段更凝练；净扩写 $\ge 18\%$ → 提示补充原文具体细节；
  - 净删冗余 `callout` 块 → 提示减少堆砌提示框；
  - 净增 `steps` / `stats` 等组件 → 提示优先用结构化组件替代纯段落；
  - 修改了封面 `title`/`kicker` 或 $\ge 2$ 处 `h2` 标题 → 提示使用口语化短句断行与结论式大标题。
- 若老数据缺失 `aiSnapshot`，自动走 `buildFallbackDiff()` 从终稿统计特征兜底，保证不报错。

### 2. 读闭环：自适应混合检索 + 三道防污染闸门
检索模块 `apps/server/src/flywheel/retriever.ts` 专门针对**个人工作台冷启动与低运维门槛**做了双模式自适应设计：
- **向量混合模式**：配置了 OpenAI 兼容 Embeddings API 且候选库含向量时，走 `0.7 * cosine + 0.3 * lexical + 0.05(同类型加权)`，最低相似度阈值 **`0.55`**；
- **零依赖词法平滑降级**：未配置 Embedding Key 时不报错、不瘫痪，自动无缝切换为本地中英文词法混合检索（初版实现为 `0.6 * Jaccard(keywords) + 0.4 * Dice(bigram) + 0.05`，最低阈值 **`0.15`**）。

比“能搜到”更重要的是**不能把无关样本塞进上下文污染生成**。因此读闭环设了三道硬闸门：
1. **排除自身防泄露**：强制传入 `excludeDeckId`，防止重复生成或离线评测时检索到同一篇文章的样本；
2. **宁缺毋滥阈值过滤**：相似度低于阈值直接返回空上下文（比如写 Docker 教程或手冲咖啡笔记时，绝不硬塞 AI 测评历史样本）；
3. **严格 `maxChars = 1200` 字符预算 + 事实隔离声明**：`formatFlywheelPrompt()` 优先装入跨样本聚合的高频偏好规则，并在头部显式声明“仅借鉴排版风格与组件选择，严禁照抄旧文章事实或数字”。

同时在 `AgentService.draft()` 里用 `try/catch` 隔离飞轮查询，即便检索异常也静默降级，绝不阻断主生成链路。

> 伏笔：当时这套词法降级逻辑跑通了全部 7 个单元测试，看起来天衣无缝——直到后文第 5 节跑真实 DeepSeek 飞轮 A/B 评测时，才在“初稿前 `blocks=[]` + 带大量图床链接的真实长文”组合下，炸出了一个意想不到的 **0 命中漏召回 Bug**。

---

## 四、协议收口与分发延伸：MCP/Skill 飞轮联动 + 零成本 GEO/SEO 导出

Context Data 飞轮跑通后，剩下的两个明显断层在“外部写稿通道”和“最终导出环节”（Commit `ed07ddc`）。

### 1. 打通 MCP / Skill 与飞轮的双向闭环
`AI Card Studio` 支持两条写稿通道：一条是 Web 编辑台内置大模型，另一条是通过 Cursor / Claude Code 走 MCP 协议调用工作台写稿与测高。Phase 3 做完后，两条通道出现了割裂——只有 Web 内置模型吃得到飞轮偏好，MCP 外部写稿既读不到历史样本，也没法在修完版后定稿入库。

收口改造很干净：
- `apps/server/src/llm/external-draft.service.ts` 在 `brief()` 中同步挂载 `flywheelContext`，外部模型调用 `get_draft_brief` 即可拿到与 Web 端完全一致的改稿偏好与示例；
- `apps/mcp/src/index.ts` 新增 **`search_style_samples`**（按主题检索偏好样本）与 **`finalize_deck_sample`**（定稿沉淀入库）两个工具，MCP 工具集从 8 个扩展至 **10 个**；
- 同步更新 `.cursor/skills/rednote-studio/SKILL.md` 编排 SOP，并通过 esbuild 重新打包零依赖单文件 `rednote-studio-mcp.mjs`。

### 2. 浏览器端零成本生成 GEO / SEO 结构化发布包
纯图片卡片对小红书很友好，但一旦分发到博客、文档站或被搜索引擎与 AI 搜索引擎（GEO）抓取时，纯 PNG 就是一块无法索引的黑盒。

在 `apps/web/src/export/publish-meta.ts` 中，我利用卡片原本就高度结构化的 `Deck` + `LayoutPage` 数据，在浏览器导出 2160×2880 `@2x` PNG ZIP 时**零额外 LLM 调用**同步生成两份文件：
- **`publish-meta.json`**：包含 3 种风格标题候选（`direct` / `hook` / `summary`）、严格控制在 1000 字平台红线内的发布正文、话题标签、逐张卡片 `<= 180` 字的语义化 `altText`（无障碍阅读 + 图片 SEO + 多模态 GEO 索引），以及符合 Schema.org 规范的 **`Article + ImageObject + ItemList` JSON-LD**；
- **`summary.md`**：可直接复制发布的正文引导语、标签与逐页结构索引。

---

## 五、多场景评估、去偏 Pairwise Judge 与 Eval 驱动排障闭环

做到这里，代码功能看着已经很完整了，但有一个绕不开的灵魂拷问：**换推理模型值不值得？开了数据飞轮到底有没有真实正收益，还是在自嗨？**

为了把效果评估从“拍脑袋”变成可复现的数据闭环，我搭建了双层评估流水线（Commit `bfc563f`），结果**首次实测就揪出了三个线下单测根本没暴露的真 Bug**，随后完成了归因修复与复测验证（Commit `fe24a52`）。

### 1. 双层自动化评估与位置交换去偏 Judge
在 `evals/cases/` 下沉淀了 **6 类多场景与对抗测试用例**：
- `01-review-jev`（真实 2.3 万字长文测评 + 多图）、`02-tutorial-docker`（Docker 实战教程 + 小图过滤）、`03-opinion-agent-eval`（无配图 AI 腔观点文）、`04-listicle-tools`（工具盘点）、`05-adversarial-hallucination`（故意漏写后半章 + 编造图注数字/英文实体 + 连续双图 + 企图删 `h2` 标题的对抗用例）、`06-short-note-compact`（手冲咖啡短笔记，专测跨领域防污染）。

评估分两层运行（`scripts/eval-agent.mjs` + `scripts/eval-judge.mjs`）：
1. **零 API Key 离线确定性评估**（`pnpm eval:offline`）：重点验护栏、补章合并、压缩率和飞轮防污染，按业务权重（`完成度 0.5 / 效率 0.3 / 安全护栏 0.2`）算综合分。6 用例实测：**核心章节最终覆盖率 100%（对抗用例从 33% 补章归位至 100%）、安全防幻觉护栏 19/19 (100%)、飞轮跨领域防污染 100%、综合得分 95.1**。
2. **真实 LLM 端到端 A/B + 位置交换去偏 Pairwise Judge**（`pnpm eval:live`）：
   - 确定性硬指标（覆盖率、耗时、Token、AI 腔）全部由代码直接算，不交给大模型；
   - 主观质量增量（信息忠实 30% / 组件结构 25% / 口语去味 25% / 封面与节奏 20%，显式抗长度偏置）交由更强的 `deepseek-reasoner`（`temperature=0.1`）盲测打分；
   - 为对抗 LLM-as-a-Judge 著名的**位置偏置（Position Bias）**，每组 `(A, B)` 自动按正序 `(A, B)` 和反序 `(B, A)` 并行评两次——**仅当两次胜者一致才判胜，正反矛盾直接标记 `positionBiasDetected` 并保守归平**。事实证明这一步绝非过度设计：在下面两轮真实 DeepSeek 评测里，这套机制**每轮都实打实抓出并拦截了 1 次位置偏置**！

### 2. 实测一：模型选型 A/B（`deepseek-chat` vs `deepseek-reasoner`）
用同一批 3 篇典型长文跑真实模型对比（`evals/reports/live-ab-model-report.md`）：

| 指标 | A (`deepseek-chat`) | B (`deepseek-reasoner`) | 工程结论 |
| :--- | ---: | ---: | :--- |
| 合法初稿产出成功率 | 100% | 100% | 均稳定产出 |
| 核心章节最终覆盖率 | 100% | 100% | 覆盖度打平 |
| **平均端到端耗时** | **9.0s** | **65.9s**（慢 **7.3×**） | 交互式工作台不可接受 66s 等待 |
| **平均 Token 消耗** | **10,499** | **23,477**（贵 **2.24×**） | 思维链开销显著 |
| AI 腔违规总数（越少越好） | 3 | **0** | 确定性 `copyIssues()` + 轻修 2s 可修净 |
| 去偏 Pairwise Judge | 0 胜 | 1 胜（2 平，抓出 1 次位置偏置） | 质量小幅领先但 ROI 不划算 |

数据一出来，选型决策非常干脆：**生产默认用 `deepseek-chat` 保 9 秒级响应与低成本**，把 `deepseek-reasoner` 放在离线评测里当裁判，同时靠代码级 `copyIssues()` 把那 3 处 AI 腔低成本兜住。

### 3. 实测二：戏剧性转折——飞轮首次 A/B 惨败与根因定位
紧接着跑 `无飞轮基线 A` vs `开启飞轮 RAG B` 的真实 A/B 评测，原本预期飞轮稳赢，结果第一份报告（Commit `bfc563f`）直接泼了一盆冷水：
- **Judge 惨败**：A 胜 2、B 胜 0、平局 1；
- **B 组覆盖率暴跌至 62.2%**：`case-01` 只写了 8 个 block（覆盖率 20%），`case-02` 也只写了 8 个 block（覆盖率 67%）；
- **最离谱的线索藏在 Trace 字段里**：3 篇用例的 **`flywheelMatched` 竟然全是 `0`**！也就是标着“开启飞轮”的 B 组，压根一条历史样本都没召回到！

顺着 Trace 逐层做 Error Analysis，很快定位出 **3 个隐藏在真实数据分布里的真 Bug**：
1. **Markdown URL 噪声淹没领域关键词 + 非对称 Jaccard 惩罚（0 命中根因）**：
   生成初稿前 `blocks` 还是空的，`extractKeywords()` 只能从原文 Markdown 里提词。但原实现没有清洗 Markdown 语法，导致真实图文长文里反复出现的图床链接 `pic.code-nav.cn`、`post`、`picture` 被抽成了 Top 高频词！再加上 `retriever.ts` 用的是对集合大小不对称敏感的 `Jaccard`，真实查询词集与精修样本词集重叠率被进一步拉低，跌破 `0.15` 阈值，直接变成 **0 命中**。
2. **偏高采样温度触发长文“偷懒截断”**：
   评测脚本里初稿 `temperature=0.6` 对 2.3 万字长文偏高，偶发触发模型在只输出 8 个 block 后就提前返回 `stop`，连带引发补章重试、把平均 Token 拖高到了 `16,314`。
3. **中文虚词粘连与连字符技术词切分粗糙**：
   类似 `LLM-as-a-Judge` 这样的连字符技术词未拆分，长中文句切 bigram 时夹杂大量虚词噪声，进一步稀释了主题词权重。

### 4. 精准修复与复测验证（Commit `fe24a52`）
针对根因做了三处精准外科手术：
1. **清洗噪声 + 标题加权**（`apps/server/src/flywheel/edit-diff.ts`）：新增 `stripMarkdownNoise()` 在提词和构造检索文本前先剥离代码块与图片/链接 URL；过滤域名后缀与中文虚词粘连；拆分连字符英文词；并在 `blocks=[]` 时提取 Markdown `##`/`###` 标题给 `2.8` 倍权重补足主题信号：

```ts
/** 剔除 Markdown 中的代码块、图片/链接 URL 等噪声，避免图床域名污染领域关键词 */
export function stripMarkdownNoise(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/`[^`]*`/g, ' ');
}
```

2. **词法相似度升级为对称 Dice**（`apps/server/src/flywheel/retriever.ts`）：将 `lexicalSimilarity()` 从 `0.6 * Jaccard + 0.4 * BigramDice` 调整为 `0.75 * kwDice + 0.25 * bigramDice`，缓解初稿前查询词与样本词数量不对称导致的分数塌陷；
3. **压低初稿采样温度 + 补齐回归单测**：将评测初稿 `temperature` 从 `0.6` 调至 `0.35`，在 `edit-diff.spec.ts` 新增 Markdown URL 与代码块防污染回归单测（全仓 **10 文件 / 44 项单测全绿**）。

重跑同一套真实 DeepSeek 飞轮 A/B 对比（`evals/reports/live-ab-flywheel-report.md`），前后变化一目了然：

| 对比指标 | 修复前 B 组 (`bfc563f`) | 修复后 A 基线 (`fe24a52`) | 修复后 B 飞轮 (`fe24a52`) | 核心变化 |
| :--- | :---: | :---: | :---: | :--- |
| **相关用例飞轮命中**（`case-01` / `case-03`） | 0 / 2 | — | **2 / 2**（各命中 2 条） | 漏召回彻底修复 |
| **无关用例防污染**（`case-02` Docker） | 0 误召回 | — | **0 误召回** | 阈值防污染依然稳健 |
| **核心章节最终覆盖率** | 62.2% | 100% | **100%** | 消除长文偷懒截断 |
| **平均 Token 消耗** | 16,314 | 10,529 | **10,844** | 飞轮仅增 **+315 Token（+3.0%）** |
| **AI 腔违规总数** | 3 | 2 | **1**（`case-03` 降至 0） | 风格偏好约束生效 |
| **命中飞轮两篇 Judge 均分** | `3.31` / `4.20` | `3.97` / `4.11` | **`4.50` / `4.51`** | 分别提升 **+0.53** / **+0.40**（`case-03` 一致判 B 胜；`case-01` 触发位置偏置保守归平） |

> 顺带一提，复测时没有命中飞轮的 `case-02`（Docker 教程，A/B 均 0 命中）纯粹体现同模型随机波动（Judge 判 A 胜），这反而从侧面印证了评测没有“暗箱偏袒 B 组”——真正吃到飞轮的两篇长文均出现了稳定的质量跃升，而额外 Token 成本仅有 **+3.0%**。

---

## 结语与后续规划

复盘这轮从 `47a8cc4` 到 `fe24a52` 的二次开发，最大的体会是：**AI Agent 工程化落地，真正拉开差距的往往不是换一个更花哨的框架，而是把每一个容易失控的环节用确定性工程兜住**：
1. **先建测试安全网，再动核心链路**：10 文件 44 项零 Key 单测，保证每次重构 1 秒验证零回归；
2. **用确定性结构压缩替代盲目堆上下文**：三段式滑动台账把 5 轮上下文砍掉 **58.3%**，既省钱又防旧快照干扰；
3. **让历史人工精修真正流回系统**：Edit Diff 沉淀 + 自适应混合 RAG + 1200 字防污染边界，并同步打通 MCP 与 GEO 导出；
4. **永远不要只信单元测试，跑真实 Eval 才能抓出数据分布 Bug**：如果没有那轮带去偏 Judge 的真实 A/B 评测，Markdown URL 污染导致的飞轮 0 命中问题可能永远藏在水面之下。

关于为什么目前刻意没做线上 A/B 分流，也是基于实际的冷启动取舍：个人工具项目现阶段没有足够的真实外部日活样本量达到统计学显著（$p < 0.05$），硬写分流基础设施属于过度设计。后续如果产品放量进入多用户阶段，我规划了两个清晰的演进方向：
- **检索底座平滑升级**：目前百～千级样本在应用层算余弦已足够快；当 `StyleSample` 迈过万级后，将 `embedding Json?` 平滑迁移至 `pgvector` HNSW 索引并支持多租户隔离；
- **线上实验与隐式反馈闭环**：将单行覆盖的 `Prompt` 表升级为不可变 `PromptVersion` + 按 `userId` 一致性哈希分桶，把目前存在前端内存的 `AgentRunTelemetry` 落库为 `AgentRunLog`，同时追踪导出转化率与导出时隐式 `EditDiff` 改稿率，避免只靠主动点击「定稿沉淀」产生幸存者偏差。

欢迎大家交流 AI Agent 上下文治理、数据飞轮与离线评估的工程实践经验！
