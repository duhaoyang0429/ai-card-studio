import {
  checkPageLocks, isLayoutHealthy, layoutScore,
  type BlockPatch, type CardBlock, type ContentType, type DeckSettings, type LayoutPage,
  type LayoutSnapshot, type LockedPageSpec,
} from '@rcs/shared';
import type { Measurements } from '../render/Measurer';
import { paginate } from './paginate';
import { buildReport } from './report';

interface Chapter {
  heading: number;
  splits: number[];
  problem: boolean;
}

/** 先试问题页相邻的章界。拆开本章首组可让标题并入上页，拆开前章则可借出章尾。 */
function* configurations(blocks: CardBlock[], snapshot: LayoutSnapshot, locked: Set<string>) {
  const badPages = new Set([...snapshot.report.thinPages, ...snapshot.report.overflowPages]);
  const badBlocks = new Set(snapshot.pages.filter(p => badPages.has(p.index)).flatMap(p => p.blocks.map(b => b.id)));
  const chapters: Chapter[] = [];
  for (const [i, b] of blocks.entries()) {
    if (b.kind === 'h2' || i === 0) chapters.push({ heading: i, splits: [], problem: false });
    const chapter = chapters.at(-1)!;
    if (badBlocks.has(b.id)) chapter.problem = true;
    // 与 paginate.buildGroups 一致，标题后的首段不能单独拆开。
    const prev = blocks[i - 1]?.kind;
    if (b.kind === 'p' && prev && prev !== 'h2' && prev !== 'h3' && b.breakHint !== 'break' && !locked.has(b.id)) {
      chapter.splits.push(i);
    }
  }

  const boundaries = [];
  for (let i = 1; i < chapters.length; i++) {
    const left = chapters[i - 1]!, right = chapters[i]!;
    const heading = blocks[right.heading]!;
    if (locked.has(heading.id) && heading.breakHint !== 'join') continue;
    boundaries.push({ left, right, priority: Number(left.problem || right.problem) });
  }
  boundaries.sort((a, b) => b.priority - a.priority);
  for (const { left, right } of boundaries) {
    yield [right.heading];
    for (const chapter of [right, left]) {
      if (chapter.splits.length) yield [right.heading, chapter.splits[0]!];
    }
  }
  // 多章合并只枚举最相关的四个章界，避免随长稿指数增长。
  const local = boundaries.slice(0, 4);
  for (let mask = 1; mask < (1 << local.length); mask++) {
    if ((mask & (mask - 1)) === 0) continue;
    const selected = local.filter((_, i) => mask & (1 << i));
    const joins = selected.map(b => b.right.heading);
    yield joins;
    for (const chapter of new Set(selected.flatMap(b => [b.left, b.right]))) {
      if (chapter.splits.length) yield [...joins, chapter.splits[0]!];
    }
  }
  for (const { left, right } of boundaries) {
    for (const chapter of [right, left]) {
      for (const split of chapter.splits.slice(1)) yield [right.heading, split];
    }
  }
}

interface Candidate { patches: BlockPatch[]; pages: LayoutPage[] }

/** 只改 breakHint，不改变块顺序、字号或内容。可直接复用当前可见块的实测高度。 */
export function searchSplitMerge(
  blocks: CardBlock[], currentSnapshot: LayoutSnapshot, measurements: Measurements,
  lockedPages: LockedPageSpec[], settings: DeckSettings, lockedBlockIds: string[] = [], contentType: ContentType = 'opinion',
): Candidate[] {
  if (!blocks.length || blocks.some(b => !Number.isFinite(measurements.heights[b.id]))) return [];
  const locked = new Set([...lockedBlockIds, ...lockedPages.flatMap(p => p.blockIds)]);
  const images = { used: currentSnapshot.report.imagesUsed, unused: currentSnapshot.unusedImages };
  // 顺序和块数固定，逐页块数即可唯一标识分界。相同落版只留下改动最少的补丁。
  const initial = currentSnapshot.pages.map(p => p.blocks.length).join(',');
  const layouts = new Map<string, Candidate & { score: number; healthy: boolean; minFill: number }>();
  const seen = new Set<string>();
  // 对长稿相应减少装箱次数，保持同步搜索开销有界。
  const limit = Math.max(4, Math.min(32, Math.floor(600 / blocks.length)));
  for (const indices of configurations(blocks, currentSnapshot, locked)) {
    if (seen.size >= limit) break;
    const changes = indices.filter(i => blocks[i]!.breakHint !== (blocks[i]!.kind === 'h2' ? 'join' : 'break'));
    const key = changes.sort((a, b) => a - b).join(',');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const next = blocks.slice();
    const patches = changes.map((i): BlockPatch => {
      const b = blocks[i]!;
      const hint = b.kind === 'h2' ? 'join' : 'break';
      next[i] = { ...b, breakHint: hint };
      return { op: 'setBreak', blockId: b.id, hint };
    });
    const pages = paginate(next, measurements);
    const signature = pages.map(p => p.blockIds.length).join(',');
    const previous = layouts.get(signature);
    if (signature === initial || (previous && previous.patches.length <= patches.length)) continue;
    if (!checkPageLocks(blocks, next, pages, settings, lockedPages).ok) continue;
    const report = buildReport(pages, contentType, images);
    layouts.set(signature, { patches, pages, healthy: isLayoutHealthy(report), score: layoutScore(report),
      minFill: Math.min(...report.fills) });
  }
  return [...layouts.values()].sort((a, b) => Number(b.healthy) - Number(a.healthy) ||
    a.score - b.score || b.minFill - a.minFill || a.patches.length - b.patches.length)
    .slice(0, 2).map(({ patches, pages }) => ({ patches, pages }));
}
