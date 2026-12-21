import { describe, expect, it } from 'vitest';
import { ExplorationContext, MAX_EXPLORATION_CHARS } from '../exploration-context.js';
import type { AgentMessage, AgentToolCall, LayoutSnapshot } from '../types/agent.js';
import type { CardBlock } from '../types/deck.js';

const snapshot: LayoutSnapshot = {
  report: {
    totalCards: 2, contentPages: 1, overflowPages: [], thinPages: [], avgFill: 0.8, fills: [0.8],
    exceedsPlatformLimit: false, withinTarget: true, imagesUsed: 0, imagesMin: 0, imagesMax: 0,
  },
  pages: [{ index: 0, fill: 0.8, overflow: false, blocks: [{ id: 'b', kind: 'p', text: '当前段落' }] }],
  unusedImages: [],
};
const input = { contentType: 'tutorial' as const, targetCards: 8, snapshot, todo: '检查代码', constraints: '保留原始数字' };

function call(id: string, name: AgentToolCall['name'], args: unknown = {}): AgentToolCall {
  return { id, name, args };
}

function assistant(...toolCalls: AgentToolCall[]): AgentMessage {
  return { role: 'assistant', toolCalls };
}

function tool(toolCallId: string, data: unknown): AgentMessage {
  return { role: 'tool', toolCallId, content: JSON.stringify(data) };
}

describe('ExplorationContext', () => {
  const blocks: CardBlock[] = [
    { id: 'style', kind: 'p', text: '各位，这是文案全文' },
    { id: 'ok', kind: 'p', text: '健康段落全文' },
    { id: 'thin', kind: 'cards', entries: [{ label: '重印', title: '17 积分', text: '固定补偿' }] },
    { id: 'code', kind: 'code', lang: 'ts', code: 'a();\r\n\r\n  b();\n' },
  ];
  const problems: LayoutSnapshot = {
    ...snapshot,
    report: { ...snapshot.report, overflowPages: [3], thinPages: [2] },
    pages: blocks.map(({ id, kind }, index) => ({
      index, fill: [0.8, 0.8, 0.4, 1.5][index]!, overflow: index === 3,
      blocks: [{ id, kind, text: id + '摘要' }],
    })),
  };

  it('优先展示溢出、偏空、文案问题块的原始字段，健康页仅保留摘要，可关闭注入', () => {
    const ctx = new ExplorationContext();
    const params = { ...input, blocks, snapshot: problems };
    const content = ctx.build(params).at(-1)!.content!;
    const details = JSON.parse(content.split('\n')[1]!.split('：').at(-1)!);
    expect(details).toEqual([
      { pageIndex: 3, issue: '溢出', blocks: [{ ...blocks[3], lineCount: 3, afterLinesRange: [1, 2] }] },
      { pageIndex: 2, issue: '偏空', blocks: [blocks[2]] },
      { pageIndex: 0, issue: '文案', blocks: [blocks[0]] },
    ]);
    expect(content).toContain('ok摘要');
    expect(content).not.toContain('健康段落全文');
    expect(content).not.toContain('thin摘要');
    expect(ctx.build({ ...params, injectProblemBlocks: false })).toEqual(ctx.build({ ...input, snapshot: problems }));
    expect(ctx.build({ ...params, blocks: blocks.map(b => b.id === 'thin' ? { ...b, entries: [] } : b) }).at(-1)!.content)
      .not.toContain('17 积分');
  });

  it('超长代码只附行数和可切范围，保留同一轮工具对及其他完整问题块', () => {
    const ctx = new ExplorationContext();
    const read = assistant(call('r', 'read_source'));
    const evidence = tool('r', { text: '完整证据' });
    ctx.record(read, [evidence]);
    const huge = blocks.map(b => b.id === 'code' ? { ...b, code: '超长代码\n'.repeat(20_000) } : b);
    const out = ctx.build({ ...input, blocks: huge, snapshot: problems });
    const content = out.at(-1)!.content!;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_EXPLORATION_CHARS);
    expect(out.slice(-3, -1)).toEqual([read, evidence]);
    expect(content).not.toContain('超长代码');
    expect(content).toContain('"blockId":"code","omitted":true,"lineCount":20000,"afterLinesRange":[1,19999]');
    expect(content).toContain('inspect_deck');
    expect(content).toContain('17 积分');
  });

  it('按两层 JSON 转义后的实际体积取舍整块，预算不足时先保留溢出代码', () => {
    const crowded = blocks.map(b => {
      if (b.id === 'code') return { ...b, code: '首行\n' + '"'.repeat(12_000) + '末行' };
      if (b.id === 'thin') return { ...b, entries: [{ label: '偏空内容'.repeat(5_000) }] };
      return b;
    });
    const out = new ExplorationContext().build({ ...input, blocks: crowded, snapshot: problems });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_EXPLORATION_CHARS);
    const content = out.at(-1)!.content!;
    expect(content).toContain('末行');
    expect(content).not.toContain('偏空内容');
    expect(content).toContain('"blockId":"thin","omitted":true');
    expect(content).toContain('文案全文');
  });

  it('切分成功使旧查页结果失效，切分失败则保留', () => {
    for (const applied of [0, 1]) {
      const ctx = new ExplorationContext();
      ctx.record(assistant(call('a', 'inspect_deck')), [tool('a', { ok: true, data: '之前的代码块' })]);
      ctx.record(assistant(call('b', 'split_code')), [tool('b', { applied })]);
      const result = ctx.build(input).find(m => m.toolCallId === 'a');
      expect(result?.content).toContain(applied ? 'stale' : '之前的代码块');
    }
  });

  it('retains long evidence across the outline → read → inspect sequence without duplicating recent calls', () => {
    const ctx = new ExplorationContext();
    ctx.record(assistant(call('1', 'outline_source')), [tool('1', { sections: ['订单校验'] })]);
    const read = assistant(call('2', 'read_source', { unitId: 's1' }));
    const evidence = tool('2', { ok: true, data: '//'.repeat(300) + 'shouldRetry: false' });
    ctx.record(read, [evidence]);
    const inspect = assistant(call('3', 'inspect_deck'));
    const page = tool('3', { page: '正在核查' });
    ctx.record(inspect, [page]);
    const messages = ctx.build(input);
    expect(messages.slice(-5, -1)).toEqual([read, evidence, inspect, page]);
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('当前段落') });
    expect(messages.at(-1)?.content).toContain(input.todo);
    const text = messages.map(m => m.content).join('\n');
    expect(text).toContain('订单校验');
    expect(text.match(/shouldRetry: false/g)).toHaveLength(1);
    expect(text).toContain('保留原始数字');
    expect(text).toContain('当前段落');
    expect(text).not.toContain('请一次性精准提交');
    expect(messages.some(m => m.role === 'system')).toBe(false);
  });

  it('orders parallel results by call id and rejects malformed groups without partially recording them', () => {
    const ctx = new ExplorationContext();
    const a = call('a', 'read_source');
    const group = assistant(a, call('b', 'inspect_deck'));
    const left = tool('a', { text: '原文' });
    const right = tool('b', { ok: false, error: '页不存在' });
    expect(() => ctx.record(group, [left])).toThrow();
    expect(() => ctx.record(group, [left, left])).toThrow();
    expect(() => ctx.record(group, [left, tool('c', {})])).toThrow();
    expect(() => ctx.record(assistant(a, a), [left, right])).toThrow();
    expect(() => ctx.record(group, [left, { ...right, role: 'user' }])).toThrow();
    expect(() => ctx.record({ ...group, role: 'user' }, [left, right])).toThrow();
    ctx.record(group, [right, left]);
    expect(ctx.build(input).filter(m => m.role !== 'user')).toEqual([group, left, right]);
  });

  it('folds only superseded snapshots and keeps every result paired, including failures', () => {
    const ctx = new ExplorationContext();
    const view = assistant(call('a', 'inspect_deck'), call('b', 'read_source'));
    const error = tool('b', { ok: false, error: '原文节不存在' });
    ctx.record(view, [tool('a', { page: '已经过期的段落' }), error]);
    const write = assistant(call('c', 'revise_blocks'));
    const result = tool('c', { applied: 1 });
    ctx.record(write, [result]);
    const messages = ctx.build(input);
    expect(messages.slice(-6, -1)).toEqual([
      view, expect.objectContaining({ role: 'tool', toolCallId: 'a', content: expect.stringContaining('stale') }),
      error, write, result,
    ]);
    expect(JSON.stringify(messages)).not.toContain('已经过期的段落');
  });

  it('keeps both canvas observations when every patch was skipped', () => {
    const ctx = new ExplorationContext();
    const view = assistant(call('a', 'measure_layout'), call('b', 'inspect_deck'));
    const results = [tool('a', { ok: true, report: snapshot.report }), tool('b', { data: '刚读到的内容' })];
    ctx.record(view, results);
    const write = assistant(call('c', 'revise_blocks'));
    const skipped = tool('c', { applied: 0, skipped: ['找不到目标块'] });
    ctx.record(write, [skipped]);
    expect(ctx.build(input).filter(m => m.role !== 'user')).toEqual([view, ...results, write, skipped]);
  });

  it('invalidates only reads before a partially applied batch in the same turn', () => {
    const ctx = new ExplorationContext();
    const group = assistant(call('a', 'inspect_deck'), call('b', 'revise_blocks'), call('c', 'inspect_deck'));
    const partial = tool('b', { applied: 1, skipped: ['第二条补丁失败'] });
    const latest = tool('c', { data: '更新后的结果' });
    ctx.record(group, [tool('a', { data: '失效内容' }), partial, latest]);
    expect(ctx.build(input).filter(m => m.role !== 'user')).toEqual([
      group, expect.objectContaining({ toolCallId: 'a', content: expect.stringContaining('stale') }), partial, latest,
    ]);
  });

  it('keeps one copy of each older source, ignoring argument order and unsuccessful reads', () => {
    const ctx = new ExplorationContext();
    for (const [id, args] of [['a', { start: 1, end: 20 }], ['b', { end: 20, start: 1 }]] as const) {
      ctx.record(assistant(call(id, 'read_source', args)), [tool(id, { data: '证据' + id })]);
    }
    ctx.record(assistant(call('c', 'read_source', { start: 1, end: 20 })), [tool('c', { ok: false, error: '网络失败' })]);
    for (const id of ['d', 'e']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, {})]);
    const output = JSON.stringify(ctx.build(input));
    expect(output).toContain('证据b');
    expect(output).not.toContain('证据a');
    expect(output).not.toContain('网络失败');
  });

  it('deduplicates omitted and zero offsets but keeps distinct pages and nested filters', () => {
    const ctx = new ExplorationContext();
    const read = (id: string, args: unknown) => ctx.record(assistant(call(id, 'read_source', args)), [tool(id, { text: id })]);
    ctx.record(assistant(call('o1', 'outline_source')), [tool('o1', { text: '旧大纲' })]);
    ctx.record(assistant(call('o2', 'outline_source', { offset: 0 })), [tool('o2', { text: '新大纲' })]);
    read('旧原文', { unitId: 's0' });
    read('新原文', { offset: 0, unitId: 's0' });
    read('续页', { offset: 6000, unitId: 's0' });
    read('甲旧', { unitId: 's0', filter: { tag: 'a', keys: [1, 2] } });
    read('甲新', { filter: { keys: [1, 2], tag: 'a' }, unitId: 's0' });
    read('乙新', { filter: { keys: [2, 1], tag: 'a' }, unitId: 's0' });
    for (const id of ['d', 'e']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, {})]);
    const text = JSON.stringify(ctx.build(input));
    expect(text).not.toContain('旧大纲');
    expect(text).toContain('新大纲');
    expect(text).not.toContain('旧原文');
    expect(text).not.toContain('甲旧');
    for (const marker of ['新原文', '续页', '甲新', '乙新']) expect(text).toContain(marker);
  });

  it('keeps the longest known prefix of a source page when a later tool result was clipped for budget', () => {
    const ctx = new ExplorationContext();
    const read = (id: string, text: string, hasMore: boolean) => {
      const data = { unitId: 's0', text, offset: 0, hasMore, ...(hasMore && { nextOffset: text.length }) };
      ctx.record(assistant(call(id, 'read_source', { unitId: 's0' })), [tool(id, { ok: true, data })]);
    };
    read('a', '段', true);
    read('b', '段落尾部', false);
    read('c', '段落', true);
    for (const id of ['d', 'e']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, {})]);
    const text = JSON.stringify(ctx.build(input));
    expect(text.match(/段落尾部/g)).toHaveLength(1);
    expect(text).not.toContain('nextOffset');
    read('f', '新内容', true);
    for (const id of ['g', 'h']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, {})]);
    const updated = JSON.stringify(ctx.build(input));
    expect(updated).toContain('新内容');
    expect(updated).not.toContain('段落尾部');
  });

  it('bounds the serialized window, retains the latest complete turn, and leaves reread handles', () => {
    const ctx = new ExplorationContext();
    const text = '"'.repeat(8_000);
    for (let i = 0; i < 6; i++) {
      const id = String(i);
      ctx.record(assistant(call(id, 'read_source', { unitId: 's' + id })), [tool(id, { text })]);
    }
    const page = { ...snapshot.pages[0]!, advice: '大'.repeat(100_000) };
    const out = ctx.build({ ...input, snapshot: { ...snapshot, pages: [page] } });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(64_000);
    expect(out[0]?.content).toContain(input.constraints);
    expect(out.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining(input.todo) });
    expect(out.some(m => m.content?.includes('可重读'))).toBe(true);
    expect(out.filter(m => m.role !== 'user')).toEqual([
      assistant(call('5', 'read_source', { unitId: 's5' })), tool('5', { text }),
    ]);
  });

  it('fails explicitly if an indispensable constraint or the latest group alone exceeds the budget', () => {
    const ctx = new ExplorationContext();
    const huge = 'x'.repeat(65_000);
    expect(() => ctx.build({ ...input, constraints: huge })).toThrow(RangeError);
    ctx.record(assistant(call('z', 'read_source')), [tool('z', { text: huge })]);
    expect(() => ctx.build(input)).toThrow(RangeError);
  });
});

describe('锁定与证据生命周期', () => {
  it('反复压缩后锁定约束仍在首条消息，新素材清理旧工作集与近期原文', () => {
    const ctx = new ExplorationContext();
    const locks = { lockedBlockIds:['keep'], lockedPages:[{ id:'page', pageIndex:0, blockIds:['b'], metricsKey:'key' }] };
    ctx.build({ ...input, ...locks, sourceVersion:'v1' });
    for (let i=0; i<8; i++) {
      const id = 's' + i;
      ctx.record(assistant(call(id,'read_source',{unitId:id})), [
        tool(id, { ok:true, data:{ sourceVersion:'v1', text:'old-evidence-' + '证'.repeat(5600) } }),
      ]);
    }
    const before = ctx.build({ ...input, ...locks, sourceVersion:'v1' });
    expect(before[0]!.content).toContain(JSON.stringify(locks));
    expect(JSON.stringify(before)).toContain('old-evidence-');
    const after = ctx.build({ ...input, ...locks, sourceVersion:'v2' });
    expect(after[0]!.content).toContain(JSON.stringify(locks));
    expect(JSON.stringify(after)).not.toContain('old-evidence-');
  });
  it('只有恢复成功才使旧画布观察过期', () => {
    for (const [action,ok] of [['save',true],['restore',false],['restore',true]] as const) {
      const ctx = new ExplorationContext();
      ctx.record(assistant(call('i','inspect_deck'),call('m','measure_layout')),[
        tool('i',{ok:true}), tool('m',{ok:true}),
      ]);
      ctx.record(assistant(call('c','checkpoint',{action})),[tool('c',{ok})]);
      const old = ctx.build(input).filter(m => m.role === 'tool' && m.toolCallId !== 'c');
      expect(old).toHaveLength(2);
      expect(old.every(m => m.content!.includes('stale'))).toBe(ok && action === 'restore');
    }
  });
});

describe('试排候选的工作集', () => {
  const preview = (id: string, variantId: string) => tool(id, { ok: true, variants: [{ variantId, cardsDelta: -1 }] });
  const fold = (ctx: ExplorationContext) => {
    for (const id of ['r1', 'r2']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, { ok: true })]);
  };
  const text = (ctx: ExplorationContext) => ctx.build(input).map(m => m.content).join('\n');

  it('最近成功的对比表只出现一次，折叠后仍保留，失败的试排不会覆盖它', () => {
    const ctx = new ExplorationContext();
    const prior = preview('a', 'v1_1');
    ctx.record(assistant(call('a', 'preview_variants')), [prior]);
    const before = ctx.build(input);
    ctx.record(assistant(call('b', 'preview_variants')), [preview('b', 'v2_1')]);
    const recent = ctx.build(input);
    expect(recent.find(m => m.toolCallId === 'a')!.content).toContain('stale');
    expect(before.find(m => m.toolCallId === 'a')!.content).toContain('v1_1');
    expect(JSON.stringify(recent)).not.toContain('v1_1');
    expect(JSON.stringify(recent).match(/v2_1/g)).toHaveLength(1);
    ctx.record(assistant(call('c', 'preview_variants')), [tool('c', { ok: false, error: '试排失败' })]);
    fold(ctx);
    const memory = text(ctx);
    expect(memory.match(/v2_1/g)).toHaveLength(1);
    expect(memory).toContain('"cardsDelta":-1');
    expect(memory).not.toContain('v1_1');
  });

  it('同轮乱序回执按调用顺序处理，仅失效写入前的预览和观察', () => {
    const ctx = new ExplorationContext();
    const group = assistant(call('a', 'preview_variants'), call('b', 'inspect_deck'),
      call('c', 'checkpoint', { action: 'apply_variant', variantId: 'v1_1' }),
      call('d', 'measure_layout'), call('e', 'preview_variants'));
    const measured = tool('d', { ok: true, report: snapshot.report });
    const applied = tool('c', { ok: true, applied: 0, settingsChanged: true, canvasVersion: 1 });
    const current = preview('e', 'v2_1');
    ctx.record(group, [current, applied, preview('a', 'v1_1'), measured, tool('b', { ok: true })]);
    expect(ctx.build(input).filter(m => m.role !== 'user')).toEqual([
      group, expect.objectContaining({ toolCallId: 'a', content: expect.stringContaining('stale') }),
      expect.objectContaining({ toolCallId: 'b', content: expect.stringContaining('stale') }), applied, measured, current,
    ]);
    fold(ctx);
    expect(text(ctx)).toContain('v2_1');
    expect(text(ctx)).not.toContain('v1_1');
  });

  it.each([
    ['save', true, false], ['restore', false, false], ['apply_variant', false, false],
    ['restore', true, true], ['apply_variant', true, true],
  ] as const)('checkpoint %s 成功=%s 时，预览和测高结果过期=%s', (action, ok, stale) => {
    const ctx = new ExplorationContext();
    ctx.record(assistant(call('i', 'inspect_deck'), call('m', 'measure_layout'), call('p', 'preview_variants')),
      [tool('i', { ok: true }), tool('m', { ok: true }), preview('p', 'v1_1')]);
    ctx.record(assistant(call('c', 'checkpoint', { action })), [tool('c', { ok })]);
    const old = ctx.build(input).filter(m => m.role === 'tool' && m.toolCallId !== 'c');
    expect(old).toHaveLength(3);
    for (const m of old) expect(m.content!.includes('stale')).toBe(stale);
    fold(ctx);
    expect(text(ctx).includes('stale')).toBe(stale);
    expect(text(ctx).includes('v1_1')).toBe(!stale);
  });

  it('读操作、跳过和无变更保留折叠的候选，画布版本更新或收到过期拒绝后仅保留占位', () => {
    for (const [name, result] of [
      ['revise_blocks', { applied: 1 }], ['revise_cover', { ok: true }], ['split_code', { applied: 1 }],
      ['adjust_settings', { ok: true, changed: false, canvasVersion: 2 }],
      ['checkpoint', { ok: false, code: 'STALE_OBSERVATION' }],
    ] as const) {
      const ctx = new ExplorationContext();
      ctx.record(assistant(call('p', 'preview_variants')), [preview('p', 'v1_1')]);
      fold(ctx);
      ctx.record(assistant(call('a', 'revise_blocks'), call('b', 'adjust_settings')),
        [tool('a', { applied: 0 }), tool('b', { changed: false })]);
      expect(text(ctx)).toContain('v1_1');
      ctx.record(assistant(call('w', name, { action: 'apply_variant' })), [tool('w', result)]);
      expect(text(ctx)).toContain('stale');
      expect(text(ctx)).not.toContain('v1_1');
    }
  });

  it('切换素材清空旧表与旧消息，仅保留过期占位，新试排替换占位', () => {
    const ctx = new ExplorationContext();
    ctx.build({ ...input, sourceVersion: 'v1' });
    ctx.record(assistant(call('p', 'preview_variants', { reason: '旧素材' })), [preview('p', 'v1_1')]);
    const changed = ctx.build({ ...input, sourceVersion: 'v2' });
    expect(changed.every(m => m.role === 'user')).toBe(true);
    expect(JSON.stringify(changed)).not.toMatch(/旧素材|v1_1/);
    expect(JSON.stringify(changed)).toContain('stale');
    ctx.record(assistant(call('n', 'preview_variants')), [preview('n', 'v2_1')]);
    expect(text(ctx)).not.toContain('stale');
    expect(text(ctx)).toContain('v2_1');
  });

  it('同轮读到新版本原文时不能把该轮的旧画布试排放回工作集', () => {
    const ctx = new ExplorationContext();
    ctx.build({ ...input, sourceVersion: 'v1' });
    ctx.record(assistant(call('p', 'preview_variants'), call('s', 'read_source')), [
      tool('s', { ok: true, data: { sourceVersion: 'v2', text: '新版证据' } }), preview('p', 'v1_1'),
    ]);
    expect(text(ctx)).toContain('stale');
    expect(text(ctx)).toContain('新版证据');
    fold(ctx);
    expect(text(ctx)).not.toContain('v1_1');
  });

  it('序列化预算不足时整表折叠，工具配对保留，缩小上下文后能再次取回', () => {
    const ctx = new ExplorationContext();
    ctx.record(assistant(call('p', 'preview_variants')), [
      tool('p', { ok: true, variants: [{ variantId: 'v1_1', changeBrief: '"'.repeat(500) }] }),
    ]);
    fold(ctx);
    const out = ctx.build({ ...input, constraints: '重'.repeat(62_900) });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_EXPLORATION_CHARS);
    expect(JSON.stringify(out)).not.toContain('v1_1');
    expect(out.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['r1', 'r2']);
    expect(text(ctx)).toContain('v1_1');
  });
});

it('同轮存在两版素材时丢弃整个冲突消息组，不能重新引入旧版证据', () => {
  const ctx = new ExplorationContext();
  ctx.record(assistant(call('a','read_source'),call('b','read_source')),[
    tool('a',{ok:true,data:{sourceVersion:'v1',text:'旧版证据'}}),
    tool('b',{ok:true,data:{sourceVersion:'v2',text:'新版证据'}}),
  ]);
  const result = ctx.build({...input,sourceVersion:'v2'});
  expect(result.filter(m => m.role === 'tool' || m.role === 'assistant')).toHaveLength(0);
  expect(JSON.stringify(result)).not.toContain('旧版证据');
});

describe('delegate_review 独立审查工作集', () => {
  const review = (id: string, summary = '审查结论-' + id, issues: unknown[] = []) => tool(id, {
    verdict: issues.length ? 'needs_fix' : 'pass', summary, issues,
    checkedAtCanvasVersion: 3, sourceVersion: 'v1', usage: { promptTokens: 100, completionTokens: 20 },
  });
  const fold = (ctx: ExplorationContext) => {
    for (const id of ['f1', 'f2']) ctx.record(assistant(call(id, 'measure_layout')), [tool(id, { ok: true })]);
  };
  const text = (ctx: ExplorationContext) => ctx.build(input).map(m => m.content).join('\n');

  it('保留最近一次有效审查跨轮折叠，新审查替换旧审查且失败不覆盖', () => {
    const ctx = new ExplorationContext();
    const oldIssue = [{ severity:'major', category:'fact', blockId:'b', claim:'旧问题', evidence:'旧证据', suggestion:'旧建议' }];
    ctx.record(assistant(call('r1', 'delegate_review')), [review('r1', '旧审查结论', oldIssue)]);
    fold(ctx);
    expect(text(ctx)).toContain('旧审查结论');
    expect(text(ctx)).toContain('旧问题');

    ctx.record(assistant(call('r2', 'delegate_review')), [tool('r2', { ok: false, error: '审查失败' })]);
    expect(text(ctx)).toContain('旧审查结论');
    expect(text(ctx)).not.toContain('旧审查结论已过期');

    const newIssue = [{ severity:'major', category:'fact', blockId:'b', claim:'新问题', evidence:'新证据', suggestion:'新建议' }];
    ctx.record(assistant(call('r3', 'delegate_review')), [review('r3', '新审查结论', newIssue)]);
    fold(ctx);
    const memory = text(ctx);
    expect(memory).toContain('新审查结论');
    expect(memory.match(/新审查结论/g)).toHaveLength(1);
    expect(memory).not.toContain('旧审查结论');
    expect(memory).not.toContain('旧问题');
  });

  it('也兼容 { ok, report } 回执形态并保留配对', () => {
    const ctx = new ExplorationContext();
    const group = assistant(call('r', 'delegate_review'));
    const result = tool('r', { ok: true, report: { verdict: 'pass', summary: '包装回执' } });
    ctx.record(group, [result]);
    fold(ctx);
    expect(ctx.build(input).filter(m => m.role === 'assistant' || m.role === 'tool')).toHaveLength(4);
    expect(text(ctx)).toContain('包装回执');
  });

  it.each([
    ['revise_blocks', { applied: 1 }],
    ['revise_cover', { ok: true }],
    ['adjust_settings', { ok: true }],
    ['split_code', { applied: 1 }],
    ['checkpoint', { ok: true, action: 'restore' }],
    ['checkpoint', { ok: true, action: 'apply_variant' }],
  ] as const)('有效画布写入 %s 立即把旧审查折叠为 stale 占位', (name, result) => {
    for (const mode of ['recent', 'folded'] as const) {
      const ctx = new ExplorationContext();
      ctx.record(assistant(call('r', 'delegate_review')), [review('r', '待失效审查')]);
      if (mode === 'folded') fold(ctx);
      const writeGroup = assistant(call('w', name, name === 'checkpoint' ? { action: result.action } : {}));
      const writeResult = tool('w', result);
      ctx.record(writeGroup, [writeResult]);
      const messages = ctx.build(input);
      const reviewTurn = messages.some(m => m.content?.includes('待失效审查'));
      expect(reviewTurn).toBe(false);
      expect(JSON.stringify(messages)).toContain('旧审查结论已过期');
      // 写入组的调用与结果始终配对存在
      expect(messages.some(m => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'w')).toBe(true);
      expect(messages.some(m => m.role === 'tool' && m.toolCallId === 'w')).toBe(true);
    }
  });

  it.each([
    ['revise_blocks', { applied: 0, skipped: ['未命中'] }],
    ['split_code', { applied: 0, skipped: ['切点无效'] }],
    ['revise_cover', { ok: false, error: '失败' }],
    ['adjust_settings', { ok: true, changed: false }],
    ['checkpoint', { ok: true, action: 'save' }],
    ['checkpoint', { ok: false, action: 'restore' }],
    ['checkpoint', { ok: false, action: 'apply_variant' }],
  ] as const)('跳过或失败的操作 %s 不影响审查有效性', (name, result) => {
    const ctx = new ExplorationContext();
    ctx.record(assistant(call('r', 'delegate_review')), [review('r', '仍有效审查')]);
    ctx.record(assistant(call('w', name)), [tool('w', result)]);
    fold(ctx);
    const memory = text(ctx);
    expect(memory).toContain('仍有效审查');
    expect(memory).not.toContain('旧审查结论已过期');
  });

  it('sourceVersion 变化清空旧消息并只保留 stale 占位，新审查替换占位', () => {
    const ctx = new ExplorationContext();
    ctx.build({ ...input, sourceVersion: 'v1' });
    ctx.record(assistant(call('r', 'delegate_review')), [review('r', '旧版本审查')]);
    const changed = ctx.build({ ...input, sourceVersion: 'v2' });
    expect(changed.every(m => m.role === 'user')).toBe(true);
    expect(JSON.stringify(changed)).not.toContain('旧版本审查');
    expect(JSON.stringify(changed)).toContain('旧审查结论已过期');
    ctx.record(assistant(call('n', 'delegate_review')), [review('n', '新版本审查')]);
    const fresh = text(ctx);
    expect(fresh).toContain('新版本审查');
    expect(fresh).not.toContain('旧审查结论已过期');
  });

  it('同轮读取到新版本源码也会使旧审查失效', () => {
    const ctx = new ExplorationContext();
    ctx.build({ ...input, sourceVersion: 'v1' });
    ctx.record(assistant(call('r', 'delegate_review')), [review('r', '旧源码审查')]);
    ctx.record(assistant(call('s', 'read_source')), [
      tool('s', { ok: true, data: { sourceVersion: 'v2', text: '新版源码证据' } }),
    ]);
    const result = ctx.build({ ...input, sourceVersion: 'v2' });
    expect(JSON.stringify(result)).not.toContain('旧源码审查');
    expect(JSON.stringify(result)).toContain('旧审查结论已过期');
    expect(JSON.stringify(result)).toContain('新版源码证据');
  });

  it('同轮乱序回执按调用顺序决定新旧：写入后的审查有效，写入前的审查失效', () => {
    const ctx = new ExplorationContext();
    const group = assistant(
      call('r1', 'delegate_review'),
      call('w', 'revise_blocks'),
      call('r2', 'delegate_review'),
    );
    ctx.record(group, [
      review('r2', '写入后的新审查'),
      tool('w', { applied: 1 }),
      review('r1', '写入前的旧审查'),
    ]);
    const messages = ctx.build(input);
    expect(JSON.stringify(messages)).toContain('写入后的新审查');
    expect(JSON.stringify(messages)).not.toContain('写入前的旧审查');
    expect(messages.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(['r1', 'w', 'r2']);
    expect(messages.find(m => m.toolCallId === 'r1')!.content).toContain('stale');
  });
});

describe('M3.1.1 自动审查记忆与 64K 保底', () => {
  const triggerAReport = {
    verdict: 'needs_fix',
    summary: '触发A退回结论-保留到后续轮',
    issues: [{
      severity: 'critical', category: 'technical_fact', blockId: 'p', sourceLines: [3, 4],
      claim: '触发A问题', evidence: '源码第 3-4 行', suggestion: '补充调用链',
    }],
    checkedAtCanvasVersion: 2, sourceVersion: 'v1',
  };
  const fold = (ctx: ExplorationContext) => {
    for (const id of ['read1', 'read2']) {
      ctx.record(assistant(call(id, 'measure_layout')), [tool(id, { ok: true })]);
    }
  };
  const text = (ctx: ExplorationContext) => ctx.build(input).map(m => m.content).join('\n');

  it('触发 A 外层 ok:false 的 finish 回执仍登记审查，经 2 轮只读保留，改稿后折叠为 stale', () => {
    const ctx = new ExplorationContext();
    const finishGroup = assistant(call('f1', 'finish'));
    const finishResult = tool('f1', { ok: false, reviewTriggered: true, report: triggerAReport, hint: '请核验' });
    ctx.record(finishGroup, [finishResult]);
    fold(ctx);
    const kept = ctx.build(input);
    expect(JSON.stringify(kept)).toContain('触发A退回结论-保留到后续轮');
    expect(JSON.stringify(kept)).toContain('触发A问题');
    const keptCallIds = new Set(kept.flatMap(m => m.toolCalls?.map(t => t.id) ?? []));
    expect(kept.filter(m => m.role === 'tool').every(m => keptCallIds.has(m.toolCallId!))).toBe(true);
    expect(text(ctx).match(/触发A退回结论-保留到后续轮/g)).toHaveLength(1);

    ctx.record(assistant(call('w1', 'revise_blocks')), [tool('w1', { applied: 1 })]);
    const stale = ctx.build(input);
    expect(JSON.stringify(stale)).not.toContain('触发A退回结论-保留到后续轮');
    expect(JSON.stringify(stale)).toContain('旧审查结论已过期');
    expect(stale.some(m => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'w1')).toBe(true);
    expect(stale.some(m => m.role === 'tool' && m.toolCallId === 'w1')).toBe(true);
  });

  it('recordCheckpointReview 独立写入检查点审查：跨只读轮保留、不破坏工具配对，改稿与素材变化均 stale', () => {
    const ctx = new ExplorationContext();
    ctx.build({ ...input, sourceVersion: 'v1' });
    ctx.recordCheckpointReview({
      verdict: 'needs_fix', summary: '触发B检查点结论', issues: [{
        severity: 'major', category: 'fact', blockId: 'b', sourceLines: [1], claim: '检查点问题', evidence: '证据', suggestion: '建议',
      }],
    });
    fold(ctx);
    const kept = ctx.build({ ...input, sourceVersion: 'v1' });
    expect(JSON.stringify(kept)).toContain('触发B检查点结论');
    expect(JSON.stringify(kept)).toContain('检查点问题');
    expect(kept.filter(m => m.role !== 'user')).toHaveLength(4);

    ctx.record(assistant(call('w2', 'revise_blocks')), [tool('w2', { applied: 1 })]);
    expect(JSON.stringify(ctx.build({ ...input, sourceVersion: 'v1' }))).not.toContain('触发B检查点结论');
    expect(JSON.stringify(ctx.build({ ...input, sourceVersion: 'v1' }))).toContain('旧审查结论已过期');

    const ctx2 = new ExplorationContext();
    ctx2.build({ ...input, sourceVersion: 'v1' });
    ctx2.recordCheckpointReview({ verdict: 'needs_fix', summary: '待失效检查点', issues: [] });
    fold(ctx2);
    const changed = ctx2.build({ ...input, sourceVersion: 'v2' });
    expect(JSON.stringify(changed)).not.toContain('待失效检查点');
    expect(JSON.stringify(changed)).toContain('旧审查结论已过期');
  });

  it('64K 极限预算下永驻用户指令保留在首条 pinned，压缩淘汰工具历史与旧源码证据', () => {
    const ctx = new ExplorationContext();
    const directive = '把第 2 页的报错说明改成「仅在超时后重试」，并保留已锁定标题。';
    for (let i = 0; i < 10; i++) {
      const id = 'h' + i;
      ctx.record(assistant(call(id, 'read_source', { unitId: id })), [
        tool(id, { ok: true, data: { text: '历史源码片段-' + id + '-' + '证'.repeat(10_000) } }),
      ]);
    }
    ctx.record(assistant(call('w', 'revise_blocks')), [tool('w', { applied: 1 })]);
    const out = ctx.build({
      ...input, userDirective: directive, constraints: '保留锁定内容', sourceVersion: 'v1',
      snapshot: { ...snapshot, pages: [{ ...snapshot.pages[0]!, advice: '大'.repeat(80_000) }] },
    });
    const serialized = JSON.stringify(out);
    expect(serialized.length).toBeLessThanOrEqual(MAX_EXPLORATION_CHARS);
    expect(out[0]).toMatchObject({ role: 'user' });
    expect(out[0]!.content).toContain(directive);
    expect(out[0]!.content).toContain('用户指令（必须完成，不可忽略）');
    expect(out[0]!.content).toContain('保留锁定内容');
    expect(serialized).not.toContain('历史源码片段-h0');
  });

  it('64K 极限预算下优先保留审查结论，完整 JSON 超限时降级为精简 issues 摘要', () => {
    const ctx = new ExplorationContext();
    ctx.recordCheckpointReview({
      verdict: 'needs_fix',
      summary: '极限预算审查摘要-SURVIVE',
      issues: [{
        severity: 'critical', category: 'technical_fact', blockId: 'block-7', sourceLines: [11, 12],
        claim: '关键错误-CLAIM-START' + '问题'.repeat(12_000),
        evidence: '冗余证据'.repeat(12_000),
        suggestion: '修正建议-SUGGESTION-END' + '建议'.repeat(5_000),
        pageIndex: 2,
      }],
      checkedAtCanvasVersion: 4, sourceVersion: 'v1',
    });
    for (let i = 0; i < 12; i++) {
      const id = 's' + i;
      ctx.record(assistant(call(id, 'read_source', { unitId: id })), [
        tool(id, { ok: true, data: { text: '旧源码证据-' + id + '-' + '证'.repeat(5_000) } }),
      ]);
    }
    const out = ctx.build(input);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(MAX_EXPLORATION_CHARS);
    const serialized = JSON.stringify(out);
    expect(serialized).toContain('极限预算审查摘要-SURVIVE');
    expect(serialized).toContain('关键错误-CLAIM-START');
    expect(serialized).toContain('修正建议-SUGGESTION-END');
    expect(serialized).toContain('block-7');
    expect(serialized).not.toContain('冗余证据冗余证据冗余证据');
  });
});
