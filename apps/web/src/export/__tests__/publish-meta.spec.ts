import { describe, expect, it } from 'vitest';
import {
  XHS,
  defaultDeckSettings,
  type CardBlock,
  type Deck,
  type LayoutPage,
} from '@rcs/shared';
import { buildPublishArtifacts } from '../publish-meta';

describe('buildPublishArtifacts (GEO/SEO export metadata)', () => {
  it('generates title candidates, platform-bounded caption, semantic alt texts, JSON-LD, and summary.md', () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '滑动上下文压缩降低 **58%** Token 成本' },
      { id: 'b1', kind: 'p', text: '把历史轮次的完整排版快照折叠为单行摘要，仅保留最新一轮完整快照。' },
      { id: 'b2', kind: 'h2', text: 'Context Data 数据飞轮' },
      {
        id: 'b3',
        kind: 'steps',
        entries: [
          { title: '定稿 Diff 沉淀', text: '对比 AI 初稿与人工终稿提炼改稿偏好' },
          { title: '混合 RAG 检索', text: '支持向量余弦与无 Key 自动词法降级' },
        ],
      },
    ];
    const pages: LayoutPage[] = [
      { index: 0, blockIds: ['b0', 'b1'], section: '上下文压缩', chapter: 1, continued: false, fill: 0.86, overflow: false },
      { index: 1, blockIds: ['b2', 'b3'], section: '数据飞轮', chapter: 2, continued: false, fill: 0.88, overflow: false },
    ];
    const deck: Pick<Deck, 'contentType' | 'cover' | 'blocks' | 'settings'> = {
      contentType: 'review',
      cover: {
        title: 'AI Agent 修版\n提速降本实战',
        kicker: 'TypeScript 全栈',
        lead: '从真实 DOM 测高、上下文压缩到人工精修数据飞轮的完整工程落地方案。',
        stats: [{ value: '58.3%', label: '上下文节省' }],
        variant: 'digest',
      },
      blocks,
      settings: {
        ...defaultDeckSettings(),
        themeId: 'swiss',
        accentId: 'lime',
        topic: 'AI Agent · 上下文工程',
        series: '长图文视觉卡片 Agent 工程实战',
      },
    };

    const { meta, metaJson, summaryMarkdown } = buildPublishArtifacts({
      article: { title: 'TypeScript 全栈 AI Agent 工作台二开实战', markdown: '正文内容' },
      deck,
      pages,
      blockMap: new Map(blocks.map((b) => [b.id, b])),
      cardNames: ['01-封面', '02-上下文压缩', '03-数据飞轮'],
      generatedAt: '2026-12-10T12:00:00.000Z',
    });

    expect(meta.totalCards).toBe(3);
    expect(meta.titleCandidates).toHaveLength(3);
    expect(meta.titleCandidates.every((c) => !c.text.includes('\n'))).toBe(true);
    expect(meta.caption.length).toBeLessThanOrEqual(XHS.BODY_TEXT_LIMIT);
    expect(meta.hashtags.length).toBeGreaterThan(0);

    // 每张卡片均包含无障碍/GEO 语义化 Alt Text 与准确文件名
    expect(meta.cards.map((c) => c.filename)).toEqual(['01-封面.png', '02-上下文压缩.png', '03-数据飞轮.png']);
    expect(meta.cards[0]?.altText).toContain('封面卡片');
    expect(meta.cards[1]?.altText).toContain('上下文压缩');
    expect(meta.cards[2]?.altText).toContain('数据飞轮');

    // JSON-LD 符合 Schema.org Article + ImageObject + ItemList 规范
    const parsed = JSON.parse(metaJson) as typeof meta;
    expect(parsed.jsonLd['@context']).toBe('https://schema.org');
    expect(parsed.jsonLd['@type']).toBe('Article');
    expect(Array.isArray(parsed.jsonLd.image)).toBe(true);
    expect((parsed.jsonLd.image as unknown[]).length).toBe(3);
    expect((parsed.jsonLd.mainEntity as { '@type': string })['@type']).toBe('ItemList');

    // summary.md 包含可读标题、正文与逐卡 Alt Text
    expect(summaryMarkdown).toContain('## 一、推荐标题候选');
    expect(summaryMarkdown).toContain('## 三、逐张卡片语义化 Alt Text 与要点索引（SEO / GEO）');
    expect(summaryMarkdown).toContain('02-上下文压缩.png');
  });

  it('strictly caps caption length within XHS 1000-character body limit for very long decks', () => {
    const longText = '这是一段很长的核心分析内容用来测试正文截断边界保护机制。'.repeat(20);
    const blocks: CardBlock[] = Array.from({ length: 12 }, (_, i) => ({
      id: `b${i}`,
      kind: 'p',
      text: longText,
    }));
    const pages: LayoutPage[] = blocks.map((b, i) => ({
      index: i,
      blockIds: [b.id],
      section: `第${i + 1}章很长很长的章节名称用于拉高字数`,
      continued: false,
      fill: 0.85,
      overflow: false,
    }));
    const deck: Pick<Deck, 'contentType' | 'cover' | 'blocks' | 'settings'> = {
      contentType: 'tutorial',
      cover: { title: '超长文章测试', lead: longText, variant: 'poster' },
      blocks,
      settings: defaultDeckSettings(),
    };

    const { meta } = buildPublishArtifacts({
      article: { title: '超长文章测试', markdown: longText },
      deck,
      pages,
      blockMap: new Map(blocks.map((b) => [b.id, b])),
      cardNames: Array.from({ length: 13 }, (_, i) => `${i + 1}`),
    });

    expect(meta.caption.length).toBeLessThanOrEqual(XHS.BODY_TEXT_LIMIT);
  });
});
