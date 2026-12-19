import {
  ExplorationContext, observationPage, layoutTodo, hasContent,
  type CardBlock, type CodeFidelity, type CodeProtection,
  type AgentMessage, type AgentToolCall, type AgentExitStatus,
  type LayoutSnapshot, type ReadObservation,
} from '@rcs/shared';
import type { DeckCheckpoint, RunnerApi } from './runner';

export const MAX_EXPLORE_ROUNDS = 10;
const MAX_RESULTS_CHARS = 18_000;
const MAX_CALLS = 8;

export interface ExplorationExit {
  status: AgentExitStatus;
  note: string;
}

/** 读取已测量的页面，只从当前可见块取原文，避免把摘要当成正文。 */
function inspectDeck(raw: unknown, snapshot: LayoutSnapshot, deck: DeckCheckpoint): ReadObservation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '参数必须为对象' };
  const { pageIndex, pageIndexes, offset = 0 } = raw as Record<string, unknown>;
  let value: unknown = {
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
      return { ...page, blocks: page.blocks.map(b => byId.get(b.id) ?? b) };
    });
    value = pageIndexes === undefined ? pages[0] : { pages };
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
function compactDiff(result: { changes: Change[]; applied: number; skipped: string[] }, limit: number) {
  const { changes, applied, skipped } = result;
  const parts: unknown[] = [];
  const encode = () => JSON.stringify({ applied, skipped: skipped.slice(0, 2).map(s => s.slice(0, 120)),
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
  return compact.length <= limit ? compact : JSON.stringify({ applied, truncated: true, hint: '结果超限，请用 inspect_deck 复核' });
}

function hardErrors(snapshot: LayoutSnapshot, code: CodeProtection, deck: DeckCheckpoint) {
  const report = snapshot.report;
  const violations = code.violations(deck.blocks, deck.disabledBlockIds);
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
    signal?: AbortSignal): Promise<ReadObservation> {
    if (this.available < 1000) return { ok: false, error: '本轮读取额度不足，请下一轮重试' };
    if (call.name === 'inspect_deck') return inspectDeck(call.args, snapshot, deck);
    if ((call.name === 'read_source' || call.name === 'outline_source') && api.observe) {
      return api.observe(deckId, call.name, call.args, signal);
    }
    return { ok: false, error: '当前未启用原文读取' };
  }

  add(call: AgentToolCall, result: unknown): void {
    // 预留余下工具的错误回复，绝不截断 JSON 或拆开 tool_call_id 对。
    const allowance = this.available - (this.calls.length - this.replies.length - 1) * 160;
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

/** 探索轮次以新增观察和实际改稿判断进展。排版分仅供展示，不做回滚依据。 */
export class ExplorationRun {
  readonly context = new ExplorationContext();
  private readonly seen = new Set<string>();
  private readonly reads = new Set<string>();
  private readonly pages = new Set<number>();
  private repeats = 0;
  private rejects = 0;
  private truncatedAt = 0;

  retryTruncated(round: number): boolean {
    if (this.truncatedAt || round >= MAX_EXPLORE_ROUNDS) return false;
    this.truncatedAt = round;
    return true;
  }

  todo(snapshot: LayoutSnapshot, deck: DeckCheckpoint, round: number, remaining: number,
       reserve: boolean, code: CodeProtection, mode: CodeFidelity): string {
    const violations = hardErrors(snapshot, code, deck);
    const soft = layoutTodo({ ...snapshot, report: { ...snapshot.report,
      overflowPages: [], exceedsPlatformLimit: false } }, deck.blocks);
    const last = reserve && round === MAX_EXPLORE_ROUNDS;
    const timing = last ? 'commit_only 最终提交轮，禁止写入。请基于成稿单独调用 finish，没有下一轮。'
      : reserve && round === MAX_EXPLORE_ROUNDS - 1 ? '最后一次改稿机会，第 10 轮仅核验并提交 finish。'
      : '留一轮单独 finish。查到关键证据后直接修订，不必反复查看已展开的块。';
    return [
      `第 ${round}/${MAX_EXPLORE_ROUNDS} 轮，按已报告用量还剩 ${remaining} Token。${timing}`,
      'codeFidelity=' + mode + ' ' + code.describe(deck.blocks),
      '[必须修复·硬阻断] ' + (violations.join('、') || '无'),
      '[可选优化·不阻断提交] ' + (soft || '无'),
      this.reads.size && '已取回原文片段 ' + [...this.reads].join('、'),
      this.pages.size && '当前稿已查看正文页 ' + [...this.pages].join('、'),
      !violations.length && !soft && '排版已达标。核实关键事实，已核对的内容无需反复检查。没有明确错误就单独 finish。',
      this.repeats && '上轮没有新结果，请利用已有证据修正具体问题或单独 finish，不要重复同一次查看。',
      this.truncatedAt === round - 1 && round > 1 && '上轮输出被截断，未执行任何操作。本轮请只提交一项简短操作，省略无关字段。',
    ].filter(Boolean).join('\n');
  }

  finish(snapshot: LayoutSnapshot, turn: ExplorationTurn, code: CodeProtection, deck: DeckCheckpoint,
         finalRound: boolean): ExplorationExit | undefined {
    const violations = hardErrors(snapshot, code, deck);
    if (!violations.length) return { status: 'completed', note: '探索修版已结束，排版未溢出' };
    if (++this.rejects >= 2 || finalRound) {
      return { status: 'needs_input', note: '仍有未解决的硬错误，请检查 ' + violations.join('、') };
    }
    turn.replies[0]!.content = JSON.stringify({ ok: false, violations, error: '请先修正，再单独申请完成' });
    return undefined;
  }

  record(message: AgentMessage, turn: ExplorationTurn, changed: boolean): ExplorationExit | undefined {
    this.context.record(message, turn.replies);
    if (changed) {
      this.seen.clear();
      this.pages.clear();
    }
    let progress = changed;
    for (const [index, result] of turn.replies.entries()) {
      const text = result.content!;
      if (!this.seen.has(text)) progress = true;
      this.seen.add(text);
      const call = message.toolCalls![index]!;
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
    this.repeats = progress ? 0 : this.repeats + 1;
    if (this.repeats >= 2) return { status: 'needs_input', note: '连续重复操作没有新结果，已暂停，请检查当前稿件' };
    return undefined;
  }
}
