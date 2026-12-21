import 'reflect-metadata';
import { BadRequestException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { computeSourceVersion, MAX_EXPLORATION_CHARS } from '@rcs/shared';
import type { AgentMessage, SourceArticle, SourceBlock, SourceToolName } from '@rcs/shared';
import { DEFAULT_PROMPTS } from '../../prompts/default-prompts';
import { AgentController, StepDto } from '../agent.controller';
import { AgentService } from '../agent.service';
import { CodeReviewService } from '../code-review.service';
import { LlmService } from '../llm.service';
import { observeSource } from '../source-observation';
import { AGENT_TOOLS, COMMIT_ONLY_TOOLS, DELEGATE_REVIEW_TOOL, EXPLORE_TOOLS } from '../tools';
import { initCodeAst, parseCodeSource } from '../../articles/code-ast';

const create = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create } };
  },
}));

const source: SourceArticle = {
  id: 'article-1', title: '重试机制', markdown: '', images: [], createdAt: '', updatedAt: '',
  blocks: [
    { id: 'a', kind: 'h2', text: '重试条件' },
    { id: 'b', kind: 'code', lang: 'ts', code: 'const sample = 1;\n'.repeat(34) + 'return attempts < 3;' },
    { id: 'c', kind: 'h3', text: '反例' },
    { id: 'd', kind: 'image', imageId: 'img1', text: '尝试次数耗尽' },
    { id: 'e', kind: 'ul', items: ['第一条', '第二条'] },
  ],
};

function readAll(blocks: SourceBlock[], name: SourceToolName): string {
  let text = '';
  for (;;) {
    const result = observeSource({ ...source, blocks }, name, { unitId: 's0', offset: text.length });
    if (!result.ok) throw new Error(result.error);
    const page = result.data;
    expect(page.offset).toBe(text.length);
    expect(page.text.length).toBeLessThanOrEqual(6000);
    expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    text += page.text;
    if (!page.hasMore) return text;
    expect(page.text.length).toBeGreaterThan(0);
    expect(page.nextOffset).toBe(text.length);
  }
}

describe('source observation', () => {
  it('paginates a single long line without splitting a surrogate pair or losing the tail', () => {
    const prefix = '[s0] 开篇\n[code|b|ts]\n';
    const code = 'a'.repeat(5999 - prefix.length) + '🔍' + 'z'.repeat(7100) + 'return attempts < 3;';
    expect(readAll([{ id: 'b', kind: 'code', lang: 'ts', code }], 'read_source')).toBe(prefix + code);
  });

  it('paginates the outline including code-only sections with zero prose characters', () => {
    const blocks: SourceBlock[] = [];
    for (let i = 0; i < 500; i++) {
      blocks.push({ id: 'h' + i, kind: 'h2', text: '第' + i + '章' }, { id: 'c' + i, kind: 'code', code: 'function f(){}' });
    }
    const text = readAll(blocks, 'outline_source');
    expect(text.length).toBeGreaterThan(6000);
    expect(text).toContain('[s499] 第499章');
    expect(text).not.toContain('function f(){}');
  });

  it('keeps section names, image IDs and lists isolated by unit', () => {
    const result = observeSource(source, 'read_source', { unitId: 's1' });
    if (!result.ok) throw new Error(result.error);
    expect(result.data.text).toContain('重试条件 / 反例');
    expect(result.data.text).toContain('img1');
    expect(result.data.text).toContain('第二条');
    expect(result.data.text).not.toContain('attempts');
  });

  it('returns tool errors for unknown units, invalid offsets and malformed arguments', () => {
    for (const args of [null, [], {}, { unitId: 's9' }, ...[-1, 0.5, '2', 99999].map(offset => ({ unitId: 's0', offset }))]) {
      expect(observeSource(source, 'read_source', args)).toMatchObject({ ok: false, error: expect.any(String) });
    }
  });
});

function harness() {
  const chat = vi.fn().mockResolvedValue({ message: { role: 'assistant', content: 'ok' } });
  const getArticle = vi.fn().mockResolvedValue(source);
  const getDeck = vi.fn().mockResolvedValue({ articleId: source.id });
  const get = (key: string) => DEFAULT_PROMPTS.find(p => p.key === key)!.content;
  const flywheel = { retrieveForArticle: async () => ({ mode: 'none', matches: [], injectedChars: 0, promptContext: '' }) };
  const parseJson = vi.fn();
  const args = [{ chat, parseJson }, { get }, { get: getArticle }, { get: getDeck }, flywheel] as unknown as ConstructorParameters<typeof AgentService>;
  const service = new AgentService(...args);
  const controller = new AgentController(service, {} as ConstructorParameters<typeof AgentController>[1]);
  return { chat, parseJson, getArticle, getDeck, service, controller };
}

const user = { id: 'user-1', username: 'tester', role: 'user' };
const call: AgentMessage = {
  role: 'assistant', toolCalls: [
    { id: 'a', name: 'outline_source', args: {} },
    { id: 'b', name: 'read_source', args: {}, parseError: 'Invalid JSON' },
  ],
};
const a: AgentMessage = { role: 'tool', toolCallId: 'a', content: '{"ok":true}' };
const b: AgentMessage = { role: 'tool', toolCallId: 'b', content: '{"ok":false,"error":"Invalid JSON"}' };

describe('explore /step and /observe (mock stores + LLM)', () => {
  it('distinguishes a truncated draft from an empty answer and never parses it', async () => {
    const { chat, service } = harness();
    chat.mockResolvedValueOnce({ message: { role: 'assistant' }, finishReason: 'length' });
    await expect(service.draft('deck-1', user.id)).rejects.toThrow('初稿达到模型输出上限');
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['https://api.deepseek.com/v1', 'false', { thinking: { type: 'disabled' } }],
    ['https://api.deepseek.com', 'true', { thinking: { type: 'enabled' } }],
    ['https://api.deepseek.com', '', {}],
    ['https://example.test/v1', 'false', { enable_thinking: false }],
  ] as const)('sends explicit thinking settings to the configured provider %s (%s)', async (base, value, expected) => {
    const llm = new LlmService({ get: (name: string) => name === 'LLM_BASE_URL' ? base :
      name === 'LLM_ENABLE_THINKING' ? value : undefined } as unknown as ConstructorParameters<typeof LlmService>[0]);
    create.mockResolvedValueOnce({ model: 'offline', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
    await llm.chat([]);
    const params = create.mock.calls[0][0];
    expect(Object.fromEntries(Object.entries(params).filter(([key]) => key.includes('thinking')))).toEqual(expected);
  });

  it('scopes both lookups to the current user and returns code beyond the legacy 400-character preview', async () => {
    const { controller, chat, getDeck, getArticle } = harness();
    const dto = { name: 'read_source' as const, args: { unitId: 's0', articleId: 'ignored' } };
    const read = await controller.observe(user, 'deck-1', dto);
    expect(read).toMatchObject({ ok: true, data: { text: expect.stringContaining('return attempts < 3;') } });
    expect(getDeck).toHaveBeenCalledWith('deck-1', user.id);
    expect(getArticle).toHaveBeenCalledWith(source.id, user.id);
    getDeck.mockRejectedValueOnce(new NotFoundException());
    await expect(controller.observe(user, 'other-deck', dto)).rejects.toThrow(NotFoundException);
    expect(getArticle).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps the original tools and context by default and with explicit legacy mode', async () => {
    const { controller, chat } = harness();
    for (const mode of [undefined, 'legacy'] as const) {
      await controller.step(user, 'deck-1', { mode, messages: [] });
    }
    expect(chat.mock.calls[0]).toEqual(chat.mock.calls[1]);
    const [messages, opts] = chat.mock.calls[0];
    expect(messages[1].content).toContain('代码已截断');
    expect(opts.tools).toBe(AGENT_TOOLS);
    expect(opts.tools).toHaveLength(5);
  });

  it('passes paired calls and error results through unchanged without prepending article content', async () => {
    const { controller, chat } = harness();
    const group = [call, a, b];
    await controller.step(user, 'deck-1', { mode: 'explore', messages: group, model: 'test' });
    const [messages, opts] = chat.mock.calls[0];
    expect(messages[0].content).toContain('必须单独调用 finish');
    expect(messages[0].content).not.toContain('立刻 finish');
    expect(messages[1].content).toContain('重试机制');
    expect(JSON.stringify(messages)).not.toContain('const sample');
    expect(messages.slice(2)).toEqual(group);
    expect(opts.tools).toBe(EXPLORE_TOOLS);
    expect(opts.tools.map((t: typeof EXPLORE_TOOLS[number]) => t.function.name)).toEqual([
      ...AGENT_TOOLS.map(t => t.function.name), 'outline_source', 'read_source', 'inspect_deck', 'split_code', 'checkpoint', 'preview_variants',
    ]);
  });

  it('validates the optional control phase at the HTTP boundary and preserves it through whitelisting', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const parse = (stepPhase?: unknown) => pipe.transform(
      { mode: 'explore', messages: [], stepPhase, extra: 'discard' }, { type: 'body', metatype: StepDto },
    );
    for (const phase of ['work', 'commit_only', undefined]) {
      const dto = await parse(phase);
      expect(dto.stepPhase).toEqual(phase);
      expect(dto).not.toHaveProperty('extra');
    }
    for (const phase of ['commit', '', false, ['commit_only'], 1, null]) {
      await expect(parse(phase)).rejects.toThrow(BadRequestException);
    }
  });

  it('preserves explicit preview flags through HTTP whitelisting and rejects non-booleans', async () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const parse = (enablePreviewVariants: unknown) => pipe.transform(
      { mode: 'explore', messages: [], enablePreviewVariants }, { type: 'body', metatype: StepDto },
    );
    for (const flag of [true, false, undefined]) expect((await parse(flag)).enablePreviewVariants).toBe(flag);
    for (const invalid of ['false', 0, null, [true]]) await expect(parse(invalid)).rejects.toThrow(BadRequestException);
  });

  it('offers preview and apply together only in enabled exploration work requests', async () => {
    const { controller, chat } = harness();
    const request = async (enablePreviewVariants?: boolean, mode: 'legacy' | 'explore' = 'explore',
      stepPhase: 'work' | 'commit_only' = 'work') => {
      await controller.step(user, 'deck-1', { messages: [], mode, stepPhase, enablePreviewVariants });
      const [messages, options] = chat.mock.calls.at(-1)!;
      const tools: typeof EXPLORE_TOOLS = options.tools;
      return { prompt: messages[0].content, tools };
    };
    const enabled = await request();
    expect(enabled.prompt).toContain('preview_variants');
    expect(enabled.prompt).toContain('apply_variant');
    const schema = (name: string) => enabled.tools.find(t => t.function.name === name)!.function.parameters;
    expect(schema('preview_variants')).toMatchObject({
      required: ['reason'], additionalProperties: false,
      properties: {
        includeSplitMerge: { type: 'boolean' },
        candidates: { type: 'array', minItems: 1, maxItems: 3, items: {
          required: ['label'], properties: {
            patches: { type: 'array' },
            settings: { additionalProperties: false, properties: {
              fontSize: { type: 'number' }, imageScale: { type: 'number' }, targetCards: { type: 'number' },
            } },
          },
        } },
      },
    });
    expect(schema('checkpoint')).toMatchObject({
      properties: {
        action: { enum: ['save', 'restore', 'apply_variant'] }, variantId: { type: 'string', minLength: 1 },
      },
    });
    expect(schema('checkpoint')).not.toHaveProperty('if');
    expect(schema('checkpoint')).not.toHaveProperty('then');
    const disabled = await request(false);
    expect(disabled.tools.map(t => t.function.name)).toEqual([
      ...AGENT_TOOLS.map(t => t.function.name), 'outline_source', 'read_source', 'inspect_deck', 'split_code', 'checkpoint',
    ]);
    expect(disabled.tools.at(-1)!.function.parameters).toMatchObject({
      properties: { action: { enum: ['save', 'restore'] } },
    });
    const legacy = await request(true, 'legacy');
    expect(legacy.tools).toBe(AGENT_TOOLS);
    const commit = await request(true, 'explore', 'commit_only');
    expect(commit.tools.some(t => t.function.name === 'checkpoint')).toBe(false);
    expect(commit).toEqual(await request(false, 'explore', 'commit_only'));
    for (const other of [disabled, legacy, commit]) {
      expect(JSON.stringify(other)).not.toMatch(/preview_variants|apply_variant|variantId/);
    }
    expect(await request(true)).toEqual(enabled);
  });

  it('exposes the batch and split schemas in work mode without mutating the legacy tools', async () => {
    const { controller, chat } = harness();
    await controller.step(user, 'deck-1', { mode: 'explore', stepPhase: 'work', messages: [] });
    const [messages, opts] = chat.mock.calls[0];
    expect(opts.tools).toBe(EXPLORE_TOOLS);
    const schema = (name: string) => EXPLORE_TOOLS.find(t => t.function.name === name)!.function.parameters;
    expect(schema('inspect_deck')).toMatchObject({ properties: {
      pageIndex: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 },
      pageIndexes: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'integer', minimum: 0 } },
    } });
    expect(schema('split_code')).toMatchObject({
      required: ['blockId', 'afterLines'], additionalProperties: false,
      properties: {
        blockId: { type: 'string' },
        afterLines: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
      },
    });
    for (const rule of ['必须修复·硬阻断', '可选优化·不阻断提交', 'verbatim_full', 'excerpt_allowed', 'changes']) {
      expect(messages[0].content).toContain(rule);
    }
    expect(JSON.stringify(AGENT_TOOLS)).not.toMatch(/split_code|pageIndexes|changes/);
  });

  it('restricts the final exploration step to read-only tools and finish, without leaking the phase', async () => {
    const { controller, chat } = harness();
    const messages: AgentMessage[] = [
      { role: 'assistant', toolCalls: [{ id: 'edit', name: 'split_code', args: { blockId: 'b', afterLines: [2] } }] },
      { role: 'tool', toolCallId: 'edit', content: '{"ok":true}' },
    ];
    await controller.step(user, 'deck-1', { mode: 'explore', stepPhase: 'commit_only', messages });
    const [prompt, opts] = chat.mock.calls[0];
    expect(prompt[0].content).toContain('commit_only');
    expect(prompt.slice(2)).toEqual(messages);
    expect(opts.tools.map((t: typeof EXPLORE_TOOLS[number]) => t.function.name)).toEqual([
      'measure_layout', 'finish', 'outline_source', 'read_source', 'inspect_deck',
    ]);
    await controller.step(user, 'deck-1', { mode: 'explore', messages: [] });
    expect(chat.mock.calls[1][1].tools).toBe(EXPLORE_TOOLS);
    expect(chat.mock.calls[1][0][0].content).not.toContain('commit_only');
    await expect(controller.step(user, 'deck-1', { stepPhase: 'commit_only', messages: [] }))
      .rejects.toThrow(BadRequestException);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('serializes a malformed model argument and paired tool error on the next provider request', async () => {
    const llm = new LlmService({ get: () => undefined } as unknown as ConstructorParameters<typeof LlmService>[0]);
    create.mockResolvedValueOnce({
      model: 'offline', choices: [{ finish_reason: 'tool_calls', message: {
        tool_calls: [{ type: 'function', id: 'broken', function: { name: 'read_source', arguments: '{"unitId":' } }],
      } }],
    }).mockResolvedValueOnce({ model: 'offline', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
    const { service, chat } = harness();
    chat.mockImplementation(llm.chat.bind(llm));
    const first = await service.step('deck-1', user.id, [], undefined, 'explore');
    expect(first.message.toolCalls?.[0].parseError).toBeTruthy();
    const reply = { ...b, toolCallId: 'broken' };
    await service.step('deck-1', user.id, [first.message, reply], undefined, 'explore');
    expect(create.mock.calls[1][0].messages.slice(-2)).toMatchObject([
      { role: 'assistant', tool_calls: [{ id: 'broken', function: { name: 'read_source', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'broken', content: reply.content },
    ]);
  });

  it('rejects oversized messages before calling the model', async () => {
    const { service, chat } = harness();
    const messages: AgentMessage[] = [{ role: 'user', content: '文'.repeat(MAX_EXPLORATION_CHARS) }];
    await expect(service.step('deck-1', user.id, messages, undefined, 'explore')).rejects.toThrow('超出上下文预算');
    expect(chat).not.toHaveBeenCalled();
  });

  it('refuses orphan, incomplete, duplicate, unmatched or interleaved messages before any model call', async () => {
    const { service, chat } = harness();
    const duplicate = { role: 'assistant' as const, toolCalls: [call.toolCalls![0], call.toolCalls![0]] };
    const invalid: AgentMessage[][] = [
      [a], [call, a], [call, a, a], [call, a, { ...b, toolCallId: 'x' }],
      [duplicate, a], [call, a, { role: 'user', content: 'next' }, b],
    ];
    for (const messages of invalid) {
      await expect(service.step('deck-1', user.id, messages, undefined, 'explore')).rejects.toThrow(BadRequestException);
    }
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('探索素材版本', () => {
  it('目录与正文返回同一素材指纹，更新时间不影响版本', () => {
    const sourceVersion = computeSourceVersion(source);
    for (const name of ['outline_source', 'read_source'] as const) {
      const args = name === 'read_source' ? { unitId:'s0' } : {};
      expect(observeSource(source, name, args)).toMatchObject({ ok:true, data:{sourceVersion} });
    }
    expect(computeSourceVersion({ ...source, updatedAt:'later' })).toBe(sourceVersion);
    expect(computeSourceVersion({ ...source, blocks:source.blocks.slice(1) })).not.toBe(sourceVersion);
  });

  it('服务端生成初稿期间原文改变，拒绝交付旧初稿', async () => {
    const { service, parseJson, getArticle } = harness();
    parseJson.mockReturnValue({blocks:[{kind:'p',text:'重试条件'}]});
    getArticle.mockResolvedValueOnce(source).mockResolvedValueOnce({...source, title:'已改变'});
    await expect(service.draft('deck-1',user.id)).rejects.toMatchObject({
      status:409,response:{details:{code:'STALE_SOURCE',expectedVersion:computeSourceVersion(source)}},
    });
  });

  it('模型返回后复读素材，报告请求途中出现的新版本', async () => {
    const { controller, getArticle } = harness();
    const newer = { ...source, title:'更新后的标题' };
    getArticle.mockResolvedValueOnce(source).mockResolvedValueOnce(newer);
    const result = await controller.step(user, 'deck-1', { mode:'explore', messages:[] });
    expect(result.sourceVersion).toBe(computeSourceVersion(newer));
    expect(result.sourceVersion).not.toBe(computeSourceVersion(source));
  });
});

it.each(['page','block'])('快捷改写入口在模型调用前检查 %s 锁', async kind => {
  const {service,getDeck,chat}=harness();
  getDeck.mockResolvedValue({articleId:source.id,blocks:source.blocks,
    lockedPages:kind==='page'?[{blockIds:['a']}]:[],lockedBlockIds:kind==='block'?['b']:[]});
  await expect(service.rewriteBlock('deck-1',user.id,'b')).rejects.toThrow('保护修版');
  await expect(service.rewritePages('deck-1',user.id,[{index:1,isCover:false,blockIds:['b']}])).rejects.toThrow('保护修版');
  expect(chat).not.toHaveBeenCalled();
});

describe('M3.1 源码模式按需读码与扁平 schema', () => {
  const javaRaw = [
    'package demo;', // 1
    'import java.util.List;', // 2
    '', // 3
    'public class Demo {', // 4
    '  private int count;', // 5
    '  public Demo() {}', // 6
    '  @Override', // 7
    '  public String run(int n) {', // 8
    '    return helper(n);', // 9
    '  }', // 10
    '  private String helper(int n) {', // 11
    '    return "v" + n;', // 12
    '  }', // 13
    '}', // 14
  ].join('\n');
  const codeSource: SourceArticle = {
    id: 'article-code', title: 'Demo', markdown: javaRaw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: {
      language: 'java', fileName: 'Demo.java', instruction: '讲清楚调用链',
      lineCount: 14, hasSyntaxError: false, imports: ['import java.util.List;'],
      symbols: [
        { id: 'sym_0', kind: 'package', name: 'demo', signature: 'package demo;', startLine: 1, endLine: 1 },
        { id: 'sym_1', kind: 'class', name: 'Demo', signature: 'public class Demo', startLine: 4, endLine: 14 },
        { id: 'sym_2', kind: 'field', name: 'Demo.count', signature: 'private int count;', startLine: 5, endLine: 5, parentId: 'sym_1' },
        { id: 'sym_3', kind: 'constructor', name: 'Demo.Demo', signature: 'public Demo()', startLine: 6, endLine: 6, parentId: 'sym_1' },
        {
          id: 'sym_4', kind: 'method', name: 'Demo.run', signature: 'public String run(int n)',
          startLine: 7, endLine: 10, parentId: 'sym_1', annotations: ['@Override'], calls: ['helper'],
        },
        {
          id: 'sym_5', kind: 'method', name: 'Demo.helper', signature: 'private String helper(int n)',
          startLine: 11, endLine: 13, parentId: 'sym_1',
        },
      ],
    },
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'Demo.java' },
      { id: 'sb1', kind: 'code', lang: 'java', code: javaRaw },
    ],
  };

  it('outline_source returns file info, instruction, imports and AST symbols with 1-based lines', () => {
    const result = observeSource(codeSource, 'outline_source', {});
    if (!result.ok) throw new Error(result.error);
    expect(result.data.sourceVersion).toBe(computeSourceVersion(codeSource));
    expect(result.data.text).toContain('Demo.java');
    expect(result.data.text).toContain('共 14 行');
    expect(result.data.text).toContain('讲清楚调用链');
    expect(result.data.text).toContain('import java.util.List;');
    expect(result.data.text).toContain('[sym_4] method Demo.run L7-L10 @Override');
    expect(result.data.text).toContain('调用：helper');
  });

  it('read_source supports symbolId, startLine+endLine and query with real 1-based line prefixes', () => {
    const bySymbol = observeSource(codeSource, 'read_source', { symbolId: 'sym_4', contextLines: 1 });
    if (!bySymbol.ok) throw new Error(bySymbol.error);
    expect(bySymbol.data.sourceVersion).toBe(computeSourceVersion(codeSource));
    expect(bySymbol.data.text).toContain('6 |   public Demo() {}');
    expect(bySymbol.data.text).toContain('8 |   public String run(int n) {');
    expect(bySymbol.data.text).toContain('11 |   private String helper(int n) {');

    const byRange = observeSource(codeSource, 'read_source', { startLine: 7, endLine: 10 });
    if (!byRange.ok) throw new Error(byRange.error);
    expect(byRange.data.text).toContain('7 |   @Override');
    expect(byRange.data.text).toContain('10 |   }');
    expect(byRange.data.text).not.toContain('11 |');

    const byQuery = observeSource(codeSource, 'read_source', { query: 'helper' });
    if (!byQuery.ok) throw new Error(byQuery.error);
    expect(byQuery.data.text).toContain('命中 2 行');
    expect(byQuery.data.text).toContain('9 |     return helper(n);');
    expect(byQuery.data.text).toContain('11 |   private String helper(int n) {');
    expect(byQuery.data.unitId).toContain('query:helper');
  });

  it('rejects oversized ranges, unknown symbols, mixed modes and empty queries without crashing', () => {
    const longRaw = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join('\n');
    const longSource: SourceArticle = {
      ...codeSource, markdown: longRaw,
      sourceMeta: { ...codeSource.sourceMeta!, lineCount: 150 },
    };
    for (const [article, args] of [
      [longSource, { startLine: 1, endLine: 121 }],
      [longSource, { startLine: 1, endLine: 150 }],
      [codeSource, { startLine: 0, endLine: 2 }],
      [codeSource, { startLine: 5, endLine: 4 }],
      [codeSource, { startLine: 1 }],
      [codeSource, { symbolId: 'sym_404' }],
      [codeSource, { symbolId: 'sym_4', query: 'helper' }],
      [codeSource, { query: '   ' }],
      [codeSource, { symbolId: 'sym_4', contextLines: 6 }],
      [codeSource, {}],
    ] as const) {
      expect(observeSource(article, 'read_source', args)).toMatchObject({ ok: false, error: expect.any(String) });
    }
    const capped = observeSource(longSource, 'read_source', { startLine: 1, endLine: 120 });
    expect(capped.ok).toBe(true);
  });

  it('caps query hits at 20 while reporting total matches', () => {
    const raw = Array.from({ length: 30 }, (_, i) => `row ${i + 1} needle`).join('\n');
    const article: SourceArticle = {
      ...codeSource, markdown: raw,
      sourceMeta: { ...codeSource.sourceMeta!, lineCount: 30 },
    };
    const result = observeSource(article, 'read_source', { query: 'needle', contextLines: 0 });
    if (!result.ok) throw new Error(result.error);
    expect(result.data.text).toContain('命中 30 行（仅显示前 20 条命中）');
    expect(result.data.text).toContain('20 | row 20 needle');
    expect(result.data.text).not.toContain('21 | row 21 needle');
  });

  it('keeps tool schemas flat without if/then/oneOf/anyOf and exposes source query fields', () => {
    const forbidden = new Set(['if', 'then', 'oneOf', 'anyOf']);
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach(walk); return; }
      for (const [key, child] of Object.entries(value)) {
        expect(forbidden.has(key)).toBe(false);
        walk(child);
      }
    };
    walk(EXPLORE_TOOLS);
    const readParams = EXPLORE_TOOLS.find(t => t.function.name === 'read_source')!.function.parameters as Record<string, unknown>;
    expect(readParams.properties).toMatchObject({
      unitId: { type: 'string' },
      symbolId: { type: 'string' },
      startLine: { type: 'integer', minimum: 1 },
      endLine: { type: 'integer', minimum: 1 },
      query: { type: 'string', minLength: 1 },
      contextLines: { type: 'integer', minimum: 0, maximum: 5 },
    });
    const revise = EXPLORE_TOOLS.find(t => t.function.name === 'revise_blocks')!.function.parameters as {
      properties: { patches: { items: { properties: { block: { properties: Record<string, unknown> } } } } };
    };
    expect(revise.properties.patches.items.properties.block.properties).toHaveProperty('sourceRef');
    expect(revise.properties.patches.items.properties.block.properties).toHaveProperty('highlightLines');
  });

  it('源码模式 draft 注入要求、AST 大纲和带行号源码，按 sourceRef 水合并保留非法引用诊断', async () => {
    const { chat, parseJson, getArticle, service } = harness();
    getArticle.mockResolvedValue(codeSource);
    chat.mockResolvedValueOnce({
      message: { role: 'assistant', content: '{}' },
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    parseJson.mockReturnValueOnce({
      contentType: 'tutorial',
      targetCards: 4,
      rationale: '',
      cover: { title: 'Demo' },
      blocks: [
        { kind: 'h2', text: 'Demo.java' },
        { kind: 'code', sourceRef: { file: 'Demo.java', startLine: 7, endLine: 10 }, highlightLines: [8] },
        { kind: 'p', text: '讲解' },
      ],
    });

    const proposal = await service.draft('deck-1', user.id, 'm');
    const [messages, opts] = chat.mock.calls[0]!;
    const content = messages[1]!.content!;
    expect(content).toContain('Demo.java');
    expect(content).toContain('讲清楚调用链');
    expect(content).toContain('[sym_4] method Demo.run L7-L10 @Override');
    expect(content).toContain('7 |   @Override');
    expect(content).toContain('sourceRef');
    expect(content).toContain('highlightLines');
    expect(content).toMatch(/禁止编造|不得编造/);
    expect(content).toContain('源码未提供');
    expect(opts).toMatchObject({ model: 'm', jsonMode: true });
    const code = proposal.blocks.find((b) => b.kind === 'code')!;
    expect(code).toMatchObject({
      code: javaRaw.split('\n').slice(6, 10).join('\n'),
      lang: 'java',
      sourceRef: { file: 'Demo.java', startLine: 7, endLine: 10 },
      highlightLines: [8],
    });
    expect(proposal.metrics?.gapRetries).toBe(0);

    getArticle.mockResolvedValue(codeSource);
    chat.mockResolvedValueOnce({
      message: { role: 'assistant', content: '{}' },
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    parseJson.mockReturnValueOnce({
      contentType: 'tutorial',
      targetCards: 4,
      rationale: '',
      cover: { title: 'Demo' },
      blocks: [
        { kind: 'h2', text: 'Demo.java' },
        {
          kind: 'code', code: 'public class Demo {}',
          sourceRef: { file: 'Other.java', startLine: 1, endLine: 2 },
        },
        { kind: 'code', code: 'public class Demo {}' },
        { kind: 'p', text: '讲解' },
      ],
    });
    const bad = await service.draft('deck-1', user.id, 'm');
    const codeBlocks = bad.blocks.filter((b) => b.kind === 'code');
    expect(codeBlocks).toHaveLength(2);
    expect(codeBlocks[0]!.note).toContain('INVALID_SOURCE_REF_FILE');
    expect(codeBlocks[1]!.note).toContain('MISSING_SOURCE_REF');
  });

  it('源码超过 400 行时初稿只注入大纲与头部窗口并提示修版用 read_source 补读', async () => {
    const body = Array.from({ length: 450 }, (_, i) => `    int v${i + 1} = ${i + 1};`);
    const longRaw = ['package demo;', 'public class LongDemo {', ...body, '}'].join('\n');
    const lineCount = longRaw.split('\n').length;
    const longSource: SourceArticle = {
      ...codeSource,
      id: 'article-long',
      title: 'LongDemo',
      markdown: longRaw,
      sourceMeta: {
        ...codeSource.sourceMeta!,
        fileName: 'LongDemo.java',
        instruction: '说明长方法的分段逻辑',
        lineCount,
        imports: [],
        symbols: [{ id: 'sym_0', kind: 'class', name: 'LongDemo', signature: 'public class LongDemo', startLine: 2, endLine: lineCount }],
      },
      blocks: [
        { id: 'sb0', kind: 'h2', text: 'LongDemo.java' },
        { id: 'sb1', kind: 'code', lang: 'java', code: longRaw },
      ],
    };
    const { chat, parseJson, getArticle, service } = harness();
    getArticle.mockResolvedValue(longSource);
    chat.mockResolvedValueOnce({
      message: { role: 'assistant', content: '{}' },
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    parseJson.mockReturnValueOnce({
      contentType: 'tutorial', targetCards: 4, rationale: '', cover: { title: 'LongDemo' },
      blocks: [{ kind: 'h2', text: 'LongDemo.java' }],
    });
    await service.draft('deck-1', user.id);
    const content = chat.mock.calls[0]![0][1]!.content!;
    expect(content).toContain('仅展示前 400 行');
    expect(content).toContain('400 | ');
    expect(content).not.toContain('401 | ');
    expect(content).toContain('read_source');
    expect(content).toContain(String(lineCount));
  });

  it('源码模式 step 只给文件信息与读码规则，按开关扁平暴露 delegate_review 且 commit_only 强制移除', async () => {
    const { controller, chat, getArticle } = harness();
    getArticle.mockResolvedValue(codeSource);
    await controller.step(user, 'deck-1', {
      mode: 'explore', messages: [], enablePreviewVariants: true, enableDelegateReview: false,
    });
    let [messages, opts] = chat.mock.calls.at(-1)!;
    expect(messages[0]!.content).toContain('sourceRef');
    expect(messages[0]!.content).toContain('highlightLines');
    expect(messages[0]!.content).toContain('源码未提供');
    expect(messages[0]!.content).not.toContain('delegate_review');
    expect(messages[1]!.content).toContain('Demo.java');
    expect(messages[1]!.content).toContain('14 行');
    expect(messages[1]!.content).toContain('讲清楚调用链');
    expect(messages[1]!.content).toContain('outline_source');
    expect(messages[1]!.content).toContain('read_source');
    expect(messages[1]!.content).not.toContain('public class Demo');
    expect(messages[1]!.content).not.toContain('private String helper');
    expect(opts.tools).toBe(EXPLORE_TOOLS);

    await controller.step(user, 'deck-1', {
      mode: 'explore', messages: [], enablePreviewVariants: true, enableDelegateReview: true,
    });
    [messages, opts] = chat.mock.calls.at(-1)!;
    expect(messages[0]!.content).toContain('delegate_review');
    expect(opts.tools.map((t: typeof EXPLORE_TOOLS[number]) => t.function.name)).toEqual([
      ...EXPLORE_TOOLS.map((t) => t.function.name), 'delegate_review',
    ]);
    const reviewTool = opts.tools.find((t: typeof EXPLORE_TOOLS[number]) => t.function.name === 'delegate_review')!;
    expect(reviewTool).toEqual(DELEGATE_REVIEW_TOOL);
    const forbidden = new Set(['if', 'then', 'oneOf', 'anyOf']);
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach(walk); return; }
      for (const [key, child] of Object.entries(value)) {
        expect(forbidden.has(key)).toBe(false);
        walk(child);
      }
    };
    walk(reviewTool);
    expect(reviewTool.function.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: { focus: { type: 'string' } },
    });

    await controller.step(user, 'deck-1', {
      mode: 'explore', messages: [], stepPhase: 'commit_only', enableDelegateReview: true,
    });
    [messages, opts] = chat.mock.calls.at(-1)!;
    expect(opts.tools).toBe(COMMIT_ONLY_TOOLS);
    expect(opts.tools.some((t: typeof EXPLORE_TOOLS[number]) => t.function.name === 'delegate_review')).toBe(false);
    expect(messages[0]!.content).not.toContain('delegate_review');

    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const parse = (enableDelegateReview: unknown) => pipe.transform(
      { mode: 'explore', messages: [], enableDelegateReview }, { type: 'body', metatype: StepDto },
    );
    for (const flag of [true, false, undefined]) expect((await parse(flag)).enableDelegateReview).toBe(flag);
    for (const invalid of ['true', 0, null, [true]]) await expect(parse(invalid)).rejects.toThrow(BadRequestException);
  });

  it('POST /review 隔离路由不接收主 Agent 历史、无 tools 声明并透传真实 usage 与围栏 JSON 容错', async () => {
    const { service } = harness();
    const reviewChat = vi.fn().mockResolvedValueOnce({
      message: {
        role: 'assistant',
        content: '评审如下：\n```json\n{"verdict":"pass","summary":"通过","issues":[]}\n```\n结束。',
      },
      finishReason: 'stop',
      usage: { promptTokens: 210, completionTokens: 30 },
    });
    const reviewLlm = {
      chat: reviewChat,
      parseJson: (raw: string) => {
        const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
        return JSON.parse(fenced?.[1] ?? raw);
      },
    };
    const reviewArticles = { get: vi.fn().mockResolvedValue(codeSource) };
    const reviewDecks = { get: vi.fn().mockResolvedValue({ id: 'deck-1', articleId: codeSource.id }) };
    const reviewService = new CodeReviewService(reviewLlm as never, reviewArticles as never, reviewDecks as never);
    const controller = new AgentController(service, {} as never, reviewService);
    const report = await controller.review(user, 'deck-1', {
      cover: { title: 'Demo', variant: 'headline' },
      blocks: [{ id: 'b1', kind: 'p', text: '讲解正文' }],
      disabledBlockIds: [],
      canvasVersion: 2,
      model: 'review-model',
      messages: [{ role: 'assistant', content: 'MAIN-HISTORY-SECRET' }],
    } as never);
    expect(reviewChat).toHaveBeenCalledTimes(1);
    const [reviewMessages, reviewOptions] = reviewChat.mock.calls[0]!;
    expect(reviewMessages).toHaveLength(2);
    expect(JSON.stringify(reviewMessages)).not.toContain('MAIN-HISTORY-SECRET');
    expect(reviewOptions).not.toHaveProperty('tools');
    expect(reviewOptions).toMatchObject({ jsonMode: true, model: 'review-model' });
    expect(reviewMessages[1]!.content).toContain('7 |   @Override');
    expect(reviewMessages[1]!.content).toContain('讲解正文');
    expect(report).toMatchObject({
      verdict: 'pass',
      summary: '通过',
      issues: [],
      checkedAtCanvasVersion: 2,
      sourceVersion: computeSourceVersion(codeSource),
      usage: { promptTokens: 210, completionTokens: 30 },
    });
  });
});

describe('M3.2 TypeScript 源码模式', () => {
  const tsLines = [
    "import { helper } from './helper';", // 1
    'export const MAX = 3;', // 2
    'export interface Task { id: string }', // 3
    'export class Runner {', // 4
    '  @Log()', // 5
    '  async run(id: string) {', // 6
    '    const v = helper(id);', // 7
    '    return v;', // 8
    '  }', // 9
    '}', // 10
  ];
  const tsRaw = tsLines.join('\n');
  let tsSource!: SourceArticle;

  beforeAll(async () => {
    await initCodeAst('typescript');
    const sourceMeta = parseCodeSource('typescript', tsRaw, 'Runner.ts', '讲清楚 run 的调用链');
    tsSource = {
      id: 'article-ts',
      title: 'Runner.ts',
      markdown: tsRaw,
      images: [],
      createdAt: '',
      updatedAt: '',
      sourceKind: 'code',
      sourceMeta,
      blocks: [
        { id: 'sb0', kind: 'h2', text: 'Runner.ts' },
        { id: 'sb1', kind: 'code', lang: 'typescript', code: tsRaw },
      ],
    };
  });

  it('observeSource 对 TypeScript 返回 AST 大纲及 symbolId / startLine..endLine / query 精确行号片段', () => {
    const meta = tsSource.sourceMeta!;
    expect(meta.hasSyntaxError).toBe(false);
    const run = meta.symbols.find((s) => s.name === 'Runner.run')!;
    expect(run).toMatchObject({
      kind: 'method', startLine: 5, endLine: 9, annotations: ['@Log()'], calls: ['helper'],
    });

    const outline = observeSource(tsSource, 'outline_source', {});
    if (!outline.ok) throw new Error(outline.error);
    expect(outline.data.sourceVersion).toBe(computeSourceVersion(tsSource));
    expect(outline.data.text).toContain('Runner.ts（typescript，共 10 行）');
    expect(outline.data.text).toContain('讲清楚 run 的调用链');
    expect(outline.data.text).toContain("import { helper } from './helper';");
    expect(outline.data.text).toContain('[sym_0] const MAX L2-L2');
    expect(outline.data.text).toContain(`[${run.id}] method Runner.run L5-L9 @Log()`);
    expect(outline.data.text).toContain('调用：helper');

    const bySymbol = observeSource(tsSource, 'read_source', { symbolId: run.id });
    if (!bySymbol.ok) throw new Error(bySymbol.error);
    expect(bySymbol.data.unitId).toBe(run.id);
    expect(bySymbol.data.text).toContain('5 |   @Log()');
    expect(bySymbol.data.text).toContain('6 |   async run(id: string) {');
    expect(bySymbol.data.text).toContain('9 |   }');
    expect(bySymbol.data.text).not.toContain('10 | }');

    const byRange = observeSource(tsSource, 'read_source', { startLine: 6, endLine: 9 });
    if (!byRange.ok) throw new Error(byRange.error);
    expect(byRange.data.text).toContain('6 |   async run(id: string) {');
    expect(byRange.data.text).toContain('9 |   }');
    expect(byRange.data.text).not.toContain('5 |   @Log()');
    expect(byRange.data.text).not.toContain('10 | }');

    const byQuery = observeSource(tsSource, 'read_source', { query: 'helper' });
    if (!byQuery.ok) throw new Error(byQuery.error);
    expect(byQuery.data.text).toContain('命中 2 行');
    expect(byQuery.data.text).toContain("1 | import { helper } from './helper';");
    expect(byQuery.data.text).toContain('7 |     const v = helper(id);');
    expect(byQuery.data.unitId).toContain('query:helper');
  });

  it('AgentService.step 对 language=typescript 注入 TypeScript 提示词与工具描述且不泄漏源码正文', async () => {
    const { controller, chat, getArticle } = harness();
    getArticle.mockResolvedValue(tsSource);
    await controller.step(user, 'deck-1', { mode: 'explore', messages: [], enablePreviewVariants: true });
    const [messages, opts] = chat.mock.calls.at(-1)!;
    expect(messages[0]!.content).toContain('TypeScript 单文件源码讲解模式');
    expect(messages[0]!.content).not.toContain('Java 单文件源码讲解模式');
    expect(messages[0]!.content).toContain('sourceRef');
    expect(messages[1]!.content).toContain('Runner.ts（typescript，共 10 行）');
    expect(messages[1]!.content).toContain('讲清楚 run 的调用链');
    expect(messages[1]!.content).not.toContain('helper(id)');
    expect(messages[1]!.content).not.toContain('export class Runner');
    expect(opts.tools.map((t: typeof EXPLORE_TOOLS[number]) => t.function.name)).toEqual(
      EXPLORE_TOOLS.map((t) => t.function.name),
    );
    const outlineTool = opts.tools.find((t: typeof EXPLORE_TOOLS[number]) => t.function.name === 'outline_source')!;
    const readTool = opts.tools.find((t: typeof EXPLORE_TOOLS[number]) => t.function.name === 'read_source')!;
    expect(outlineTool.function.description).toContain('TypeScript');
    expect(outlineTool.function.description).not.toContain('Java');
    expect(readTool.function.description).toContain('TypeScript');
    expect(readTool.function.description).not.toContain('Java');
    expect(outlineTool.function.parameters).toEqual(
      EXPLORE_TOOLS.find((t) => t.function.name === 'outline_source')!.function.parameters,
    );
    expect(readTool.function.parameters).toEqual(
      EXPLORE_TOOLS.find((t) => t.function.name === 'read_source')!.function.parameters,
    );
  });

  it('源码模式 draft 对 TypeScript 注入 TypeScript 规则与 AST 大纲并按 sourceRef 水合 lang', async () => {
    const { chat, parseJson, getArticle, service } = harness();
    getArticle.mockResolvedValue(tsSource);
    chat.mockResolvedValueOnce({
      message: { role: 'assistant', content: '{}' },
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    parseJson.mockReturnValueOnce({
      contentType: 'tutorial',
      targetCards: 4,
      rationale: '',
      cover: { title: 'Runner' },
      blocks: [
        { kind: 'h2', text: 'Runner.ts' },
        { kind: 'code', sourceRef: { file: 'Runner.ts', startLine: 6, endLine: 9 }, highlightLines: [7] },
        { kind: 'p', text: '讲解' },
      ],
    });
    const proposal = await service.draft('deck-1', user.id, 'm');
    const [messages] = chat.mock.calls[0]!;
    const content = messages[1]!.content!;
    expect(content).toContain('源码讲解模式（TypeScript 单文件）');
    expect(content).not.toContain('源码讲解模式（Java 单文件）');
    expect(content).toContain('Runner.ts（typescript，共 10 行）');
    expect(content).toContain('[sym_3] method Runner.run L5-L9 @Log()');
    expect(content).toContain('7 |     const v = helper(id);');
    const code = proposal.blocks.find((b) => b.kind === 'code')!;
    expect(code).toMatchObject({
      code: tsLines.slice(5, 9).join('\n'),
      lang: 'typescript',
      sourceRef: { file: 'Runner.ts', startLine: 6, endLine: 9 },
      highlightLines: [7],
    });
  });
});
