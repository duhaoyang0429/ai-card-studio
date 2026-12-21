# AI Card Studio · M3.2 TypeScript 单文件源码支持计划

**状态｜待用户确认，尚未开工**　　2026 年 12 月 21 日

本次仅起草计划。收到用户明确确认后，单批实施并先跑全量离线验收（零付费调用）；验收通过并归档后，可按需对本项目真实源码（[runner.ts](apps/web/src/agent/runner.ts) / [exploration-context.ts](packages/shared/src/exploration-context.ts)）运行一次端到端讲解演示。

---

## 1. 阶段定位与范围边界

**目标**：将 M3.1 已验证跑通的单文件 Java 源码讲解引擎扩展为**可插拔多语言源码引擎（Java + TypeScript / TSX）**，验证 AST 符号抽象、渐进式按需读码、`sourceRef` 原样水合与确定性源码溯源校验的跨语言通用性，并跑通**「用 AI Card Studio 讲解本项目自身 `runner.ts`」**的自举验收场景。

**工程红线（极简、零新依赖、零库迁移）**：
- **零新依赖**：复用 `apps/server` 已安装的 `web-tree-sitter` 与 `tree-sitter-wasms/out/{tree-sitter-typescript.wasm,tree-sitter-tsx.wasm}`（已核实两个 `.wasm` 文件均已在本地 `node_modules` 就绪），**严禁用正则冒充 TS AST**；
- **零数据库变更**：`Article.sourceKind` 与 `Article.sourceMeta` 已在 M3.1 同步至 PostgreSQL，本次无需改动 `schema.prisma`；
- **对 Java、Markdown 与既有 444 项单测 100% 向下兼容**：不破坏 `initJavaAst`/`parseJavaSource`、`CODE_REVIEW_SYSTEM_PROMPT`、`fromJava` 与历史评测脚本。

---

## 2. 契约扩展与模块设计

### 2.1 共享契约扩展（[source.ts](packages/shared/src/types/source.ts)）

```ts
export type CodeLanguage = 'java' | 'typescript';

export type CodeSymbolKind =
  | 'package'
  | 'class'
  | 'interface'
  | 'enum'
  | 'record'
  | 'constructor'
  | 'method'
  | 'field'
  | 'type'
  | 'function'
  | 'const';
```

- `CodeSymbol.kind` 扩展支持 TS 常见的 `'type'`（`type_alias_declaration`）、`'function'`（函数声明与顶层箭头/函数表达式）、`'const'`（导出常量）；
- `.ts` 与 `.tsx` 均归入 `language: 'typescript'`，解析层根据 `fileName` 是否以 `.tsx` 结尾自动选择 `tree-sitter-tsx.wasm` 或 `tree-sitter-typescript.wasm`；
- `code-grounding.ts` 与 `patches.ts` 天然读取 `meta.language`（自动填充 `lang: 'typescript'`），确保 `sourceRef` 原样水合、`split_code` 切分与 `verifyCodeGrounding` 跨语言无缝复用。

### 2.2 服务端 TypeScript / TSX WASM AST 与统一分发层

1. **新增 `apps/server/src/articles/ts-ast.ts`**：
   - 使用 `web-tree-sitter` 加载 `tree-sitter-typescript.wasm`（`.ts`）与 `tree-sitter-tsx.wasm`（`.tsx`），进程级单例缓存；
   - 实现 `initTypeScriptAst()` 与 `parseTypeScriptSource(code: string, fileName: string, instruction?: string): CodeSourceMeta`：
     - `imports`：提取 `import_statement`（上限 40 条，与 Java 口径一致）；
     - `symbols`：提取顶层与类内符号，带精确 1-based `startLine..endLine`、紧凑 `signature`（不含函数/类体）、`parentId`、`annotations`（装饰器 `@Injectable()` 等）与语法级 `calls`（从 `call_expression` 提取标识符或成员方法名，去重，明确为语法调用名而非跨文件类型解析）：
       - `class_declaration` / `abstract_class_declaration` → `'class'`
       - `interface_declaration` → `'interface'`
       - `type_alias_declaration` → `'type'`
       - `enum_declaration` → `'enum'`
       - `function_declaration`（含 `export` / `async`）→ `'function'`
       - 顶层 `lexical_declaration` / `variable_declaration`：若初始化为 `arrow_function` / `function_expression` 则记为 `'function'`；若为 `export const` 常量则记为 `'const'`（避免把函数体内局部变量塞进大纲）；
       - 类成员 `method_definition`（`constructor` 或 `method`）、`public_field_definition`（`field`）；
     - **容错**：含局部语法错误的 TS/TSX 片段不抛异常，`hasSyntaxError: true` 并尽量返回已解析符号。
2. **新增 `apps/server/src/articles/code-ast.ts`**：
   - 封装 `initCodeAst(language)`、`parseCodeSource(language, code, fileName, instruction?)`、`inferCodeLanguage(fileName, explicit?)` 与 `normalizeCodeFileName(name, language)`，统一分发至 `java-ast.ts` / `ts-ast.ts`。
3. **更新 `CreateArticleDto` 与 `ArticlesService.create()`**：
   - `CreateArticleDto.language` 允许 `@IsIn(['java', 'typescript'])`；
   - 当 `sourceKind === 'code'` 时，若未显式传 `language`，按 `fileName` 后缀推断（`\.tsx?$` → `'typescript'`，其余默认 `'java'` 兼容 M3.1）；
   - 生成兼容 `blocks: [{ id: 'sb0', kind: 'h2', text: fileName }, { id: 'sb1', kind: 'code', lang: language, code: rawSource }]`。

### 2.3 语言感知的提示词与独立审查

- [draft-spec.ts](apps/server/src/llm/draft-spec.ts)、[agent.service.ts](apps/server/src/llm/agent.service.ts)、[tools.ts](apps/server/src/llm/tools.ts)：将“Java 单文件源码讲解”泛化为按 `sourceMeta.language` 动态输出 `Java` 或 `TypeScript`（保持工具 JSON Schema 完全扁平，无 `if/then/oneOf/anyOf`）；
- [code-review.service.ts](apps/server/src/llm/code-review.service.ts)：新增 `buildCodeReviewSystemPrompt(language: CodeLanguage)`，保留既有 `export const CODE_REVIEW_SYSTEM_PROMPT = buildCodeReviewSystemPrompt('java')`（确保 `code-review.spec.ts` 原断言零破坏），同时 TypeScript 审查使用 `TypeScript 技术评审员` 提示词。

### 2.4 前端统一「源码讲解」入口（Java + TypeScript）

- [create.ts](apps/web/src/store/create.ts) & [endpoints.ts](apps/web/src/api/endpoints.ts)：
  - 扩展支持 `.java` / `.ts` / `.tsx` 文件读取（`readCodeFile(file)` 自动识别语言），新增 `fromCode(code, fileName, language, instruction)` 并保留 `fromJava` 兼容别名；
- [CreateDialog.tsx](apps/web/src/components/CreateDialog.tsx)：
  - 将「源码讲解（Java）」页签升级为「**源码讲解**」，支持选择语言（`Java` / `TypeScript`）、拖入或选择 `.java` / `.ts` / `.tsx` 文件（自动切换对应语言与默认文件名）以及填写自然语言创作要求。

---

## 3. 允许修改的文件路径白名单

- `packages/shared/src/types/source.ts`
- `apps/server/src/articles/ts-ast.ts`（新增）
- `apps/server/src/articles/code-ast.ts`（新增）
- `apps/server/src/articles/__tests__/ts-ast.spec.ts`（新增）
- `apps/server/src/articles/dto/create-article.dto.ts`
- `apps/server/src/articles/articles.service.ts`
- `apps/server/src/llm/tools.ts`
- `apps/server/src/llm/draft-spec.ts`
- `apps/server/src/llm/agent.service.ts`
- `apps/server/src/llm/code-review.service.ts`
- `apps/server/src/llm/__tests__/code-review.spec.ts`
- `apps/server/src/llm/__tests__/explore.spec.ts`
- `apps/web/src/api/endpoints.ts`
- `apps/web/src/store/create.ts`
- `apps/web/src/components/CreateDialog.tsx`
- `scripts/benchmarks/__tests__/explore-dom.mjs`

---

## 4. 验收标准与命令（全程离线，零付费调用）

必须新增并跑通以下测试与反例：
1. **真实项目源码自举 AST 解析（`ts-ast.spec.ts`）**：
   - 使用真实 WASM 解析本项目真实文件：[runner.ts](apps/web/src/agent/runner.ts)（>1,300 行）、[exploration-context.ts](packages/shared/src/exploration-context.ts)、以及真实 TSX 文件 [BlockView.tsx](apps/web/src/render/BlockView.tsx)；
   - 断言 `hasSyntaxError === false`，准确提取 `runAgent`、`ExplorationContext`（含类方法与 `calls`）、`BlockView`、导出常量/类型/接口的精确 1-based 起止行号；
   - 覆盖装饰器（`@Injectable`）、局部语法错误容错（`hasSyntaxError === true` 不抛错）、CRLF 行尾与空文件。
2. **服务端按需读码、水合与审查跨语言验证（`explore.spec.ts`、`code-review.spec.ts`）**：
   - `observeSource` 对 TS 源码（以真实 `exploration-context.ts` 或 TS 样例）正确返回 AST `outline_source` 及 `symbolId` / `startLine..endLine` / `query` 精确行号片段；
   - `AgentService.step()` 与 `CodeReviewService.review()` 对 `language='typescript'` 注入 TypeScript 提示词且隔离不泄漏主历史，同时保持 `language='java'` 所有旧单测全绿。
3. **真实 Edge DOM 自举渲染回归（`explore-dom.mjs`）**：
   - 用真实 `runner.ts` 或 `exploration-context.ts` 片段构造 TypeScript 源码讲解场景，跑通 `revise_blocks` 仅传 `sourceRef` 自动水合（自动补齐 `lang: 'typescript'`）→ `split_code` 拆分并分流 `highlightLines` → `verifyCodeGrounding` 通过 → 真实 Edge DOM 渲染验证 `.b-code-line` 行数与绝对行号零幽灵空行。

标准离线验收命令（`ds_run_and_triage`，`offline: true`）：
1. `shared`
2. `typecheck`
3. `test`（既有 444 项 + M3.2 新增单测全绿，0 失败）
4. `build`
5. `node scripts/benchmarks/__tests__/explore-dom.mjs`

---

## 附录　已完成里程碑索引

- **M3.1.2 三模型审查门禁配对实测**：提交 `31574f8`（444 项单测、三模型 24 条 100% 正常提交、验证知识点正交互效应 `+0pp → +5pp → +10pp` 并保持自动门禁默认关闭，见 [M3.1.2三模型审查门禁对照/验收报告.md](evals/benchmarks/exploration/M3.1.2三模型审查门禁对照/验收报告.md)）。
- **M3.1.1 检查点双触发审查门禁**：实现 `a4f90e1`、单变量配对复测 `73d75ae`（见 [M3.1.1审查门禁对照/验收报告.md](evals/benchmarks/exploration/M3.1.1审查门禁对照/验收报告.md)）。
- **M3.1 Java 单文件源码讲解模式**：Batch 1 `1243dba`、Batch 2 `30af92c`（PostgreSQL 实库升级同步）、16 条双开关实测 `2b2504a`（见 [M3.1源码讲解实测/验收报告.md](evals/benchmarks/exploration/M3.1源码讲解实测/验收报告.md)）。
- **M2-P0 低成本多方案试排**：实现 `510bb6b`、32 条双模型效率对照与止损 `a38eda6`。
- **M1 Agent Harness 地基与安全锁**：实现 `5ab2b9d`、封板验收 `3622a47`。
