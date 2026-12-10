import { describe, expect, it } from 'vitest';
import { sourceUnits, type CardBlock, type SourceArticle } from '@rcs/shared';
import { DraftBlocks, mergeChapters, type RawBlock } from '../draft-blocks';

function makeArticle(): SourceArticle {
  return {
    id: 'art_1',
    title: 'Jev 模型深度测评',
    markdown: [
      '## 第一章 原理介绍',
      'Jev 采用并行采样机制，响应延迟在 70 到 500 毫秒之间。'.repeat(6),
      '## 第二章 接入实战',
      '可以通过 TypeSafeClient 和 Vercel AI SDK 接入服务。'.repeat(6),
      '## 第三章 实测结论',
      '处理 1000 封邮件只花了 15.6 秒，累计花费 0.0177 美元。'.repeat(6),
    ].join('\n'),
    blocks: [
      { id: 'sb0', kind: 'h2', text: '第一章 原理介绍', section: '第一章 原理介绍', sub: '' },
      { id: 'sb1', kind: 'p', text: 'Jev 采用并行采样机制，响应延迟在 70 到 500 毫秒之间。'.repeat(6), section: '第一章 原理介绍', sub: '' },
      { id: 'sb2', kind: 'image', imageId: 'img0', section: '第一章 原理介绍', sub: '' },
      { id: 'sb3', kind: 'image', imageId: 'img1', section: '第一章 原理介绍', sub: '' },
      { id: 'sb4', kind: 'h2', text: '第二章 接入实战', section: '第二章 接入实战', sub: '' },
      { id: 'sb5', kind: 'p', text: '可以通过 TypeSafeClient 和 Vercel AI SDK 接入服务。'.repeat(6), section: '第二章 接入实战', sub: '' },
      { id: 'sb6', kind: 'image', imageId: 'img2', section: '第二章 接入实战', sub: '' },
      { id: 'sb7', kind: 'h2', text: '第三章 实测结论', section: '第三章 实测结论', sub: '' },
      { id: 'sb8', kind: 'p', text: '处理 1000 封邮件只花了 15.6 秒，累计花费 0.0177 美元。'.repeat(6), section: '第三章 实测结论', sub: '' },
      { id: 'sb9', kind: 'image', imageId: 'img3', section: '第三章 实测结论', sub: '' },
    ],
    images: [
      { id: 'img0', origin: 'https://example.com/0.png', url: '/static/0.png', width: 1200, height: 800 },
      { id: 'img1', origin: 'https://example.com/1.png', url: '/static/1.png', width: 1200, height: 800 },
      { id: 'img2', origin: 'https://example.com/2.png', url: '/static/2.png', width: 1200, height: 800 },
      { id: 'img3', origin: 'https://example.com/3.png', url: '/static/3.png', width: 1200, height: 800 },
      { id: 'tiny', origin: 'https://example.com/tiny.png', url: '/static/tiny.png', width: 120, height: 120 },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('DraftBlocks normalization and grounding', () => {
  it('clears hallucinated captions, keeps grounded captions, and filters invalid/adjacent/cross-chapter/duplicate images', () => {
    const article = makeArticle();
    const units = sourceUnits(article.blocks);
    const drafter = new DraftBlocks(article, units);

    const raw: RawBlock[] = [
      { kind: 'h2', text: '原理速览', sources: ['s0', 's999'] },
      { kind: 'p', text: '核心是并行采样，延迟只有 70 到 500 毫秒。' },
      // 图注包含原文不存在的实体和数字 -> 块保留，图注被清空
      { kind: 'image', imageId: 'img0', text: 'GPT-99 延迟高达 8888ms' },
      // 紧挨着上一张图 -> 丢弃
      { kind: 'image', imageId: 'img1', text: '并行采样示意图' },
      // 跨章节配图（img2 属于 s1，当前章只认领 s0） -> 丢弃
      { kind: 'p', text: '再看另一张图' },
      { kind: 'image', imageId: 'img2', text: 'Vercel AI SDK 示例' },
      // 重复使用 img0 -> 丢弃
      { kind: 'image', imageId: 'img0', text: '再次引用' },
      // 合法使用 img1 且图注有原文依据 -> 保留图注
      { kind: 'image', imageId: 'img1', text: 'Jev 响应延迟在 70 到 500 毫秒之间' },
      // 小图 -> 丢弃
      { kind: 'p', text: '小图标测试' },
      { kind: 'image', imageId: 'tiny', text: '图标' },
    ];

    const blocks = drafter.normalize(raw);
    const h2 = blocks.find((b) => b.kind === 'h2');
    expect(h2?.sources).toEqual(['s0']); // 未知的 s999 被过滤

    const imgs = blocks.filter((b) => b.kind === 'image');
    expect(imgs.map((b) => b.imageId)).toEqual(['img0', 'img1']);
    expect(imgs[0]?.text).toBe('');
    expect(imgs[1]?.text).toBe('Jev 响应延迟在 70 到 500 毫秒之间');
  });

  it('avoids block id collisions and reused images when supplementing an existing deck', () => {
    const article = makeArticle();
    const units = sourceUnits(article.blocks);
    const existing: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '原理', sources: ['s0'] },
      { id: 'b1', kind: 'image', imageId: 'img0', text: '' },
    ];

    const drafter = new DraftBlocks(article, units, existing);
    const extra = drafter.normalize([
      { kind: 'h2', text: '接入实战', sources: ['s1'] },
      { kind: 'image', imageId: 'img0', text: '重复旧图应被忽略' },
      { kind: 'p', text: '使用 TypeSafeClient 接入。' },
      { kind: 'image', imageId: 'img2', text: 'TypeSafeClient 接入界面' },
    ]);

    expect(extra.every((b) => b.id !== 'b0' && b.id !== 'b1')).toBe(true);
    expect(extra.filter((b) => b.kind === 'image').map((b) => b.imageId)).toEqual(['img2']);
  });

  it('detects uncovered core chapters and infers coverage from images when h2 lacks sources', () => {
    const article = makeArticle();
    const units = sourceUnits(article.blocks);
    const drafter = new DraftBlocks(article, units);

    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '原理介绍', sources: ['s0'] },
      { id: 'b1', kind: 'p', text: '第一部分' },
      // 漏写 sources，但引用了 s2 的 img3，应推断覆盖了 s2
      { id: 'b2', kind: 'h2', text: '实测表现' },
      { id: 'b3', kind: 'image', imageId: 'img3', text: '' },
    ];

    const missing = drafter.uncovered(blocks);
    expect(missing.map((u) => u.id)).toEqual(['s1']);
  });
});

describe('mergeChapters', () => {
  it('merges supplemented chapters back in source unit order while keeping intro blocks first', () => {
    const article = makeArticle();
    const units = sourceUnits(article.blocks);

    const base: CardBlock[] = [
      { id: 'intro', kind: 'p', text: '全篇导语' },
      { id: 'b0', kind: 'h2', text: '原理介绍', sources: ['s0'] },
      { id: 'b1', kind: 'p', text: '原理正文' },
      { id: 'b2', kind: 'h2', text: '实测结论', sources: ['s2'] },
      { id: 'b3', kind: 'p', text: '结论正文' },
    ];

    const extra: CardBlock[] = [
      { id: 'b4', kind: 'h2', text: '接入实战', sources: ['s1'] },
      { id: 'b5', kind: 'p', text: '实战正文' },
    ];

    const merged = mergeChapters(base, extra, units);
    expect(merged.map((b) => b.id)).toEqual(['intro', 'b0', 'b1', 'b4', 'b5', 'b2', 'b3']);
  });
});
