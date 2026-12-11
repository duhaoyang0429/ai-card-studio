import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AiSnapshot, CardBlock, CoverSpec, Deck } from '@rcs/shared';
import { buildExemplar, buildSampleSummary, computeEditDiff, extractKeywords } from '../edit-diff';

describe('computeEditDiff and keyword/exemplar extraction', () => {
  it('captures cover edits, removed/added/modified blocks, length compression, and preference rules', () => {
    const aiSnapshot: AiSnapshot = {
      cover: { title: '一个泛泛的标题', kicker: '技术分享', variant: 'poster' },
      blocks: [
        { id: 'b0', kind: 'h2', text: '第一章：关于模型推理机制的详细背景说明' },
        {
          id: 'b1',
          kind: 'p',
          text: '这是一段写得非常冗长而且重复铺垫了很多背景废话的正文段落，读者需要连续读完好几行才能看到真正的核心观点，因此人工精修时通常会把这些铺垫大幅删减掉。',
        },
        { id: 'b2', kind: 'callout', tone: 'accent', text: '多余的提示框一：这里又重复强调了一遍上文已经说过的结论' },
        { id: 'b3', kind: 'callout', tone: 'warn', text: '多余的提示框二：这段提醒其实完全可以合并掉不需要单独占位置' },
        { id: 'b4', kind: 'h2', text: '第二章：工程接入方式与前置准备工作介绍' },
        {
          id: 'b5',
          kind: 'p',
          text: '第二段同样写得过于拖沓冗长，列举了大量不必要的过渡语句和重复解释，人工审稿时会直接压缩成一句直击要点的短句。',
        },
      ],
    };

    const finalCover: CoverSpec = {
      title: '响应快 200 倍！\n不说人话的 AI 火了',
      kicker: '实测对比',
      variant: 'poster',
    };
    const finalBlocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: 'Jev 直接返回概率分布，比聊天模型快百倍' },
      { id: 'b1', kind: 'p', text: '并行采样省掉逐字生成，延迟压到 70ms。' },
      {
        id: 'b_new',
        kind: 'steps',
        entries: [
          { title: '传状态', text: '给一段上下文' },
          { title: '拿概率', text: '直接做分支决策' },
        ],
      },
      { id: 'b4', kind: 'h2', text: '接入只要 10 行代码，还能配 Skill' },
      { id: 'b5', kind: 'p', text: '支持官方 SDK 和 Vercel AI SDK。' },
    ];

    const diff = computeEditDiff(aiSnapshot, finalCover, finalBlocks);

    expect(diff.hasAiSnapshot).toBe(true);
    expect(diff.coverEditedFields).toEqual(expect.arrayContaining(['title', 'kicker']));
    expect(diff.removedCount).toBe(2);
    expect(diff.removedByKind.callout).toBe(2);
    expect(diff.addedCount).toBe(1);
    expect(diff.addedByKind.steps).toBe(1);
    expect(diff.modifiedCount).toBe(4);
    expect(diff.textLengthDeltaRatio).toBeLessThan(-0.12);
    expect(diff.preferenceRules.some((r) => r.includes('精简篇幅'))).toBe(true);
    expect(diff.preferenceRules.some((r) => r.includes('callout'))).toBe(true);
    expect(diff.preferenceRules.some((r) => r.includes('steps'))).toBe(true);
    expect(diff.preferenceRules.some((r) => r.includes('封面标题'))).toBe(true);
  });

  it('gracefully extracts structural preferences when aiSnapshot is absent', () => {
    const finalBlocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '核心流程' },
      { id: 'b1', kind: 'p', text: '简短一句话说清背景。' },
      { id: 'b2', kind: 'cards', entries: [{ title: '方案 A', text: '低延迟' }] },
    ];
    const diff = computeEditDiff(undefined, { title: '测试封面', variant: 'digest' }, finalBlocks);

    expect(diff.hasAiSnapshot).toBe(false);
    expect(diff.removedCount).toBe(0);
    expect(diff.preferenceRules.some((r) => r.includes('cards'))).toBe(true);
  });

  it('extracts bilingual domain keywords and compact exemplar/summary from real jev draft vs final datasets', () => {
    const draftPath = resolve(process.cwd(), 'examples/jev-deck-draft.json');
    const finalPath = resolve(process.cwd(), 'examples/jev-deck-final.json');
    const draftDemo = JSON.parse(readFileSync(draftPath, 'utf8')) as Pick<
      Deck,
      'contentType' | 'cover' | 'blocks' | 'settings' | 'disabledBlockIds'
    >;
    const finalDemo = JSON.parse(readFileSync(finalPath, 'utf8')) as Pick<
      Deck,
      'contentType' | 'cover' | 'blocks' | 'settings' | 'disabledBlockIds'
    >;

    const diff = computeEditDiff(
      { cover: draftDemo.cover, blocks: draftDemo.blocks },
      finalDemo.cover,
      finalDemo.blocks,
    );
    expect(diff.hasAiSnapshot).toBe(true);
    expect(diff.removedCount + diff.addedCount + diff.modifiedCount).toBeGreaterThan(0);
    expect(diff.preferenceRules.length).toBeGreaterThan(0);

    const keywords = extractKeywords('Jev 系统一决策模型实战测评', 'TypeSafe AI 发布 Jev 模型，支持 Vercel AI SDK 与 Codex Skill。', finalDemo.blocks);
    expect(keywords).toContain('jev');
    expect(keywords.length).toBeGreaterThan(3);

    const exemplar = buildExemplar(finalDemo);
    expect(exemplar.sampleBlocks.length).toBeGreaterThan(0);
    expect(exemplar.sampleBlocks.length).toBeLessThanOrEqual(3);

    const summary = buildSampleSummary({ title: 'Jev 实战测评' }, finalDemo);
    expect(summary).toContain('Jev 实战测评');
  });

  it('strips Markdown image URLs and code blocks so CDN domains never pollute pre-draft keywords', () => {
    const md = [
      '# 别只盯着最终回答，AI Agent 评估最容易踩的 3 个坑',
      '![架构图](https://pic.code-nav.cn/post_picture/1601072287388/abc123.jpg)',
      '```json',
      '{"is_urgent": true, "state": "ok"}',
      '```',
      '## 一、Token 成本与 LLM-as-a-Judge 校准',
      '在 Prompt 迭代中评估 Agent 效果，不能只看最终回答，要跟踪 Token 消耗和工具调用准确率。',
    ].join('\n');

    const keywords = extractKeywords('AI Agent 评估最容易踩的 3 个坑', md, []);
    expect(keywords).not.toContain('pic.code-nav.cn');
    expect(keywords).not.toContain('post');
    expect(keywords).not.toContain('picture');
    expect(keywords).not.toContain('is_urgent');
    expect(keywords).toEqual(expect.arrayContaining(['agent', 'token', 'prompt']));
  });
});
