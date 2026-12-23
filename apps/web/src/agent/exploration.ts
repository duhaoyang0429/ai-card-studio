import {
  adoptAiCover, adoptAiEdits, applyPatches, CARD_BLOCK_KINDS, clampSettings, splitCode,
  checkContentLocks, checkLockedBlocks, checkPageLocks,
  type CodeProtectionSnapshot, type ReviseBlocksArgs, type ReviseCoverArgs, type AdjustSettingsArgs,
  truncatedFromSourceUnit, type ArticleIndex,
  ExplorationContext, observationPage, isLayoutHealthy, layoutTodoForSkill, hasContent,
  resolveRevisionSkill, type RevisionSkill,
  verifyCodeGrounding, formatCodeGroundingIssue,
  type CardBlock, type CodeFidelity, type CodeProtection,
  type AgentMessage, type AgentToolCall, type AgentExitStatus, type AgentTokenUsage,
  type LayoutSnapshot, type LayoutPage, type LayoutReport, type ReadObservation,
  type BlockPatch, type PreviewVariantsArgs, type ReviewReport, type VariantSummary,
} from '@rcs/shared';
import { buildReport } from '../layout/report';
import { searchSplitMerge } from '../layout/split-merge';
import { checkpointKey } from './repair-memory';
import type { AgentContext, DeckCheckpoint, RunnerApi } from './runner';

export const MAX_EXPLORE_ROUNDS = 10;
const MAX_RESULTS_CHARS = 18_000;
const MAX_CALLS = 8;
/** 单次探索修版运行最多调用 2 次 delegate_review。 */
export const MAX_DELEGATE_REVIEW_CALLS = 2;

export interface ExplorationExit {
  status: AgentExitStatus;
  note: string;
}

/** 读取已测量的页面，只从当前可见块取原文，避免把摘要当成正文。 */
function inspectDeck(raw: unknown, snapshot: LayoutSnapshot, deck: DeckCheckpoint, source?: ArticleIndex): ReadObservation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '参数必须为对象' };
  const { pageIndex, pageIndexes, offset = 0 } = raw as Record<string, unknown>;
  const locks = { lockedBlockIds: deck.lockedBlockIds ?? [], lockedPages: deck.lockedPages ?? [] };
  const hints = Object.fromEntries(deck.blocks.filter(b => b.kind === 'code')
    .map(b => [b.id, truncatedFromSourceUnit(b.code, source)]).filter(([, unit]) => unit));
  let value: unknown = {
    ...locks, truncatedFromSourceUnit: hints,
    cover: deck.cover, settings: deck.settings, report: snapshot.report, unusedImages: snapshot.unusedImages,
    pages: snapshot.pages.map(p => ({ index: p.index, ids: p.blocks.map(b => b.id) })),
  };
  if (pageIndex !== undefined || pageIndexes !== undefined) {
    if (pageIndex !== undefined && pageIndexes !== undefined) return { ok: false, error: 'pageIndex 和 pageIndexes 互斥' };
    const indexes = pageIndexes !== undefined ? pageIndexes : [pageIndex];
    if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length ||
        indexes.some(i => !Number.isSafeInteger(i) || i < 0)) {
      return { ok: false, error: '请传入非空、无重复的非负整数页码' };
    }
    const lookup = new Map(snapshot.pages.map(p => [p.index, p]));
    if (indexes.some(i => !lookup.has(i))) return { ok: false, error: '正文页不存在，请按快照 index 查看（从 0 开始）' };
    const byId = new Map(deck.blocks.map(b => [b.id, b]));
    const pages = indexes.map(i => {
      const page = lookup.get(i)!;
      return { ...page, ...locks, blocks: page.blocks.map(b => {
        const block = byId.get(b.id) ?? b;
        return hints[b.id] ? { ...block, truncatedFromSourceUnit: hints[b.id] } : block;
      }) };
    });
    value = pageIndexes === undefined ? pages[0] : { ...locks, pages };
  }
  return observationPage(JSON.stringify(value), offset);
}

interface Change {
  op: 'insert' | 'replace' | 'setBreak' | 'remove';
  blockId: string;
  newBlockId?: string;
  before?: CardBlock;
  after?: CardBlock;
}

/** 只比较实际提交的块。合并同轮同一 ID 的中间写入，保留系统分配的新 ID。 */
export function blockChanges(before: CardBlock[], after: CardBlock[]): Change[] {
  const old = new Map(before.map(b => [b.id, b]));
  const changes: Change[] = [];
  for (const block of after) {
    const prev = old.get(block.id);
    if (!prev) {
      changes.push({ op: 'insert', blockId: block.id, newBlockId: block.id, after: block });
      continue;
    }
    old.delete(block.id);
    if (JSON.stringify(prev) === JSON.stringify(block)) continue;
    const { breakHint: oldHint, ...left } = prev;
    const { breakHint: hint, ...right } = block;
    const op = oldHint !== hint && JSON.stringify(left) === JSON.stringify(right) ? 'setBreak' : 'replace';
    changes.push({ op, blockId: block.id, before: prev, after: block });
  }
  for (const [blockId, block] of old) changes.push({ op: 'remove', blockId, before: block });
  return changes;
}

/** 优先保留改动位置，不能把局部预览冒充完整内容。 */
function compactDiff(result: { changes: Change[]; applied?: number; skipped?: string[]; variantId?: string;
  checkpointId?: string; action?: string; canvasVersion?: number; ok?: boolean }, limit: number) {
  const { changes, applied, skipped = [], checkpointId, variantId, action, canvasVersion, ok } = result;
  const meta = { applied, checkpointId, variantId, action, canvasVersion, ok };
  const parts: unknown[] = [];
  const encode = () => JSON.stringify({ ...meta, skipped: skipped.slice(0, 2).map(s => s.slice(0, 120)),
    skippedCount: skipped.length, changes: parts, truncated: true, omitted: changes.length - parts.length,
    hint: '仅显示差异片段，请用 inspect_deck 重查完整块' });
  for (const { op, blockId, newBlockId, before, after } of changes) {
    const a = JSON.stringify(before) ?? '', b = JSON.stringify(after) ?? '';
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const fragment = (s: string) => s.slice(Math.max(0, i - 60), i + 140);
    parts.push({ op, blockId, newBlockId, beforePreview: fragment(a), afterPreview: fragment(b) });
    if (encode().length > limit) {
      parts.pop();
      parts.push({ op, blockId, newBlockId });
      if (encode().length > limit) { parts.pop(); break; }
    }
  }
  const compact = encode();
  return compact.length <= limit ? compact : JSON.stringify({ ...meta, truncated: true, hint: '结果超限，请用 inspect_deck 复核' });
}

function hardErrors(snapshot: LayoutSnapshot, code: CodeProtection, deck: DeckCheckpoint, source?: ArticleIndex) {
  const report = snapshot.report;
  const violations = code.violations(deck.blocks, deck.disabledBlockIds);
  for (const issue of verifyCodeGrounding(deck.blocks, source, deck.disabledBlockIds)) {
    violations.push(formatCodeGroundingIssue(issue));
  }
  const hidden = new Set(deck.disabledBlockIds);
  if (!report.contentPages || !deck.blocks.some(b => !hidden.has(b.id) &&
      b.kind !== 'h2' && b.kind !== 'h3' && (b.kind === 'code' ? b.code?.trim() : hasContent(b)))) {
    violations.push('EMPTY_DECK');
  }
  if (report.overflowPages.length) violations.push('CONTENT_CLIPPED ' + report.overflowPages.join(','));
  if (report.exceedsPlatformLimit) violations.push('TOO_MANY_CARDS');
  return violations;
}

/** 每轮先校验调用 ID，再做任何写入；每个调用都应收到结果，包括超预算的读取。 */
export class ExplorationTurn {
  readonly replies: AgentMessage[] = [];
  private available = MAX_RESULTS_CHARS;

  private constructor(private readonly calls: AgentToolCall[]) {}

  static create(calls: AgentToolCall[]): ExplorationTurn | ExplorationExit {
    if (calls.length > MAX_CALLS) {
      return { status: 'failed', note: `单轮工具调用超过 ${MAX_CALLS} 个，未执行本轮操作` };
    }
    const ids = new Set<string>();
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
          typeof call.name !== 'string' || !call.name.trim()) {
        return { status: 'failed', note: '工具调用缺少名称或 ID，或同组 ID 重复，未执行本轮操作' };
      }
      ids.add(call.id);
    }
    return new ExplorationTurn(calls);
  }

  async observe(call: AgentToolCall, api: RunnerApi, deckId: string, snapshot: LayoutSnapshot, deck: DeckCheckpoint,
    signal?: AbortSignal, source?: ArticleIndex): Promise<ReadObservation> {
    if (this.available < 1000) return { ok: false, error: '本轮读取额度不足，请下一轮重试' };
    if (call.name === 'inspect_deck') return inspectDeck(call.args, snapshot, deck, source);
    if ((call.name === 'read_source' || call.name === 'outline_source') && api.observe) {
      return api.observe(deckId, call.name, call.args, signal);
    }
    return { ok: false, error: '当前未启用原文读取' };
  }

  // 预留余下工具的错误回复，绝不截断 JSON 或拆开 tool_call_id 对。
  get resultAllowance() {
    return this.available - (this.calls.length - this.replies.length - 1) * 160;
  }

  add(call: AgentToolCall, result: unknown): void {
    const allowance = this.resultAllowance;
    let content = JSON.stringify(result);
    if (content.length > allowance) {
      const observation = result as Partial<ReadObservation>;
      if (result && typeof result === 'object' && 'changes' in result && Array.isArray(result.changes)) {
        content = compactDiff(result as Parameters<typeof compactDiff>[0], allowance);
      } else if (observation.ok && observation.data && allowance > 500) {
        const data = observation.data;
        let length = Math.min(data.text.length, Math.floor((allowance - 300) / 6));
        if (/[\uDC00-\uDFFF]/.test(data.text.charAt(length))) length--;
        content = JSON.stringify({ ok: true, data: { ...data, text: data.text.slice(0, length),
          hasMore: true, nextOffset: data.offset + length } });
      } else {
        content = JSON.stringify({ ok: false, error: '本轮结果过大，请下一轮单独读取或检查画布' });
      }
    }
    this.available -= content.length;
    this.replies.push({ role: 'tool', toolCallId: call.id, content });
  }
}

interface RoundBudget {
  round: number;
  remaining: number;
  commitOnly: boolean;
  lastEdit: boolean;
}

/** 探索轮次以新增观察和实际改稿判断进展。排版分仅供展示，不做回滚依据。 */
export class ExplorationRun {
  readonly context = new ExplorationContext();
  private readonly seen = new Set<string>();
  private readonly reads = new Set<string>();
  private readonly pages = new Set<number>();
  private repeats = 0;
  private rejects = 0;
  private reviewCalls = 0;
  private triedPreview = false;
  private pendingReview?: ReviewReport;
  private truncated?: { round: number; reasoningExhausted: boolean };
  /** 任一轮有效画布写入后置真；用户指令尚未落实前禁止 suggestFinish 早收提示 */
  private written = false;
  private readonly userDirective?: string;

  constructor(private readonly reserve = true, private readonly dynamic = true,
              private readonly enablePreviewVariants = true, userDirective?: string,
              private readonly skill: RevisionSkill = resolveRevisionSkill()) {
    this.userDirective = userDirective?.trim() || undefined;
  }

  get hasWritten(): boolean {
    return this.written;
  }

  /** 每次成功占用一个 delegate_review 名额；返回 false 表示已达到 2 次上限。 */
  reserveDelegateReview(): boolean {
    if (this.reviewCalls >= MAX_DELEGATE_REVIEW_CALLS) return false;
    this.reviewCalls += 1;
    return true;
  }

  get delegateReviewCalls(): number {
    return this.reviewCalls;
  }

  /** 登记最近一次未过期审查意见；通过或空意见会清空旧待办。 */
  setPendingReview(report?: ReviewReport): void {
    this.pendingReview = report && report.verdict !== 'pass' && Array.isArray(report.issues) && report.issues.length > 0
      ? report
      : undefined;
  }

  private pendingReviewHint(): string | undefined {
    const issues = this.pendingReview?.issues ?? [];
    if (!issues.length) return undefined;
    const majorCount = issues.filter(issue => issue.severity === 'critical' || issue.severity === 'major').length;
    const items = issues.slice(0, 4).map(issue => {
      const location = issue.blockId ? `@${issue.blockId}` : '';
      const suggestion = issue.suggestion ? ` -> ${issue.suggestion}` : '';
      return `[${issue.severity}${location}] ${issue.claim}${suggestion}`;
    }).join('；');
    return this.skill.render('todo.review_priority', {
      issueCount: issues.length,
      majorCount,
      items,
    });
  }

  /** 只看上一次修版请求，含截断轮，不计初稿。阶段和待办共用本次判断。 */
  planRound(round: number, remaining: number, lastUsage?: AgentTokenUsage): RoundBudget {
    const lastRoundRevisionTokens = lastUsage ? lastUsage.promptTokens + lastUsage.completionTokens : 0;
    const estimatedNextRoundTokens = Math.max(lastRoundRevisionTokens, 10_000);
    const nearLimit = (factor: number) => this.dynamic && remaining > 0 &&
      remaining <= Math.ceil(estimatedNextRoundTokens * factor);
    const commitOnly = this.reserve && (round === MAX_EXPLORE_ROUNDS || nearLimit(1.25));
    const lastEdit = this.reserve && !commitOnly && (round === MAX_EXPLORE_ROUNDS - 1 || nearLimit(2.25));
    return { round, remaining, commitOnly, lastEdit };
  }

  invalidateSource(version?: string) {
    this.context.setSourceVersion(version);
    this.pendingReview = undefined;
    this.reads.clear();
    this.pages.clear();
    this.seen.clear();
  }

  retryTruncated(round: number, usage?: AgentTokenUsage): boolean {
    if (this.truncated || round >= MAX_EXPLORE_ROUNDS) return false;
    // 关思考时也可能截断到没有完整工具调用，只有明确的推理用量才可判定推理耗尽。
    const reasoningExhausted = !!usage && usage.completionTokens > 0 &&
      (usage.reasoningTokens ?? 0) >= usage.completionTokens;
    this.truncated = { round, reasoningExhausted };
    return true;
  }

  todo(snapshot: LayoutSnapshot, deck: DeckCheckpoint, budget: RoundBudget,
       code: CodeProtection, mode: CodeFidelity, source?: ArticleIndex): string {
    const { round, remaining, commitOnly, lastEdit } = budget;
    const skill = this.skill;
    const text = (name: string, vars: Record<string, string | number> = {}) => skill.render(name, vars);
    const violations = hardErrors(snapshot, code, deck, source);
    const thinPages = snapshot.report.thinPages;
    const pendingHint = commitOnly ? undefined : this.pendingReviewHint();
    const commitHint = commitOnly ? text('todo.commit_only_hint') : undefined;
    const previewShotHint = skill.isEnabled('preview_shot_hint') && this.enablePreviewVariants &&
      !commitOnly && !lastEdit && !this.pendingReview &&
      !violations.length && thinPages.length > 0 && !this.triedPreview;
    const soft = layoutTodoForSkill(skill, { ...snapshot, report: { ...snapshot.report,
      overflowPages: [], exceedsPlatformLimit: false, ...((previewShotHint || pendingHint) ? { thinPages: [] } : {}) } }, deck.blocks);
    // 按需探索模式尚未调用过任何原文/源码读工具时，禁止早收提示，消除首轮跳步 finish。
    // 用户下达改稿指令但尚未实际写入时同样禁止早收，避免模型跳过指令直接 finish。
    const directivePending = !!this.userDirective && !this.written;
    const suggestFinish = skill.isEnabled('suggest_finish') && this.dynamic && !violations.length &&
      isLayoutHealthy(snapshot.report) && this.reads.size > 0 && !directivePending;
    let timing = suggestFinish ? '' : text('todo.timing.work_after_read');
    if (commitOnly) {
      timing = this.dynamic
        ? text('todo.timing.commit_only_dynamic')
        : text('todo.timing.commit_only_fixed');
    } else if (lastEdit) {
      timing = this.dynamic
        ? (round === MAX_EXPLORE_ROUNDS - 1
          ? text('todo.timing.last_edit_final_round')
          : text('todo.timing.last_edit_budget'))
        : text('todo.timing.last_edit_fixed');
    }
    let retryHint: string | undefined;
    if (this.truncated?.round === round - 1) {
      if (!this.dynamic || this.truncated.reasoningExhausted) {
        retryHint = text('todo.retry.truncated_plain');
      } else if (commitOnly) {
        retryHint = text('todo.retry.truncated_commit_only');
      } else {
        retryHint = text('todo.retry.truncated_work');
      }
    }
    const previewHint = previewShotHint
      ? text('todo.preview_hint', { thinPages: thinPages.join('、') })
      : undefined;
    const directiveHint = this.userDirective
      ? text('todo.directive', {
        directive: this.userDirective,
        pending: this.written ? '' : text('todo.directive_pending'),
      })
      : undefined;
    const firstLine = commitOnly ? commitHint : (pendingHint ?? previewHint);
    return [
      directiveHint,
      firstLine,
      suggestFinish && text('todo.suggest_finish'),
      text('todo.runtime', { round, maxRounds: MAX_EXPLORE_ROUNDS, remaining, timing }),
      text('todo.code_fidelity', { mode, summary: code.describe(deck.blocks) }),
      text('todo.hard_blockers', { violations: violations.join('、') || '无' }),
      text('todo.soft_blockers', { soft: soft || '无' }),
      this.reads.size && text('todo.reads', { reads: [...this.reads].join('、') }),
      this.pages.size && text('todo.pages', { pages: [...this.pages].join('、') }),
      !this.dynamic && !violations.length && !soft && text('todo.fixed_mode_done'),
      this.repeats && text('todo.repeats'),
      retryHint,
    ].filter(Boolean).join('\n');
  }

  finish(snapshot: LayoutSnapshot, turn: ExplorationTurn, code: CodeProtection, deck: DeckCheckpoint,
         finalRound: boolean, lockFailure?: string, source?: ArticleIndex): ExplorationExit | undefined {
    const violations = hardErrors(snapshot, code, deck, source);
    if (lockFailure) violations.push('LOCK_VIOLATION ' + lockFailure);
    if (!violations.length) return { status: 'completed', note: '探索修版已结束，排版未溢出' };
    if (++this.rejects >= 2 || finalRound) {
      return { status: 'needs_input', note: '仍有未解决的硬错误，请检查 ' + violations.join('、') };
    }
    turn.replies[0]!.content = JSON.stringify({ ok: false, violations, error: this.skill.render('todo.finish_rejected') });
    return undefined;
  }

  record(message: AgentMessage, turn: ExplorationTurn, changed: boolean): ExplorationExit | undefined {
    this.context.record(message, turn.replies);
    if (changed) {
      this.written = true;
      this.seen.clear();
      this.pages.clear();
      this.pendingReview = undefined;
    }
    let progress = changed;
    let previewSucceeded = false;
    for (const [index, result] of turn.replies.entries()) {
      const text = result.content!;
      if (!this.seen.has(text)) progress = true;
      this.seen.add(text);
      const call = message.toolCalls![index]!;
      if (call.name === 'preview_variants') {
        try {
          const parsed = JSON.parse(text) as { ok?: boolean; variants?: unknown };
          if (parsed?.ok === true && Array.isArray(parsed.variants) && parsed.variants.length) previewSucceeded = true;
        } catch { /* 非 JSON 回执不算成功试排 */ }
      }
      if (call.name !== 'read_source' && call.name !== 'inspect_deck') continue;
      const read = JSON.parse(text) as ReadObservation;
      if (!read.ok) continue;
      const data = read.data;
      if (call.name === 'read_source' && data.unitId) {
        this.reads.add(`${data.unitId}[${data.offset},${data.offset + data.text.length})${data.hasMore ? '' : '到末尾'}`);
      } else if (call.name === 'inspect_deck' && !changed && !data.offset && !data.hasMore) {
        const { pageIndex, pageIndexes } = call.args as { pageIndex?: number; pageIndexes?: number[] };
        if (pageIndex !== undefined) this.pages.add(pageIndex);
        for (const i of pageIndexes ?? []) this.pages.add(i);
      }
    }
    if (changed) this.triedPreview = false;
    else if (previewSucceeded) this.triedPreview = true;
    this.repeats = progress ? 0 : this.repeats + 1;
    if (this.repeats >= 2) return { status: 'needs_input', note: '连续重复操作没有新结果，已暂停，请检查当前稿件' };
    return undefined;
  }
}

interface SavedCanvas extends DeckCheckpoint {
  id: string;
  label: string;
  canvasVersion: number;
  userEditSeq: number;
  sourceVersion?: string;
  codeProtection: CodeProtectionSnapshot;
}

interface Candidate {
  result: Record<string, unknown>;
  preview?: LayoutSnapshot;
  /** 应用句柄时仍须复用原补丁做选图确认，不能再次执行补丁生成不同的稿件。 */
  semanticArgs?: ReviseBlocksArgs;
  /** 试排和确认都是异步边界。真正写入前同步复核最初的底稿。 */
  commit?: () => boolean;
}

function writeError(code: string, reason: string, details: object = {}): Candidate {
  return { result: { ok:false, applied:0, skipped:[reason], code, error:reason, ...details } };
}

type TrialSpec = NonNullable<PreviewVariantsArgs['candidates']>[number] & {
  source: VariantSummary['source'];
  pages?: LayoutPage[];
};

interface SavedVariant {
  canvasVersion: number;
  userEditSeq: number;
  sourceVersion?: string;
  baseKey: string;
  candidateDeck: DeckCheckpoint;
  codeProtectionSnapshot: CodeProtectionSnapshot;
  lockOk: boolean;
  codeOk: boolean;
  blockedCode?: string;
  semanticArgs: ReviseBlocksArgs;
}

function canvasKey(cp: DeckCheckpoint) {
  return checkpointKey(cp) + JSON.stringify([cp.disabledBlockIds, cp.overlays, cp.aiSnapshot, cp.contentType]);
}

const settingFields = ['fontSize', 'imageScale', 'targetCards'] as const;

function validPatch(p: BlockPatch) {
  if (!p || typeof p.blockId !== 'string') return false;
  if (p.op === 'remove') return true;
  if (p.op === 'setBreak') return p.hint == null || p.hint === 'break' || p.hint === 'join';
  if (p.op !== 'insert' && p.op !== 'replace') return false;
  const b = p.block;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  if (b.kind !== undefined && !CARD_BLOCK_KINDS.includes(b.kind)) return false;
  if (b.breakHint !== undefined && b.breakHint !== 'break' && b.breakHint !== 'join') return false;
  return [b.text, b.code, b.lang, b.imageId].every(s => s === undefined || typeof s === 'string');
}

function validPreview(raw: unknown): raw is PreviewVariantsArgs {
  if (!raw || typeof raw !== 'object') return false;
  const { includeSplitMerge = false, candidates, reason } = raw as PreviewVariantsArgs;
  if (typeof includeSplitMerge !== 'boolean' || typeof reason !== 'string' || !reason.trim()) return false;
  if (candidates === undefined) return includeSplitMerge;
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 3) return false;
  return candidates.every(c => {
    if (!c || typeof c.label !== 'string' || !c.label.trim()) return false;
    const { settings, patches } = c;
    if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      !Object.keys(settings).length || Object.entries(settings).some(([k, v]) =>
        !settingFields.some(field => field === k) || !Number.isFinite(v)))) return false;
    if (patches === undefined) return !!settings;
    return Array.isArray(patches) && patches.length > 0 && patches.every(validPatch);
  });
}

/** 对比表不带原文、快照或块对象。约束标签和外部 ID 的长度与转义开销。 */
function brief(text: string, limit: number) {
  return Array.from(text.replace(/[\x00-\x1f]/g, ' ')).slice(0, limit).join('');
}

function variantSummary(variantId: string, spec: TrialSpec, before: DeckCheckpoint, after: DeckCheckpoint,
  initial: LayoutReport, report: LayoutReport | undefined, lockOk: boolean, codeOk: boolean, blockedReason?: string): VariantSummary {
  const changes = blockChanges(before.blocks, after.blocks);
  const details = [
    ...changes.filter(c => c.op === 'setBreak').map(c => c.blockId + '=' + (c.after?.breakHint ?? 'auto')),
    ...settingFields.filter(k => before.settings[k] !== after.settings[k]).map(k => k + '=' + after.settings[k]),
  ];
  return {
    variantId, label: brief(spec.label, 40), source: spec.source,
    cards: report?.totalCards ?? 0, cardsDelta: report ? report.totalCards - initial.totalCards : 0,
    overflowPages: report?.overflowPages ?? [], thinPages: report?.thinPages ?? [],
    minFill: report?.fills.length ? Math.min(...report.fills) : 0, avgFill: report?.avgFill ?? 0,
    fontSize: after.settings.fontSize, layoutHealthy: !!report && isLayoutHealthy(report), lockOk, codeOk,
    ...(blockedReason && { blockedReason: brief(blockedReason, 110) }),
    changeBrief: report ? brief(['改 ' + changes.length + ' 块', ...details].join('，'), 96) : '未通过内容锁，未试排',
  };
}

/** 每次运行独占候选稿与检查点。所有试排只消费克隆，不改变正式稿和代码谱系。 */
export class CandidateWriter {
  private readonly saved = new Map<string, SavedCanvas>();
  private variants = new Map<string, SavedVariant>();
  private batch = 0;
  private serial = 0;
  private version = 0;

  constructor(private readonly ctx: AgentContext, private readonly code: CodeProtection,
              private readonly source: ArticleIndex | undefined, private readonly sourceVersion: string | undefined,
              private readonly signal?: AbortSignal, private readonly enablePreviewVariants = true) {
    this.save('cp_initial', '初始稿', ctx.checkpoint());
  }

  clear() { this.saved.clear(); this.variants.clear(); }

  get canvasVersion(): number {
    return this.version;
  }

  description() {
    return 'canvasVersion=' + this.version + '，可恢复检查点 ' +
      JSON.stringify([...this.saved.values()].map(({ id, label, canvasVersion }) => ({ id, label, canvasVersion })));
  }

  private save(id: string, label: string, cp: DeckCheckpoint) {
    if (this.saved.size >= 5) this.saved.delete([...this.saved.keys()][1]!);
    const { blocks, cover, settings, aiSnapshot } = cp;
    this.saved.set(id, {
      ...structuredClone({ blocks, cover, settings, aiSnapshot }), id, label, canvasVersion:this.version,
      userEditSeq:this.ctx.userEditSeq?.() ?? 0, sourceVersion:this.sourceVersion, codeProtection:this.code.snapshot(),
    });
  }

  private plans(args: PreviewVariantsArgs, base: DeckCheckpoint, snapshot: LayoutSnapshot): TrialSpec[] {
    const manual: TrialSpec[] = (args.candidates ?? []).map(({ label, patches, settings }) =>
      ({ label, patches, settings, source:'patches' }));
    const slots = 3 - manual.length;
    if (!args.includeSplitMerge || !slots) return manual;
    const metrics = this.ctx.currentMeasurements?.();
    const hidden = new Set(base.disabledBlockIds);
    const visible = base.blocks.filter(b => !hidden.has(b.id));
    const structures = metrics ? searchSplitMerge(visible, snapshot, metrics, base.lockedPages ?? [],
      base.settings, base.lockedBlockIds, base.contentType).slice(0, slots) : [];
    const automatic: TrialSpec[] = structures.map(({ patches, pages }, i) => ({
      source: 'split_merge', label: '拆组并页 ' + (i + 1), patches, pages,
    }));
    // 仅在仍有版面问题且没有可用的健康结构时，补一个统一字号试探。
    const report = snapshot.report;
    const contentType = base.contentType ?? 'opinion';
    const images = { used: report.imagesUsed, unused: snapshot.unusedImages };
    if (!base.lockedPages?.length && automatic.length < slots && (report.overflowPages.length || report.thinPages.length) &&
        !structures.some(s => isLayoutHealthy(buildReport(s.pages, contentType, images)))) {
      const spill = snapshot.pages.some(p => report.thinPages.includes(p.index) && p.blocks[0]?.kind !== 'h2');
      const fontSize = base.settings.fontSize + (report.overflowPages.length || spill || report.exceedsPlatformLimit ? -1 : 1);
      if (fontSize >= 30 && fontSize <= 46) {
        automatic.push({ source: 'split_merge', label: '统一字号 ' + fontSize, settings: { fontSize } });
      }
    }
    return [...automatic, ...manual];
  }

  private async previewVariants(raw: unknown, base: DeckCheckpoint, snapshot: LayoutSnapshot, allowance: number): Promise<Candidate> {
    if (!validPreview(raw)) return writeError('INVALID_VARIANTS', '请提供原因及 1～3 个有效候选，或启用 includeSplitMerge');
    const { ctx, signal } = this;
    const plans = this.plans(raw, base, snapshot);
    if (!plans.length) return writeError('NO_VARIANTS', '当前没有可用的自动方案，请提供自定义候选');
    const canvasVersion = this.version;
    const userEditSeq = ctx.userEditSeq?.() ?? 0;
    const baseKey = canvasKey(base);
    const batch = ++this.batch;
    const pending = new Map<string, SavedVariant>();
    const variants: VariantSummary[] = [];
    for (const spec of plans) {
      const variantId = 'v' + batch + '_' + (variants.length + 1);
      // replace 可省略 kind。确认卡仍需看到真实的图片类型与来源，不能经句柄绕过确认。
      const patches = (spec.patches ?? []).map(p => {
        if (p.op !== 'replace' || p.block?.kind) return p;
        const original = base.blocks.find(b => b.id === p.blockId);
        return original?.kind === 'image' ? { ...p, block: { ...original, ...p.block, kind: original.kind } } : p;
      });
      const next = structuredClone(base);
      let lock = checkContentLocks(base.blocks, patches, base.lockedBlockIds, base.lockedPages);
      if (lock.ok && patches.length) {
        let edited;
        try {
          edited = applyPatches(next.blocks, patches, this.source ?? { markdown:'', imageUnits:new Map(), images:new Map() });
        } catch {
          return writeError('INVALID_VARIANTS', '候选补丁的块字段格式错误，未登记本批候选');
        }
        if (edited.applied !== patches.length) {
          return writeError('INVALID_VARIANTS', '补丁未全部生效，未登记本批候选：' + brief(edited.skipped[0] ?? '', 100));
        }
        next.blocks = edited.blocks;
        lock = checkLockedBlocks(base.blocks, next.blocks, base.lockedBlockIds);
      }
      let blockedCode: string | undefined;
      let blockedReason: string | undefined;
      let report: LayoutReport | undefined;
      let codeOk = false;
      let lockOk = lock.ok;
      if (!lock.ok) {
        blockedCode = lock.code;
        blockedReason = lock.code + ' 禁止修改锁定块 ' + lock.blockIds.join('、');
      } else {
        if (spec.settings) next.settings = clampSettings({ ...base.settings, ...spec.settings });
        let pages = spec.pages;
        if (pages) {
          report = buildReport(pages, base.contentType ?? 'opinion',
            { used: snapshot.report.imagesUsed, unused: snapshot.unusedImages });
        } else {
          try {
            const trial = await ctx.previewCandidate?.(structuredClone(next), signal);
            if (!trial?.snapshot || !trial.pages.length) return writeError('PREVIEW_UNAVAILABLE', '没有可验证的试排结果，未登记本批候选');
            pages = trial.pages;
            report = trial.snapshot.report;
          } catch {
            return writeError('PREVIEW_FAILED', '离屏试排失败或超时，未登记本批候选');
          }
        }
        const pageLock = checkPageLocks(base.blocks, next.blocks, pages, next.settings, base.lockedPages);
        lockOk = pageLock.ok;
        if (!pageLock.ok) {
          blockedCode = pageLock.code;
          blockedReason = pageLock.code + ' ' + pageLock.reason;
        }
        const errors = this.code.violations(next.blocks, next.disabledBlockIds);
        const grounding = verifyCodeGrounding(next.blocks, this.source, next.disabledBlockIds);
        codeOk = errors.length === 0 && grounding.length === 0;
        if (!codeOk) {
          if (errors.length) {
            blockedCode ??= 'CODE_FIDELITY';
            blockedReason = [blockedReason, errors[0]].filter(Boolean).join('、');
          }
          if (grounding.length) {
            blockedCode ??= 'CODE_GROUNDING';
            blockedReason = [blockedReason, 'CODE_GROUNDING ' + formatCodeGroundingIssue(grounding[0]!)].filter(Boolean).join('、');
          }
        }
      }
      if (!this.current(canvasVersion, userEditSeq, baseKey)) return writeError('STALE_OBSERVATION', '试排期间画布或素材已变化');
      variants.push(variantSummary(variantId, spec, base, next, snapshot.report, report, lockOk, codeOk, blockedReason));
      pending.set(variantId, {
        canvasVersion, userEditSeq, sourceVersion:this.sourceVersion, baseKey, candidateDeck:next,
        codeProtectionSnapshot:this.code.snapshot(), lockOk, codeOk, blockedCode,
        semanticArgs:structuredClone({ patches, reason:raw.reason }),
      });
    }
    // 所有候选完成后才替换上一批。取消或超时不能留下部分可应用的句柄。
    const result = { ok:true, variants };
    if (JSON.stringify(result).length > Math.min(allowance, 3_000)) {
      return writeError('PREVIEW_TOO_LARGE', '本轮差异表额度不足，请单独试排或减少候选数量');
    }
    this.variants = pending;
    return { result };
  }

  private current(version: number, seq: number, key: string) {
    const { ctx } = this;
    return !this.signal?.aborted && version === this.version && (ctx.userEditSeq?.() ?? 0) === seq &&
      (ctx.sourceVersion ? ctx.sourceVersion() : this.source?.sourceVersion) === this.sourceVersion &&
      canvasKey(ctx.checkpoint()) === key;
  }

  async prepare(call: AgentToolCall, base: DeckCheckpoint, snapshot: LayoutSnapshot, allowance = MAX_RESULTS_CHARS): Promise<Candidate> {
    const { ctx, signal } = this;
    const { lockedPages = [], lockedBlockIds = [] } = base;
    const args = (call.args ?? {}) as { action?: string; checkpointId?: string; label?: string; blockId?: string; variantId?: string };
    const applying = call.name === 'checkpoint' && args.action === 'apply_variant';
    if ((applying || call.name === 'preview_variants') && !this.enablePreviewVariants) {
      return writeError('VARIANTS_DISABLED', '本次探索未开启候选试排');
    }
    if (call.name === 'preview_variants') return this.previewVariants(call.args, base, snapshot, allowance);
    const seq = ctx.userEditSeq?.() ?? 0;
    const revision = this.version;
    let saved: SavedCanvas | undefined;
    let variant: SavedVariant | undefined;
    if (applying) {
      variant = args.variantId ? this.variants.get(args.variantId) : undefined;
      if (!variant || variant.sourceVersion !== this.sourceVersion || variant.baseKey !== canvasKey(base) ||
          !this.current(variant.canvasVersion, variant.userEditSeq, variant.baseKey)) {
        return writeError('STALE_OBSERVATION', '候选编号缺失、过期或画布已变化，请重新试排');
      }
      if (!variant.lockOk || !variant.codeOk) {
        return writeError(variant.blockedCode ?? 'VARIANT_BLOCKED', '该候选违反锁定或代码保真约束，禁止应用');
      }
    } else if (call.name === 'checkpoint') {
      if (args.action === 'save') {
        const label = args.label === undefined ? '' : args.label;
        if (typeof label !== 'string' || [...label].length > 40) return writeError('INVALID_LABEL', '标签最多 40 字');
        const id = 'cp_' + ++this.serial;
        this.save(id, label, base);
        return { result:{ ok:true, checkpointId:id, label, canvasVersion:revision } };
      }
      if (args.action !== 'restore' || !args.checkpointId || !(saved = this.saved.get(args.checkpointId))) {
        return writeError('UNKNOWN_CHECKPOINT', '请选择本次运行中仍存在的检查点');
      }
      if (saved.userEditSeq !== seq) return writeError('STALE_USER_EDIT', '保存后发生用户手改，拒绝恢复');
      if (saved.sourceVersion !== (ctx.sourceVersion ? ctx.sourceVersion() : this.source?.sourceVersion)) {
        return writeError('STALE_SOURCE', '素材版本已变化');
      }
    }
    const intents = variant ? variant.semanticArgs.patches : call.name === 'revise_blocks' ? (call.args as ReviseBlocksArgs).patches :
      call.name === 'split_code' ? [{ op:'split_code', blockId:args.blockId ?? '' }] : [];
    const guard = checkContentLocks(base.blocks, intents, lockedBlockIds, lockedPages);
    if (!guard.ok) return writeError(guard.code, '禁止直接修改锁定内容', guard);

    const next = { ...base };
    let result: Record<string, unknown> = { ok:true };
    if (variant) {
      const { blocks, settings } = variant.candidateDeck;
      next.blocks = blocks;
      next.settings = settings;
      if (variant.semanticArgs.patches.length) next.aiSnapshot = adoptAiEdits(base.aiSnapshot, base.blocks, next.blocks);
      if (this.code.violations(next.blocks, next.disabledBlockIds).length) return writeError('CODE_FIDELITY', '代码保真复核失败');
      const grounding = verifyCodeGrounding(next.blocks, this.source, next.disabledBlockIds);
      if (grounding.length) return writeError('CODE_GROUNDING', formatCodeGroundingIssue(grounding[0]!));
      result = { ok:true, action:'apply_variant', variantId:args.variantId };
    } else if (saved) {
      const { blocks, cover, settings, aiSnapshot } = saved;
      Object.assign(next, structuredClone({ blocks, cover, settings, aiSnapshot }));
      result = { ok:true, checkpointId:saved.id, action:'restore', changes:blockChanges(base.blocks, next.blocks),
        coverChanged:JSON.stringify(base.cover) !== JSON.stringify(cover),
        settingsChanged:JSON.stringify(base.settings) !== JSON.stringify(settings) };
    } else if (call.name === 'revise_blocks' || call.name === 'split_code') {
      const split = call.name === 'split_code';
      const edit = split ? splitCode(base.blocks, args) : applyPatches(base.blocks, (call.args as ReviseBlocksArgs).patches,
        this.source ?? { markdown:'', imageUnits:new Map(), images:new Map() });
      if (!edit.applied) return { result:{ applied:0, skipped:edit.skipped } };
      if (split && base.disabledBlockIds?.includes(args.blockId!)) return writeError('HIDDEN_BLOCK', '目标代码已隐藏');
      next.blocks = edit.blocks;
      next.aiSnapshot = adoptAiEdits(base.aiSnapshot, base.blocks, next.blocks);
      result = { applied:edit.applied, skipped:edit.skipped };
      if (split) {
        const start = base.blocks.findIndex(b => b.id === args.blockId);
        result.blockIds = next.blocks.slice(start, start + next.blocks.length - base.blocks.length + 1).map(b => b.id);
      }
    } else if (call.name === 'adjust_settings') {
      const { reason: _reason, ...patch } = call.args as AdjustSettingsArgs;
      next.settings = clampSettings({ ...base.settings, ...patch });
    } else if (call.name === 'revise_cover') {
      next.cover = { ...base.cover, ...(call.args as ReviseCoverArgs)?.cover };
      next.aiSnapshot = adoptAiCover(base.aiSnapshot, next.cover, base.blocks);
    } else return writeError('UNKNOWN_WRITE', '不支持的候选稿操作');

    const content = checkLockedBlocks(base.blocks, next.blocks, lockedBlockIds);
    if (!content.ok) return writeError(content.code, '候选稿会破坏锁定内容', content);
    const expected = canvasKey(base);
    let preview: LayoutSnapshot | undefined;
    if (!ctx.previewCandidate || !ctx.commitCandidate) return writeError('PREVIEW_UNAVAILABLE', '缺少试排或原子提交接口，未写入');
    try {
      const trial = await ctx.previewCandidate(structuredClone(next), signal);
      if (!trial?.snapshot || !trial.pages.length) return writeError('PREVIEW_UNAVAILABLE', '没有可验证的离屏分页，未写入');
      const check = checkPageLocks(base.blocks, next.blocks, trial.pages, next.settings, lockedPages);
      if (!check.ok) return writeError(check.code, check.reason, check);
      preview = trial.snapshot;
    } catch {
      return writeError('PREVIEW_FAILED', '离屏试排失败或超时，未写入');
    }

    return { result, preview, semanticArgs:variant?.semanticArgs, commit: () => {
      if (!this.current(revision, seq, expected) || !ctx.commitCandidate?.(base, next)) return false;
      if (saved) this.code.restore(saved.codeProtection);
      if (variant) this.code.restore(variant.codeProtectionSnapshot);
      if (call.name === 'split_code') this.code.recordSplit(base.blocks, next.blocks, args.blockId!);
      this.variants.clear();
      result.canvasVersion = ++this.version;
      return true;
    } };
  }
}
