import {
  clampSettings, layoutScore, type AgentToolCall, type BlockPatch, type DeckSettings, type LayoutSnapshot,
} from '@rcs/shared';
import type { DeckCheckpoint } from './runner';

interface Attempt {
  label: string;
  key?: string;
  blocked?: string;
  hint?: BlockPatch;
  settings?: DeckSettings;
}

// 仅在本次 run 内比较。对象键序和模型的 reason 不影响执行，补丁顺序有语义。
// 保留正文的全部字段，不能用快照中截断过的摘要判定两版相同。键不写入遥测。
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : v,
  );
}

export type FeedbackMode = 'full' | 'specific-only' | 'none';

export function checkpointKey(cp: DeckCheckpoint): string {
  return canonical([cp.blocks, cp.cover, cp.settings, cp.lockedBlockIds ?? [], cp.lockedPages ?? []]);
}

function layout(snapshot: LayoutSnapshot) {
  return [snapshot.report, snapshot.pages.map(p => p.blocks.map(b => b.id))];
}

export class RepairMemory {
  private readonly ineffective = new Set<string>();
  private readonly feedback: string[] = [];

  constructor(private readonly feedbackMode: FeedbackMode = 'full') {}

  check(call: AgentToolCall, cp: DeckCheckpoint, snapshot: LayoutSnapshot): Attempt | undefined {
    if (call.parseError) return;
    const key = (action: unknown) =>
      canonical([cp.blocks, cp.settings, layout(snapshot), snapshot.unusedImages, call.name, action]);
    let attempt: Attempt;
    if (call.name === 'adjust_settings') {
      const { reason: _, ...args } = (call.args ?? {}) as Partial<DeckSettings> & { reason?: string };
      const keys = Object.keys(args);
      if (!keys.length || keys.some(k => !['fontSize', 'imageScale', 'targetCards'].includes(k) ||
          !Number.isFinite(args[k as keyof DeckSettings]))) {
        return { label: call.name, blocked: '请提供合法的字号、配图宽度或目标张数' };
      }
      const settings = clampSettings({ ...cp.settings, ...args });
      const fields = keys.sort() as (keyof DeckSettings)[];
      const label = JSON.stringify(Object.fromEntries(fields.map(k => [k, settings[k]])));
      if (fields.every(k => settings[k] === cp.settings[k])) return { label, blocked: '已是当前设置' };
      // 比较实际生效的整份设置，越界截断和显式传入未变字段不会绕过同态判断。
      attempt = { label, key: key(settings), settings };
    } else if (call.name === 'revise_blocks') {
      const { patches } = (call.args ?? {}) as { patches?: BlockPatch[] };
      if (!Array.isArray(patches) || !patches.length || patches.some(p => !p || typeof p.op !== 'string'))
        return { label: call.name, blocked: '需要有效的 patches 数组' };
      // 混合批次必须按原顺序处理，比如前一条 insert 可以给原首块创造前驱。
      const p = patches[0]!;
      if (patches.length === 1 && p.op === 'setBreak') {
        const label = `setBreak ${p.blockId}=${p.hint ?? 'auto'}`;
        const target = cp.blocks.find(b => b.id === p.blockId);
        if (!target) return { label, blocked: '目标块不存在' };
        if (!snapshot.pages.some(page => page.blocks.some(b => b.id === p.blockId)))
          return { label, blocked: '目标块未参与当前排版' };
        if (p.hint != null && p.hint !== 'join' && p.hint !== 'break')
          return { label, blocked: 'hint 仅支持 join、break 或 null' };
        if (p.hint === 'join' && snapshot.pages[0]?.blocks[0]?.id === p.blockId)
          return { label, blocked: '正文首块没有上一页可并入' };
        if ((p.hint ?? null) === (target.breakHint ?? null))
          return { label, blocked: '该块已有相同分页设置' };
        attempt = { label, key: key([p.blockId, p.hint ?? null]), hint: p };
      } else {
        const label = patches.slice(0, 4).map(p => `${p.op} ${p.blockId}`).join('、');
        attempt = { label, key: key(patches) };
      }
    } else return;

    if (attempt.key && this.ineffective.has(attempt.key))
      attempt.blocked = '相同内容、设置和实测布局下已试过且无效';
    return attempt;
  }

  observe(attempt: Attempt, before: LayoutSnapshot, after: LayoutSnapshot,
          prev: DeckCheckpoint, next: DeckCheckpoint, outcome: { applied?: number; skipped?: string[] }) {
    const changed = canonical(layout(before)) !== canonical(layout(after));
    const rejected = outcome.applied === 0 && !!outcome.skipped?.length;
    const unchanged = canonical(prev.blocks) === canonical(next.blocks);
    const hint = attempt.hint;
    const confirmed = hint && next.blocks.some(b => b.id === hint.blockId && (b.breakHint ?? null) === (hint.hint ?? null));
    const settingsApplied = attempt.settings && canonical(next.settings) === canonical(attempt.settings);
    const unknown = !confirmed && !settingsApplied && !rejected && !outcome.applied && unchanged;
    // 只记确定的本地结果。未收到执行结果、未实测、仅仅同分都不足以禁止重试。
    if (!attempt.blocked && attempt.key && !changed &&
        (confirmed || (unchanged && (settingsApplied || rejected || !!outcome.applied)))) {
      this.ineffective.add(attempt.key);
    }
    const effect = changed
      ? layoutScore(after.report) < layoutScore(before.report) ? '布局改善' : '布局已变，分数未改善'
      : '实测分页与填充未变';
    const reason = attempt.blocked ?? (rejected ? '补丁被拒绝' : unknown ? '执行结果未确认' : effect);
    if (this.feedbackMode !== 'none') this.feedback.push(`${attempt.label.slice(0, 100)}（${reason}）`);
    return reason;
  }

  guidance(cp: DeckCheckpoint, snapshot: LayoutSnapshot): string {
    if (this.feedbackMode === 'none') return '';
    if (this.feedbackMode === 'specific-only') {
      return this.feedback.length ? '近期操作：' + this.feedback.slice(-4).join('；') : '';
    }
    const first = snapshot.pages[0]?.blocks[0]?.id;
    const lines = [`当前统一字号 ${cp.settings.fontSize}。正文首块 ${first ?? '无'} 没有上一页，不能 join。`];
    if (!this.feedback.length) return lines[0]!;
    const thin = new Set(snapshot.report.thinPages);
    const alternative = snapshot.pages.find(p => {
      const b = p.blocks[0];
      return p.index > 0 && b?.kind === 'h2' && (thin.has(p.index) || thin.has(p.index - 1))
        && !cp.blocks.find(x => x.id === b.id)?.breakHint
        && !this.check({ id: '', name: 'revise_blocks', args: {
          patches: [{ op: 'setBreak', blockId: b.id, hint: 'join' }],
        } }, cp, snapshot)?.blocked;
    });
    lines.push('近期操作：' + this.feedback.slice(-4).join('；'));
    if (alternative) lines.push(`可检查 index=${alternative.index} 页的 ${alternative.blocks[0]!.id} 能否并入前页。`);
    else lines.push('改试其他可用的分页位置或全稿设置。若无合法修改可选，请 finish。');
    return lines.join('\n');
  }
}
