import { describe, expect, it } from 'vitest';
import { CONTENT_H, type CardBlock } from '@rcs/shared';
import type { Measurements } from '../../render/Measurer';
import { paginate } from '../paginate';

function makeMeasurements(
  spec: Record<string, { h: number; tail?: number; picture?: number; grow?: number }>,
): Measurements {
  const m: Measurements = { heights: {}, tails: {}, pictures: {}, grows: {} };
  for (const [id, v] of Object.entries(spec)) {
    m.heights[id] = v.h;
    m.tails[id] = v.tail ?? 20;
    if (v.picture !== undefined) m.pictures[id] = v.picture;
    if (v.grow !== undefined) m.grows[id] = v.grow;
  }
  return m;
}

describe('paginate bin-packing engine', () => {
  it('keeps an explanation paragraph and its following image atomic on the same page', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '第一章' },
      { id: 'p1', kind: 'p', text: '第一段较长说明' },
      { id: 'p2', kind: 'p', text: '配图说明文字' },
      { id: 'img1', kind: 'image', imageId: 'img0' },
    ];
    // h1 + p1 占 900px，剩余约 300px；p2 + img1 共 620px 装不下，应该一起落到下一页而不是把 p2 和 img1 拆开
    const m = makeMeasurements({
      h1: { h: 120 },
      p1: { h: 780 },
      p2: { h: 120 },
      img1: { h: 500, picture: 440 },
    });

    const pages = paginate(blocks, m);
    expect(pages).toHaveLength(2);
    expect(pages[0]?.blockIds).toEqual(['h1', 'p1']);
    expect(pages[1]?.blockIds).toEqual(['p2', 'img1']);
    expect(pages[1]?.continued).toBe(true);
    expect(pages[1]?.chapter).toBe(1);
  });

  it('starts a new page on h2 by default, and allows merging into previous page via breakHint=join', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '第一章' },
      { id: 'p1', kind: 'p', text: '内容足够饱满' },
      { id: 'h2', kind: 'h2', text: '第二章' },
      { id: 'p2', kind: 'p', text: '第二章内容也足够饱满' },
    ];
    const m = makeMeasurements({
      h1: { h: 120 },
      p1: { h: 860 },
      h2: { h: 120 },
      p2: { h: 860 },
    });

    const splitPages = paginate(blocks, m);
    expect(splitPages).toHaveLength(2);
    expect(splitPages[0]?.chapter).toBe(1);
    expect(splitPages[1]?.chapter).toBe(2);

    // 两章内容合起来能装进一页且显式指定 join 时合并到同一页
    const joinedBlocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '第一章' },
      { id: 'p1', kind: 'p', text: '短内容' },
      { id: 'h2', kind: 'h2', text: '第二章', breakHint: 'join' },
      { id: 'p2', kind: 'p', text: '短内容' },
    ];
    const smallM = makeMeasurements({
      h1: { h: 120 },
      p1: { h: 360 },
      h2: { h: 120 },
      p2: { h: 360 },
    });
    const joinedPages = paginate(joinedBlocks, smallM);
    expect(joinedPages).toHaveLength(1);
    expect(joinedPages[0]?.blockIds).toEqual(['h1', 'p1', 'h2', 'p2']);
  });

  it('shrinks an image proportionally when a group barely exceeds remaining space', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '实测数据' },
      { id: 'p1', kind: 'p', text: '说明一' },
      { id: 'p2', kind: 'p', text: '说明二' },
      { id: 'img1', kind: 'image', imageId: 'img0' },
    ];
    // PACK_H = CONTENT_H - 16 = 1184；总净高约 1230，超出 46px，在 22% 缩图阈值内（46/460 = 10%）
    const m = makeMeasurements({
      h1: { h: 120 },
      p1: { h: 520 },
      p2: { h: 130 },
      img1: { h: 480, picture: 460 },
    });

    const pages = paginate(blocks, m);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.overflow).toBe(false);
    expect(pages[0]?.imageScales?.img1).toBeLessThan(1);
    expect(pages[0]?.imageScales?.img1).toBeGreaterThan(0.78);
  });

  it('merges two adjacent thin chapters during compact to avoid half-empty cards', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '短章一' },
      { id: 'p1', kind: 'p', text: '内容很少' },
      { id: 'h2', kind: 'h2', text: '短章二' },
      { id: 'p2', kind: 'p', text: '内容也很少' },
    ];
    const m = makeMeasurements({
      h1: { h: 110 },
      p1: { h: 380 },
      h2: { h: 110 },
      p2: { h: 380 },
    });

    const pages = paginate(blocks, m);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.blockIds).toEqual(['h1', 'p1', 'h2', 'p2']);
  });

  it('grows constrained images to consume spare vertical space without overflowing', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '核心界面' },
      { id: 'p1', kind: 'p', text: '简短说明' },
      { id: 'img1', kind: 'image', imageId: 'img0' },
    ];
    const m = makeMeasurements({
      h1: { h: 120 },
      p1: { h: 200 },
      img1: { h: 460, picture: 400, grow: 1.5 },
    });

    const pages = paginate(blocks, m);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.imageScales?.img1).toBeGreaterThan(1);
    expect(pages[0]?.imageScales?.img1).toBeLessThanOrEqual(1.5);
    expect(pages[0]!.fill).toBeLessThanOrEqual(1);
  });

  it('marks a single oversized non-image block as overflow', () => {
    const blocks: CardBlock[] = [
      { id: 'h1', kind: 'h2', text: '超长代码块' },
      { id: 'c1', kind: 'code', code: 'line\n'.repeat(80) },
    ];
    const m = makeMeasurements({
      h1: { h: 120 },
      c1: { h: CONTENT_H + 120, tail: 20 },
    });

    const pages = paginate(blocks, m);
    expect(pages.some((p) => p.overflow)).toBe(true);
  });
});
