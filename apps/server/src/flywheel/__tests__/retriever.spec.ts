import { describe, expect, it } from 'vitest';
import type { StyleSampleItem } from '@rcs/shared';
import {
  cosineSimilarity,
  formatFlywheelPrompt,
  retrieveStyleSamples,
  type StyleSampleCandidate,
} from '../retriever';

function makeSample(overrides: Partial<StyleSampleItem> & { id: string; title: string }): StyleSampleItem {
  return {
    deckId: `d_${overrides.id}`,
    articleId: `a_${overrides.id}`,
    contentType: 'review',
    themeId: 'swiss',
    keywords: [],
    summary: overrides.title,
    editDiff: {
      hasAiSnapshot: true,
      coverEditedFields: ['title'],
      removedCount: 1,
      addedCount: 1,
      modifiedCount: 2,
      removedByKind: { callout: 1 },
      addedByKind: { steps: 1 },
      modifiedByKind: { p: 2 },
      textLengthDeltaRatio: -0.2,
      preferenceRules: ['人工精修倾向精简篇幅（净缩减约 20%）'],
    },
    exemplar: {
      coverTitle: `${overrides.title} 精修封面`,
      coverVariant: 'digest',
      themeId: 'swiss',
      accentId: 'lime',
      targetCards: 10,
      sampleBlocks: [
        { kind: 'h2', summary: '实测延迟降低 70%' },
        { kind: 'stats', summary: '70ms / 0% 错误率' },
      ],
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

describe('flywheel hybrid RAG retriever', () => {
  it('finds full-text evidence outside the accepted keyword pool only when the query gate is open', () => {
    const distractor = makeSample({ id: 'tag', title: '项目概览', keywords: ['光谱', '校准'] });
    const relevant = makeSample({ id: 'text', title: '光谱校准', keywords: ['实验记录'],
      summary: '光谱校准 光谱校准 光谱校准 ' + '附录记录。'.repeat(15) });
    const candidates = [{ sample: distractor }, { sample: relevant }];
    const opts = { queryText: '光谱校准', queryKeywords: ['光谱', '校准'], lexicalMinScore: 0.3 };
    expect(retrieveStyleSamples(candidates, { ...opts, lexicalRanking: 'keyword' }).matches.map(m=>m.sample.id))
      .toEqual(['tag']);
    expect(retrieveStyleSamples(candidates, opts).matches[0]?.sample.id).toBe('text');
    expect(retrieveStyleSamples([{ sample: relevant }], opts).matches).toEqual([]);
    expect(retrieveStyleSamples(candidates, { ...opts, excludeDeckId: relevant.deckId }).matches.map(m=>m.sample.id))
      .toEqual(['tag']);
  });
  it('breaks a lexical tie using distinctive terms in eligible documents, including terms missing from stored keywords', () => {
    const candidates = ['overview', 'Node.js', 'roundup'].map((title) => ({
      sample: makeSample({ id: title, title, keywords: ['release'] }),
    }));
    const opts = { queryKeywords: ['release', 'node.js.'], queryText: '', lexicalMinScore: 0.15 };
    const hits = retrieveStyleSamples(candidates, opts).matches;
    expect(hits).toHaveLength(3);
    expect(new Set(hits.map(h => h.lexicalScore)).size).toBe(1);
    expect(hits[0]?.sample.id).toBe('Node.js');
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(retrieveStyleSamples(candidates, { ...opts, lexicalMinScore: 0.8 }).matches).toHaveLength(0);
  });
  it('computes cosine similarity safely across identical, orthogonal, mismatched, and zero vectors', () => {
    expect(cosineSimilarity([1, 0, 1], [1, 0, 1])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });

  it('uses hybrid vector+lexical ranking when embeddings exist and filters out below-threshold samples', () => {
    const candidates: StyleSampleCandidate[] = [
      {
        sample: makeSample({
          id: 'agent_perf',
          title: 'AI Agent 上下文压缩与时延优化实战',
          keywords: ['agent', '上下文', '压缩', 'token', '延迟'],
          summary: 'AI Agent 多轮上下文压缩与 Token 成本优化',
        }),
        embedding: [0.95, 0.25, 0.05],
      },
      {
        sample: makeSample({
          id: 'mcp_guide',
          title: 'MCP Server 与 Cursor Skill 协议接入指南',
          keywords: ['mcp', 'skill', 'agent', 'cursor'],
          summary: 'MCP 工具协议与外部 Agent 联动',
        }),
        embedding: [0.75, 0.62, 0.1],
      },
      {
        sample: makeSample({
          id: 'cooking',
          title: '周末家常红烧肉零失败做法',
          keywords: ['红烧肉', '食谱', '炖煮'],
          summary: '家庭美食教程与火候控制',
        }),
        embedding: [0.02, 0.05, 0.99],
      },
    ];

    const res = retrieveStyleSamples(candidates, {
      queryText: 'AI Agent 上下文压缩和延迟优化方案',
      queryKeywords: ['agent', '上下文', '压缩', '延迟'],
      queryEmbedding: [0.96, 0.24, 0.04],
      topK: 2,
      vectorMinScore: 0.55,
      maxChars: 1200,
    });

    expect(res.mode).toBe('vector');
    expect(res.matches.map((m) => m.sample.id)).toEqual(['agent_perf', 'mcp_guide']);
    expect(res.matches.some((m) => m.sample.id === 'cooking')).toBe(false);
    expect(res.promptContext).toContain('AI Agent 上下文压缩与时延优化实战');
    expect(res.promptContext).toContain('高频人工改稿偏好');
  });

  it('degrades smoothly to lexical-fallback retrieval when no Embedding API key / vectors exist', () => {
    const candidates: StyleSampleCandidate[] = [
      {
        sample: makeSample({
          id: 'jev_review',
          title: 'Jev 系统一决策模型深度测评与 SDK 接入',
          keywords: ['jev', '决策模型', 'sdk', '并行采样'],
          summary: 'Jev 响应速度测评与 TypeSafe SDK 接入教程',
        }),
        embedding: null,
      },
      {
        sample: makeSample({
          id: 'travel',
          title: '川西自驾 5 天路线与高反避坑清单',
          keywords: ['川西', '自驾', '路线', '旅行'],
          summary: '川西自驾旅游攻略',
        }),
        embedding: null,
      },
    ];

    const res = retrieveStyleSamples(candidates, {
      queryText: 'Jev 决策模型并行采样速度测评和 SDK 调用指南',
      queryKeywords: ['jev', '决策模型', 'sdk', '测评'],
      queryEmbedding: null,
      topK: 3,
      lexicalMinScore: 0.15,
    });

    expect(res.mode).toBe('lexical-fallback');
    expect(res.matches).toHaveLength(1);
    expect(res.matches[0]?.sample.id).toBe('jev_review');
    expect(res.matches[0]?.vectorScore).toBeUndefined();
    expect(res.promptContext).toContain('Jev 系统一决策模型深度测评');
  });

  it('excludes current deckId and strictly enforces maxChars token budget truncation', () => {
    const matches = [1, 2, 3, 4].map((i) => ({
      sample: makeSample({
        id: `s${i}`,
        title: `长标题样本第 ${i} 篇关于 TypeScript 全栈 Monorepo 与 Agent 架构实践`,
        editDiff: {
          hasAiSnapshot: true,
          coverEditedFields: ['title'],
          removedCount: 2,
          addedCount: 1,
          modifiedCount: 3,
          removedByKind: {},
          addedByKind: {},
          modifiedByKind: {},
          textLengthDeltaRatio: -0.25,
          preferenceRules: [
            '人工精修倾向精简篇幅（净缩减约 25%），单段不超过两句',
            `样本 ${i} 的额外特定风格偏好描述，内容较长用于测试预算截断边界控制`,
          ],
        },
      }),
      score: 0.9 - i * 0.05,
      lexicalScore: 0.8 - i * 0.05,
    }));

    const budget = 360;
    const prompt = formatFlywheelPrompt(matches, budget);
    expect(prompt.length).toBeLessThanOrEqual(budget);
    // 高频规则（所有样本共有的规则）排在最前并被保留
    expect(prompt).toContain('净缩减约 25%');

    // 验证 excludeDeckId 生效，防止自己检索到自己
    const excluded = retrieveStyleSamples(
      matches.map((m) => ({ sample: m.sample, embedding: null })),
      {
        queryText: 'TypeScript 全栈 Monorepo Agent 架构',
        queryKeywords: ['typescript', 'monorepo', 'agent'],
        excludeDeckId: 'd_s1',
        lexicalMinScore: 0.05,
        maxChars: 300,
      },
    );
    expect(excluded.matches.some((m) => m.sample.deckId === 'd_s1')).toBe(false);
    expect(excluded.injectedChars).toBeLessThanOrEqual(300);
  });
});
