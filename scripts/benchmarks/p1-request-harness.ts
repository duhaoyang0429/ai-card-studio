// P1 baseline request harness: drives the real web runner against the real server
// AgentService with a scripted LLM, capturing the exact model requests (system
// prompt, user/tool messages, tool definitions and generation options).
// Captured against P0 commit 9d0ebea before policy extraction; the same harness
// is replayed by the equivalence spec after refactoring.
import {
  buildArticleIndex,
  defaultDeckSettings,
  metricsKeyOfSettings,
  type AgentMessage,
  type AgentMode,
  type AgentStepPhase,
  type AgentStepResponse,
  type AgentTokenUsage,
  type AgentToolCall,
  type ArticleIndex,
  type CardBlock,
  type DeckSettings,
  type DraftProposal,
  type LayoutReport,
  type LayoutSnapshot,
  type LockedPageSpec,
  type ReviewReport,
  type SourceArticle,
} from '@rcs/shared';
import { runAgent, type AgentContext, type DeckCheckpoint, type RunnerApi } from '../../apps/web/src/agent/runner';
import { AgentService } from '../../apps/server/src/llm/agent.service';
import { DEFAULT_PROMPTS } from '../../apps/server/src/prompts/default-prompts';

export interface CapturedRequest {
  messages: AgentMessage[];
  tools?: unknown;
  temperature?: number;
  model?: string;
}

export interface ScriptTurn {
  calls: Array<{ name: AgentToolCall['name']; args?: unknown }>;
  finishReason?: 'stop' | 'tool_calls' | 'length';
  usage?: AgentTokenUsage;
}

export interface HarnessConfig {
  id: string;
  article: SourceArticle;
  draftBlocks: CardBlock[];
  script: ScriptTurn[];
  report?: Partial<LayoutReport>;
  runOptions?: Record<string, unknown>;
  skipDraft?: boolean;
  customRevisePrompt?: string;
  lock?: {
    lockedBlockIds?: string[];
    lockedPages?: LockedPageSpec[];
  };
  reviewReport?: ReviewReport;
  delayMs?: number;
  /** 仅重构后用于 Skill 替换测试 */
  revisionSkill?: unknown;
  revisionSkillId?: string;
  revisionSkillRegistry?: unknown;
  /** 仅测试：篡改服务端返回的 Skill 追踪，用于验证客户端拒绝版本不一致 */
  tamperResponseSkill?: Record<string, unknown>;
}

export interface HarnessResult {
  requests: CapturedRequest[];
  states: Array<Record<string, unknown>>;
  decisions: Array<Record<string, unknown>>;
  stepResponses: AgentStepResponse[];
}

const DEFAULT_USAGE: AgentTokenUsage = { promptTokens: 100, completionTokens: 20 };

export function textArticle(): SourceArticle {
  return {
    id: 'article-text',
    title: '重试指南',
    markdown: '# 重试指南\n\n只在超时后重试。',
    images: [],
    createdAt: '',
    updatedAt: '',
    blocks: [
      { id: 's0-h', kind: 'h2', text: '重试指南' },
      { id: 's0-p', kind: 'p', text: '只在超时后重试。' },
    ],
  };
}

export function javaArticle(language: 'java' | 'typescript' = 'java'): SourceArticle {
  const lines = language === 'java'
    ? [
        'package demo;', // 1
        'public class Demo {', // 2
        '  private int x;', // 3
        '  void run() {', // 4
        '    helper();', // 5
        '  }', // 6
        '}', // 7
      ]
    : [
        'export class Demo {', // 1
        '  private x = 0;', // 2
        '  run() {', // 3
        '    helper();', // 4
        '  }', // 5
        '}', // 6
        'export const done = true;', // 7
      ];
  const raw = lines.join('\n');
  const fileName = language === 'java' ? 'Demo.java' : 'Demo.ts';
  return {
    id: 'article-' + language,
    title: 'Demo',
    markdown: raw,
    images: [],
    createdAt: '',
    updatedAt: '',
    sourceKind: 'code',
    sourceMeta: {
      language,
      fileName,
      instruction: '讲清楚调用链',
      lineCount: lines.length,
      hasSyntaxError: false,
      imports: [],
      symbols: [{ id: 'sym_0', kind: 'class', name: 'Demo', signature: `class Demo`, startLine: 1, endLine: lines.length - (language === 'typescript' ? 1 : 0) }],
    },
    blocks: [
      { id: 'sb0', kind: 'h2', text: fileName },
      { id: 'sb1', kind: 'code', lang: language === 'java' ? 'java' : 'ts', code: raw },
    ],
  };
}

export function codeDraftBlocks(article: SourceArticle): CardBlock[] {
  const meta = article.sourceMeta!;
  const raw = article.markdown;
  return [
    { id: 'h', kind: 'h2', text: meta.fileName, sources: ['s0'] },
    { id: 'p', kind: 'p', text: '这里节选核心实现，省略其余代码。' },
    {
      id: 'c',
      kind: 'code',
      lang: meta.language === 'java' ? 'java' : 'ts',
      code: raw,
      sourceRef: { file: meta.fileName, startLine: 1, endLine: meta.lineCount },
      highlightLines: [1, meta.lineCount],
    },
  ];
}

export function textDraftBlocks(): CardBlock[] {
  return [{ id: 'p', kind: 'p', text: '任何错误都重试。' }];
}

function rawPage(blockIds: string[], index = 0) {
  return { index, blockIds, section: '', continued: false, fill: 0.8, overflow: false };
}

function makeSnapshot(deck: DeckCheckpoint, reportPatch?: Partial<LayoutReport>): LayoutSnapshot {
  const report: LayoutReport = {
    totalCards: 4,
    contentPages: 3,
    overflowPages: [],
    thinPages: [],
    avgFill: 0.82,
    fills: [0.81, 0.9, 0.87],
    exceedsPlatformLimit: false,
    withinTarget: true,
    imagesMin: 0,
    imagesMax: 0,
    imagesUsed: 0,
    ...reportPatch,
  };
  return {
    report,
    pages: [{
      index: 0,
      fill: report.fills[0] ?? 0.81,
      overflow: report.overflowPages.includes(0),
      blocks: deck.blocks.map((b) => ({
        id: b.id,
        kind: b.kind,
        text: (b.text ?? '').slice(0, 80),
        ...(b.sources ? { sources: b.sources } : {}),
      })),
    }],
    unusedImages: [],
  };
}

export async function runHarness(config: HarnessConfig): Promise<HarnessResult> {
  const article = config.article;
  const sourceIndex: ArticleIndex | undefined = article.sourceKind === 'code' ? buildArticleIndex(article) : undefined;
  const requests: CapturedRequest[] = [];
  const states: Array<Record<string, unknown>> = [];
  const decisions: Array<Record<string, unknown>> = [];
  const stepResponses: AgentStepResponse[] = [];

  const script = config.script;
  const llm = {
    async chat(messages: AgentMessage[], opts: { tools?: unknown; temperature?: number; model?: string } = {}) {
      const turn = script[requests.length];
      if (!turn) throw Error(`${config.id}: scripted LLM ran out at request ${requests.length + 1}`);
      if (config.delayMs) await new Promise((resolve) => setTimeout(resolve, config.delayMs));
      responses.push({
        messages: structuredClone(messages),
        ...(opts.tools !== undefined ? { tools: structuredClone(opts.tools) } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
      });
      const round = requests.length;
      return {
        message: {
          role: 'assistant',
          toolCalls: turn.calls.map((call, i) => ({
            id: `t${round}_${i}`,
            name: call.name,
            args: structuredClone(call.args ?? {}),
          })),
        },
        finishReason: turn.finishReason ?? 'tool_calls',
        usage: turn.usage ?? DEFAULT_USAGE,
        latencyMs: 1,
        model: 'offline',
      };
    },
  };
  // The order of llm.chat call and push matters for scripted indexing; keep the
  // LLM request recorded before the runner can advance.
  const responses = requests;

  const defaultPrompt = (key: string) => DEFAULT_PROMPTS.find((p) => p.key === key)!.content;
  const custom = config.customRevisePrompt;
  const getPrompt = (key: string) => (key === 'revise' && custom !== undefined ? custom : defaultPrompt(key));
  const prompts = {
    async get(key: string) { return getPrompt(key); },
    async getResolved(key: string) {
      return { content: getPrompt(key), custom: key === 'revise' && custom !== undefined };
    },
  };

  const service = new AgentService(
    llm as never,
    prompts as never,
    { get: async () => article } as never,
    { get: async () => ({ id: config.id, articleId: article.id }) } as never,
    { retrieveForArticle: async () => ({ mode: 'none', matches: [], injectedChars: 0, promptContext: '' }) } as never,
  ) as unknown as { step: (...args: unknown[]) => Promise<AgentStepResponse>; observe: (...args: unknown[]) => Promise<unknown> };

  const setup = defaultDeckSettings();
  const cover = { title: '重试', variant: 'poster' as const };
  const deck: DeckCheckpoint & { contentType: string } = {
    blocks: structuredClone(config.draftBlocks),
    cover,
    settings: structuredClone(setup),
    contentType: 'opinion',
    ...(config.lock?.lockedBlockIds?.length ? { lockedBlockIds: [...config.lock.lockedBlockIds] } : {}),
    ...(config.lock?.lockedPages?.length ? { lockedPages: structuredClone(config.lock.lockedPages) } : {}),
  };
  const conditions = { edits: 0, restores: 0, drafts: 0, commits: 0 };

  const checkpoint = (): DeckCheckpoint => structuredClone({
    blocks: deck.blocks,
    cover: deck.cover,
    settings: deck.settings,
    contentType: deck.contentType,
    ...(deck.lockedBlockIds ? { lockedBlockIds: deck.lockedBlockIds } : {}),
    ...(deck.lockedPages ? { lockedPages: deck.lockedPages } : {}),
    ...(deck.aiSnapshot ? { aiSnapshot: deck.aiSnapshot } : {}),
    ...(deck.disabledBlockIds ? { disabledBlockIds: deck.disabledBlockIds } : {}),
    ...(deck.overlays ? { overlays: deck.overlays } : {}),
  });

  const ctx: AgentContext = {
    checkpoint,
    currentPages: () => [rawPage(deck.blocks.map((b) => b.id))],
    userEditSeq: () => 0,
    previewCandidate: async (next) => ({
      pages: [rawPage(next.blocks.map((b) => b.id))],
      snapshot: makeSnapshot(next, config.report),
    }),
    commitCandidate: (_base, next) => {
      Object.assign(deck, structuredClone(next));
      conditions.edits++;
      conditions.commits++;
      return true;
    },
    applyDraft: (proposal: DraftProposal) => {
      conditions.drafts++;
      if (deck.blocks.length === 0) deck.blocks = structuredClone(proposal.blocks);
    },
    restore: (cp: DeckCheckpoint) => {
      Object.assign(deck, structuredClone(cp));
      conditions.restores++;
    },
    applyPatches: ({ patches }) => {
      const block = deck.blocks.find((b) => b.id === patches[0]?.blockId);
      if (block && patches[0]?.block) {
        Object.assign(block, patches[0].block);
        conditions.edits++;
        return { applied: 1, skipped: [] };
      }
      return { applied: 0, skipped: ['missing block'] };
    },
    applyCover: (patch) => { deck.cover = { ...deck.cover, ...patch }; },
    applySettings: (patch) => { deck.settings = { ...deck.settings, ...patch } as DeckSettings; },
    onState: (state) => { states.push(state as unknown as Record<string, unknown>); },
    async measure(): Promise<LayoutSnapshot> {
      return makeSnapshot(deck, config.report);
    },
  };

  const draftProposal: DraftProposal = {
    contentType: 'opinion',
    targetCards: 4,
    rationale: '',
    cover,
    blocks: structuredClone(config.draftBlocks),
  };

  const api: RunnerApi = {
    draft: async () => draftProposal,
    observe: async (id, name, args) => {
      void id; void name; void args;
      return service.observe(config.id, 'user-1', name, args) as never;
    },
    ...(config.reviewReport
      ? { review: async () => structuredClone(config.reviewReport!) }
      : {}),
    async step(id, messages, model, _signal, mode, phase, enablePreviewVariants, enableDelegateReview, requestedSkillId) {
      const args: unknown[] = [id, 'user-1', messages, model, mode, phase, enablePreviewVariants, enableDelegateReview];
      // Temp skills injected through the harness are shared as objects so both
      // the browser runner and the server resolve the exact same skill content.
      const skillRef = config.revisionSkill !== undefined
        ? config.revisionSkill
        : (requestedSkillId ?? config.revisionSkillId);
      if (skillRef !== undefined) args.push(skillRef);
      const response = await (service.step(...args) as Promise<AgentStepResponse>);
      const recorded = structuredClone(response);
      if (config.tamperResponseSkill) {
        recorded.revisionSkill = { ...(recorded.revisionSkill ?? {}), ...config.tamperResponseSkill } as never;
      }
      stepResponses.push(recorded);
      return recorded as never;
    },
  };

  await runAgent(ctx, {
    deckId: config.id,
    api,
    mode: 'explore' as AgentMode,
    model: 'offline-model',
    ...(sourceIndex ? { source: sourceIndex } : {}),
    ...(config.skipDraft ? { skipDraft: true } : {}),
    ...(config.runOptions ?? {}),
    ...(config.revisionSkill !== undefined ? { revisionSkill: config.revisionSkill } : {}),
    ...(config.revisionSkillRegistry !== undefined ? { revisionSkillRegistry: config.revisionSkillRegistry } : {}),
    ...(config.revisionSkillId !== undefined ? { revisionSkillId: config.revisionSkillId } : {}),
    onDecision: (decision) => { decisions.push(decision as unknown as Record<string, unknown>); },
  } as never);

  return { requests, states, decisions, stepResponses };
}

export interface ScenarioResult {
  description: string;
  runs: Array<{ name: string; requests: CapturedRequest[] }>;
}

const article = textArticle();
const java = javaArticle('java');
const ts = javaArticle('typescript');
const javaIndex = buildArticleIndex(java);
const tsIndex = buildArticleIndex(ts);
const textIndex = buildArticleIndex(article);

function edit(text: string): AgentToolCall {
  return {
    name: 'revise_blocks',
    args: { reason: '修正重试条件', patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text } }] },
  };
}

function finish(summary = '已核对重试条件'): AgentToolCall {
  return { name: 'finish', args: { summary } };
}

const simulatedUsage = [8_800, 8_800, 8_800, 8_800, 8_800, 11_500, 11_000, 10_500]
  .map((tokens) => ({ promptTokens: tokens - 1_000, completionTokens: 1_000 }));

function writes(count = 9): ScriptTurn[] {
  return Array.from({ length: count }, (_, i) => ({ calls: [edit('版本' + i)] }));
}

const reviewReport: ReviewReport = {
  verdict: 'needs_fix',
  summary: '请优先修复事实越界',
  issues: [{
    severity: 'major',
    category: 'technical_fact',
    blockId: 'p',
    sourceLines: [4, 5],
    claim: '画布对调用链的描述不完整',
    evidence: '源码第 4-5 行可见 helper 调用',
    suggestion: '补充 helper 调用与返回值说明',
  }],
  checkedAtCanvasVersion: 0,
  sourceVersion: 'v1',
  usage: { promptTokens: 700, completionTokens: 300 },
};

const scenarios: Record<string, () => Promise<ScenarioResult>> = {
  'article-first-revise': async () => ({
    description: '普通图文首次修版（首次查页、改稿、提交）',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'article-first-revise',
        article,
        draftBlocks: textDraftBlocks(),
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [edit('只在超时后重试。')] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'java-source': async () => ({
    description: 'Java 源码讲解模式（大纲、读源码、改稿、提交）',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'java-source',
        article: java,
        draftBlocks: codeDraftBlocks(java),
        script: [
          { calls: [{ name: 'outline_source', args: {} }] },
          { calls: [{ name: 'read_source', args: { symbolId: 'sym_0' } }] },
          { calls: [edit('这里节选核心实现，省略其余代码。')] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'typescript-source': async () => ({
    description: 'TypeScript 源码讲解模式',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'typescript-source',
        article: ts,
        draftBlocks: codeDraftBlocks(ts),
        script: [
          { calls: [{ name: 'outline_source', args: {} }] },
          { calls: [{ name: 'read_source', args: { symbolId: 'sym_0' } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'overflow-code-block': async () => ({
    description: '源码稿存在溢出代码块，先被拒绝提交再拆分代码',
    runs: [{
      name: 'verbatim_full',
      requests: (await runHarness({
        id: 'overflow-code-block',
        article: java,
        draftBlocks: codeDraftBlocks(java),
        report: { overflowPages: [0], fills: [1.31, 0.9, 0.87], avgFill: 0.9 },
        runOptions: { codeFidelity: 'verbatim_full' },
        script: [
          { calls: [finish('第一轮提交')] },
          { calls: [{ name: 'split_code', args: { blockId: 'c', afterLines: [3] } }] },
          { calls: [finish('拆分后提交')] },
        ],
      })).requests,
    }],
  }),

  'thin-pages-only': async () => ({
    description: '仅存在偏空页，无硬错误',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'thin-pages-only',
        article,
        draftBlocks: textDraftBlocks(),
        report: { thinPages: [0], fills: [0.35, 0.9, 0.87], avgFill: 0.7 },
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'healthy-canvas': async () => ({
    description: '画布已经达标，先读原文后收到早收建议',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'healthy-canvas',
        article,
        draftBlocks: textDraftBlocks(),
        script: [
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'user-directive': async () => ({
    description: '用户存在明确修改指令，读写后恢复达标提示',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'user-directive',
        article,
        draftBlocks: textDraftBlocks(),
        runOptions: { userDirective: '把第 2 页的描述改成仅在超时后重试' },
        script: [
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [edit('只在超时后重试。')] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'user-directive-pending': async () => ({
    description: '用户指令尚未产生有效写入，健康画布也不发早收提示',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'user-directive-pending',
        article,
        draftBlocks: textDraftBlocks(),
        runOptions: { userDirective: '把第 2 页的描述改成仅在超时后重试' },
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'independent-review': async () => ({
    description: '存在独立审查意见 needs_fix，下一轮优先核验并屏蔽偏空页试排',
    runs: [{
      name: 'delegate_review',
      requests: (await runHarness({
        id: 'independent-review',
        article,
        draftBlocks: textDraftBlocks(),
        report: { thinPages: [0], fills: [0.35, 0.9, 0.87], avgFill: 0.7 },
        runOptions: { enableDelegateReview: true },
        reviewReport,
        script: [
          { calls: [{ name: 'delegate_review', args: { focus: '核对调用链' } }] },
          { calls: [edit('仅在超时后重试。')] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'repeated-read': async () => ({
    description: '上轮重复读取没有新结果',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'repeated-read',
        article,
        draftBlocks: textDraftBlocks(),
        script: [
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'output-truncated': async () => ({
    description: '上轮输出截断后单块降级重试',
    runs: [{
      name: 'default',
      requests: (await runHarness({
        id: 'output-truncated',
        article,
        draftBlocks: textDraftBlocks(),
        script: [
          { calls: [edit('只在超时后重试。')], finishReason: 'length', usage: { promptTokens: 1_000, completionTokens: 8_192 } },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'last-edit-round': async () => ({
    description: '倒数第二轮预告进入最终提交轮',
    runs: [{
      name: 'dynamic-budget',
      requests: (await runHarness({
        id: 'last-edit-round',
        article,
        draftBlocks: textDraftBlocks(),
        script: [
          ...writes(7).map((turn, i) => ({ ...turn, usage: simulatedUsage[i]! })),
          { calls: [finish()], usage: simulatedUsage[7]! },
        ],
      })).requests,
    }],
  }),

  'commit-only-round': async () => ({
    description: 'commit_only 最终提交轮',
    runs: [{
      name: 'low-budget',
      requests: (await runHarness({
        id: 'commit-only-round',
        article,
        draftBlocks: textDraftBlocks(),
        runOptions: { maxRevisionTokens: 12_500 },
        script: [{ calls: [finish()] }],
      })).requests,
    }],
  }),

  'preview-variants-on': async () => ({
    description: '启用 preview_variants：偏空页打靶提示与试排工具',
    runs: [{
      name: 'on',
      requests: (await runHarness({
        id: 'preview-variants-on',
        article,
        draftBlocks: textDraftBlocks(),
        report: { thinPages: [0], fills: [0.35, 0.9, 0.87], avgFill: 0.7 },
        runOptions: { enablePreviewVariants: true },
        script: [
          { calls: [{ name: 'preview_variants', args: {
            reason: '优化偏空页',
            candidates: [{ label: '改一段', patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text: '只改这一段。' } }] }],
          } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'preview-variants-off': async () => ({
    description: '禁用 preview_variants：不应出现试排提示和工具',
    runs: [{
      name: 'off',
      requests: (await runHarness({
        id: 'preview-variants-off',
        article,
        draftBlocks: textDraftBlocks(),
        report: { thinPages: [0], fills: [0.35, 0.9, 0.87], avgFill: 0.7 },
        runOptions: { enablePreviewVariants: false },
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'delegate-review-on': async () => ({
    description: '源码模式启用 delegate_review',
    runs: [{
      name: 'on',
      requests: (await runHarness({
        id: 'delegate-review-on',
        article: java,
        draftBlocks: codeDraftBlocks(java),
        runOptions: { enableDelegateReview: true },
        script: [
          { calls: [{ name: 'outline_source', args: {} }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'delegate-review-off': async () => ({
    description: '源码模式禁用 delegate_review',
    runs: [{
      name: 'off',
      requests: (await runHarness({
        id: 'delegate-review-off',
        article: java,
        draftBlocks: codeDraftBlocks(java),
        runOptions: { enableDelegateReview: false },
        script: [
          { calls: [{ name: 'outline_source', args: {} }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'custom-revise-prompt': async () => ({
    description: '用户自定义 revise 提示词（含旧版收尾指令）不被覆盖',
    runs: [{
      name: 'custom',
      requests: (await runHarness({
        id: 'custom-revise-prompt',
        article,
        draftBlocks: textDraftBlocks(),
        customRevisePrompt: '## 用户自定义修版规则\n只修用户指出的问题，保留其余内容。\n\n只改有问题的页，改完调用 measure_layout。指标达标或这一轮已经改不动，立刻 finish。不要空转。',
        script: [
          { calls: [{ name: 'read_source', args: { unitId: 's0' } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'locked-blocks-pages': async () => ({
    description: '锁定块与锁定页约束',
    runs: [{
      name: 'locked',
      requests: (await runHarness({
        id: 'locked-blocks-pages',
        article,
        draftBlocks: [
          { id: 'h', kind: 'h2', text: '已确认的步骤' },
          { id: 'p', kind: 'p', text: '只在超时后重试。' },
        ],
        lock: {
          lockedBlockIds: ['h'],
          lockedPages: [{
            id: 'first',
            pageIndex: 0,
            blockIds: ['h', 'p'],
            metricsKey: metricsKeyOfSettings(defaultDeckSettings()),
          }],
        },
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [{ name: 'revise_blocks', args: {
            reason: '尝试修改锁定块',
            patches: [{ op: 'replace', blockId: 'h', block: { kind: 'h2', text: '改写锁定标题' } }],
          } }] },
          { calls: [finish()] },
        ],
      })).requests,
    }],
  }),

  'concurrent-baseline-runs': async () => {
    const run = async (name: string) => ({
      name,
      requests: (await runHarness({
        id: 'concurrent-' + name,
        article,
        draftBlocks: textDraftBlocks(),
        delayMs: 3,
        script: [
          { calls: [{ name: 'inspect_deck', args: { pageIndex: 0 } }] },
          { calls: [edit('只在超时后重试。')] },
          { calls: [finish()] },
        ],
      })).requests,
    });
    return {
      description: '多任务并发运行基线 Skill（固定输入）',
      runs: await Promise.all([run('a'), run('b')]),
    };
  },
};

export const BASELINE_SCENARIO_IDS = Object.keys(scenarios);

export async function captureScenario(id: string): Promise<ScenarioResult> {
  if (!(id in scenarios)) throw Error(`Unknown P1 baseline scenario: ${id}`);
  return scenarios[id]!();
}

export async function captureAllScenarios(): Promise<Record<string, ScenarioResult>> {
  const output: Record<string, ScenarioResult> = {};
  for (const id of BASELINE_SCENARIO_IDS) output[id] = await captureScenario(id);
  return output;
}

export { javaIndex, tsIndex, textIndex };
