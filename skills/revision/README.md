# Revision Skill（修版策略 Skill）

本目录存放修版 Agent 的**可学习决策策略**。`baseline.md` 是 P1 阶段的基线 Skill，忠实保留
P0 提交 `9d0ebea` 的探索修版行为；程序侧的运行时事实、安全校验、工具权限、预算轮次与提交门禁
不在此目录内，也不会因替换 Skill 而改变。

## 目录结构

```
skills/revision/
├── baseline.md   # P1 基线修版决策策略（canonical Markdown）
└── README.md     # 本说明
```

`baseline.md` 通过 `scripts/build-revision-skills.mjs` 内嵌到 `packages/shared/src/revision-skills.generated.ts`，
前端（Vite/Vitest）、服务端（NestJS/tsup）与评测脚本共用同一份内容与哈希。修改 Markdown 后运行：

```bash
pnpm skills:build     # 或 node scripts/build-revision-skills.mjs
pnpm skills:check     # 校验生成物与 Markdown 一致
yarn / npx 场景：pnpm --filter @rcs/shared build 前先执行上面命令
```

`pnpm test` 的 `pretest` 会自动重新生成内嵌文件；测试 `revision-skill.spec.ts` 同时校验
内嵌内容与磁盘 Markdown 一致。

## 文件格式

```markdown
---
id: baseline                 # 小写字母/数字/下划线/连字符，作为请求级选择标识
version: 1.0.0               # 稳定版本标识（可任意版本字符串）
description: 可选的说明
preview_shot_hint: enabled   # enabled | disabled：是否允许偏空页试排催办
suggest_finish: enabled      # enabled | disabled：是否允许达标早收建议
---

## section.name

段落正文，可包含运行时变量 {{variable}}。
```

- 段落以 `## <name>` 分隔，段落名只能使用 `[a-z0-9_.-]`；正文里的其他 Markdown 标题（如
  `explore.header` 中的 `## 探索模式…`）会被保留为正文，不会被误解析为段落。
- 所有运行时事实必须通过 `{{变量}}` 注入，不允许把轮次、剩余 Token、页码、违规项写死在 Skill。
  缺失变量、空段落、缺版本、缺必需段落、未知前置字段都会在加载时抛出 `RevisionSkillError`。
- 内容哈希为规范化换行后的 SHA-256；`revisionSkillChars` 为规范化 Markdown 的字符数。

## 段落职责

| 前缀 | 用途 | 渲染方 |
| --- | --- | --- |
| `revise.base` / `revise.closing` | 出厂修订规则（未自定义 revise 提示词时使用） | AgentService |
| `explore.*` | 探索模式系统提示词（源码/图文、工作轮/提交轮、试排/审查、结束时机） | AgentService |
| `tool.*` | 探索模式工具顶层描述（不改工具参数 Schema、可用性与执行语义） | tools.ts |
| `todo.*` | ExplorationRun 动态待办（指令、审查、试排催办、timing、截断重试、软优化清单等） | exploration.ts / runner.ts |

运行时状态由程序计算，例如：`round`、`maxRounds`、`remaining`、`timing`、`violations`、
`soft`、`directive`、`pending`、`issueCount`、`majorCount`、`items`、`thinPages`、`pages`、
`imagesUsed`、`gap`、`excess`、`imagesMax`、`totalCards`、`issues`、`summary`、`mode`、`summary`（代码描述）。

## 显式选择与隔离

- 不指定参数时一律使用产品默认 `baseline`；legacy 模式与 draft 阶段完全不使用修版 Skill。
- HTTP `/agent/decks/:deckId/step` 只接受 `revisionSkillId`（安全标识，非文件路径）；服务端从内置
  只读注册表解析，未知或非法标识直接 400 拒绝，**不会静默回退**。
- 前端 `runAgent` 支持 `revisionSkillId` / `revisionSkill` / `revisionSkillRegistry`（后两项用于单测
  注入临时 Skill，不来自客户端输入）。并发运行各自持有解析后的 Skill 对象，不依赖全局可变状态。
- 评测脚本：`node scripts/benchmarks/explore-live.mjs ... --revision-skill baseline`
  （仅接受内置注册表中的标识）。每条探索轨迹记录 `revisionSkillId`、`revisionSkillVersion`、
  `revisionSkillHash`、`revisionSkillSource`、`revisionSkillChars`。
- 服务端返回的 Skill 版本/哈希与前端本地解析不一致时，运行失败并给出明确提示。

## 不可进化的程序边界

以下内容刻意保留在代码中，Skill 只能调整文字策略，不能改变执行结果：

- 用户指令与授权、锁定块/锁定页（`checkContentLocks` / `checkLockedBlocks` / `checkPageLocks`）
- 版本一致性与 CAS、`sourceVersion`、画布版本校验
- 源码真实性与 `sourceRef` / `verifyCodeGrounding` / `CodeProtection` 保真校验
- 禁止编造事实、平台硬限制、工具参数校验、工具可用性与 Schema
- Token 预算、最大轮次、`commit_only` 强制只读与提交门禁、`repeats` 熔断
- 最终 `finish` 的确定性硬错误校验与锁定校验
- 用户自定义 revise/style/cover/提示词配置（`PromptsService` 自定义行优先，不被覆盖）

## 后续候选 Skill（P2 起）

- 新增 `skills/revision/<id>.md` 并运行 `pnpm skills:build`，或在单测中通过
  `parseRevisionSkillMarkdown` / `createRevisionSkillRegistry` 构造临时 Skill 验证后再入库。
- 需要新的策略开关或段落时，同步扩展 `REQUIRED_REVISION_SKILL_SECTIONS` 与解析/渲染逻辑，
  保持 baseline 行为等价测试全部通过。
- 本阶段**不**生成 revised / reconstructed / recombined 候选策略，也不改变默认 baseline 行为
  （包括 P0 已发现的偏空页盲目催办 `preview_variants`；后续候选可将 `preview_shot_hint: disabled`
  或替换 `todo.preview_hint` 来做 A/B 对照）。
