import { copyIssues } from './copy-style.js';
import type { AgentMessage, LayoutSnapshot } from './types/agent.js';
import type { CardBlock, ContentType } from './types/deck.js';
import { imageGap } from './types/layout.js';

/** 已完成修版轮次的压缩状态摘要，替代历史全量 LayoutSnapshot 与冗余 tool 输出 */
export interface CompactedRoundSummary {
  round: number;
  toolNames: string[];
  appliedPatches: number;
  skippedPatches: number;
  skippedReasons: string[];
  scoreBefore: number;
  scoreAfter: number;
  improved: boolean;
  overflowPages: number[];
  thinPages: number[];
  imgGap: number;
  totalCards: number;
}

export interface SlidingWindowInput {
  contentType: ContentType;
  targetCards: number;
  history: CompactedRoundSummary[];
  latestSnapshot: LayoutSnapshot;
  blocks: CardBlock[];
  todo: string;
  /** 上一轮未改善时的换策略提醒 */
  stalledLastRound?: boolean;
}

export interface SlidingWindowResult {
  messages: AgentMessage[];
  compactedChars: number;
}

const MAX_SKIPPED_REASONS = 3;
const MAX_REASON_LEN = 80;

/** 计算消息数组的序列化字符体积，用于衡量上下文压缩前后的真实开销 */
export function estimateMessagesChars(messages: AgentMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (m.content) total += m.content.length;
    if (m.toolCalls?.length) {
      total += JSON.stringify(m.toolCalls).length;
    }
  }
  return total;
}

/** 仅提取当前溢出页、过空页及 AI 腔文案涉及的完整块，避免把健康页的全文重复塞进上下文 */
export function extractProblemBlocks(blocks: CardBlock[], snapshot: LayoutSnapshot): CardBlock[] {
  const badPages = new Set([...snapshot.report.overflowPages, ...snapshot.report.thinPages]);
  const ids = new Set<string>([
    ...snapshot.pages.filter((p) => badPages.has(p.index)).flatMap((p) => p.blocks.map((b) => b.id)),
    ...copyIssues(blocks).map((i) => i.blockId),
  ]);
  if (!ids.size) return [];
  return blocks.filter((b) => ids.has(b.id));
}

/** 将历史轮次折叠为紧凑状态台账（每轮 1 行），剔除过期的大体积 LayoutSnapshot */
export function formatHistoryLedger(history: CompactedRoundSummary[]): string {
  const lines = [
    '以下是前几轮修版的压缩状态摘要（旧版全量排版快照已折叠，避免重复踩坑，不要重复提交已失败的补丁）：',
  ];

  for (const h of history) {
    const delta = h.improved ? '改善' : h.scoreAfter === h.scoreBefore ? '持平' : '变差';
    const tools = h.toolNames.length ? h.toolNames.join('+') : '无';
    const skippedInfo = h.skippedReasons.length
      ? `；跳过原因：${h.skippedReasons.slice(0, MAX_SKIPPED_REASONS).map(truncateReason).join(' | ')}`
      : '';
    lines.push(
      `- 第 ${h.round} 轮：工具=[${tools}]，补丁生效 ${h.appliedPatches} / 跳过 ${h.skippedPatches}，` +
        `分数 ${h.scoreBefore.toFixed(2)} → ${h.scoreAfter.toFixed(2)}（${delta}），` +
        `余留问题：溢出=${formatPages(h.overflowPages)}、偏空=${formatPages(h.thinPages)}、` +
        `图缺口=${h.imgGap}、总张数=${h.totalCards}${skippedInfo}`,
    );
  }

  return lines.join('\n');
}

/**
 * 构建滑动压缩后的上下文窗口：
 * - 保留初稿元信息锚点；
 * - 历史轮次折叠为精简状态摘要；
 * - 仅最新一轮保留完整 LayoutSnapshot、问题页块详情与待办清单。
 */
export function buildSlidingMessages(input: SlidingWindowInput): SlidingWindowResult {
  const anchor: AgentMessage = {
    role: 'assistant',
    content: JSON.stringify({ contentType: input.contentType, targetCards: input.targetCards }),
  };

  const problemBlocks = extractProblemBlocks(input.blocks, input.latestSnapshot);
  const latestSections = [
    input.history.length === 0
      ? '这是刚才那份初稿的真实排版体检结果：'
      : input.stalledLastRound
        ? '上一轮排版没有变好，请换一种改法（内容只从原文对应节取材，不改标题、不跨章节挪块）。这是当前最新真实排版体检结果：'
        : '这是上一轮修订后的最新真实排版体检结果：',
    JSON.stringify(input.latestSnapshot),
  ];

  if (problemBlocks.length > 0) {
    latestSections.push(
      '',
      '当前问题页 / 需修改块的完整内容（replace 时请对照原字段修改，避免丢失条目）：',
      JSON.stringify(problemBlocks),
    );
  }

  latestSections.push(
    '',
    `这一轮要做：\n${input.todo}`,
    '请一次性精准提交 revise_blocks 补丁，或确认无须修改时调用 finish。',
  );

  const messages = buildTrajectoryWindow(
    [anchor],
    input.history,
    formatHistoryLedger,
    [{ role: 'user', content: latestSections.join('\n') }],
  );

  return {
    messages,
    compactedChars: estimateMessagesChars(messages),
  };
}

/** Anchors and the current turn stay verbatim. The caller defines a deterministic
 * ledger over completed rounds using only observations available at that turn. */
export function buildTrajectoryWindow<T>(
  anchors: AgentMessage[],
  history: T[],
  formatLedger: (rounds: T[]) => string,
  latest: AgentMessage[],
): AgentMessage[] {
  const ledger = history.length ? formatLedger(history) : '';
  return ledger ? [...anchors, { role: 'user', content: ledger }, ...latest] : [...anchors, ...latest];
}

export function summarizeRound(params: {
  round: number;
  toolNames: string[];
  appliedPatches: number;
  skippedReasons: string[];
  scoreBefore: number;
  scoreAfter: number;
  improved: boolean;
  snapshot: LayoutSnapshot;
}): CompactedRoundSummary {
  const { report } = params.snapshot;
  return {
    round: params.round,
    toolNames: params.toolNames,
    appliedPatches: params.appliedPatches,
    skippedPatches: params.skippedReasons.length,
    skippedReasons: params.skippedReasons.slice(0, MAX_SKIPPED_REASONS),
    scoreBefore: params.scoreBefore,
    scoreAfter: params.scoreAfter,
    improved: params.improved,
    overflowPages: [...report.overflowPages],
    thinPages: [...report.thinPages],
    imgGap: imageGap(report),
    totalCards: report.totalCards,
  };
}

function formatPages(pages: number[]): string {
  return pages.length ? `[${pages.join(',')}]` : '[]';
}

function truncateReason(reason: string): string {
  return reason.length > MAX_REASON_LEN ? `${reason.slice(0, MAX_REASON_LEN)}…` : reason;
}
