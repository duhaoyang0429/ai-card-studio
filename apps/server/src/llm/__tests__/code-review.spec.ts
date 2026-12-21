import 'reflect-metadata';
import { BadRequestException, InternalServerErrorException, ValidationPipe } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { computeSourceVersion, type CardBlock, type CoverSpec, type SourceArticle } from '@rcs/shared';
import { ReviewDto } from '../agent.controller';
import { buildCodeReviewSystemPrompt, CODE_REVIEW_SYSTEM_PROMPT, CodeReviewService, normalizeReviewReport } from '../code-review.service';
import { LlmService } from '../llm.service';

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: vi.fn() } };
  },
}));

const javaLines = [
  'package demo;', // 1
  '', // 2
  'public class Demo {', // 3
  '  private int x;', // 4
  '  public void run(int n) {', // 5
  '    if (n < 0) {', // 6
  '      throw new IllegalArgumentException("n");', // 7
  '    }', // 8
  '    x += n;', // 9
  '  }', // 10
  '}', // 11
];
const javaRaw = javaLines.join('\n');

const codeSource: SourceArticle = {
  id: 'article-code',
  title: 'Demo',
  markdown: javaRaw,
  images: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sourceKind: 'code',
  sourceMeta: {
    language: 'java',
    fileName: 'Demo.java',
    instruction: '讲清楚 run 的参数校验与副作用',
    lineCount: javaLines.length,
    hasSyntaxError: false,
    imports: ['import java.util.List;'],
    symbols: [
      { id: 'sym_0', kind: 'package', name: 'demo', signature: 'package demo;', startLine: 1, endLine: 1 },
      { id: 'sym_1', kind: 'class', name: 'Demo', signature: 'public class Demo', startLine: 3, endLine: 11 },
      { id: 'sym_2', kind: 'field', name: 'Demo.x', signature: 'private int x;', startLine: 4, endLine: 4, parentId: 'sym_1' },
      {
        id: 'sym_3', kind: 'method', name: 'Demo.run', signature: 'public void run(int n)',
        startLine: 5, endLine: 10, parentId: 'sym_1', calls: ['IllegalArgumentException'],
      },
    ],
  },
  blocks: [
    { id: 'sb0', kind: 'h2', text: 'Demo.java' },
    { id: 'sb1', kind: 'code', lang: 'java', code: javaRaw },
  ],
};

const cover: CoverSpec = { title: 'Demo', variant: 'headline' };
const visibleBlock: CardBlock = { id: 'b1', kind: 'p', text: '可见讲解：run 会先校验参数。' };
const hiddenBlock: CardBlock = { id: 'b2', kind: 'p', text: 'HIDDEN-BLOCK-CONTENT' };
const codeBlock: CardBlock = {
  id: 'c1',
  kind: 'code',
  lang: 'java',
  code: javaRaw,
  sourceRef: { file: 'Demo.java', startLine: 1, endLine: 11 },
  highlightLines: [6],
};

const user = { id: 'user-1', username: 'tester', role: 'user' };

function harness(article: SourceArticle = codeSource) {
  const llm = new LlmService({ get: () => undefined } as unknown as ConstructorParameters<typeof LlmService>[0]);
  const chat = vi.spyOn(llm, 'chat');
  let current = article;
  const articles = { get: vi.fn(async () => current) };
  const decks = { get: vi.fn(async () => ({ id: 'deck-1', articleId: article.id })) };
  const service = new CodeReviewService(llm, articles as never, decks as never);
  return {
    llm, chat, articles, decks, service, user,
    setArticle(next: SourceArticle) { current = next; },
  };
}

function reply(report: unknown, usage?: { promptTokens: number; completionTokens: number }) {
  return {
    message: { role: 'assistant' as const, content: typeof report === 'string' ? report : JSON.stringify(report) },
    finishReason: 'stop' as const,
    model: 'review-model',
    ...(usage ? { usage } : {}),
  };
}

const reviewInput = {
  cover,
  blocks: [visibleBlock, hiddenBlock, codeBlock],
  disabledBlockIds: ['b2'],
  canvasVersion: 7,
  focus: '重点检查参数校验',
  model: 'review-model',
};

describe('CodeReviewService 隔离式独立审查', () => {
  it('只发送独立单轮消息：带行号源码、AST 大纲、要求、可见画布与重算 grounding，零主历史且无 tools', async () => {
    const h = harness();
    h.chat.mockResolvedValueOnce(reply({
      verdict: 'needs_fix',
      summary: '参数校验说明不完整',
      issues: [{
        severity: 'high',
        category: 'technical_fact',
        pageIndex: 0,
        blockId: 'b1',
        sourceLines: '4-6',
        claim: 'run 只做了空值检查',
        evidence: '第 5-7 行对 n < 0 抛 IllegalArgumentException',
        suggestion: '补充负数参数会抛异常的说明',
      }],
    }, { promptTokens: 1200, completionTokens: 300 }));

    const inputWithHistory = {
      ...reviewInput,
      // 即使调用方硬塞主 Agent 历史，也必须被忽略。
      messages: [
        { role: 'assistant', content: 'SECRET-MAIN-AGENT-TRAJECTORY' },
        { role: 'tool', content: 'SECRET-TOOL-OUTPUT' },
      ],
    };
    const report = await h.service.review('deck-1', user.id, inputWithHistory as never);

    expect(h.decks.get).toHaveBeenCalledWith('deck-1', user.id);
    expect(h.chat).toHaveBeenCalledTimes(1);
    const [messages, options] = h.chat.mock.calls[0]!;
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0]!.content).toContain('Java 技术评审');
    const prompt = messages[1]!.content!;
    expect(prompt).toContain('讲清楚 run 的参数校验与副作用');
    expect(prompt).toContain('[sym_3] method Demo.run L5-L10');
    expect(prompt).toContain('1 | package demo;');
    expect(prompt).toContain('11 | }');
    expect(prompt).toContain('可见讲解：run 会先校验参数');
    expect(prompt).toContain('canvasVersion=7');
    expect(prompt).toContain('verifyCodeGrounding');
    expect(prompt).toContain('通过（未发现确定性溯源问题）');
    expect(prompt).toContain('重点检查参数校验');
    expect(prompt).not.toContain('HIDDEN-BLOCK-CONTENT');
    expect(JSON.stringify(messages)).not.toMatch(/SECRET-MAIN-AGENT-TRAJECTORY|SECRET-TOOL-OUTPUT/);

    // 审查无工具声明、JSON 模式，且不把历史当消息传入。
    expect(options).not.toHaveProperty('tools');
    expect(options.tools).toBeUndefined();
    expect(options).toMatchObject({ model: 'review-model', jsonMode: true });

    expect(report).toEqual({
      verdict: 'needs_fix',
      summary: '参数校验说明不完整',
      issues: [{
        severity: 'critical',
        category: 'technical_fact',
        pageIndex: 0,
        blockId: 'b1',
        sourceLines: [4, 5, 6],
        claim: 'run 只做了空值检查',
        evidence: '第 5-7 行对 n < 0 抛 IllegalArgumentException',
        suggestion: '补充负数参数会抛异常的说明',
      }],
      checkedAtCanvasVersion: 7,
      sourceVersion: computeSourceVersion(codeSource),
      usage: { promptTokens: 1200, completionTokens: 300 },
    });
  });

  it('服务端重算 verifyCodeGrounding 并在提示词中报告篡改与缺失 sourceRef', async () => {
    const h = harness();
    h.chat.mockResolvedValueOnce(reply({ verdict: 'pass', summary: 'ok', issues: [] }));
    const tampered: CardBlock = { ...codeBlock, code: javaRaw.replace('x += n;', 'x -= n;') };
    const missing: CardBlock = { id: 'c2', kind: 'code', lang: 'java', code: 'x' };
    await h.service.review('deck-1', user.id, {
      cover,
      blocks: [tampered, missing],
      disabledBlockIds: [],
      canvasVersion: 2,
    });
    const prompt = h.chat.mock.calls[0]![0][1]!.content!;
    expect(prompt).toContain('SOURCE_REF_CODE_MISMATCH');
    expect(prompt).toContain('MISSING_SOURCE_REF');
    expect(prompt).not.toContain('通过（未发现确定性溯源问题）');
  });

  it('容错解析代码围栏、前后说明、verdict 同义词和畸形 issues 条目', async () => {
    const h = harness();
    h.chat.mockResolvedValueOnce(reply(
      '评审如下：\n```json\n' + JSON.stringify({
        verdict: 'APPROVED',
        summary: '  整体准确  ',
        issues: [
          null,
          {},
          {
            severity: 'minor',
            category: 'source_reference',
            blockId: 'b1',
            lines: '2, 4-5',
            claim: '行号表述模糊',
            evidence: '见第 4 行',
            suggestion: '补上具体行号',
          },
        ],
      }) + '\n```\n请参考。',
    ));
    const report = await h.service.review('deck-1', user.id, {
      cover,
      blocks: [visibleBlock, codeBlock],
      canvasVersion: 4,
    });
    expect(report).toMatchObject({
      verdict: 'pass',
      summary: '整体准确',
      checkedAtCanvasVersion: 4,
      sourceVersion: computeSourceVersion(codeSource),
      issues: [{
        severity: 'minor',
        category: 'source_reference',
        blockId: 'b1',
        sourceLines: [2, 4, 5],
        claim: '行号表述模糊',
        evidence: '见第 4 行',
        suggestion: '补上具体行号',
      }],
    });
    expect(report.usage).toBeUndefined();

    h.chat.mockResolvedValueOnce(reply({ summary: '缺少 verdict', findings: [{ message: '需要复核' }] }));
    const derived = await h.service.review('deck-1', user.id, { blocks: [visibleBlock], canvasVersion: 1 });
    expect(derived.verdict).toBe('needs_fix');
    expect(derived.issues[0]).toMatchObject({ severity: 'major', claim: '需要复核' });

    h.chat.mockResolvedValueOnce(reply({ verdict: 'unknown', summary: '', issues: [] }));
    const fallback = await h.service.review('deck-1', user.id, { blocks: [visibleBlock], canvasVersion: 1 });
    expect(fallback.verdict).toBe('pass');
    expect(fallback.summary).toBeTruthy();
  });

  it('模型返回不可解析结构时显式失败', () => {
    expect(() => normalizeReviewReport({}, { canvasVersion: 1, sourceVersion: 'v' }))
      .toThrow(InternalServerErrorException);
    expect(() => normalizeReviewReport(null, { canvasVersion: 1, sourceVersion: 'v' }))
      .toThrow(InternalServerErrorException);
  });

  it('调用期间素材版本变化时如实返回最新 sourceVersion', async () => {
    const h = harness();
    const newer: SourceArticle = { ...codeSource, title: 'Demo v2' };
    h.articles.get
      .mockResolvedValueOnce(codeSource)
      .mockResolvedValueOnce(newer);
    h.chat.mockResolvedValueOnce(reply({ verdict: 'pass', summary: 'ok', issues: [] }));
    const report = await h.service.review('deck-1', user.id, {
      cover,
      blocks: [visibleBlock, codeBlock],
      canvasVersion: 5,
    });
    expect(report.sourceVersion).toBe(computeSourceVersion(newer));
    expect(report.sourceVersion).not.toBe(computeSourceVersion(codeSource));
    expect(h.chat.mock.calls[0]![0][1]!.content).toContain('Demo.java');
  });

  it('Markdown 素材拒绝独立技术审查且不调用模型', async () => {
    const markdownArticle: SourceArticle = {
      id: 'article-md',
      title: 'Markdown',
      markdown: '## 标题\n正文内容'.repeat(20),
      images: [],
      createdAt: '',
      updatedAt: '',
      blocks: [{ id: 'h', kind: 'h2', text: '标题' }, { id: 'p', kind: 'p', text: '正文' }],
    };
    const h = harness(markdownArticle);
    await expect(h.service.review('deck-1', user.id, { blocks: [visibleBlock], canvasVersion: 1 }))
      .rejects.toThrow(BadRequestException);
    expect(h.chat).not.toHaveBeenCalled();
    await expect(h.service.review('deck-1', user.id, { blocks: null as never, canvasVersion: 1 }))
      .rejects.toThrow(BadRequestException);
  });

  it('HTTP 边界校验可见画布字段并剥离额外历史字段', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const parse = (value: unknown) => pipe.transform(
      { cover, blocks: [visibleBlock], disabledBlockIds: ['b2'], canvasVersion: 3, focus: '并发', messages: [{ role: 'user', content: 'history' }], extra: 1, ...(value as object) },
      { type: 'body', metatype: ReviewDto },
    );
    const dto = await parse({});
    expect(dto).toMatchObject({ blocks: [visibleBlock], disabledBlockIds: ['b2'], canvasVersion: 3, focus: '并发' });
    expect(dto).not.toHaveProperty('messages');
    expect(dto).not.toHaveProperty('extra');
    await expect(parse({ canvasVersion: '3' })).rejects.toThrow(BadRequestException);
    await expect(parse({ canvasVersion: -1 })).rejects.toThrow(BadRequestException);
    await expect(parse({ blocks: 'not-array' })).rejects.toThrow(BadRequestException);
  });
});

describe('M3.2 TypeScript 独立审查', () => {
  const tsLines = [
    "import { helper } from './helper';", // 1
    'export interface Task { id: string }', // 2
    'export class Runner {', // 3
    '  async run(id: string) {', // 4
    '    return helper(id);', // 5
    '  }', // 6
    '}', // 7
  ];
  const tsRaw = tsLines.join('\n');
  const tsSource: SourceArticle = {
    id: 'article-ts-code',
    title: 'Runner',
    markdown: tsRaw,
    images: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sourceKind: 'code',
    sourceMeta: {
      language: 'typescript',
      fileName: 'Runner.ts',
      instruction: '讲清楚 run 如何调用 helper',
      lineCount: tsLines.length,
      hasSyntaxError: false,
      imports: ["import { helper } from './helper';"],
      symbols: [
        { id: 'sym_0', kind: 'interface', name: 'Task', signature: 'export interface Task', startLine: 2, endLine: 2 },
        { id: 'sym_1', kind: 'class', name: 'Runner', signature: 'export class Runner', startLine: 3, endLine: 7 },
        {
          id: 'sym_2', kind: 'method', name: 'Runner.run', signature: 'async run(id: string)',
          startLine: 4, endLine: 6, parentId: 'sym_1', calls: ['helper'],
        },
      ],
    },
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'Runner.ts' },
      { id: 'sb1', kind: 'code', lang: 'typescript', code: tsRaw },
    ],
  };
  const tsCodeBlock: CardBlock = {
    id: 'c1',
    kind: 'code',
    lang: 'typescript',
    code: tsRaw,
    sourceRef: { file: 'Runner.ts', startLine: 1, endLine: 7 },
    highlightLines: [5],
  };

  it('buildCodeReviewSystemPrompt 区分 Java 与 TypeScript 且保留 Java 兼容常量', () => {
    expect(CODE_REVIEW_SYSTEM_PROMPT).toBe(buildCodeReviewSystemPrompt('java'));
    expect(CODE_REVIEW_SYSTEM_PROMPT).toContain('Java 技术评审员');
    const tsPrompt = buildCodeReviewSystemPrompt('typescript');
    expect(tsPrompt).toContain('TypeScript 技术评审员');
    expect(tsPrompt).not.toContain('Java 技术评审员');
  });

  it('review 对 language=typescript 注入 TypeScript 提示词、大纲/行号与 grounding 且隔离主历史', async () => {
    const h = harness(tsSource);
    h.chat.mockResolvedValueOnce(reply(
      { verdict: 'pass', summary: 'ok', issues: [] },
      { promptTokens: 100, completionTokens: 20 },
    ));
    const report = await h.service.review('deck-1', user.id, {
      cover,
      blocks: [visibleBlock, tsCodeBlock],
      canvasVersion: 3,
      focus: '核对 helper 调用',
      messages: [{ role: 'assistant', content: 'MAIN-HISTORY-SECRET' }],
    } as never);

    expect(h.chat).toHaveBeenCalledTimes(1);
    const [messages, options] = h.chat.mock.calls[0]!;
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[0]!.content).toContain('TypeScript 技术评审员');
    expect(messages[0]!.content).not.toContain('Java 技术评审员');
    const prompt = messages[1]!.content!;
    expect(prompt).toContain('TypeScript 源码讲解卡片稿');
    expect(prompt).toContain('Runner.ts（typescript，共 7 行）');
    expect(prompt).toContain('[sym_2] method Runner.run L4-L6');
    expect(prompt).toContain('调用：helper');
    expect(prompt).toContain("1 | import { helper } from './helper';");
    expect(prompt).toContain('5 |     return helper(id);');
    expect(prompt).toContain('通过（未发现确定性溯源问题）');
    expect(prompt).toContain('核对 helper 调用');
    expect(JSON.stringify(messages)).not.toContain('MAIN-HISTORY-SECRET');
    expect(options).not.toHaveProperty('tools');
    expect(options).toMatchObject({ jsonMode: true });
    expect(report).toMatchObject({
      verdict: 'pass',
      summary: 'ok',
      issues: [],
      checkedAtCanvasVersion: 3,
      sourceVersion: computeSourceVersion(tsSource),
      usage: { promptTokens: 100, completionTokens: 20 },
    });
  });
});
