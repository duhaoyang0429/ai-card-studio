import { describe, expect, it } from 'vitest';
import {
  applyPatches, defaultDeckSettings, isLayoutHealthy, metricsKeyOfSettings,
  type CardBlock, type LockedPageSpec,
} from '@rcs/shared';
import type { Measurements } from '../../render/Measurer';
import { paginate } from '../paginate';
import { buildReport, buildSnapshot } from '../report';
import { searchSplitMerge } from '../split-merge';

const images = { used: 0, unused: [] };
const base = { h0: 100, p0: 880, h1: 100, p1: 840, tail: 230, h2: 100, p2: 620 };

function fixture(heights: Record<string, number> = { ...base }) {
  const settings = defaultDeckSettings();
  const blocks: CardBlock[] = Object.keys(heights).map(id => ({ id, kind: id.startsWith('h') ? 'h2' : 'p', text: id }));
  const measurements: Measurements = { heights, tails: {}, pictures: {}, grows: {} };
  const pages = paginate(blocks, measurements);
  const snapshot = buildSnapshot(pages, blocks, 'opinion', settings, images);
  const search = (locks: LockedPageSpec[] = [], ids: string[] = []) =>
    searchSplitMerge(blocks, snapshot, measurements, locks, settings, ids);
  const lock = (pageIndex: number): LockedPageSpec => ({
    id: 'page' + pageIndex, pageIndex, blockIds: pages[pageIndex]!.blockIds, metricsKey: metricsKeyOfSettings(settings),
  });
  return { search, lock, blocks, measurements, snapshot, settings };
}

describe('同字号拆组与合并', () => {
  it('将上一章末段借给偏空页，返回能按原测高复现的补丁，保留原稿与已有提示', () => {
    const { search, blocks, measurements, snapshot, settings } = fixture();
    blocks[0]!.breakHint = 'break';
    const before = structuredClone({ blocks, measurements, snapshot, settings });
    expect(snapshot.report.thinPages).toEqual([2]);
    const [best] = search();
    expect(best!.patches).toEqual([
      { op: 'setBreak', blockId: 'tail', hint: 'break' },
      { op: 'setBreak', blockId: 'h2', hint: 'join' },
    ]);
    const result = applyPatches(blocks, best!.patches, { markdown: '', images: new Map(), imageUnits: new Map() });
    expect(result.skipped).toEqual([]);
    expect(result.blocks[0]?.breakHint).toBe('break');
    expect(paginate(result.blocks, measurements)).toEqual(best!.pages);
    expect(best!.pages[2]?.blockIds).toEqual(['tail', 'h2', 'p2']);
    expect(isLayoutHealthy(buildReport(best!.pages, 'opinion', images))).toBe(true);
    expect({ blocks, measurements, snapshot, settings }).toEqual(before);
  });

  it('按实际分页去重并稳定返回两种不同的改法，不重复无效的 join', () => {
    const { search } = fixture({ ...base, h3: 100, p3: 840, tail2: 230, h4: 100, p4: 620 });
    const candidates = search();
    expect(candidates).toHaveLength(2);
    expect(candidates).toEqual(search());
    expect(candidates.map(c => c.patches.map(p => p.blockId))).toEqual([['tail', 'h2'], ['tail2', 'h4']]);
    expect(candidates[0]!.pages).not.toEqual(candidates[1]!.pages);
  });

  it('保护锁块与锁页本身，仍可修改无关页面', () => {
    const { search, lock } = fixture();
    expect(search([], ['tail'])).toEqual([]);
    expect(search([lock(2)])).toEqual([]);
    expect(search([lock(0)])).toEqual(search());
  });

  it('补丁未触及锁页成员，实际合并挤入锁页时仍过滤', () => {
    const { search, lock } = fixture({ h0: 100, p0: 840, h1: 100, p1: 100 });
    expect(search()[0]?.patches).toEqual([{ op: 'setBreak', blockId: 'h1', hint: 'join' }]);
    expect(search([lock(0)])).toEqual([]);
  });

  it('缺失可见块高度时不把未测块按零高度送入装箱', () => {
    const { search, measurements } = fixture();
    delete measurements.heights.tail;
    expect(search()).toEqual([]);
  });
});
