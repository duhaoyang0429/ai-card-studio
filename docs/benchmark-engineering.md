# Blog 工程改动的扩展 Benchmark

2026-12-12。根据 blog 的五个阶段回溯 Git，对比同一批输入上修改前后或开关两组的结果。下文把公开任务得分、基于公开语料的工程回放、变异测试分别标明。后两类衡量代码行为，没有公共排行榜。之前的无向量检索历史对照、WOZ 双模型任务准确率、两套人类偏好裁判实验仍可复核。[原报告](benchmark-report.md)

## 一、原版修版 Agent：历史提交回放

使用 IteraTeR 人工文档 test 全集，37 篇独立文档、51 个修订版本，包含 364 个标注编辑动作。比较 `b1bd225 → ffa7870` 的实际 runner 源码。将初始正文映射为可修改段落，按字符位置从后往前逐步回放真实编辑操作。两个版本看到相同的下一步动作，由各自的生产逻辑决定何时结束。浏览器按同一 936 px 宽、32 px Arial 段落样式测高，分页、体检及终态评分调用项目函数。这是编辑轨迹的受控回放，重排后的动作顺序和段落样式属于评测适配。[IteraTeR 文档测试集](https://huggingface.co/datasets/wanyu/IteraTeR_human_doc)

| 指标 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 实际发给 step 的消息序列化字符合计 | 235,684 | 202,110 |
| step 调用数 | 116 | 116 |
| 有逐轮遥测且轮数与观察值一致的会话 | 0/51 | 51/51 |
| 触发回退的次数 | 10 | 10 |
| 终态 layoutScore 合计，越低越好 | 244.93 | 244.93 |

**可以归到该提交的收益**是输入体积减少 **14.25%**，51 对终态分逐对相同，逐轮诊断可覆盖全部会话。这里按实际消息字符计量。在线模型真实 Token 与末轮作答质量另见 WOZ 实验。未测试遥测 UI 帮人缩短了多少排障时间。

**回退单独消融。** 禁用新版的检查点恢复，其他条件相同，终态总分变为 251.54。打开回退后 10/51 个版本的终态分变好，其余持平。旧 runner 已有相同的回退机制，因此不能将它记作该提交新增的分数提升。[历史回放与开关逐例结果](../evals/benchmarks/editor-replay-offline-full.json)

### 自主修版：保留最新快照时，历史台账有没有额外收益？

选取 Stanford SHP test 的 askbaking / askculinary，以帖子 ID 去重，每帖取原问题与第一条满足长度要求的 A 回答，无需偏好标签。seed=42 打乱后每三帖组合成一稿，得到 180 个不同帖子、60 份英文问答卡片。每节有一个标题，保留问答正文及顺序。所有稿件均纳入，不按初始难度、是否有解或模型成绩筛选。这里用公开文本构造排版任务，SHP 的官方任务是偏好预测。[公开输入和校验和](../evals/benchmarks/sources.json)

两组调用同一 `fe24a52` 修版 runner、分页、快照、停机及最优回退逻辑。轮到模型决策时，基线只去掉历史台账消息，仍有相同的锚点、最新快照、当前字号、分页标记和停滞提示。实验组保留生产台账，含工具名、生效/跳过数、原因及排版分变化。两组首轮共享同一个真实模型回答，后续独立自主选动作。每轮可以修改一个分页标记、选择 30–46 之间的偶数字号或结束。上限均为 5 轮、每轮 128 个输出 Token，序列化请求消息上限 32 KiB。使用 JSON 动作适配生产工具，每次操作后重新分页。字号和块类型的高度预先用 Chromium、固定 Arial 与正文宽度测量，保留所有原文。最终按生产 `isRevisionDone` 检查全稿。3 稿初始合格，其余 57 稿均到达第二轮。

| 模型、策略 | 57 稿中新修好 | 分数好于初稿的稿数 | 连续无效重试 / 首轮后决策 | 决策次数 | 输入 / 输出 Token |
| --- | ---: | ---: | ---: | ---: | ---: |
| Flash，只看快照 | 0 | 7 | 55/67 | 124 | 146,561 / 2,020 |
| Flash，加台账 | 0 | 6 | 54/64 | 121 | 150,836 / 1,921 |
| Pro，只看快照 | 0 | 1 | 46/59 | 116 | 141,780 / 2,183 |
| Pro，加台账 | 0 | 0 | 55/57 | 114 | 144,944 / 1,972 |

连续无效重试表示前后两步选择同一工具和参数，且两次分数均未改善或操作失败；另按完全相同的字号和分页状态复查历史失败操作，Flash 两组分别为 0、3 次，Pro 为 0、9 次。两模型的台账开关在最终达标上均无逐稿胜负。较少的调用也可能来自连续两轮无改善触发停机。表中用量为每种策略单独运行的逻辑用量，共享首轮及冒烟复用的数据在估算实际账单时应去重。[Flash 每轮动作、状态与用量](../evals/benchmarks/card-repair-deepseek-deepseek-flash-full.json) · [Pro 每轮动作、状态与用量](../evals/benchmarks/card-repair-deepseek-deepseek-v4-pro-full.json)

**错误实例。** 稿件 `xszzb/r8ad8v/jy18bn` 上两个模型都连续要求把第一个标题并入上一页，排版分连续两次停在 17.89。操作在数据层可生效，但第一节之前没有正文页可以并入。台账记录了工具名与持平分数，缺少具体的目标块和分页参数。离线把字号从 36 调到 34，保留原分页，即可达标。

**可复核的解。** 另从每份初稿枚举 9 个字号与两个章节标题各自是否合并，共 36 个组合。用同一分页器和验收函数检验，13/60 有通过的组合，其中 10 稿原先未达标。逐稿 JSON 的 `gridWitness` 保存首个可行配置。这是免 LLM 的离线对照，额外使用了候选排版计算，没有接入产品。其他 47 稿仅说明在这 36 个组合内未找到解。本文数据不覆盖可自由改写文案、带图卡片或人工审美质量。

复现时先按主报告准备数据、构建 shared，保留 Git 历史和 Chromium/Edge。两个命令均可先加 `--limit 10` 冒烟。相同模型与请求按内容哈希缓存。

```sh
node scripts/benchmarks/card-repair.mjs --provider deepseek --model deepseek-flash
node scripts/benchmarks/card-repair.mjs --provider deepseek --model deepseek-v4-pro
```

## 二、飞轮写入、控制与生成效果

**Diff 的计数能力。** 将同一公开测试集的编辑 span 映射为已对齐的块 ID，以官方 A/D/R 标签作为独立计数依据。有初稿快照时，`26fa8b5` 的生产 Diff 在 **49/51** 个版本上三类计数全部正确；只给终稿的降级路径为 **0/51**。两条差异均为数据集中标为替换、替换前后文本完全相同的 span。算法合计计出 362 项，标注有 364 项。此实验给定 ID 对齐，只评估有快照带来的差异可恢复性；人工偏好是否有助生成由下一实验单测。

**真实数据库写入。** 从公开测试句对抽取 100 个可用修订，使用临时 PostgreSQL 17 容器、项目 Prisma schema 和生产 FlywheelService。每稿定稿两次，200 次写入留下 100 行，第二次的样本 ID 全部稳定。以各稿原文检索，打开排己后返回自身稿件的查询由 **100/100 降至 0/100**。默认 topK=3 时，无预算对照的最大注入长度为 1,076 字符；这批输入没有触及 1,200 上限。将两组 topK 均设为 10 做压力对照，超预算从 **59/100 降至 0/100**。写入测试覆盖顺序重试。[数据库、排己与预算逐稿结果](../evals/benchmarks/flywheel-postgres-offline-full.json)

**注入是否改善实际输出。** 在 IteraTeR 人工句子修订任务做双模型 A/B。保留非空、有实质修改的清晰度、流畅度、风格、连贯性样本。训练样例剔除测试文档及完全重复的源句/终句，得到 2,241 个候选。seed=42 抽 100 个不同源句（33 篇文档）。同一模型使用相同请求与解码设置，分别关闭注入、启用生产关键词检索和偏好提示。模型只见当前原句和编辑意图；参考修订留作本地计分。99 条测试句命中上下文。新版本对英文修订任务复用原卡片提示格式，属于迁移评测。[IteraTeR 人工句子数据](https://huggingface.co/datasets/wanyu/IteraTeR_human_sent)

| 模型 | ROUGE-L F1 关 → 开 | 精确编辑 micro-F1 关 → 开 | 总输入 Token 关 → 开 |
| --- | ---: | ---: | ---: |
| DeepSeek Flash | 0.8363 → 0.8156 | 0.0754 → 0.0768 | 10,296 → 43,523 |
| DeepSeek V4 Pro | 0.8380 → 0.8321 | 0.0825 → 0.0791 | 9,996 → 43,223 |

四组各有 100/100 个可解析回答。ROUGE-L 按小写字母/数字词的最长公共子序列计算，每句 F1 宏平均。原样复制已达 **0.8862**，显示轻编辑任务的词面重叠指标偏好保守输出。补充计算基于词与标点的精确编辑 micro-F1，要求源位置与替换内容同时命中参考答案。Flash 的预测编辑数量从 298 增至 342，精确命中从 17 增至 19。按文档成组重采样 5,000 次，注入对 ROUGE-L 的差值 95% 区间分别为 [−0.0333, −0.0079] 和 [−0.0173, +0.0044]。本任务没有显示飞轮带来稳定的改稿质量提升，也没有人工标注支持将单参考重叠当作用户偏好。模型选型在关闭和开启注入时都有同题结果，不能据此推断其他模型或卡片审美优劣。[Flash 逐句结果](../evals/benchmarks/flywheel-edit-deepseek-deepseek-flash-full.json) · [Pro 逐句结果](../evals/benchmarks/flywheel-edit-deepseek-deepseek-v4-pro-full.json) · [编辑与配对统计](../evals/benchmarks/flywheel-edit-audit.json)

## 三、向量混合与门槛各自起了什么作用

保持原报告的 5,183 篇 SciFact 文献、150 条正例、50 条 FiQA 域外查询与候选顺序。用固定修订的本地量化 all-MiniLM-L6-v2 编码标题和摘要及查询（256 token 截断、掩码平均池化、L2 归一化）。直接向生产检索函数提供向量。词法关键词提取、0.7 向量 + 0.3 词法融合、门控按仓库实现执行，无类型加分。这次覆盖向量打分与降级对照，外部供应商 Embedding API 的可用性另属部署问题。[编码器](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9)

| 策略 | Recall@1 | Recall@3 | MRR@10 | NDCG@10 | 域外触发 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 纯余弦，无门槛 | 48.24% | 65.82% | 0.6112 | 0.6603 | 50/50 |
| 混合，无门槛 | 52.47% | 70.18% | 0.6429 | 0.6812 | 50/50 |
| 纯余弦，0.55 | 42.24% | 54.02% | 0.5063 | 0.5225 | 0/50 |
| 生产混合，默认 0.55 | 26.89% | 27.22% | 0.2783 | 0.2752 | 0/50 |

固定无门槛条件，词法融合将 Recall@3 提高 **4.36 个百分点**。同一个数字门槛作用在两种分数上有不同含义：融合改变了分数尺度，在此编码器上默认门槛损失了大量正例。两个 0/50 都是此次样本内观察值。P95 与逐查询分数保存在 JSON，计时不含建库与查询编码。[五组逐查询结果](../evals/benchmarks/retrieval-local-minilm-MiniLM-L6-v2-full.json)

在这台机器上，对 5,183 个候选排序，无门槛纯余弦与混合的 P95 分别为 5.96 ms 和 463.45 ms；开启门槛后分别为 5.71 ms 和 435.36 ms。当前实现逐篇计算词法分。离线编码使这次检索无需付费 API，但这组延迟只覆盖排序阶段。

## 四、MCP 与发布包

| 修改及对照 | 工作负载与检验方法 | 结果 |
| --- | --- | --- |
| MCP 单文件分发包，`26fa8b5 → ed07ddc` | 官方 SDK 通过 stdio 启动两个历史 bundle，分别进行工具发现。用 100 个 SciFact 查询做搜索、定稿与 brief 偏好传递，以回环 HTTP 服务核对参数和返回值 | 工具数 8 → 10。搜索、定稿两个新工具均由不可发现变为 100/100 可调用；已有 brief 的偏好文本透传由 0/100 变为 100/100 |
| 发布包，`26fa8b5 → ed07ddc` | seed=42 抽 200 篇 SciFact 文章，按每三句一页映射到 876 张含封面卡片。调用生产元数据生成器及历史 ZIP 函数，解包检查标题、文件配对、Article 类型、正文长度及逐图说明边界 | 含完整通过上述检查的发布元数据和 Markdown 的 ZIP 由 0/200 变为 200/200 |

MCP 使用公开文本作为请求载荷，验证协议和路由。HTTP 服务是隔离桩，生产服务的数据库读写由上一节独立验证。这个结果没有测外部 Agent 按 Skill 自主选对工具的概率。ZIP 使用固定图片替身隔离截图库；结果只衡量可机器读取的产物与字段一致性，不代表真实分辨率、Alt Text 的人工可读性、Schema.org 全量合规、SEO 排名或 GEO 引用率。[MCP 结果](../evals/benchmarks/mcp-routing-offline-full.json) · [ZIP 逐篇结果](../evals/benchmarks/editor-replay-offline-full.json)

## 五、原 23 项测试安全网

这里的被测对象就是历史测试套件。以标准的关系运算符替换做故障注入基准，在分页、补丁、初稿清洗、布局评分四个文件中枚举 99 个可变位置，从中固定抽取 48 个，一次只改一个位置，在隔离历史快照上运行完整原版 23 项 Vitest。无变异时 23 项全绿。父提交 `47a8cc4` 没有这套测试，自动检出为 0；`b1bd225` 实际检出 **16/48**，其余 32 个通过。未检出者可能包含等价变异，不能将 33.3% 解读为生产故障检出概率。此项是项目上的变异测试基准，与公开 NLP 数据集得分分开报告。[逐变异位置、运算符与失败数](../evals/benchmarks/mutation-full.json)

## 面试可引用的结论

- 优化无 Embedding Key 的检索降级路径。固定同一文献库、门槛和查询，对照修改前后 Git 版本，SciFact Recall@3 从 37.22% 提至 46.24%，50 条 FiQA 域外查询的触发数从 42 降至 28。[历史检索对照](../evals/benchmarks/retrieval-history-offline-lexical-full.json)
- 实现确定性历史压缩，在 51 条公开人工修订轨迹的历史版本回放中，传给决策步骤的累计消息字符减少 14.25%，调用轮数与终态排版分逐条一致。可结合 WOZ 报告说明真实模型输入 Token 节省，以及任务准确率的代价。
- 实现稿件偏好样本的定稿写入和排己过滤。在临时 PostgreSQL 上对 100 稿各定稿两次，得到 100 条稳定记录，排己开关将自稿命中从 100/100 降至 0/100。双模型下游实验尚未支持“注入偏好能普遍提高生成质量”。

## 复现

在仓库根目录，先按主报告构建 shared/server、运行 prepare.py。保留 Git 历史，Node 依赖按锁文件安装。下列各评测均先用 `--limit 10` 冒烟，然后去掉该参数跑全量。编辑调用按模型、请求、分组做内容哈希缓存，同组冒烟不重复计入全量；重新采样模型响应可换用空的 data/edit-calls 缓存。git-entry 使用历史仓库源码和当前锁定的第三方构建工具。MCP 与 ZIP 是以公开输入构造的工程基准，并非官方协议认证测试。

```sh
python scripts/benchmarks/prepare.py
python scripts/benchmarks/mutation.py
node scripts/benchmarks/editor-replay.mjs
node scripts/benchmarks/mcp-routing.mjs
node scripts/benchmarks/flywheel-postgres.mjs
node scripts/benchmarks/flywheel-edit.mjs --provider deepseek --model deepseek-flash
node scripts/benchmarks/flywheel-edit.mjs --provider deepseek --model deepseek-v4-pro
python scripts/benchmarks/edit-audit.py
python -m pip install numpy==2.3.3 onnxruntime==1.20.1 tokenizers==0.22.2
python scripts/benchmarks/local-vectors.py
node scripts/benchmarks/retrieval.mjs --provider local-minilm
```

浏览器测高支持 Edge/Chromium，设置 BENCH_CHROME 可指定可执行文件。数据库测试用 Docker 本机的 postgres:17-alpine 镜像，自动创建并回收独立容器、随机本机端口和内存数据卷。实际镜像 ID 已写入结果。Windows 可将 python 换成 py。模型与数据文件均固定修订，原始缓存不入库。[数据校验和](../evals/benchmarks/sources.json)
