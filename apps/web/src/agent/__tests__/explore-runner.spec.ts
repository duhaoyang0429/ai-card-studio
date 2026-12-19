import { describe, expect, it } from 'vitest';
import { defaultDeckSettings, observationPage, type AgentMessage, type AgentRunState, type AgentToolCall,
  type DraftProposal, type LayoutSnapshot } from '@rcs/shared';
import { runAgent, type AgentContext, type RunOptions, type RunnerApi } from '../runner';
import { blockChanges, ExplorationTurn } from '../exploration';

function tool(name: AgentToolCall['name'], args: unknown = {}): AgentToolCall {
  return { id: 'call_' + name, name, args };
}
const finish = tool('finish', { summary: '已核对重试条件' });
const edit = tool('revise_blocks', {
  patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text: '只在超时后重试。' } }],
});

function setup(script: AgentToolCall[][]) {
  const states: AgentRunState[] = [];
  const prompts: AgentMessage[][] = [];
  const phases: (string | undefined)[] = [];
  const draft: DraftProposal = {
    contentType: 'opinion', targetCards: 4, rationale: '', cover: { title: '重试', variant: 'poster' },
    blocks: [{ id: 'p', kind: 'p', text: '任何错误都重试。' }],
  };
  const deck = { ...structuredClone(draft), settings: defaultDeckSettings() };
  const conditions = { overflow: false, thin: false, edits: 0, restores: 0, drafts: 0 };
  const ctx: AgentContext = {
    applyDraft() { conditions.drafts++; },
    checkpoint: () => structuredClone(deck),
    restore() { conditions.restores++; },
    applyPatches({ patches }) {
      Object.assign(deck.blocks[0]!, patches[0]!.block);
      conditions.edits++;
      return { applied: 1, skipped: [] };
    },
    applySettings() {}, applyCover() {},
    onState: s => states.push(s),
    async measure(): Promise<LayoutSnapshot> {
      const overflow = conditions.overflow && !conditions.edits;
      const thin = conditions.thin && conditions.edits > 0;
      const fill = overflow ? 1.2 : thin ? 0.35 : 0.81;
      return {
        report: { totalCards: 4, contentPages: 3, overflowPages: overflow ? [0] : [],
          thinPages: thin ? [0] : [], fills: [fill, 0.9, 0.87], avgFill: 0.82, exceedsPlatformLimit: false,
          withinTarget: true, imagesMin: 0, imagesMax: 0, imagesUsed: 0 },
        pages: [{ index: 0, fill, overflow, blocks: [{ id: 'p', kind: 'p', text: '摘要' }] }],
        unusedImages: [],
      };
    },
  };
  const api: RunnerApi = {
    draft: async () => draft,
    async step(_id, messages, _model, _signal, mode, phase) {
      phases.push(phase);
      expect(mode).toBe('explore');
      prompts.push(messages);
      const calls = script[prompts.length - 1];
      if (!calls) throw new Error('多余的模型请求');
      return { message: { role: 'assistant', toolCalls: calls }, finishReason: 'tool_calls',
        usage: { promptTokens: 105, completionTokens: 20 } };
    },
    observe: async (_id, name) => ({
      ok: true, data: { text: name === 'read_source' ? '证据-TIMEOUT-042' : 's0 重试', offset: 0, hasMore: false },
    }),
  };
  return { prompts, phases, states, conditions, api, deck, ctx,
    run: (options: Partial<RunOptions> = {}) => runAgent(ctx, { deckId: 'd', api, mode: 'explore', ...options }) };
}

describe('P0 编辑窗口与提交约束', () => {
  const writes = () => Array.from({ length: 9 }, (_, i) => [tool('revise_blocks', {
    patches: [{ op: 'replace', blockId: 'p', block: { text: '版本' + i } }],
  })]);
  it('第九轮提示截止，最后一轮提交后才成功', async () => {
    const h = setup([...writes(), [finish]]);
    await h.run();
    expect(h.prompts[8]!.at(-1)!.content).toContain('最后一次改稿');
    expect(h.phases).toEqual([...Array(9).fill('work'), 'commit_only']);
    expect(h.states.at(-1)).toMatchObject({ round: 10, exitStatus: 'completed' });
  });

  it.each(['revise_blocks','revise_cover','adjust_settings','split_code'] as const)('第十轮伪造 %s 不可写', async name => {
    const h = setup([...writes(), [tool(name, edit.args), finish]]);
    await h.run();
    expect(h.conditions.edits).toBe(9);
    expect(h.states.at(-1)).toMatchObject({ exitStatus:'needs_input', note: expect.stringContaining('禁止继续写入') });
    expect(h.states.at(-1)!.telemetry!.finishSummary).toBeUndefined();
  });
  it('关闭保留轮可以继续修改，绝不自动完成', async () => {
    const h = setup([...writes(), [edit]]);
    await h.run({ reserveFinalCommitRound:false });
    expect(h.conditions.edits).toBe(10);
    expect(h.phases.at(-1)).toBe('work');
    expect(h.states.at(-1)?.exitStatus).toBe('budget_exhausted');
  });
  it('第十轮仅查页未提交，或仍有硬错误均保留未完成状态', async () => {
    for (const last of [tool('inspect_deck'), finish]) {
      const h = setup([...writes(), [last]]);
      const measure = h.ctx.measure;
      h.ctx.measure = async () => {
        const snapshot = await measure();
        snapshot.report.exceedsPlatformLimit = true;
        return snapshot;
      };
      await h.run();
      expect(h.states.at(-1)?.exitStatus).toBe(last === finish ? 'needs_input' : 'budget_exhausted');
      expect(h.states.at(-1)?.telemetry?.finishSummary).toBeUndefined();
    }
  });
  it('探索预算默认独立，显式双限取严，累计与分项都可核对', async () => {
    for (const [options, count] of [[{}, 2], [{ maxTotalTokens: 80_000 }, 0],
      [{ maxRevisionTokens:125 }, 1], [{ maxRevisionTokens:300, maxTotalTokens:80_125 }, 1]] as const) {
      const h = setup([[edit], [finish]]);
      const draft = await h.api.draft('d');
      draft.metrics = { latencyMs:20, gapRetries:0, usage:{ promptTokens:79_999, completionTokens:1 } };
      await h.run(options);
      expect(h.prompts.length).toBe(count);
      expect(h.states.at(-1)?.telemetry).toMatchObject({ draftUsage:draft.metrics.usage,
        revisionPromptTokens:105 * count, revisionCompletionTokens:20 * count,
        totalPromptTokens:79_999 + 105 * count, totalCompletionTokens:1 + 20 * count });
    }
  });
  it('批量读取按请求顺序返回，拒绝冲突、空数组、重复和越界页码', async () => {
    const args = [{pageIndexes:[1,0]}, {pageIndex:0,pageIndexes:[0]}, {pageIndexes:[]}, {pageIndexes:[0,0]}, {pageIndexes:[2]}];
    const h = setup([args.map((x,i) => ({ ...tool('inspect_deck',x), id:String(i) })), [finish]]);
    const measure = h.ctx.measure;
    h.ctx.measure = async () => {
      const snapshot = await measure();
      snapshot.pages.push({ ...snapshot.pages[0]!, index:1 });
      return snapshot;
    };
    await h.run();
    const replies = h.prompts[1]!.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content!));
    expect(JSON.parse(replies[0].data.text).pages.map((p:{index:number})=>p.index)).toEqual([1,0]);
    expect(replies.slice(1).every(r=>r.ok === false)).toBe(true);
    expect(h.prompts[1]!.at(-1)?.content).toContain('已查看正文页 1、0');
  });
  it('批量查页按 UTF-16 偏移续读，大页 JSON 拼回后仍完整', async () => {
    const h = setup([[tool('inspect_deck',{pageIndexes:[0]})], [tool('inspect_deck',{pageIndexes:[0]})], [finish]]);
    h.deck.blocks[0]!.text = '测🔎'.repeat(2800);
    const step = h.api.step;
    h.api.step = async (...args) => {
      const res = await step(...args);
      if (h.prompts.length === 2) res.message.toolCalls![0]!.args = {
        pageIndexes:[0], offset: JSON.parse(args[1].at(-2)!.content!).data.nextOffset,
      };
      return res;
    };
    await h.run();
    const text = h.prompts[2]!.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content!).data.text).join('');
    expect(JSON.parse(text).pages[0].blocks[0].text).toBe(h.deck.blocks[0]!.text);
  });
  it('未变化和真实落稿均回传，超限保留变更附近内容和新块 id', async () => {
    const h = setup([[edit],[edit],[finish]]);
    await h.run();
    expect(JSON.parse(h.prompts[1]!.at(-2)!.content!)).toMatchObject({ changed:true, changes:[{
      op:'replace', blockId:'p', before:{text:'任何错误都重试。'}, after:{text:'只在超时后重试。'},
    }] });
    expect(JSON.parse(h.prompts[2]!.at(-2)!.content!)).toMatchObject({ changed:false, changes:[] });
    const long = '长'.repeat(20_000);
    const p = h.deck.blocks[0]!;
    const changes = blockChanges([{ ...p, text: long+'12' }], [{...p,text:long+'17'}, {...p,id:'n0'}]);
    const turn = ExplorationTurn.create([edit]) as ExplorationTurn;
    turn.add(edit, { applied:2, skipped:[], changes });
    const content = turn.replies[0]!.content!;
    expect(content.length).toBeLessThanOrEqual(18_000);
    expect(JSON.parse(content)).toMatchObject({ truncated:true, changes:[
      { blockId:'p', afterPreview:expect.stringContaining('17') }, { newBlockId:'n0' }] });
  });
  it('探索收到工具后如发现用户已隐藏代码，拒绝过期切片', async () => {
    const h = setup([[tool('split_code', {blockId:'p',afterLines:[1]})]]);
    h.deck.blocks[0] = {kind:'code',id:'p',code:'a\nb'};
    const step = h.api.step;
    h.api.step = async (...args) => { Object.assign(h.deck,{disabledBlockIds:['p']}); return step(...args); };
    await h.run();
    expect(h.conditions.restores).toBe(0);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });
  it('初稿等待期间新增装饰时保留手动操作', async () => {
    const h = setup([[finish]]);
    const draft = h.api.draft;
    h.api.draft = async (...args) => {
      Object.assign(h.deck, { overlays:[{id:'emoji',anchor:'p',kind:'emoji',emoji:'📷',x:0,y:0,size:10}] });
      return draft(...args);
    };
    await h.run();
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
    expect(h.conditions.drafts).toBe(0);
  });
  it('版面有页但只有标题与隐藏正文不能提交', async () => {
    const h = setup([[finish],[finish]]);
    h.deck.blocks.unshift({ id:'h', kind:'h2', text:'标题' });
    Object.assign(h.deck,{disabledBlockIds:['p']});
    await h.run();
    expect(h.prompts[1]?.at(-2)?.content).toContain('EMPTY_DECK');
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });
  it.each(['确认前','测高时'])('语义补丁%s改变隐藏状态，不得落盘或覆盖隐藏选择', async when => {
    const image = { id:'pic',origin:'source',url:'photo.png',width:1000,height:700 };
    const insert = tool('revise_blocks',{reason:'配图',patches:[
      { op:'insert',blockId:'p',block:{kind:'image',imageId:image.id} },
    ]});
    const h = setup([[insert]]);
    let committed = false;
    let measured = 0;
    let writes = 0;
    h.ctx.applyPatches = () => {
      writes++;
      h.deck.blocks.push({ id:'new',kind:'image',imageId:image.id });
      return {applied:1,skipped:[]};
    };
    h.ctx.commitTentative = () => { committed = true; };
    h.ctx.restore = cp => { h.deck.blocks = cp.blocks; };
    const measure = h.ctx.measure;
    const hide = () => Object.assign(h.deck,{disabledBlockIds:['p']});
    h.ctx.measure = async () => {
      if (++measured === 2 && when === '测高时') hide();
      return measure();
    };
    await h.run({ source:{ images:new Map([[image.id,image]]), imageUnits:new Map(), markdown:'' },
      semanticConfirm:async () => { if (when === '确认前') hide(); return 'confirm'; } });
    expect(writes).toBe(when === '确认前' ? 0 : 1);
    expect(committed).toBe(false);
    expect(h.deck.blocks).toHaveLength(1);
    expect(h.ctx.checkpoint().disabledBlockIds).toEqual(['p']);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });
});

describe('探索修版的模型往返', () => {
  it('排版合格也可核对内容，连续查三轮再改稿，分数稍差不能撤销正文修正', async () => {
    const h = setup([[tool('outline_source')], [tool('read_source', { unitId: 's0' })],
      [tool('inspect_deck', { pageIndex: 0 })], [edit], [finish]]);
    h.conditions.thin = true;
    await h.run();
    expect(h.prompts).toHaveLength(5);
    const fourth = h.prompts[3]!;
    expect(fourth.some(m => m.role === 'tool' && m.toolCallId === 'call_read_source' && m.content?.includes('TIMEOUT-042'))).toBe(true);
    expect(fourth.some(m => m.role === 'tool' && m.content?.includes('任何错误都重试'))).toBe(true);
    expect(h.conditions.restores).toBe(0);
    expect(h.deck.blocks[0]!.text).toBe('只在超时后重试。');
    expect(h.states.at(-1)).toMatchObject({ exitStatus: 'completed', telemetry: { finishSummary: '已核对重试条件' } });
  });

  it('超出可用版面会拒绝 finish 并把错误发回模型，修复后才能结束', async () => {
    const h = setup([[finish], [edit], [finish]]);
    h.conditions.overflow = true;
    await h.run();
    expect(h.prompts[1]?.some(m => m.role === 'tool' && m.content?.includes('CONTENT_CLIPPED'))).toBe(true);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
    expect(h.conditions.edits).toBe(1);
  });

  it('同轮 finish 和修改不得用旧稿验收或沿用旧摘要', async () => {
    const h = setup([[finish, edit], [tool('finish', { summary: '复核了改后的稿件' })]]);
    h.conditions.overflow = true;
    await h.run();
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.telemetry?.finishSummary).toBe('复核了改后的稿件');
  });

  it('用户取消远程阅读后不再写入，也不再请求下一轮', async () => {
    const h = setup([[tool('outline_source'), edit]]);
    const controller = new AbortController();
    h.api.observe = async () => { controller.abort(); return { ok: false, error: 'cancelled' }; };
    await h.run({ signal: controller.signal });
    expect(h.prompts).toHaveLength(1);
    expect(h.conditions.edits).toBe(0);
    expect(h.states.some(s => s.exitStatus === 'completed')).toBe(false);
  });

  it('耗尽预算时保留当前稿并明确标记未完成', async () => {
    const h = setup([[tool('outline_source')]]);
    await h.run({ maxTotalTokens: 100 });
    expect(h.states.at(-1)?.exitStatus).toBe('budget_exhausted');
  });

  it('无进展的重复读取会停，不消耗全部轮次', async () => {
    const h = setup(Array.from({length: 12}, () => [tool('outline_source')]));
    await h.run();
    expect(h.prompts.length).toBeLessThan(6);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it('同轮读取超出额度时仍逐条配对，已截短的结果可无损续读', async () => {
    const calls = Array.from({ length: 4 }, (_, i) => ({
      ...tool('read_source', { unitId: 's' + i }), id: 'read' + i,
    }));
    const h = setup([calls, [finish]]);
    const source = '中🔍'.repeat(2000);
    h.api.observe = async (_id, _name, args) => observationPage(source, 0, (args as { unitId: string }).unitId);
    await h.run();
    const results = h.prompts[1]!.filter(m => m.role === 'tool');
    expect(results.map(r => r.toolCallId)).toEqual(calls.map(c => c.id));
    expect(results.reduce((total, r) => total + r.content!.length, 0)).toBeLessThanOrEqual(18_000);
    const third = JSON.parse(results[2]!.content!).data;
    expect(third.hasMore).toBe(true);
    const next = observationPage(source, third.nextOffset);
    expect(next.ok && third.text + next.data.text).toBe(source);
  });

  it('等待初稿时稿件已改变，不应用过期初稿', async () => {
    const h = setup([[finish]]);
    const draft = h.api.draft;
    h.api.draft = async (...args) => {
      h.deck.blocks[0]!.text = '新稿';
      return draft(...args);
    };
    await h.run();
    expect(h.conditions.drafts).toBe(0);
    expect(h.prompts).toHaveLength(0);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it('等待模型时手改正文，不应用返回的旧补丁', async () => {
    const h = setup([[edit], [finish]]);
    const step = h.api.step;
    h.api.step = async (...args) => {
      h.deck.blocks[0]!.text = '手改';
      return step(...args);
    };
    await h.run();
    expect(h.conditions.edits).toBe(0);
    expect(h.deck.blocks[0]!.text).toBe('手改');
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it('同轮两个工具之间测高时手改，不继续执行下一条旧补丁', async () => {
    const h = setup([[tool('measure_layout'), edit], [finish]]);
    const measure = h.ctx.measure;
    h.ctx.measure = async () => {
      if (h.prompts.length) h.deck.blocks[0]!.text = '手改';
      return measure();
    };
    await h.run();
    expect(h.conditions.edits).toBe(0);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it('连续两次带溢出申请完成时保留当前稿，不报告成功', async () => {
    const h = setup([[finish], [finish]]);
    h.conditions.overflow = true;
    await h.run();
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
    expect(h.states.at(-1)?.telemetry?.finishSummary).toBeUndefined();
  });

  it('最新状态放在完整的工具消息组之后，保留被拒绝的写入原因', async () => {
    const invalid = tool('revise_blocks', { patches: [{ op: 'setBreak', blockId: 'p', hint: 'join' }] });
    const h = setup([[tool('inspect_deck', { pageIndex: 0 })], [invalid], [finish]]);
    await h.run();
    const last = h.prompts.at(-1)!;
    expect(last.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('当前画布') });
    expect(last.at(-2)).toMatchObject({ role: 'tool', content: expect.stringContaining('正文首块没有上一页') });
    expect(last.at(-4)?.content).toContain('任何错误都重试');
    expect(h.conditions.edits).toBe(0);
  });

  it('finish 参数 JSON 截断时优先回传解析错误，允许下一轮重试', async () => {
    const h = setup([[{ ...tool('finish'), parseError: 'invalid JSON' }], [finish]]);
    await h.run();
    const reply = h.prompts[1]!.find(m => m.role === 'tool')!;
    expect(reply.content).toContain('不是完整的 JSON');
    expect(reply.content).not.toContain('补丁');
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it.each([
    ['重复 ID', [edit, edit]],
    ['空白 ID', [edit, { ...finish, id: '   ' }]],
    ['超过数量上限', [edit, ...Array.from({length: 8}, (_, i) => ({ ...tool('inspect_deck'), id: String(i) }))]],
  ] as const)('工具组%s时先拒绝整轮，不写入，直接返回 failed', async (_, calls) => {
    const h = setup([[...calls]]);
    await h.run();
    expect(h.conditions.edits).toBe(0);
    expect(h.states.at(-1)).toMatchObject({ phase: 'failed', exitStatus: 'failed', round: 1 });
    expect(h.states.at(-1)?.telemetry?.totalCompletionTokens).toBe(20);
  });

  it('不可压缩的消息组超限时明确失败，不再请求下一轮', async () => {
    const h = setup([[tool('inspect_deck', { unexpected: 'x'.repeat(65_000) })]]);
    await h.run();
    expect(h.prompts).toHaveLength(1);
    expect(h.states.at(-1)).toMatchObject({ phase: 'failed', exitStatus: 'failed',
      note: expect.stringContaining('上下文预算') });
  });

  it('告诉模型已经取回的原文范围和看过的页，改稿后清空页记录，保留原文记录', async () => {
    const h = setup([[tool('read_source', { unitId: 's1' })], [tool('inspect_deck', { pageIndex: 0 })],
      [edit], [finish]]);
    h.api.observe = async () => observationPage('中'.repeat(6500), 0, 's1');
    await h.run();
    const before = h.prompts[2]!.at(-1)!.content!;
    expect(before).toContain('第 3/10 轮');
    expect(before).toContain('s1[0,6000)');
    expect(before).toContain('已查看正文页 0');
    const after = h.prompts[3]!.at(-1)!.content!;
    expect(after).toContain('s1[0,6000)');
    expect(after).not.toContain('已查看正文页 0');
  });

  it('回复达到长度上限时整轮不执行，不把截断的补丁传回模型，只允许一次精简重试', async () => {
    for (const recover of [true, false]) {
      const h = setup([[edit], [recover ? finish : edit]]);
      const step = h.api.step;
      h.api.step = async (...args) => {
        const r = await step(...args);
        return h.prompts.length === 1 || !recover ? { ...r, finishReason: 'length' } : r;
      };
      await h.run();
      expect(h.conditions.edits).toBe(0);
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]!.at(-1)?.content).toContain('被截断');
      expect(h.prompts[1]!.some(m => m.role !== 'user')).toBe(false);
      expect(h.states.at(-1)?.exitStatus).toBe(recover ? 'completed' : 'failed');
      expect(h.states.at(-1)?.telemetry?.rounds).toHaveLength(2);
    }
  });
});
