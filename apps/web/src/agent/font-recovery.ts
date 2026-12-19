import { copyIssues, imageGap, isRevisionDone, type LayoutSnapshot } from '@rcs/shared';
import { checkpointKey } from './repair-memory';
import type { AgentContext, DeckCheckpoint } from './runner';

/** 仅显式提供隔离测高器时可用。试排不能写编辑器、撤销栈或自动保存。 */
export type PreviewFont = (
  checkpoint: DeckCheckpoint, fontSize: number, signal?: AbortSignal,
) => Promise<LayoutSnapshot>;

function fontKey(cp: DeckCheckpoint, fontSize: number) {
  return JSON.stringify([cp.blocks, { ...cp.settings, fontSize }]);
}

export class FontRecovery {
  private readonly measured = new Set<string>();

  constructor(private readonly preview: PreviewFont) {}

  record(cp: DeckCheckpoint) {
    this.measured.add(fontKey(cp, cp.settings.fontSize));
  }

  async recover(ctx: AgentContext, snapshot: LayoutSnapshot, signal?: AbortSignal) {
    const base = ctx.checkpoint();
    const { report, pages } = snapshot;
    if (imageGap(report) || copyIssues(base.blocks).length || isRevisionDone(snapshot, base.blocks)) return snapshot;

    // 续页或溢出先尝试回收空间，独立偏空页先尝试增大字号。装箱不是单调函数，
    // 两个方向各试两档，按改动幅度从小到大，达到整稿要求即停。
    const spill = report.overflowPages.length || report.exceedsPlatformLimit ||
      pages.some(p => report.thinPages.includes(p.index) && p.blocks[0]?.kind !== 'h2');
    const direction = spill ? -1 : 1;
    const original = base.settings.fontSize;
    const baseKey = checkpointKey(base);
    for (const delta of [2, -2, 4, -4]) {
      const fontSize = original + direction * delta;
      if (fontSize < 30 || fontSize > 46 || this.measured.has(fontKey(base, fontSize))) continue;
      if (signal?.aborted) break;
      const trial = await this.preview(structuredClone(base), fontSize, signal);
      if (signal?.aborted) break;
      if (!isRevisionDone(trial, base.blocks)) continue;
      if (checkpointKey(ctx.checkpoint()) !== baseKey) break;
      // 仅提交一个字段。预览不能代替对当前稿的终验，异常、取消、落地有偏差都撤回；
      // 仅当当前版本仍属于本次尝试时才撤回，避免覆盖用户手改或新任务。
      ctx.applySettings({ fontSize });
      const committedKey = checkpointKey(ctx.checkpoint());
      let accepted = false;
      let rolledBack = false;
      let actual: LayoutSnapshot | undefined;
      try {
        actual = await ctx.measure();
        if (signal?.aborted) break;
        const now = ctx.checkpoint();
        accepted = checkpointKey(now) === committedKey && now.settings.fontSize === fontSize && isRevisionDone(actual, now.blocks);
        if (accepted) return actual;
      } finally {
        if (!accepted && checkpointKey(ctx.checkpoint()) === committedKey) {
          ctx.applySettings({ fontSize: original });
          rolledBack = true;
        }
      }
      if (rolledBack) return ctx.measure();
      return actual ?? snapshot;
    }
    return snapshot;
  }
}
