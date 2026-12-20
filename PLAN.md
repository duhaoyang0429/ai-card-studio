# AI Card Studio · M3.1 Java 单文件源码讲解模式计划

**状态｜待用户确认，尚未开工**　　2026 年 12 月 20 日

本次仅起草计划。收到用户明确确认后，分 **Batch 1 → Batch 2** 两批实施并先跑全量离线验收（零付费调用）；真实模型验证与 `delegate_review` 开关消融待离线验收全绿后再单独确认启动。

---

## 1. 阶段定位、承接关系与目标

**承接 M2-P0 实测结论**：[M2-P0 效率对照报告](evals/benchmarks/exploration/M2-P0效率对照/验收报告.md) 证实，仅靠物理版面健康信号催促模型早收，会诱导模型跳过核对原文直接提交（工作轮响应早收提交的稿件事实通过率仅 77.8%）。按止损线暂缓 M2-P1 视觉截图，直接转入 **M3 源码讲解模式**，补齐本项目最核心的第二条业务线与**确定性源码级验证**。

**产品目标（极简交互原则）**：用户只需上传或粘贴一份 `.java` 源码文件，附上一句自然语言创作要求（例如“面向有基础的 Java 开发者讲清楚事务自调用为什么会失效，标出源码依据”），其余 AST 索引、按需读码、代码行号绑定、排版与核验全部由 Agent 在后台自动完成。

**M3.1 范围边界（严格控范围）**：
- **先做单文件 Java**（M3.2 再扩展到 TypeScript，支持把本项目 `runner.ts` 喂给工作台做现场演示）；
- Tree-sitter 仅提供**确定性的单文件语法结构大纲**（类/接口/枚举/record/构造器/方法/字段、注解、1-based 行号与语法级方法调用名），**不宣称**跨文件重载、多态或完整类型推导；
- **独立技术审查 Sub-Agent（`delegate_review`）作为可开关实验特性**（`enableDelegateReview`），不预设立场，待后续实测消融检验其真实收益与误报代价。

---

## 2. 共享契约、字段设计与兼容策略

### 2.1 数据库与素材契约（向下 100% 兼容存量 Markdown）

1. **Prisma `Article` 增量字段**（[schema.prisma](apps/server/prisma/schema.prisma)）：
   - `sourceKind String @default("markdown")`：取值 `'markdown' | 'code'`；
   - `sourceMeta Json?`：`sourceKind === 'code'` 时保存 `CodeSourceMeta`，存量 Markdown 记录为 `null`。
2. **`SourceArticle` 共享类型扩展**（[source.ts](packages/shared/src/types/source.ts)）：
   ```ts
   export type SourceKind = 'markdown' | 'code';
   export type CodeLanguage = 'java'; // M3.2 扩展为 'java' | 'typescript'

   export interface CodeSymbol {
     id: string;            // 稳定符号编号，如 "sym_0", "sym_1"
     kind: 'package' | 'class' | 'interface' | 'enum' | 'record' | 'constructor' | 'method' | 'field';
     name: string;          // 如 "OrderService" 或 "OrderService.createOrder"
     signature: string;     // 紧凑签名，不含方法体
     startLine: number;     // 1-based inclusive
     endLine: number;       // 1-based inclusive
     parentId?: string;
     annotations?: string[];// 如 ["@Transactional", "@Override"]
     /** 仅 AST method_invocation 提取的语法调用名，非跨文件语义解析 */
     calls?: string[];
   }

   export interface CodeSourceMeta {
     language: CodeLanguage;
     fileName: string;      // 如 "OrderService.java"
     instruction?: string;  // 用户自然语言创作要求
     lineCount: number;
     hasSyntaxError: boolean;
     imports: string[];     // 最多保留前 40 条 import 语句摘要
     symbols: CodeSymbol[];
   }
   ```
   - `SourceArticle` 新增可选字段 `sourceKind?: SourceKind`、`sourceMeta?: CodeSourceMeta`。
   - **原始源码存放**：`code` 素材将原始 `.java` 完整文本原样存入 `Article.markdown`，并同步构造基础 `blocks: [{ id: 'sb0', kind: 'h2', text: fileName }, { id: 'sb1', kind: 'code', lang: 'java', code: rawSource }]`，让既有 `CodeProtection`、`ArticleIndex`、作品库与编辑器平滑复用。
   - **哈希零破坏兼容**：[article-index.ts](packages/shared/src/article-index.ts) 的 `computeSourceVersion(article)` 仅在 `article.sourceKind === 'code' || article.sourceMeta !== undefined` 时将 `[sourceKind, sourceMeta]` 纳入指纹；存量 Markdown 稿的哈希值逐字符不变，确保 M1/M2 历史评测与 `draftHash` 100% 兼容。

### 2.2 卡片源码引用与高亮契约（统一 1-based 绝对行号）

在 [deck.ts](packages/shared/src/types/deck.ts) 的 `CardBlock` 新增两个可选字段：
```ts
export interface SourceRef {
  file: string;         // 必须等于 sourceMeta.fileName
  startLine: number;    // 1-based 源码绝对起始行（含）
  endLine: number;      // 1-based 源码绝对结束行（含），>= startLine
  symbol?: string;      // 可选：关联符号名或 symbolId
}
```
- `sourceRef?: SourceRef`：`code` 模式下，每个可见 `code` 块**必须**携带合法 `sourceRef`；讲解正文块（`p`、`callout`、`steps`、`h2` 等）可按需携带 `sourceRef` 声明结论依据。
- `highlightLines?: number[]`：**统一采用 1-based 源码绝对行号**（必须全部落在 `sourceRef.startLine..sourceRef.endLine` 内）。
  - **设计理由**：模型从 `read_source` 看到的本身就是 `42 | ...` 绝对行号，直接引用无需做容易出错的相对行号减法；`split_code` 拆块时，自动将父块的 `sourceRef` 切成两段连续行范围，并按新区间直接过滤分流 `highlightLines`，零坐标偏移错位。

### 2.3 确定性原样水合与源码溯源硬门禁（`verifyCodeGrounding`）

1. **原样水合（免抄写漂移）**：
   - 在 `sourceKind === 'code'` 时，模型通过 `revise_blocks`（或初稿 JSON）提交 `kind: 'code'` 且携带合法 `sourceRef` 的块时，允许省略 `code` 字段，由执行器直接从真实源码 `rawLines.slice(startLine - 1, endLine)` 确定性填入 `code`（并自动补齐 `lang: 'java'`）。
   - 若模型同时传入了 `code` 字段，则严格逐行比对真实切片（仅忽略 `\r\n`/`\n` 与末行尾换行差异），不符直接拒写并提示改用纯 `sourceRef` 引用。
2. **确定性源码溯源校验器**（新增 `packages/shared/src/code-grounding.ts`）：
   - 接入 `hardErrors`、`preview_variants` 候选预检、以及单出口 Finish Gate，仅对 `sourceKind === 'code'` 生效（不影响 Markdown 稿）：
     - `MISSING_SOURCE_REF`：可见 `code` 块缺少 `sourceRef`；
     - `INVALID_SOURCE_REF_FILE`：`sourceRef.file !== sourceMeta.fileName`；
     - `INVALID_SOURCE_REF_RANGE`：`startLine`/`endLine` 非正整数、倒挂或越界 `> lineCount`；
     - `SOURCE_REF_CODE_MISMATCH`：`code` 块实际文本与真实源码 `[startLine..endLine]` 切片不一致；
     - `INVALID_HIGHLIGHT_LINES`：`highlightLines` 存在非整数或越出 `[startLine, endLine]` 的行号。
3. **顺手修复 M2-P0 早收误导缺陷**：
   - 在 [exploration.ts](apps/web/src/agent/exploration.ts) 中，按需探索模式（未预先注入全文）下，若本轮尚未调用过原文/源码读取工具（`this.reads.size === 0`），**禁止发送 `suggestFinish` 早收提示**，彻底消除模型首轮未查证就跳步 `finish` 的漏洞。

---

## 3. 两批实施切分

### M3.1 Batch 1（P0 · 基础设施、AST 按需读码、溯源硬门禁与前端入口）

1. **Java WASM AST 解析器**（`apps/server/src/articles/java-ast.ts`）：
   - 引入 **`web-tree-sitter`**（纯 WASM，零 Windows C++ 编译依赖）与 Java `.wasm` 语法包（确认版本兼容性并做进程级单例初始化缓存）；
   - 实现 `parseJavaSource(code: string, fileName: string, instruction?: string): CodeSourceMeta`，提取 `package`、`imports`、`class`/`interface`/`enum`/`record`/`constructor`/`method`/`field`、注解、`startLine..endLine` 及方法体内的语法 `method_invocation` 名称清单；
   - 容错处理：含局部语法错误的 Java 片段不崩溃，置 `hasSyntaxError: true` 并尽量返回已解析符号。
2. **源码素材创建接口与前端入口**：
   - 扩展 `CreateArticleDto` / `ArticlesService.create()` 支持可选 `sourceKind`、`fileName`、`language`、`instruction`；当 `sourceKind === 'code'` 时调用 `parseJavaSource` 生成 `sourceMeta` 与兼容 `blocks`；
   - 前端 [CreateDialog.tsx](apps/web/src/components/CreateDialog.tsx) 与 [create.ts](apps/web/src/store/create.ts) 增加「**源码讲解（Java）**」页签（支持拖放/选择 `.java` 文件或直接粘贴 Java 代码 + 填写可选创作要求），保持原有 Markdown 导入与粘贴流程零变动。
3. **复用 `outline_source` / `read_source` 实现渐进式读码（不膨胀工具数）**：
   - 扩展 [source-observation.ts](apps/server/src/llm/source-observation.ts) 与 [tools.ts](apps/server/src/llm/tools.ts)（**严禁在 JSON Schema 中使用 `if/then/oneOf`，保持扁平兼容 GPT 与 DeepSeek**）：
     - `outline_source`（`code` 模式）：返回文件名、总行数、创作要求、imports 摘要与带行号/注解/语法调用清单的 AST 符号大纲；
     - `read_source`（`code` 模式）：支持三种互斥/组合查询，统一返回带真实 1-based 行号前缀（如 `42 | synchronized (lock) {`）的文本及 `sourceVersion`：
       1. `symbolId`（如 `sym_2`，可选 `contextLines: 0..5`）读取指定符号完整实现；
       2. `startLine` + `endLine`（单次上限 120 行，防上下文爆炸）按行区间精读；
       3. `query`（纯字面量子串搜索，最多返回 20 条命中行及上下文）快速定位关键字/注解/异常类。
4. **`sourceRef` 水合、`split_code` 同步与卡片行号高亮渲染**：
   - [patches.ts](packages/shared/src/patches.ts) + [exploration.ts](apps/web/src/agent/exploration.ts)：支持 `revise_blocks` 的 `sourceRef` 自动水合与校验，`split_code` 自动切分 `sourceRef` 并按新区间分流 `highlightLines`；`verifyCodeGrounding` 接入 `hardErrors` 与 `preview_variants`；补齐未读源码/原文禁发早收保护。
   - [BlockView.tsx](apps/web/src/render/BlockView.tsx) + [card.css](apps/web/src/render/card.css)：当 `code` 块携带 `sourceRef` 时，在代码块头部显示源码定位标签（如 `OrderService.java · L42–L55`），渲染对应绝对行号列，并对 `highlightLines` 施加醒目但克制的高亮底色（保证离屏测高与导出 PNG 一致）。

---

### M3.1 Batch 2（P1 · 源码讲解提示词、隔离式独立审查 Sub-Agent 与离线评测夹具）

1. **`code` 模式初稿与探索修版提示词**（[agent.service.ts](apps/server/src/llm/agent.service.ts)、[article-context.ts](apps/server/src/llm/article-context.ts)、[draft-blocks.ts](apps/server/src/llm/draft-blocks.ts)）：
   - `draft()` 检测到 `article.sourceKind === 'code'` 时，注入 `instruction`、AST 大纲和带行号源码（超 400 行时注入大纲 + 头部片段并提示修版期用 `read_source` 补读），要求模型：
     - 每个 `code` 块填写 `sourceRef` 和可选 `highlightLines`，并由 `DraftBlocks` 在服务端完成确定性切片水合与校验；
     - 严格区分**源码实证**与**外部未提供的依赖/调用方/配置**，缺失实现必须诚实说明，禁止编造源码中不存在的逻辑；
   - `step()` 在 `code` 探索模式下只给文件名、行数、创作要求和简要规则，引导模型用 `outline_source` / `read_source` 按需核验。
2. **隔离式独立技术审查 Sub-Agent（`delegate_review`）**：
   - 新增服务端 `apps/server/src/llm/code-review.service.ts` 与路由 `POST /agent/decks/:deckId/review`；
   - **严格上下文隔离**：新建独立单轮对话，只输入「审慎 Java 技术评审提示词 + 带行号真实源码 + AST 大纲 + 用户创作要求 + 当前可见画布 JSON + `verifyCodeGrounding` 结果」，**绝不传入主 Agent 的历史消息、工具轨迹或自述摘要**，且不给审查模型任何写入工具；
   - 返回结构化 `ReviewReport`（`verdict`、`summary`、`issues[]` 含 `severity/category/pageIndex/blockId/sourceLines/claim/evidence/suggestion`、`checkedAtCanvasVersion`、`sourceVersion`、`usage`）；
   - **预算与安全约束**：
     - 独立能力开关 `enableDelegateReview?: boolean`（`code` 模式默认 `true`，`markdown` 模式默认 `false`，`commit_only` 自动移除工具声明）；
     - 单次修版运行最多调用 **2 次** `delegate_review`，超出直接拒返；
     - `ReviewReport.usage` **强制并入主运行的修版 Token 总预算**（无隐藏成本）；
     - 审查结果存入 `ExplorationContext` 并在任意画布写入或 `sourceVersion` 变化后自动标 `stale`；
     - 审查意见作为结构化建议交由主 Agent 核验修复，**不作为无限阻断 Finish Gate 的硬错误**（避免同模型误报造成死循环）。
3. **M3.1 Java 源码讲解离线测试夹具与独立评分脚本**：
   - 新增 `scripts/benchmarks/java-cases.mjs`（4 份自编单文件 Java 教学源码，覆盖：事务自调用失效、并发锁释放边界与缺失外部 Lua/Redis 实现、状态机重试边界、超长调度方法拆分）及独立业务评分器（同时考核**关键知识点覆盖率**、**源码引用准确率**、**缺失实现诚实标注**与**物理排版健康**，防止模型靠少讲知识点钻空子）；
   - 新增离线端到端回归测试，验证 Batch 1 + Batch 2 全链路（零付费模型调用）。

---

## 4. 允许修改的文件路径白名单

**Batch 1**：
- `apps/server/package.json`（及根目录 `pnpm-lock.yaml`，仅新增 `web-tree-sitter` 与 Java WASM 语法包）
- `apps/server/prisma/schema.prisma`
- `packages/shared/src/types/source.ts`
- `packages/shared/src/types/deck.ts`
- `packages/shared/src/types/agent.ts`
- `packages/shared/src/article-index.ts`
- `packages/shared/src/code-grounding.ts`（新增）
- `packages/shared/src/patches.ts`
- `packages/shared/src/index.ts`
- `packages/shared/src/__tests__/code-grounding.spec.ts`（新增）
- `packages/shared/src/__tests__/patches.spec.ts`
- `apps/server/src/articles/java-ast.ts`（新增）
- `apps/server/src/articles/__tests__/java-ast.spec.ts`（新增）
- `apps/server/src/articles/dto/create-article.dto.ts`
- `apps/server/src/articles/articles.service.ts`
- `apps/server/src/articles/articles.controller.ts`
- `apps/server/src/llm/source-observation.ts`
- `apps/server/src/llm/tools.ts`
- `apps/server/src/llm/__tests__/explore.spec.ts`
- `apps/web/src/api/endpoints.ts`
- `apps/web/src/store/create.ts`
- `apps/web/src/components/CreateDialog.tsx`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `apps/web/src/render/BlockView.tsx`
- `apps/web/src/render/card.css`
- `scripts/benchmarks/__tests__/explore-dom.mjs`

**Batch 2**：
- `packages/shared/src/types/agent.ts`
- `packages/shared/src/exploration-context.ts`
- `packages/shared/src/__tests__/exploration-context.spec.ts`
- `apps/server/src/llm/article-context.ts`
- `apps/server/src/llm/draft-blocks.ts`
- `apps/server/src/llm/draft-spec.ts`
- `apps/server/src/llm/code-review.service.ts`（新增）
- `apps/server/src/llm/__tests__/code-review.spec.ts`（新增）
- `apps/server/src/llm/llm.module.ts`
- `apps/server/src/llm/tools.ts`
- `apps/server/src/llm/agent.service.ts`
- `apps/server/src/llm/agent.controller.ts`
- `apps/server/src/llm/__tests__/explore.spec.ts`
- `apps/web/src/api/endpoints.ts`
- `apps/web/src/agent/exploration.ts`
- `apps/web/src/agent/runner.ts`
- `apps/web/src/agent/useAgent.ts`
- `apps/web/src/agent/__tests__/explore-runner.spec.ts`
- `scripts/benchmarks/java-cases.mjs`（新增）
- `scripts/benchmarks/explore-browser.mjs`
- `scripts/benchmarks/explore-live.mjs`

---

## 5. 验收标准与命令

### 第一步：离线工程验收（每批完成后必跑，零付费调用）

必须覆盖以下核心反例与回归：
1. **Java AST 解析准确性**：含 `package`、`imports`、注解（`@Transactional`）、泛型方法、内部类、构造器、枚举/record、字段常量与局部语法错误的 `.java` 样例，准确提取 1-based 起止行号与语法调用名；
2. **渐进式按需读码**：验证 `outline_source` 及 `read_source` 的 `symbolId`、`startLine..endLine`（含 >120 行上限拦截）、`query` 三种读取方式均返回准确 1-based 行号与 `sourceVersion`，且不影响存量 Markdown 章节读取；
3. **确定性水合与溯源硬门禁**：
   - `revise_blocks` 仅传 `sourceRef` 时自动水合真实源码切片；传篡改后的 `code` 时被硬拒绝；
   - `split_code` 拆分带 `sourceRef` 与 `highlightLines` 的代码块后，子块行号区间连续衔接、高亮行精准分流，且 `verifyCodeGrounding` 全过；
   - 越界行号、错误文件名、高亮行越界、缺失 `sourceRef` 均在 Finish Gate 与 `preview_variants` 中硬拦截；
4. **M2-P0 早收缺陷回归**：按需模式第 1 轮尚未调用任何源码/原文读工具时，即使版面健康也不发出 `suggestFinish` 早收提示；
5. **隔离式 `delegate_review` 契约**：验证审查请求消息体**零包含主 Agent 历史对话**、无写工具声明、超 2 次调用拒返、`commit_only` 禁用、审查消耗透明计入主运行修版 Token 预算、后续改稿后旧审查结果在 `ExplorationContext` 中自动标 `stale`；
6. **存量兼容性与实库升级**：既有 **366 项单测**全绿、Markdown `computeSourceVersion` 哈希零变化；在独立本地 PostgreSQL 测试库跑通 `db push` 验证存量 `Article` 记录平滑获得 `sourceKind = 'markdown'`。

标准离线命令（`ds_run_and_triage`，`offline: true`）：
1. `shared`
2. `typecheck`
3. `test`（既有 366 项 + M3.1 新增单测全绿，0 失败）
4. `build`
5. `node scripts/benchmarks/__tests__/explore-dom.mjs`（含真实 Edge 浏览器下的 Java 代码块行号 + 高亮渲染与分页回归）

### 第二步：真实模型对照与 `delegate_review` 消融（离线全绿并经用户确认后执行）

使用 4 份未见过的自编 Java 单文件案例，分别测试：
- **基础能力验证**：输入 `.java` + 创作要求，检验知识点覆盖率、源码引用准确率、缺失实现诚实标注率与版面健康率；
- **`delegate_review` 单开关消融**（关闭 vs 开启 `enableDelegateReview`）：实测独立审查究竟能否抓住技术错解、还是引入误报与额外 Token 成本，用真实数据决定是否默认开启。

---

## 附录　已完成里程碑索引

- **M2-P0 封板（已完成并止损归档）**：实现提交 `510bb6b`（366 项单测、动态预算、SplitMerge 离屏试排、紧凑对比表与 `apply_variant`）、32 条双模型效率对照归档提交 `a38eda6`（见 [M2-P0效率对照/验收报告.md](evals/benchmarks/exploration/M2-P0效率对照/验收报告.md)）。
- **M1 封板（已完成并归档）**：实现提交 `5ab2b9d`（308 项单测、三层 CAS、双层锁定与 UI、`checkpoint`、`sourceVersion`、PostgreSQL 并发实库验证）、封板验收提交 `3622a47`（见 [M1封板/验收报告.md](evals/benchmarks/exploration/M1封板/验收报告.md)）。
- **P0 32 条消融闭环**：提交 `f248847`（见 [逐稿对照.html](evals/benchmarks/exploration/2026-12-19T11-20-35-513Z/逐稿对照.html)）。
