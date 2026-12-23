import {
  MAX_AGENT_ROUNDS,
  CodeProtection,
  checkLockedBlocks,
  checkPageLocks,
  type LayoutPage,
  type CodeFidelity,
  buildSemanticImageDiff,
  containsImageInsertPatch,
  imageGap,
  isCodeSource,
  isRevisionDone,
  layoutScore,
  layoutTodo,
  resolveRevisionSkillWithRegistry,
  revisionSkillTrace,
  RevisionSkillError,
  type RevisionSkill,
  type RevisionSkillRegistry,
  type AdjustSettingsArgs,
  type AgentMessage,
  type AgentMode,
  type AgentRoundMetric,
  type AgentRunState,
  type AgentRunTelemetry,
  type AgentTokenUsage,
  type AgentToolCall,
  type ArticleIndex,
  type CoverSpec,
  type Deck,
  type DeckSettings,
  type DraftProposal,
  type LayoutSnapshot,
  type ReviewIssue,
  type ReviewReport,
  type ReviseBlocksArgs,
  type ReviseCoverArgs,
  type SemanticConfirmDecision,
  type SemanticConfirmProposal,
} from '@rcs/shared';
import { agentApi, type CodeReviewCanvasInput } from '../api/endpoints';
import type { Measurements } from '../render/Measurer';
import { nextShotPatch } from './auto-shots';
import { checkpointKey, RepairMemory, type FeedbackMode } from './repair-memory';
import { FontRecovery, type PreviewFont } from './font-recovery';
import {
  blockChanges, CandidateWriter, ExplorationRun, ExplorationTurn, MAX_DELEGATE_REVIEW_CALLS,
  MAX_EXPLORE_ROUNDS, type ExplorationExit,
} from './exploration';
import {
  buildSlidingMessages,
  estimateMessagesChars,
  summarizeRound,
  type CompactedRoundSummary,
} from './context-compactor';

const STALE_ROUNDS = 2;
const FINISH_SUMMARY_LIMIT = 200;
export const ESTIMATED_REVIEW_TOKENS = 8_000;

interface AutoReviewTrigger {
  round: number;
  trigger: 'A' | 'B';
  outcome: string;
  verdict?: string;
  issueCount?: number;
}

interface AutoReviewTelemetry {
  triggers: AutoReviewTrigger[];
  skippedReasons: string[];
  unhandledIssues: string[];
}

interface ExtendedRunTelemetry extends AgentRunTelemetry {
  revisionPromptTokens: number;
  revisionCompletionTokens: number;
  autoReview: AutoReviewTelemetry;
  unhandledReviewIssues: string[];
}

function usageTokens(usage?: AgentTokenUsage): number {
  return usage ? usage.promptTokens + usage.completionTokens : 0;
}

function reviewIssueLine(issue: ReviewIssue): string {
  const location = issue.blockId ? `@${issue.blockId}` : '';
  const suggestion = issue.suggestion ? `（建议：${issue.suggestion}）` : '';
  return `${issue.severity}${location}: ${issue.claim}${suggestion}`;
}

function reviewSummary(report?: ReviewReport): string {
  if (!report) return '审查未返回报告';
  const issues = Array.isArray(report.issues) ? report.issues : [];
  return [report.summary, ...issues.map(reviewIssueLine)].filter(Boolean).join('；') || String(report.verdict);
}

function appliesVariant(call: AgentToolCall) {
  return call?.name === 'checkpoint' && (call.args as { action?: string })?.action === 'apply_variant';
}

function readFinishSummary(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || !('summary' in args) || typeof args.summary !== 'string') return;
  const summary = args.summary.trim().replace(/\s+/gu, ' ');
  if (!summary) return;
  const chars = Array.from(summary);
  return chars.length > FINISH_SUMMARY_LIMIT ? chars.slice(0, FINISH_SUMMARY_LIMIT - 1).join('') + '…' : summary;
}

/**
 * Agent 与卡片稿之间的全部接触面。
 * 循环本身不碰 React，所有状态改动都通过这几个回调交出去。
 */
export type DeckCheckpoint = Pick<Deck, 'blocks' | 'cover' | 'settings'> & Partial<Pick<Deck, 'disabledBlockIds' | 'overlays' | 'lockedBlockIds' | 'lockedPages' | 'aiSnapshot' | 'contentType'>>;

/** 用户隐藏或装饰卡片也会改变本轮编辑依据。 */
export function explorationKey(deck: DeckCheckpoint) {
  return checkpointKey(deck) + JSON.stringify([deck.disabledBlockIds ?? [], deck.overlays ?? []]);
}

/** 隔离试排补丁：在离屏通道测高与分页，不写入正式稿、自动保存、撤销栈与 AI 快照。 */
export type PreviewPatches = (
  checkpoint: DeckCheckpoint,
  args: ReviseBlocksArgs,
  signal?: AbortSignal,
) => Promise<LayoutSnapshot | null>;

export interface AgentContext {
  userEditSeq?: () => number;
  sourceVersion?: () => string | undefined;
  currentPages?: () => LayoutPage[];
  /** 只读正式画布本轮已落定的实测高度。离屏候选不得覆盖此缓存。 */
  currentMeasurements?: () => Measurements | undefined;
  previewCandidate?: (next: DeckCheckpoint, signal?: AbortSignal) =>
    Promise<{ pages: LayoutPage[]; snapshot: LayoutSnapshot } | null>;
  /** 比较并提交已试排的同一份候选，不能在变化后的底稿上重新计算补丁。 */
  commitCandidate?: (base: DeckCheckpoint, next: DeckCheckpoint) => boolean;
  applyDraft: (proposal: DraftProposal) => void;
  /** 修版可能越改越差，循环结束时要能退回得分最好的那一版 */
  checkpoint: () => DeckCheckpoint;
  restore: (cp: DeckCheckpoint, opts?: { persist?: boolean }) => void;
  applyPatches: (args: ReviseBlocksArgs, opts?: { tentative?: boolean }) => { applied: number; skipped: string[] };
  /** 仅在无隔离试排、退回原地暂写模式时用于确认暂写生效（落盘并更新 AI 快照） */
  commitTentative?: () => void;
  applyCover: (cover: Partial<CoverSpec>) => void;
  applySettings: (settings: Partial<DeckSettings>) => void;
  /** 等重新测高和分页落定后返回真实排版结果 */
  measure: () => Promise<LayoutSnapshot>;
  onState: (state: AgentRunState) => void;
}

export type RunnerApi = Pick<typeof agentApi, 'draft' | 'step'> & Partial<Pick<typeof agentApi, 'observe' | 'review'>>;

/** 语义选图确认卡处理器（fail-closed：仅返回 'confirm' 才落盘，其余均停止并保持原稿不变） */
export type SemanticConfirmHandler = (
  proposal: SemanticConfirmProposal,
  signal?: AbortSignal,
) => Promise<SemanticConfirmDecision>;

export type SemanticProposalOutcome =
  | 'blocked_grounding'
  | 'confirmed'
  | 'rejected'
  | 'stale_user_edit'
  | 'aborted';

export interface RunOptions {
  deckId: string;
  mode?: AgentMode;
  /** 探索模式在每次调用前检查已报告的累计用量（含初稿），不预估供应商计费。 */
  maxTotalTokens?: number;
  /** 默认仅对修版设置 8 万阈值。若显式给出总预算，保留其语义，同时传两者时取更严者。 */
  maxRevisionTokens?: number;
  injectProblemBlocks?: boolean;
  reserveFinalCommitRound?: boolean;
  /** 探索模式默认开启。关闭时恢复 M1 固定提交轮与原始待办提示。 */
  enableDynamicBudget?: boolean;
  /** 探索工作轮可批量试排并按句柄提交。与动态预算独立。 */
  enablePreviewVariants?: boolean;
  /** 独立技术审查 delegate_review；源码讲解模式默认开启，Markdown 默认关闭。 */
  enableDelegateReview?: boolean;
  /** 自动审查门禁：源码模式在早交稿或预留检查点自动触发一次隔离审查；默认关闭，与 enableDelegateReview 解耦。 */
  enableAutoReviewGate?: boolean;
  codeFidelity?: CodeFidelity;
  model?: string;
  signal?: AbortSignal;
  /** 仅用于测试注入，默认走真实后端 agentApi */
  api?: RunnerApi;
  /** 实验项。仅允许在调用方授权改全稿字号且可独立试排时注入。 */
  previewFont?: PreviewFont;
  /** 优先使用的隔离补丁试排器（如独立离屏 Measurer），避免临时补图触碰正式稿 */
  previewPatches?: PreviewPatches;
  /** 提示反馈模式：默认 full；none 与 specific-only 用于单变量对照实验 */
  feedbackMode?: FeedbackMode;
  /** 收尾时是否再执行一次自动补图；默认 true 保留生产行为，对照实验可设为 false 对齐基线 */
  settleFillWithShots?: boolean;
  /** 原文索引，供语义选图确认卡执行 grounding 差异摘要与硬规则校验 */
  source?: ArticleIndex;
  /**
   * 语义选图确认卡回调。注入后，含插图的 revise_blocks（或 imageGap > 0 时的内容改删补丁）
   * 必须先通过 grounding 校验并经用户显式确认后才执行 commitTentative() 落盘。
   */
  semanticConfirm?: SemanticConfirmHandler;
  /** 为 true 时，要求语义选图提议至少包含一条通过校验的原文插图补丁 */
  semanticRequireImageInsert?: boolean;
  /** 确认落盘后的确定性排版收尾（如 SplitMerge），不经模型 */
  deterministicPostConfirm?: (
    ctx: AgentContext,
    snapshot: LayoutSnapshot,
    signal?: AbortSignal,
  ) => Promise<LayoutSnapshot>;
  /** 语义确认卡提议与裁决可观测回调 */
  onSemanticProposal?: (event: {
    proposal: SemanticConfirmProposal;
    outcome: SemanticProposalOutcome;
  }) => void;
  /** 仅传递判定结果，不记录模型原文或稿件内容。 */
  onDecision?: (event: {
    round: number;
    tool: AgentToolCall['name'];
    status: 'executed' | 'blocked' | 'invalid';
    changed?: boolean;
    reason?: string;
  }) => void; userDirective?: string; skipDraft?: boolean; initialReviewReport?: ReviewReport;
  /** 显式选择的修版 Skill 标识；缺省使用产品默认 baseline。 */
  revisionSkillId?: string;
  /** 测试/实验注入的临时 Skill 对象（仅进程内，不来自客户端文件路径）。 */
  revisionSkill?: RevisionSkill;
  /** 测试/实验独立注册表；并发任务各自持有即可互相隔离。 */
  revisionSkillRegistry?: RevisionSkillRegistry;
}

function resolveRunRevisionSkill(opts: RunOptions): RevisionSkill {
  if (opts.revisionSkill) {
    if (opts.revisionSkillId !== undefined && opts.revisionSkillId !== '' &&
        opts.revisionSkillId !== opts.revisionSkill.id) {
      throw new RevisionSkillError(
        `注入的修版 Skill（${opts.revisionSkill.id}）与请求标识（${opts.revisionSkillId}）不一致`,
      );
    }
    return opts.revisionSkill;
  }
  return resolveRevisionSkillWithRegistry(opts.revisionSkillId, opts.revisionSkillRegistry);
}

/**
 * 先出初稿，再按真实测高迭代。
 * 每轮使用滑动上下文压缩折叠历史全量快照，并记录耗时、Token 与 layoutScore 轨迹；
 * 旧模式按排版分回退。探索模式按真实工具结果继续核查，两者共用写入和人工确认路径。
 */
export async function runAgent(ctx: AgentContext, opts: RunOptions): Promise<void> {
  const { deckId, model, signal, api = agentApi } = opts;
  const enablePreviewVariants = opts.enablePreviewVariants ?? true;
  const enableDelegateReview = opts.enableDelegateReview ?? isCodeSource(opts.source);
  const enableAutoReviewGate = opts.enableAutoReviewGate ?? false;
  const skipDraft = opts.skipDraft === true, userDirective = opts.userDirective?.trim() || undefined;
  const exploreMode = opts.mode === 'explore' || skipDraft;
  const revisionSkill = exploreMode ? resolveRunRevisionSkill(opts) : undefined;
  const explore = exploreMode
    ? new ExplorationRun(opts.reserveFinalCommitRound, opts.enableDynamicBudget, enablePreviewVariants, userDirective, revisionSkill)
    : undefined;
  if (explore && opts.initialReviewReport) { explore.context.recordCheckpointReview(opts.initialReviewReport); explore.setPendingReview(opts.initialReviewReport); }
  const maxRounds = explore ? MAX_EXPLORE_ROUNDS : MAX_AGENT_ROUNDS;
  const fidelity = opts.codeFidelity ?? 'excerpt_allowed';
  const revisionLimit = opts.maxRevisionTokens ?? (opts.maxTotalTokens === undefined ? 80_000 : Infinity);
  const aborted = () => signal?.aborted ?? false;
  if (aborted()) return;
  const runStartedAt = Date.now();

  const autoReviewTelemetry: AutoReviewTelemetry = { triggers: [], skippedReasons: [], unhandledIssues: [] };
  const telemetry: ExtendedRunTelemetry = {
    mode: explore ? 'explore' : 'legacy',
    ...(revisionSkill ? { revisionSkill: revisionSkillTrace(revisionSkill) } : {}),
    startedAt: runStartedAt,
    totalLatencyMs: 0,
    draftLatencyMs: 0,
    draftGapRetries: 0,
    revisionPromptTokens: 0,
    revisionCompletionTokens: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    scoreTrajectory: [],
    rounds: [],
    totalRawContextChars: 0,
    totalCompactedContextChars: 0,
    totalSavedContextChars: 0,
    compactionRatio: 0,
    rolledBackToBest: false,
    model,
    autoReview: autoReviewTelemetry,
    unhandledReviewIssues: [],
  };

  const snapshotTelemetry = (): ExtendedRunTelemetry => {
    const totalLatencyMs = Date.now() - runStartedAt;
    const compactionRatio =
      telemetry.totalRawContextChars > 0
        ? Number((telemetry.totalSavedContextChars / telemetry.totalRawContextChars).toFixed(4))
        : 0;
    return {
      ...telemetry,
      totalLatencyMs,
      compactionRatio,
      scoreTrajectory: [...telemetry.scoreTrajectory],
      rounds: [...telemetry.rounds],
      autoReview: {
        triggers: telemetry.autoReview.triggers.map(item => ({ ...item })),
        skippedReasons: [...telemetry.autoReview.skippedReasons],
        unhandledIssues: [...telemetry.autoReview.unhandledIssues],
      },
      unhandledReviewIssues: [...telemetry.unhandledReviewIssues],
    };
  };

  const remainingTokens = () => Math.min(
    revisionLimit - telemetry.revisionPromptTokens - telemetry.revisionCompletionTokens,
    (opts.maxTotalTokens ?? Infinity) - telemetry.totalPromptTokens - telemetry.totalCompletionTokens,
  );

  const addReviewUsage = (usage: AgentTokenUsage | undefined, target?: { usage?: AgentTokenUsage }) => {
    if (!usage) {
      telemetry.revisionUsageIncomplete = true;
      return;
    }
    telemetry.totalPromptTokens += usage.promptTokens;
    telemetry.totalCompletionTokens += usage.completionTokens;
    telemetry.revisionPromptTokens += usage.promptTokens;
    telemetry.revisionCompletionTokens += usage.completionTokens;
    if (target) target.usage = mergeTokenUsage(target.usage, usage);
  };

  const autoDecision = (round: number, reason: string) => opts.onDecision?.({
    round, tool: 'delegate_review', status: 'executed', changed: false, reason,
  });

  const recordAutoTrigger = (round: number, trigger: 'A' | 'B', outcome: string, report?: ReviewReport) => {
    autoReviewTelemetry.triggers.push({
      round, trigger, outcome,
      ...(report ? { verdict: report.verdict, issueCount: report.issues?.length ?? 0 } : {}),
    });
  };

  const markUnhandledReview = (report?: ReviewReport) => {
    const lines = (report?.issues ?? []).map(reviewIssueLine);
    const items = lines.length ? lines : (report?.summary ? [report.summary] : []);
    for (const item of items) {
      if (!telemetry.unhandledReviewIssues.includes(item)) telemetry.unhandledReviewIssues.push(item);
    }
    const summary = reviewSummary(report);
    if (summary && !autoReviewTelemetry.unhandledIssues.includes(summary)) {
      autoReviewTelemetry.unhandledIssues.push(summary);
    }
  };

  const reviewApi = api.review;
  const autoReviewEligible = !!(explore && enableAutoReviewGate && reviewApi && isCodeSource(opts.source));

  // 外部编辑发生后，旧快照和旧摘要都不再代表当前稿。
  const locked = (d = ctx.checkpoint()) => !!(d.lockedBlockIds?.length || d.lockedPages?.length);
  const edits = () => ctx.userEditSeq?.() ?? 0;
  const sourceVersion = ctx.sourceVersion?.() ?? opts.source?.sourceVersion;
  const sourceChanged = (reported?: string) => {
    const current = ctx.sourceVersion ? ctx.sourceVersion() : opts.source?.sourceVersion;
    return current !== sourceVersion || (reported !== undefined && sourceVersion !== undefined && reported !== sourceVersion);
  };
  const stopForEdit = (round: number, note = '稿件已更新，未应用过期的探索结果') => ctx.onState({
    phase: 'done', exitStatus: 'needs_input', round, maxRounds,
    note, telemetry: snapshotTelemetry(),
  });

  ctx.onState({
    phase: 'drafting',
    round: 0,
    maxRounds,
    note: locked() ? '正在核对现稿和锁定范围' : '正在通读全文并生成初稿',
    telemetry: snapshotTelemetry(),
  });

  const original = ctx.checkpoint();
  const resume = locked(original);
  if (resume && !explore) return stopForEdit(0, '旧模式不能重生成带锁稿件，请先解锁或使用探索模式');
  const draftKey = explorationKey(original);
  const draftEdits = edits();
  const draftStart = Date.now();
  // 带锁稿或局部改稿指令不能整稿覆盖，探索模式从现稿继续，仅开放通过候选校验的局部修订。
  let proposal: DraftProposal;
  try {
    const keep = { blocks: original.blocks, cover: original.cover, contentType: original.contentType ?? 'opinion',
      targetCards: original.settings.targetCards };
    proposal = skipDraft ? { ...keep, rationale: '跳过初稿，直接修订现稿' }
      : resume ? { ...keep, rationale: '保留带锁现稿' } : await api.draft(deckId, model, signal);
  } catch (error) {
    if ((error as { details?: { code?: string } })?.details?.code === 'STALE_SOURCE') {
      return stopForEdit(0, '素材已更新，旧初稿未应用');
    }
    throw error;
  }
  if (aborted()) return;

  telemetry.draftLatencyMs = proposal.metrics?.latencyMs ?? Date.now() - draftStart;
  telemetry.draftGapRetries = proposal.metrics?.gapRetries ?? 0;
  telemetry.draftUsage = proposal.metrics?.usage;
  telemetry.model = proposal.metrics?.model ?? model;
  telemetry.flywheel = proposal.metrics?.flywheel;
  if (proposal.metrics?.usage) {
    telemetry.totalPromptTokens += proposal.metrics.usage.promptTokens;
    telemetry.totalCompletionTokens += proposal.metrics.usage.completionTokens;
  }

  if (sourceChanged(proposal.sourceVersion)) return stopForEdit(0, '素材已更新，旧初稿未应用');
  if (edits() !== draftEdits || explorationKey(ctx.checkpoint()) !== draftKey) return stopForEdit(0);
  if (!resume && !skipDraft) ctx.applyDraft(proposal);
  const code = explore && new CodeProtection(ctx.checkpoint().blocks, opts.source, fidelity);

  ctx.onState({
    phase: 'measuring',
    round: 0,
    maxRounds,
    note: '正在测量真实排版',
    telemetry: snapshotTelemetry(),
  });
  const initialKey = explorationKey(ctx.checkpoint());
  const initialMeasured = await ctx.measure();
  if (aborted()) return;
  if (explorationKey(ctx.checkpoint()) !== initialKey || edits() !== draftEdits) return stopForEdit(0);
  // 后加锁应保护锁定那一刻的正文，不能把之前合法的改稿误报为破坏锁。
  const lockBaseline = new Map<string, Deck['blocks'][number]>();
  const trackLocks = (deck: DeckCheckpoint) => {
    const ids = new Set([...(deck.lockedBlockIds ?? []), ...(deck.lockedPages ?? []).flatMap(p => p.blockIds)]);
    for (const id of lockBaseline.keys()) if (!ids.has(id)) lockBaseline.delete(id);
    for (const b of deck.blocks) {
      if (ids.has(b.id) && !lockBaseline.has(b.id)) lockBaseline.set(b.id, structuredClone(b));
    }
  };
  if (explore) trackLocks(ctx.checkpoint());
  const writer = code ? new CandidateWriter(ctx, code, opts.source, sourceVersion, signal, enablePreviewVariants) : undefined;
  const stopForSource = (round: number) => {
    explore?.invalidateSource(undefined);
    writer?.clear();
    return stopForEdit(round, '素材版本已变化，已清除旧证据与检查点，请重新读取原文');
  };
  const buildReviewPayload = (focus?: string): CodeReviewCanvasInput => {
    const cp = ctx.checkpoint();
    return {
      cover: cp.cover,
      blocks: cp.blocks,
      disabledBlockIds: cp.disabledBlockIds ?? [],
      canvasVersion: writer?.canvasVersion ?? 0,
      ...(model ? { model } : {}),
      ...(focus ? { focus } : {}),
    };
  };
  if (sourceChanged()) return stopForSource(0);
  let snapshot = explore ? initialMeasured : await fillWithShots(ctx, initialMeasured, aborted, signal, opts.previewPatches);
  if (aborted()) return;

  const initialScore = Number(layoutScore(snapshot.report).toFixed(2));
  telemetry.scoreTrajectory.push(initialScore);

  const done = () => isRevisionDone(snapshot, ctx.checkpoint().blocks);
  const todo = () => layoutTodo(snapshot, ctx.checkpoint().blocks);

  if (!explore && done()) {
    ctx.onState({
      phase: 'done',
      round: 0,
      maxRounds,
      report: snapshot.report,
      note: '初稿排版已达标，无需迭代',
      telemetry: snapshotTelemetry(),
    });
    return;
  }

  // 对照基线：模拟未压缩的全量追加消息流，用来精确核算每轮滑动压缩节省的字符开销
  const naiveMessages: AgentMessage[] = [
    { role: 'assistant', content: JSON.stringify({ contentType: proposal.contentType, targetCards: proposal.targetCards }) },
    {
      role: 'user',
      content: `这是刚才那份初稿的真实排版体检结果：\n${JSON.stringify(snapshot)}\n\n这一轮要做：\n${todo()}\n一次改到位，然后 measure_layout 或 finish。`,
    },
  ];

  const history: CompactedRoundSummary[] = [];
  const feedbackMode = opts.feedbackMode ?? 'full';
  // 两种模式都校验非法写入、识别同态无效重试。探索模式由 tool 回报原因，不再叠加旧版修稿建议。
  const memory = new RepairMemory(explore ? 'none' : feedbackMode);
  const recovery = opts.previewFont && new FontRecovery(opts.previewFont);
  recovery?.record(ctx.checkpoint());
  let stalledLastRound = false;
  let best = { score: layoutScore(snapshot.report), checkpoint: ctx.checkpoint() };
  let stale = 0;
  let proposalSeq = 0;
  let finishSummary: string | undefined;
  let autoReviewBudgetSkipLogged = false;

  const exitExploration = (round: number, { status, note }: ExplorationExit) => {
    if (aborted()) return;
    const finalTelemetry = snapshotTelemetry();
    if (status === 'completed') {
      if (finishSummary) finalTelemetry.finishSummary = finishSummary;
      if (!done()) note += '，仍有排版或文案建议';
    }
    ctx.onState({
      phase: status === 'failed' ? 'failed' : 'done',
      exitStatus: status, round, maxRounds, note, report: snapshot.report, telemetry: finalTelemetry,
    });
  };

  const settle = async (round: number, note: string, stalled = false, preserveUntouched = false) => {
    if (aborted()) return;
    if (locked()) return stopForEdit(round, '检测到新锁定，旧模式已停止');
    if (!preserveUntouched) {
      if (layoutScore(snapshot.report) > best.score) {
        ctx.restore(best.checkpoint);
        snapshot = await ctx.measure();
        if (aborted()) return;
        telemetry.rolledBackToBest = true;
        telemetry.scoreTrajectory.push(Number(layoutScore(snapshot.report).toFixed(2)));
        note = `${note}；最后几轮越改越差，已退回最好的一版`;
      }
      // 修版可能又挤出了新的空页，收尾前再补一遍截图（对照实验可关闭以对齐确定性基线）
      if (opts.settleFillWithShots !== false) {
        snapshot = await fillWithShots(ctx, snapshot, aborted, signal, opts.previewPatches);
        if (aborted()) return;
      }
      if (locked()) return stopForEdit(round);
      if (stalled && recovery && !done()) {
        snapshot = await recovery.recover(ctx, snapshot, signal);
        if (aborted()) return;
        telemetry.scoreTrajectory.push(Number(layoutScore(snapshot.report).toFixed(2)));
        if (done()) note = '停滞后试排统一字号，整稿复测已达标';
      }
    }
    if (!done()) note += '；整稿仍有未达标项';
    // 仅在最终快照附上摘要，避免将被回退的稿件或待确认的修改描述为当前结果。
    const finalTelemetry = snapshotTelemetry();
    if (finishSummary && !preserveUntouched && !telemetry.rolledBackToBest) {
      finalTelemetry.finishSummary = finishSummary;
    }
    ctx.onState({
      phase: 'done',
      round,
      maxRounds,
      report: snapshot.report,
      note,
      telemetry: finalTelemetry,
    });
  };

  for (let round = 1; round <= maxRounds; round++) {
    if (aborted()) return;
    let remaining = remainingTokens();
    if (explore && remaining <= 0) {
      return exitExploration(round - 1, { status: 'budget_exhausted', note: '已达到探索用量上限，未完成核查' });
    }
    let budget = explore?.planRound(round, remaining, telemetry.rounds.at(-1)?.usage);
    let commitOnly = budget?.commitOnly ?? false;

    const scoreBefore = Number(layoutScore(snapshot.report).toFixed(2));
    const beforeRequest = ctx.checkpoint();
    if (sourceChanged()) return stopForSource(round);
    if (!explore && locked(beforeRequest)) return stopForEdit(round);
    if (explore) trackLocks(beforeRequest);
    const requestKey = explore && explorationKey(beforeRequest);
    const requestEdits = edits();
    const roundReviewUsage: { usage?: AgentTokenUsage } = {};
    let autoReviewFallbackNote = '';

    // 触发 B：在发起本轮 api.step 前为“多轮工作直到 commit_only”预留一次检查点审查。
    if (autoReviewEligible && reviewApi && explore && explore.delegateReviewCalls === 0 &&
        !commitOnly && round <= MAX_EXPLORE_ROUNDS - 2) {
      const lastUsage = telemetry.rounds.at(-1)?.usage;
      const est = Math.max(usageTokens(lastUsage), 10_000);
      const budgetFloor = ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25);
      const windowTouched = round === MAX_EXPLORE_ROUNDS - 2 ||
        remaining <= Math.ceil(est * 2.25) + ESTIMATED_REVIEW_TOKENS;
      if (windowTouched) {
        if (remaining <= budgetFloor) {
          if (!autoReviewBudgetSkipLogged) {
            autoReviewBudgetSkipLogged = true;
            autoReviewTelemetry.skippedReasons.push('AUTO_REVIEW_SKIPPED_BUDGET');
            autoDecision(round, 'AUTO_REVIEW_SKIPPED_BUDGET');
          }
        } else if (explore.reserveDelegateReview()) {
          const reviewKey = explorationKey(ctx.checkpoint());
          const reviewEdits = edits();
          const reviewStartedAt = Date.now();
          let report: ReviewReport | undefined;
          let failed = false;
          try {
            report = await reviewApi(deckId, buildReviewPayload(), signal);
          } catch (error) {
            if (aborted()) return;
            if (sourceChanged()) return stopForSource(round);
            if (explorationKey(ctx.checkpoint()) !== reviewKey || edits() !== reviewEdits) return stopForEdit(round);
            failed = true;
          }
          if (aborted()) return;
          if (failed) {
            autoDecision(round, 'AUTO_REVIEW_FAILED');
            recordAutoTrigger(round, 'B', 'AUTO_REVIEW_FAILED');
          } else {
            if (sourceChanged(report?.sourceVersion)) return stopForSource(round);
            if (explorationKey(ctx.checkpoint()) !== reviewKey || edits() !== reviewEdits) return stopForEdit(round);
            addReviewUsage(report?.usage, roundReviewUsage);
            if (report) explore.context.recordCheckpointReview(report);
            explore.setPendingReview(report);
            const issues = Array.isArray(report?.issues) ? report!.issues : [];
            const passed = report?.verdict === 'pass' && issues.length === 0;
            remaining = remainingTokens();
            if (remaining <= 0) {
              if (!passed) markUnhandledReview(report);
              autoDecision(round, 'AUTO_REVIEW_NO_EDIT_BUDGET');
              recordAutoTrigger(round, 'B', 'AUTO_REVIEW_NO_EDIT_BUDGET', report);
              telemetry.rounds.push({
                round,
                toolNames: [],
                latencyMs: Date.now() - reviewStartedAt,
                usage: roundReviewUsage.usage,
                scoreBefore,
                scoreAfter: scoreBefore,
                appliedPatches: 0,
                skippedPatches: 0,
                rawContextChars: 0,
                compactedContextChars: 0,
                savedContextChars: 0,
              });
              return exitExploration(round, {
                status: 'budget_exhausted',
                note: `自动审查${passed ? '已通过' : '发现待处理建议'}，但审查后余额已耗尽，未继续发送本轮请求` +
                  (passed ? '' : `；未处理审查意见：${reviewSummary(report)}`),
              });
            }
            budget = explore.planRound(round, remaining, telemetry.rounds.at(-1)?.usage);
            commitOnly = budget.commitOnly;
            if (commitOnly) {
              if (!passed) {
                markUnhandledReview(report);
                autoReviewFallbackNote = revisionSkill!.render('todo.auto_review_fallback', {
                  summary: reviewSummary(report),
                });
              }
              autoDecision(round, 'AUTO_REVIEW_NO_EDIT_BUDGET');
              recordAutoTrigger(round, 'B', 'AUTO_REVIEW_NO_EDIT_BUDGET', report);
            } else {
              const reason = passed ? 'AUTO_REVIEW_PASS' : 'AUTO_REVIEW_ISSUES';
              autoDecision(round, reason);
              recordAutoTrigger(round, 'B', reason, report);
            }
          }
        }
      }
    }

    let compactedMessages: AgentMessage[];
    if (explore && code && budget) {
      try {
        compactedMessages = explore.context.build({
          contentType: proposal.contentType,
          targetCards: beforeRequest.settings.targetCards ?? proposal.targetCards,
          snapshot,
          blocks: beforeRequest.blocks,
          source: opts.source, sourceVersion,
          lockedBlockIds: beforeRequest.lockedBlockIds, lockedPages: beforeRequest.lockedPages,
          constraints: writer?.description(), userDirective,
          injectProblemBlocks: opts.injectProblemBlocks,
          todo: explore.todo(snapshot, beforeRequest, budget, code, fidelity, opts.source) +
            (autoReviewFallbackNote ? '\n' + autoReviewFallbackNote : ''),
        });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return exitExploration(round - 1, { status: 'failed', note: error.message });
      }
    } else {
      const guidance = memory.guidance(beforeRequest, snapshot);
      compactedMessages = buildSlidingMessages({
        contentType: proposal.contentType,
        targetCards: proposal.targetCards,
        history,
        latestSnapshot: snapshot,
        blocks: beforeRequest.blocks,
        todo: guidance ? [todo(), guidance].join('\n') : todo(),
        stalledLastRound,
      }).messages;
    }
    const compactedChars = estimateMessagesChars(compactedMessages);
    const rawContextChars = Math.max(compactedChars, estimateMessagesChars(naiveMessages));
    const savedContextChars = Math.max(0, rawContextChars - compactedChars);

    telemetry.totalRawContextChars += rawContextChars;
    telemetry.totalCompactedContextChars += compactedChars;
    telemetry.totalSavedContextChars += savedContextChars;

    ctx.onState({
      phase: 'revising',
      round,
      maxRounds,
      report: snapshot.report,
      note: explore ? `第 ${round} 轮探索修版` : `第 ${round} 轮修订`,
      telemetry: snapshotTelemetry(),
    });

    const stepStart = Date.now();
    const res = explore
      ? await api.step(
          deckId, compactedMessages, model, signal, 'explore', commitOnly ? 'commit_only' : 'work',
          enablePreviewVariants, enableDelegateReview, revisionSkill!.id,
        )
      : await api.step(deckId, compactedMessages, model, signal);
    if (aborted()) return;
    if (explore && res.revisionSkill) {
      const local = revisionSkill!.metadata;
      const remote = res.revisionSkill;
      if (remote.revisionSkillId !== local.revisionSkillId ||
          remote.revisionSkillVersion !== local.revisionSkillVersion ||
          remote.revisionSkillHash !== local.revisionSkillHash) {
        return exitExploration(round, {
          status: 'failed',
          note: `修版 Skill 版本不一致：本地 ${local.revisionSkillId}@${local.revisionSkillVersion}/${local.revisionSkillHash.slice(0, 12)}，服务端 ${remote.revisionSkillId}@${remote.revisionSkillVersion}/${remote.revisionSkillHash.slice(0, 12)}`,
        });
      }
    }

    const stepLatencyMs = res.latencyMs ?? Date.now() - stepStart;
    if (res.model) telemetry.model = res.model;
    if (res.usage) {
      telemetry.totalPromptTokens += res.usage.promptTokens;
      telemetry.totalCompletionTokens += res.usage.completionTokens;
      telemetry.revisionPromptTokens += res.usage.promptTokens;
      telemetry.revisionCompletionTokens += res.usage.completionTokens;
    } else telemetry.revisionUsageIncomplete = true;

    const calls = res.message.toolCalls ?? [];
    naiveMessages.push(res.message);
    const applying = calls.some(appliesVariant);
    const stopForStaleVariant = () => {
      opts.onDecision?.({ round, tool:'checkpoint', status:'blocked', changed:false, reason:'STALE_OBSERVATION' });
      return stopForEdit(round, 'STALE_OBSERVATION：画布、用户编辑或素材版本已变化，未应用过期候选');
    };
    if (sourceChanged(res.sourceVersion)) {
      if (applying && writer) {
        writer.clear();
        explore?.invalidateSource(undefined);
        return stopForStaleVariant();
      }
      return stopForSource(round);
    }
    if (!explore && locked()) return stopForEdit(round);
    const restoring = calls.length === 1 && calls[0]?.name === 'checkpoint' &&
      (calls[0].args as { action?: string })?.action === 'restore';
    if (explore && (edits() !== requestEdits || explorationKey(ctx.checkpoint()) !== requestKey) && !(restoring && ctx.userEditSeq)) {
      if (applying) return stopForStaleVariant();
      return stopForEdit(round);
    }
    const truncated = explore && res.finishReason === 'length';
    if (truncated || !calls.length) {
      const roundMetric: AgentRoundMetric = {
        round,
        latencyMs: stepLatencyMs,
        usage: roundReviewUsage.usage ? mergeTokenUsage(res.usage, roundReviewUsage.usage) : res.usage,
        scoreBefore,
        scoreAfter: scoreBefore,
        appliedPatches: 0,
        skippedPatches: 0,
        rawContextChars,
        compactedContextChars: compactedChars,
        savedContextChars,
      };
      telemetry.rounds.push(roundMetric);
      if (explore) {
        // 即使前几条调用看上去完整，也不执行半轮。只重试一次，计入用量与轮次。
        if (truncated) {
          if (commitOnly) return exitExploration(round, { status: 'needs_input', note: '最终提交被截断，已保留当前稿，未确认完成' });
          if (explore.retryTruncated(round, res.usage)) continue;
          return exitExploration(round, { status: 'failed', note: '模型回复被截断，未执行本轮操作' });
        }
        return exitExploration(round, { status: 'needs_input', note: '模型未返回工具调用，未确认完成' });
      }
      return settle(round, '模型未返回工具调用，结束迭代');
    }

    let finished = false;
    let semanticStopNote: string | null = null;
    let preserveUntouchedOnStop = false;
    let appliedPatches = 0;
    const skippedReasons: string[] = [];
    const toolNames: string[] = [];
    const turn = explore ? ExplorationTurn.create(calls) : undefined;
    if (turn && 'status' in turn) return exitExploration(round, turn);

    for (const call of calls) {
      if (aborted()) return;
      toolNames.push(call.name);
      const before = snapshot;
      const prev = ctx.checkpoint();
      if (sourceChanged()) return stopForSource(round);
      if (!explore && locked(prev)) return stopForEdit(round);
      const priorKey = turn && explorationKey(prev);
      const priorEdits = edits();
      const applyVariant = appliesVariant(call);
      const reviewCall = call.name === 'delegate_review';
      const beforeBlocks = turn && (call.name === 'revise_blocks' || applyVariant) ? structuredClone(prev.blocks) : undefined;
      const attempt = memory.check(call, prev, before);
      const blocked = attempt?.blocked;
      const blockedNote = feedbackMode === 'full' ? blocked : '动作未生效';

      let result: unknown;
      let toolDone = false;
      let alreadyMeasured = false;

      if (commitOnly && reviewCall) {
        const reason = '最终提交轮 commit_only 禁止调用 delegate_review，请核对当前画布并单独调用 finish';
        opts.onDecision?.({ round, tool: call.name, status: 'blocked', changed: false, reason: 'COMMIT_ONLY' });
        return exitExploration(round, { status: 'needs_input', note: reason });
      }
      if (commitOnly && !['outline_source', 'read_source', 'inspect_deck', 'measure_layout', 'finish'].includes(call.name)) {
        const reason = '已进入最终提交轮，禁止继续写入，请核对当前画布并单独调用 finish';
        opts.onDecision?.({ round, tool: call.name, status: 'blocked', changed: false, reason });
        return exitExploration(round, { status: 'needs_input', note: reason });
      }
      const needsCandidate = ['revise_blocks','split_code','revise_cover','adjust_settings','checkpoint','preview_variants'].includes(call.name);
      // 探索写入必须走候选通道。未提供离屏测量或原子提交时，禁止降级到旧执行器。
      const candidate = writer && needsCandidate && !blocked && !call.parseError
        ? await writer.prepare(call, prev, snapshot, turn?.resultAllowance) : undefined;
      if (aborted()) return;
      if (sourceChanged()) return applyVariant ? stopForStaleVariant() : stopForSource(round);
      if (turn && (explorationKey(ctx.checkpoint()) !== priorKey || (edits() !== requestEdits && !restoring))) {
        return applyVariant ? stopForStaleVariant() : stopForEdit(round);
      }
      const semanticArgs = call.name === 'revise_blocks' ? call.args as ReviseBlocksArgs : candidate?.semanticArgs;
      if (reviewCall) {
        if (call.parseError) {
          result = {
            ok: false, code: 'INVALID_ARGS',
            error: `参数不是完整的 JSON（${call.parseError}），此次 delegate_review 未执行。`,
          };
        } else if (!enableDelegateReview) {
          result = {
            ok: false, code: 'REVIEW_DISABLED',
            error: '本次运行未开启独立技术审查 delegate_review，请直接依据源码核查并修订',
          };
        } else if (!api.review) {
          result = { ok: false, code: 'REVIEW_UNAVAILABLE', error: '当前未配置独立审查接口' };
        } else if (!explore!.reserveDelegateReview()) {
          result = {
            ok: false, code: 'REVIEW_LIMIT',
            error: `单次运行最多调用 ${MAX_DELEGATE_REVIEW_CALLS} 次 delegate_review，已达到上限并拒绝继续调用`,
          };
        } else {
          const rawArgs = call.args && typeof call.args === 'object' && !Array.isArray(call.args)
            ? call.args as Record<string, unknown>
            : {};
          const focus = typeof rawArgs.focus === 'string' && rawArgs.focus.trim()
            ? rawArgs.focus.trim()
            : undefined;
          const payload = buildReviewPayload(focus);
          try {
            const report = await api.review(deckId, payload, signal);
            if (aborted()) return;
            if (sourceChanged(report?.sourceVersion)) return stopForSource(round);
            if (turn && (explorationKey(ctx.checkpoint()) !== priorKey || edits() !== priorEdits)) {
              return stopForEdit(round);
            }
            addReviewUsage(report?.usage, roundReviewUsage);
            explore?.setPendingReview(report);
            result = report;
          } catch (error) {
            if (aborted()) return;
            if (sourceChanged()) return stopForSource(round);
            if (turn && (explorationKey(ctx.checkpoint()) !== priorKey || edits() !== priorEdits)) {
              return stopForEdit(round);
            }
            result = {
              ok: false, code: 'REVIEW_FAILED',
              error: `独立审查失败：${(error as Error).message}`,
            };
          }
        }
      } else if (candidate && !candidate.commit) {
        result = candidate.result;
        alreadyMeasured = true;
      } else if (turn && !call.parseError && ['outline_source', 'read_source', 'inspect_deck'].includes(call.name)) {
        const observed = await turn.observe(call, api, deckId, snapshot, prev, signal, opts.source);
        if (sourceChanged(observed.ok ? observed.data.sourceVersion : undefined)) return stopForSource(round);
        result = observed;
        if (aborted()) return;
        if (explorationKey(ctx.checkpoint()) !== priorKey) return stopForEdit(round);
      } else if (turn && !call.parseError && call.name === 'finish' && (calls.length !== 1 || !readFinishSummary(call.args))) {
        result = { ok: false, error: '请先核对最新画布，再单独调用 finish 并提供 summary。' };
      } else if (blocked) {
        result =
          call.name === 'revise_blocks'
            ? { applied: 0, skipped: [blockedNote!] }
            : { ok: false, error: blockedNote! };
      } else if (
        !call.parseError &&
        semanticArgs &&
        opts.semanticConfirm &&
        opts.source &&
        shouldGateSemanticImageConfirm(semanticArgs, before, opts.semanticRequireImageInsert)
      ) {
        const args = semanticArgs;
        const beforeCp = ctx.checkpoint();
        const version = explore ? explorationKey : checkpointKey;
        const beforeKey = version(beforeCp);
        const diff = buildSemanticImageDiff(beforeCp.blocks, args.patches ?? [], opts.source, {
          reason: args.reason,
          requireImageInsert: opts.semanticRequireImageInsert,
        });
        const proposal: SemanticConfirmProposal = {
          id: `sc-${round}-${++proposalSeq}`,
          deckId,
          round,
          baseCheckpointKey: beforeKey,
          patches: structuredClone(args.patches ?? []),
          reason: args.reason ?? '',
          diff,
          createdAt: Date.now(),
        };

        if (diff.blockedByGrounding || !diff.canConfirm) {
          opts.onSemanticProposal?.({ proposal, outcome: 'blocked_grounding' });
          result = {
            applied: 0,
            skipped: diff.warnings.length ? [...diff.warnings] : ['语义选图提议未通过 grounding 校验，已阻断'],
          };
          alreadyMeasured = true;
        } else {
          if (candidate?.preview) proposal.previewReport = candidate.preview.report;
          else if (opts.previewPatches) {
            const preview = await opts.previewPatches(structuredClone(beforeCp), args, signal);
            if (aborted()) return;
            if (explore && version(ctx.checkpoint()) !== beforeKey) return stopForEdit(round);
            if (preview) proposal.previewReport = preview.report;
          }

          ctx.onState({
            phase: 'awaiting_confirm',
            round,
            maxRounds,
            report: snapshot.report,
            note: diff.hasDroppedContent
              ? '检测到内容遗漏风险，请核对语义选图确认卡'
              : '已生成语义选图确认卡，等待用户确认',
            pendingConfirmation: proposal,
            telemetry: snapshotTelemetry(),
          });

          let decision: SemanticConfirmDecision = 'reject';
          try {
            decision = await opts.semanticConfirm(proposal, signal);
          } catch {
            decision = 'reject';
          }

          if (aborted()) {
            opts.onSemanticProposal?.({ proposal, outcome: 'aborted' });
            return;
          }

          if (decision !== 'confirm') {
            opts.onSemanticProposal?.({ proposal, outcome: 'rejected' });
            result = { applied: 0, skipped: ['用户已拒绝语义选图提议'] };
            toolDone = true;
            alreadyMeasured = true;
            semanticStopNote = '用户已拒绝语义选图提议，稿件保持原状';
            preserveUntouchedOnStop = true;
          } else if (sourceChanged()) {
            return stopForSource(round);
          } else if (version(ctx.checkpoint()) !== beforeKey || edits() !== requestEdits) {
            opts.onSemanticProposal?.({ proposal, outcome: 'stale_user_edit' });
            result = {
              applied: 0,
              skipped: ['确认前用户已手动修改稿件，已取消应用本次提议以保护手改内容'],
            };
            toolDone = true;
            alreadyMeasured = true;
            semanticStopNote = '确认前检测到用户手动修改，已保护手改内容并停止';
            preserveUntouchedOnStop = true;
          } else if (candidate?.commit) {
            if (!candidate.commit()) return applyVariant ? stopForStaleVariant() : stopForEdit(round);
            result = candidate.result;
            opts.onSemanticProposal?.({ proposal, outcome:'confirmed' });
          } else {
            const patchOutcome = ctx.applyPatches(args, { tentative: true });
            if (!patchOutcome.applied) {
              opts.onSemanticProposal?.({ proposal, outcome: 'blocked_grounding' });
              result = patchOutcome;
              alreadyMeasured = true;
            } else {
              const tentative = ctx.checkpoint();
              const afterPatchKey = version(tentative);
              const ownedKey = checkpointKey(tentative);
              let committed = false;
              try {
                const measured = await ctx.measure();
                if (!aborted() && version(ctx.checkpoint()) === afterPatchKey) {
                  ctx.commitTentative?.();
                  committed = true;
                  snapshot = measured;
                  recovery?.record(ctx.checkpoint());
                  opts.onSemanticProposal?.({ proposal, outcome: 'confirmed' });
                }
              } finally {
                // 若用户仅调整了可见性或浮层，撤销属于本次提议的暂写，保留用户设置。
                if (!committed && checkpointKey(ctx.checkpoint()) === ownedKey) {
                  ctx.restore(beforeCp, { persist: false });
                }
              }

              if (aborted()) {
                opts.onSemanticProposal?.({ proposal, outcome: 'aborted' });
                return;
              }
              if (!committed) {
                opts.onSemanticProposal?.({ proposal, outcome: 'stale_user_edit' });
                result = {
                  applied: 0,
                  skipped: ['测高期间用户已手动修改稿件，已保护手改内容'],
                };
                toolDone = true;
                alreadyMeasured = true;
                semanticStopNote = '确认后测高期间检测到用户手改，已保护手改内容并停止';
                preserveUntouchedOnStop = true;
              } else {
                if (opts.deterministicPostConfirm && !done()) {
                  snapshot = await opts.deterministicPostConfirm(ctx, snapshot, signal);
                  if (aborted()) return;
                }
                result = patchOutcome;
                alreadyMeasured = true;
              }
            }
          }
        }
      } else if (candidate?.commit) {
        if (!candidate.commit()) return applyVariant ? stopForStaleVariant() : stopForEdit(round);
        result = candidate.result;
      } else {
        const exec = await executeTool(call, ctx, () => snapshot);
        result = exec.result;
        toolDone = exec.done;
        if (toolDone && call.name === 'finish') {
          finishSummary = readFinishSummary(call.args) ?? finishSummary;
        }
      }

      if ((call.name === 'revise_blocks' || call.name === 'split_code') && result && typeof result === 'object') {
        const outcome = result as { applied?: number; skipped?: string[] };
        appliedPatches += outcome.applied ?? 0;
        if (Array.isArray(outcome.skipped)) skippedReasons.push(...outcome.skipped);
      }
      if (call.parseError) skippedReasons.push(`参数 JSON 截断：${call.parseError}`);

      if (aborted()) return;
      if (
        !blocked &&
        !call.parseError &&
        !alreadyMeasured &&
        (candidate?.commit || call.name === 'measure_layout' || call.name === 'revise_blocks' || call.name === 'split_code' || call.name === 'adjust_settings')
      ) {
        const measureKey = explore && explorationKey(ctx.checkpoint());
        snapshot = await ctx.measure();
        if (aborted()) return;
        if (sourceChanged()) return stopForSource(round);
        if (explore && (explorationKey(ctx.checkpoint()) !== measureKey || edits() !== requestEdits)) return stopForEdit(round);
        recovery?.record(ctx.checkpoint());
      }
      const current = ctx.checkpoint();
      if (beforeBlocks && !call.parseError && !preserveUntouchedOnStop) {
        const outcome = result as { applied: number; skipped: string[] };
        const changes = outcome.applied || applyVariant ? blockChanges(beforeBlocks, current.blocks) : [];
        if (applyVariant && candidate?.commit && !alreadyMeasured) {
          const settingsChanged = JSON.stringify(prev.settings) !== JSON.stringify(current.settings);
          result = { ...outcome, changes, settingsChanged, changed: settingsChanged || changes.length > 0, report: snapshot.report };
          appliedPatches += changes.length;
        } else if (call.name === 'revise_blocks') {
          result = { ...outcome, changes, changed: changes.length > 0 };
        }
      }
      const reason = attempt && memory.observe(attempt, before, snapshot, prev, current,
        result as { applied?: number; skipped?: string[] });
      const reviewFailed = reviewCall && result && typeof result === 'object' &&
        (result as { ok?: boolean }).ok === false;
      opts.onDecision?.({
        round, tool: call.name,
        status: call.parseError ? 'invalid' : blocked || candidate?.result.ok === false || reviewFailed ? 'blocked' : 'executed',
        reason: candidate?.result.ok === false ? String(candidate.result.code)
          : reviewFailed ? String((result as { code?: string }).code ?? 'REVIEW_REJECTED') : reason,
        ...(turn && { changed: !preserveUntouchedOnStop && explorationKey(current) !== priorKey }),
      });
      finished ||= toolDone;

      if (turn) {
        // 完整快照由上下文单独注入。避免每条查询都带上整份重复的排版结果。
        turn.add(call, call.name === 'measure_layout' && !call.parseError ? { ok: true, report: snapshot.report } : result);
      } else {
        naiveMessages.push({
          role: 'tool',
          toolCallId: call.id,
          content: JSON.stringify(
            call.name === 'finish' ? result : { ...(result as Record<string, unknown>), report: snapshot.report },
          ),
        });
      }
      if (preserveUntouchedOnStop) break;
    }

    // 容忍一轮没进步：合并页常常要先拆再并，头一轮分数反而会变差
    const rawScoreAfter = layoutScore(snapshot.report);
    const scoreAfter = Number(rawScoreAfter.toFixed(2));
    const improved = rawScoreAfter < best.score;

    telemetry.scoreTrajectory.push(scoreAfter);
    const roundMetric: AgentRoundMetric = {
      round,
      ...(explore && { toolNames }),
      latencyMs: stepLatencyMs,
      usage: roundReviewUsage.usage ? mergeTokenUsage(res.usage, roundReviewUsage.usage) : res.usage,
      scoreBefore,
      scoreAfter,
      appliedPatches,
      skippedPatches: skippedReasons.length,
      rawContextChars,
      compactedContextChars: compactedChars,
      savedContextChars,
    };
    telemetry.rounds.push(roundMetric);

    if (explore && turn && code) {
      if (preserveUntouchedOnStop) {
        return exitExploration(round, { status: 'needs_input', note: semanticStopNote ?? '用户已停止本次修订' });
      }
      if (finished) {
        snapshot = await ctx.measure();
        if (aborted()) return;
        if (explorationKey(ctx.checkpoint()) !== requestKey) return stopForEdit(round);
        if (sourceChanged()) return stopForSource(round);
        if (edits() !== requestEdits) return stopForEdit(round);
        const final = ctx.checkpoint();
        const baseline = [...lockBaseline.values()];
        const content = checkLockedBlocks(baseline, final.blocks, final.lockedBlockIds);
        const pages = checkPageLocks(baseline, final.blocks, ctx.currentPages?.() ?? [], final.settings, final.lockedPages);
        const failure = !content.ok ? content.code : !pages.ok ? pages.reason : undefined;
        const exit = explore.finish(snapshot, turn, code, final, commitOnly || round === maxRounds, failure, opts.source);
        if (exit) {
          let effectiveExit: ExplorationExit | undefined = exit;
          // 触发 A：工作轮提前 finish 且已通过全部确定性硬校验/锁校验时自动审查一次。
          if (exit.status === 'completed' && autoReviewEligible && reviewApi && explore.delegateReviewCalls === 0) {
            if (commitOnly || round === maxRounds) {
              autoReviewTelemetry.skippedReasons.push('AUTO_REVIEW_SKIPPED_FINAL_ROUND');
              autoDecision(round, 'AUTO_REVIEW_SKIPPED_FINAL_ROUND');
            } else {
              const est = Math.max(usageTokens(roundMetric.usage), 10_000);
              const budgetFloor = ESTIMATED_REVIEW_TOKENS + Math.ceil(est * 1.25);
              const available = remainingTokens();
              if (available <= budgetFloor) {
                if (!autoReviewBudgetSkipLogged) {
                  autoReviewBudgetSkipLogged = true;
                  autoReviewTelemetry.skippedReasons.push('AUTO_REVIEW_SKIPPED_BUDGET');
                  autoDecision(round, 'AUTO_REVIEW_SKIPPED_BUDGET');
                }
              } else if (explore.reserveDelegateReview()) {
                const reviewKey = explorationKey(ctx.checkpoint());
                const reviewEdits = edits();
                let report: ReviewReport | undefined;
                let failed = false;
                try {
                  report = await reviewApi(deckId, buildReviewPayload(), signal);
                } catch {
                  if (aborted()) return;
                  if (sourceChanged()) return stopForSource(round);
                  if (explorationKey(ctx.checkpoint()) !== reviewKey || edits() !== reviewEdits) return stopForEdit(round);
                  failed = true;
                }
                if (aborted()) return;
                if (failed) {
                  autoDecision(round, 'AUTO_REVIEW_FAILED');
                  recordAutoTrigger(round, 'A', 'AUTO_REVIEW_FAILED');
                  effectiveExit = {
                    status: 'completed',
                    note: `${exit.note}；自动审查失败（AUTO_REVIEW_FAILED），已放行通过硬校验的稿件`,
                  };
                } else {
                  if (sourceChanged(report?.sourceVersion)) return stopForSource(round);
                  if (explorationKey(ctx.checkpoint()) !== reviewKey || edits() !== reviewEdits) return stopForEdit(round);
                  addReviewUsage(report?.usage, roundMetric);
                  explore.setPendingReview(report);
                  const issues = Array.isArray(report?.issues) ? report!.issues : [];
                  const passed = report?.verdict === 'pass' && issues.length === 0;
                  if (passed) {
                    autoDecision(round, 'AUTO_REVIEW_PASS');
                    recordAutoTrigger(round, 'A', 'AUTO_REVIEW_PASS', report);
                  } else {
                    const nextRemaining = remainingTokens();
                    const nextBudget = explore.planRound(round + 1, nextRemaining, roundMetric.usage);
                    if (nextRemaining <= 0 || nextBudget.commitOnly) {
                      markUnhandledReview(report);
                      autoDecision(round, 'AUTO_REVIEW_NO_EDIT_BUDGET');
                      recordAutoTrigger(round, 'A', 'AUTO_REVIEW_NO_EDIT_BUDGET', report);
                      effectiveExit = {
                        status: 'completed',
                        note: `${exit.note}；自动审查发现待处理建议但已无修稿空间，未处理：${reviewSummary(report)}`,
                      };
                    } else {
                      autoDecision(round, 'AUTO_REVIEW_ISSUES');
                      recordAutoTrigger(round, 'A', 'AUTO_REVIEW_ISSUES', report);
                      turn.replies[0]!.content = JSON.stringify({
                        ok: false,
                        reviewTriggered: true,
                        report,
                        hint: revisionSkill!.render('todo.auto_review_gate_hint'),
                      });
                      finishSummary = undefined;
                      effectiveExit = undefined;
                    }
                  }
                }
              }
            }
          }
          if (effectiveExit) return exitExploration(round, effectiveExit);
        }
        finishSummary = undefined;
      }
      // 提前提交轮与第十轮一样只有一次机会，不能因本轮用量较低而重新开放写入。
      if (commitOnly && round < maxRounds) {
        return exitExploration(round, { status: 'budget_exhausted', note: '最终提交轮未单独提交 finish，已保留当前稿，未确认完成' });
      }
      naiveMessages.push(...turn.replies);
      const stop = explore.record(res.message, turn, explorationKey(ctx.checkpoint()) !== requestKey);
      if (stop) return exitExploration(round, stop);
      continue;
    }

    history.push(
      summarizeRound({
        round,
        toolNames,
        appliedPatches,
        skippedReasons,
        scoreBefore,
        scoreAfter,
        improved,
        snapshot,
      }),
    );

    if (improved) {
      best = { score: rawScoreAfter, checkpoint: ctx.checkpoint() };
      stale = 0;
      stalledLastRound = false;
    }
    if (preserveUntouchedOnStop) {
      return settle(round, semanticStopNote ?? '已停止语义选图修订，稿件保持原状', false, true);
    }
    if (done()) return settle(round, '排版指标和文案检查已全部达标');
    if (finished) return settle(round, '模型判断已改不动，结束迭代');
    if (improved) continue;

    stalledLastRound = true;
    if (++stale >= STALE_ROUNDS) return settle(round, `连续 ${STALE_ROUNDS} 轮没有更好，停止迭代`, true);
    naiveMessages.push({
      role: 'user',
      content: `这一轮排版没有变好：${JSON.stringify(snapshot.report)}。换个办法再做一次：\n${todo()}\n内容只从原文这一节里找，不许编原文没有的数据；不要改标题、不要跨章节挪块。`,
    });
  }

  if (explore) return exitExploration(maxRounds, { status: 'budget_exhausted', note: '已达探索轮数上限，未确认完成' });
  await settle(maxRounds, '已达迭代上限，剩余问题请人工调整', true);
}

function mergeTokenUsage(a?: AgentTokenUsage, b?: AgentTokenUsage): AgentTokenUsage | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return a;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(a.reasoningTokens !== undefined || b.reasoningTokens !== undefined
      ? { reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0) }
      : {}),
  };
}

function shouldGateSemanticImageConfirm(
  args: ReviseBlocksArgs | undefined,
  snapshot: LayoutSnapshot,
  requireImageInsert?: boolean,
): boolean {
  const patches = args?.patches ?? [];
  if (containsImageInsertPatch(patches)) return true;
  if (requireImageInsert && imageGap(snapshot.report) > 0) return true;
  if (imageGap(snapshot.report) > 0 && patches.some((p) => p.op === 'remove' || p.op === 'replace')) {
    return true;
  }
  return false;
}

/** 自动补图最多试几次，每试一次都要重新测一次高 */
const MAX_AUTO_SHOT_TRIES = 8;

/**
 * 偏空又没图的页，先由代码从这一章的原文截图里补一张，每补一张都实测：分数没变好就退回、换下一张。
 * 不指望模型去补：它常常宁可扩写一段空话，或者干脆什么都不改
 */
async function fillWithShots(
  ctx: AgentContext,
  snapshot: LayoutSnapshot,
  aborted: () => boolean,
  signal?: AbortSignal,
  previewPatches?: PreviewPatches,
): Promise<LayoutSnapshot> {
  const skip = new Set<string>();
  let current = snapshot;

  for (let tries = 0; tries < MAX_AUTO_SHOT_TRIES && !aborted(); tries++) {
    const next = nextShotPatch(current, skip);
    if (!next) break;
    skip.add(next.key);

    const patchArgs: ReviseBlocksArgs = { patches: [next.patch], reason: '偏空页补截图' };
    const before = ctx.checkpoint();
    if (before.lockedBlockIds?.length || before.lockedPages?.length) break;
    const beforeKey = checkpointKey(before);

    if (previewPatches) {
      const trial = await previewPatches(structuredClone(before), patchArgs, signal);
      if (aborted()) return current;
      if (!trial || layoutScore(trial.report) >= layoutScore(current.report)) continue;
      // 隔离试排期间若用户手改或新任务改动了正式稿，放弃本次补图，不覆盖当前稿件
      if (checkpointKey(ctx.checkpoint()) !== beforeKey) break;
    }

    const { applied } = ctx.applyPatches(patchArgs, { tentative: true });
    if (!applied) continue;

    const afterPatchKey = checkpointKey(ctx.checkpoint());
    let accepted = false;
    let rolledBack = false;
    try {
      const measured = await ctx.measure();
      if (
        !aborted() &&
        checkpointKey(ctx.checkpoint()) === afterPatchKey &&
        layoutScore(measured.report) < layoutScore(current.report)
      ) {
        ctx.commitTentative?.();
        accepted = true;
        current = measured;
        continue;
      }
    } finally {
      // 取消、超时或变差时仅在当前稿件仍属于本次临时尝试时撤销，避免回滚用户手改或新任务结果
      if (!accepted && checkpointKey(ctx.checkpoint()) === afterPatchKey) {
        ctx.restore(before, { persist: false });
        rolledBack = true;
      }
    }

    if (aborted()) return current;
    if (!rolledBack) break;
    current = await ctx.measure();
  }
  return current;
}

async function executeTool(
  call: AgentToolCall,
  ctx: AgentContext,
  currentSnapshot: () => LayoutSnapshot,
): Promise<{ result: unknown; done: boolean }> {
  if (call.parseError) {
    return {
      result: {
        ok: false,
        error: `参数不是完整的 JSON（${call.parseError}），这次调用没有生效。` +
          (call.name === 'revise_blocks' ? '一次最多提交 4 个补丁，分几次调用。' : '请使用完整的参数重新调用。'),
      },
      done: false,
    };
  }

  switch (call.name) {
    case 'measure_layout':
      return { result: currentSnapshot(), done: false };

    case 'revise_blocks': {
      const args = call.args as ReviseBlocksArgs;
      return { result: ctx.applyPatches(args), done: false };
    }

    case 'revise_cover': {
      const args = call.args as ReviseCoverArgs;
      ctx.applyCover(args.cover ?? {});
      return { result: { ok: true }, done: false };
    }

    case 'adjust_settings': {
      const { reason: _reason, ...rest } = call.args as AdjustSettingsArgs;
      ctx.applySettings(rest);
      return { result: { ok: true }, done: false };
    }

    case 'finish':
      return { result: { ok: true }, done: true };

    default:
      return { result: { ok: false, error: `不支持的工具 ${String(call.name)}` }, done: false };
  }
}
