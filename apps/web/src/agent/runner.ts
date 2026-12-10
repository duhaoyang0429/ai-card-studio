import {
  MAX_AGENT_ROUNDS,
  isRevisionDone,
  layoutScore,
  layoutTodo,
  type AdjustSettingsArgs,
  type AgentMessage,
  type AgentRoundMetric,
  type AgentRunState,
  type AgentRunTelemetry,
  type AgentToolCall,
  type CoverSpec,
  type Deck,
  type DeckSettings,
  type DraftProposal,
  type LayoutSnapshot,
  type ReviseBlocksArgs,
  type ReviseCoverArgs,
} from '@rcs/shared';
import { agentApi } from '../api/endpoints';
import { nextShotPatch } from './auto-shots';
import {
  buildSlidingMessages,
  estimateMessagesChars,
  summarizeRound,
  type CompactedRoundSummary,
} from './context-compactor';

const STALE_ROUNDS = 2;

/**
 * Agent 与卡片稿之间的全部接触面。
 * 循环本身不碰 React，所有状态改动都通过这几个回调交出去。
 */
export type DeckCheckpoint = Pick<Deck, 'blocks' | 'cover' | 'settings'>;

export interface AgentContext {
  applyDraft: (proposal: DraftProposal) => void;
  /** 修版可能越改越差，循环结束时要能退回得分最好的那一版 */
  checkpoint: () => DeckCheckpoint;
  restore: (cp: DeckCheckpoint) => void;
  applyPatches: (args: ReviseBlocksArgs) => { applied: number; skipped: string[] };
  applyCover: (cover: Partial<CoverSpec>) => void;
  applySettings: (settings: Partial<DeckSettings>) => void;
  /** 等重新测高和分页落定后返回真实排版结果 */
  measure: () => Promise<LayoutSnapshot>;
  onState: (state: AgentRunState) => void;
}

export type RunnerApi = Pick<typeof agentApi, 'draft' | 'step'>;

export interface RunOptions {
  deckId: string;
  model?: string;
  signal?: AbortSignal;
  /** 仅用于测试注入，默认走真实后端 agentApi */
  api?: RunnerApi;
}

/**
 * 先出初稿，再按真实测高迭代。
 * 每轮使用滑动上下文压缩折叠历史全量快照，并记录耗时、Token 与 layoutScore 轨迹；
 * 末轮劣化时自动回退至历史最优版本（Best-of-N）。
 */
export async function runAgent(ctx: AgentContext, opts: RunOptions): Promise<void> {
  const { deckId, model, signal, api = agentApi } = opts;
  const aborted = () => signal?.aborted ?? false;
  const runStartedAt = Date.now();

  const telemetry: AgentRunTelemetry = {
    startedAt: runStartedAt,
    totalLatencyMs: 0,
    draftLatencyMs: 0,
    draftGapRetries: 0,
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
  };

  const snapshotTelemetry = (): AgentRunTelemetry => {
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
    };
  };

  ctx.onState({
    phase: 'drafting',
    round: 0,
    maxRounds: MAX_AGENT_ROUNDS,
    note: '正在通读全文并生成初稿',
    telemetry: snapshotTelemetry(),
  });

  const draftStart = Date.now();
  const proposal = await api.draft(deckId, model, signal);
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

  ctx.applyDraft(proposal);

  ctx.onState({
    phase: 'measuring',
    round: 0,
    maxRounds: MAX_AGENT_ROUNDS,
    note: '正在测量真实排版',
    telemetry: snapshotTelemetry(),
  });
  let snapshot = await fillWithShots(ctx, await ctx.measure(), aborted);
  if (aborted()) return;

  const initialScore = Number(layoutScore(snapshot.report).toFixed(2));
  telemetry.scoreTrajectory.push(initialScore);

  const done = () => isRevisionDone(snapshot, ctx.checkpoint().blocks);
  const todo = () => layoutTodo(snapshot, ctx.checkpoint().blocks);

  if (done()) {
    ctx.onState({
      phase: 'done',
      round: 0,
      maxRounds: MAX_AGENT_ROUNDS,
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
  let stalledLastRound = false;
  let best = { score: layoutScore(snapshot.report), checkpoint: ctx.checkpoint() };
  let stale = 0;

  const settle = async (round: number, note: string) => {
    if (layoutScore(snapshot.report) > best.score) {
      ctx.restore(best.checkpoint);
      snapshot = await ctx.measure();
      telemetry.rolledBackToBest = true;
      telemetry.scoreTrajectory.push(Number(layoutScore(snapshot.report).toFixed(2)));
      note = `${note}；最后几轮越改越差，已退回最好的一版`;
    }
    // 修版可能又挤出了新的空页，收尾前再补一遍截图
    snapshot = await fillWithShots(ctx, snapshot, aborted);
    ctx.onState({
      phase: 'done',
      round,
      maxRounds: MAX_AGENT_ROUNDS,
      report: snapshot.report,
      note,
      telemetry: snapshotTelemetry(),
    });
  };

  for (let round = 1; round <= MAX_AGENT_ROUNDS; round++) {
    if (aborted()) return;

    const scoreBefore = Number(layoutScore(snapshot.report).toFixed(2));
    const { messages: compactedMessages, compactedChars } = buildSlidingMessages({
      contentType: proposal.contentType,
      targetCards: proposal.targetCards,
      history,
      latestSnapshot: snapshot,
      blocks: ctx.checkpoint().blocks,
      todo: todo(),
      stalledLastRound,
    });
    const rawContextChars = Math.max(compactedChars, estimateMessagesChars(naiveMessages));
    const savedContextChars = Math.max(0, rawContextChars - compactedChars);

    telemetry.totalRawContextChars += rawContextChars;
    telemetry.totalCompactedContextChars += compactedChars;
    telemetry.totalSavedContextChars += savedContextChars;

    ctx.onState({
      phase: 'revising',
      round,
      maxRounds: MAX_AGENT_ROUNDS,
      report: snapshot.report,
      note: `第 ${round} 轮修订`,
      telemetry: snapshotTelemetry(),
    });

    const stepStart = Date.now();
    const res = await api.step(deckId, compactedMessages, model, signal);
    if (aborted()) return;

    const stepLatencyMs = res.latencyMs ?? Date.now() - stepStart;
    if (res.model) telemetry.model = res.model;
    if (res.usage) {
      telemetry.totalPromptTokens += res.usage.promptTokens;
      telemetry.totalCompletionTokens += res.usage.completionTokens;
    }

    const calls = res.message.toolCalls ?? [];
    naiveMessages.push(res.message);

    if (!calls.length) {
      const roundMetric: AgentRoundMetric = {
        round,
        latencyMs: stepLatencyMs,
        usage: res.usage,
        scoreBefore,
        scoreAfter: scoreBefore,
        appliedPatches: 0,
        skippedPatches: 0,
        rawContextChars,
        compactedContextChars: compactedChars,
        savedContextChars,
      };
      telemetry.rounds.push(roundMetric);
      break;
    }

    let finished = false;
    let appliedPatches = 0;
    const skippedReasons: string[] = [];
    const toolNames: string[] = [];

    for (const call of calls) {
      toolNames.push(call.name);
      const { result, done: toolDone } = await executeTool(call, ctx, () => snapshot);
      if (call.name === 'revise_blocks' && result && typeof result === 'object') {
        const outcome = result as { applied?: number; skipped?: string[] };
        appliedPatches += outcome.applied ?? 0;
        if (Array.isArray(outcome.skipped)) skippedReasons.push(...outcome.skipped);
      }
      if (call.parseError) skippedReasons.push(`参数 JSON 截断：${call.parseError}`);

      if (call.name === 'measure_layout' || call.name === 'revise_blocks' || call.name === 'adjust_settings') {
        snapshot = await ctx.measure();
      }
      finished ||= toolDone;

      naiveMessages.push({
        role: 'tool',
        toolCallId: call.id,
        content: JSON.stringify(
          call.name === 'finish' ? result : { ...(result as Record<string, unknown>), report: snapshot.report },
        ),
      });
    }

    // 容忍一轮没进步：合并页常常要先拆再并，头一轮分数反而会变差
    const rawScoreAfter = layoutScore(snapshot.report);
    const scoreAfter = Number(rawScoreAfter.toFixed(2));
    const improved = rawScoreAfter < best.score;

    telemetry.scoreTrajectory.push(scoreAfter);
    telemetry.rounds.push({
      round,
      latencyMs: stepLatencyMs,
      usage: res.usage,
      scoreBefore,
      scoreAfter,
      appliedPatches,
      skippedPatches: skippedReasons.length,
      rawContextChars,
      compactedContextChars: compactedChars,
      savedContextChars,
    });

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
    if (done()) return settle(round, '排版指标和文案检查已全部达标');
    if (finished) return settle(round, '模型判断已改不动，结束迭代');
    if (improved) continue;

    stalledLastRound = true;
    if (++stale >= STALE_ROUNDS) return settle(round, `连续 ${STALE_ROUNDS} 轮没有更好，停止迭代`);
    naiveMessages.push({
      role: 'user',
      content: `这一轮排版没有变好：${JSON.stringify(snapshot.report)}。换个办法再做一次：\n${todo()}\n内容只从原文这一节里找，不许编原文没有的数据；不要改标题、不要跨章节挪块。`,
    });
  }

  await settle(MAX_AGENT_ROUNDS, '已达迭代上限，剩余问题请人工调整');
}

/** 自动补图最多试几次，每试一次都要重新测一次高 */
const MAX_AUTO_SHOT_TRIES = 8;

/**
 * 偏空又没图的页，先由代码从这一章的原文截图里补一张，每补一张都实测：分数没变好就退回、换下一张。
 * 不指望模型去补：它常常宁可扩写一段空话，或者干脆什么都不改
 */
async function fillWithShots(ctx: AgentContext, snapshot: LayoutSnapshot, aborted: () => boolean): Promise<LayoutSnapshot> {
  const skip = new Set<string>();
  let current = snapshot;

  for (let tries = 0; tries < MAX_AUTO_SHOT_TRIES && !aborted(); tries++) {
    const next = nextShotPatch(current, skip);
    if (!next) break;
    skip.add(next.key);

    const before = ctx.checkpoint();
    const { applied } = ctx.applyPatches({ patches: [next.patch], reason: '偏空页补截图' });
    if (!applied) continue;

    const measured = await ctx.measure();
    if (layoutScore(measured.report) < layoutScore(current.report)) {
      current = measured;
      continue;
    }
    ctx.restore(before);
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
        error: `参数不是完整的 JSON（${call.parseError}），这次调用没有生效。多半是一次写得太长被截断了：一次最多提交 4 个补丁，分几次调用。`,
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
