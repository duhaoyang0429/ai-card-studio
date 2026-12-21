import { describe, expect, it, vi } from 'vitest';
import { buildArticleIndex, metricsKeyOfSettings, defaultDeckSettings, observationPage, type AgentMessage, type AgentRunState, type AgentToolCall,
  type AgentTokenUsage, type CardBlock, type DraftProposal, type LayoutPage, type LayoutSnapshot, type PreviewVariantsArgs, type ReviewReport,
  type SourceArticle, takeAiSnapshot } from '@rcs/shared';
import { runAgent, type AgentContext, type DeckCheckpoint, type RunOptions, type RunnerApi } from '../runner';
import { blockChanges, ExplorationTurn } from '../exploration';
import { TrialQueue, type TrialMeasureRequest } from '../useAgent';
import { createDeckEditor } from '../../editor/useDeckEditor';
import type { CodeReviewCanvasInput } from '../../api/endpoints';

function tool(name: AgentToolCall['name'], args: unknown = {}): AgentToolCall {
  return { id: 'call_' + name, name, args };
}
const finish = tool('finish', { summary: '已核对重试条件' });
const edit = tool('revise_blocks', {
  patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text: '只在超时后重试。' } }],
});

function setup(script: AgentToolCall[][], usageByRound: AgentTokenUsage[] = []) {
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
    previewCandidate: async next => ({
      pages:[rawPage(next.blocks.map(b => b.id))], snapshot:await ctx.measure(),
    }),
    commitCandidate(_, next) {
      Object.assign(deck,next);
      conditions.edits++;
      return true;
    },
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
        usage: usageByRound[prompts.length - 1] ?? { promptTokens: 105, completionTokens: 20 } };
    },
    observe: async (_id, name, args) => ({
      ok: true, data: {
        ...(name === 'read_source' ? { unitId: (args as { unitId?: string })?.unitId ?? 's0' } : {}),
        text: name === 'read_source' ? '证据-TIMEOUT-042' : 's0 重试', offset: 0, hasMore: false,
      },
    }),
  };
  return { prompts, phases, states, conditions, api, deck, ctx,
    run: (options: Partial<RunOptions> = {}) => runAgent(ctx, { deckId: 'd', api, mode: 'explore', ...options }) };
}

const writes = (count = 9) => Array.from({ length: count }, (_, i) => [tool('revise_blocks', {
  patches: [{ op: 'replace', blockId: 'p', block: { text: '版本' + i } }],
})]);

describe('M2-P0 动态预算与收敛信号', () => {
  // 第 7 轮前剩 24,500，第 8 轮前剩 13,500，须计入上轮的输出用量。
  const simulatedUsage = [8_800, 8_800, 8_800, 8_800, 8_800, 11_500, 11_000, 10_500]
    .map(tokens => ({ promptTokens: tokens - 1_000, completionTokens: 1_000 }));
  const warning = '剩余额度即将进入最终提交轮，请在本轮完成最后修改';
  const convergence = '当前硬校验与版面指标已全部达标';

  it('重放 M1 站点稿用量，余额 5,025 时第 8 轮从继续查页改为单独提交', async () => {
    // 2026-12-20T07-18-20-647Z 的 generated-explore / station-pages。只复用用量，改稿及动态提交均由桩模拟。
    const history = ([
      [6_213, 91], [10_774, 25], [11_482, 308], [11_149, 24], [11_986, 378], [11_158, 175], [11_177, 35],
    ] as const).map(([promptTokens, completionTokens]) => ({ promptTokens, completionTokens }));
    const m1 = setup([...writes(7), [tool('inspect_deck')]], [...history, { promptTokens: 11_078, completionTokens: 26 }]);
    await m1.run({ enableDynamicBudget: false });
    expect(m1.phases).toEqual(Array(8).fill('work'));
    expect(m1.states.at(-1)).toMatchObject({ round: 8, exitStatus: 'budget_exhausted' });

    const h = setup([...writes(7), [finish]], [...history, { promptTokens: 4_950, completionTokens: 50 }]);
    await h.run();
    expect(h.phases).toEqual([...Array(7).fill('work'), 'commit_only']);
    expect(h.states.at(-1)).toMatchObject({ round: 8, exitStatus: 'completed' });
    const usage = h.states.at(-1)!.telemetry!;
    expect(usage.revisionPromptTokens! + usage.revisionCompletionTokens!).toBe(79_975);
  });

  it('第 7 轮预告并允许改稿，第 8 轮提前保留提交机会，单独 finish 时累计 77,000 Token', async () => {
    const h = setup([...writes(7), [finish]], simulatedUsage);
    await h.run();
    expect(h.phases).toEqual([...Array(7).fill('work'), 'commit_only']);
    expect(h.prompts[5]!.at(-1)?.content).not.toContain(warning);
    expect(h.prompts[6]!.at(-1)?.content).toContain(warning);
    expect(h.prompts[7]!.at(-1)?.content).not.toContain(warning);
    expect(h.prompts[7]!.at(-1)?.content).toContain('剩余修版额度已接近上限，本轮为最终提交轮，请核对当前画布并单独调用 finish');
    expect(h.conditions.edits).toBe(7);
    expect(h.states.at(-1)).toMatchObject({ round: 8, exitStatus: 'completed', telemetry: {
      revisionPromptTokens: 69_000, revisionCompletionTokens: 8_000, finishSummary: '已核对重试条件',
    } });
  });

  it('提前提交轮同样拒绝伪造写入，不接受同轮 finish', async () => {
    const h = setup([...writes(7), [edit, finish]], simulatedUsage);
    await h.run();
    expect(h.conditions.edits).toBe(7);
    expect(h.states.at(-1)).toMatchObject({ round: 8, exitStatus: 'needs_input', note: expect.stringContaining('禁止继续写入') });
    expect(h.states.at(-1)?.telemetry?.finishSummary).toBeUndefined();
  });

  it('提前提交轮仅查页，即便用量很少也不重新开放写入', async () => {
    const h = setup([...writes(7), [tool('inspect_deck')]], simulatedUsage.slice(0, 7));
    await h.run();
    expect(h.phases).toEqual([...Array(7).fill('work'), 'commit_only']);
    expect(h.states.at(-1)).toMatchObject({ round: 8, exitStatus: 'budget_exhausted' });
    expect(h.states.at(-1)?.telemetry?.finishSummary).toBeUndefined();
  });

  it('无历史用量时按一万估算，提前提交仍须通过硬校验', async () => {
    const h = setup([[finish]]);
    h.conditions.overflow = true;
    await h.run({ maxRevisionTokens: 12_500 });
    expect(h.phases).toEqual(['commit_only']);
    expect(h.prompts[0]!.at(-1)?.content).not.toContain(convergence);
    expect(h.states.at(-1)).toMatchObject({ exitStatus: 'needs_input', note: expect.stringContaining('CONTENT_CLIPPED') });
  });

  it.each([
    [12_502, 'commit_only', false],
    [12_503, 'work', true],
    [22_503, 'work', true],
    [22_504, 'work', false],
  ] as const)('上轮用量 10,001，余额 %i 时按向上取整后的边界判断阶段与预告', async (remaining, phase, warn) => {
    const h = setup([[edit], [finish]], [{ promptTokens: 10_000, completionTokens: 1 }]);
    await h.run({ maxRevisionTokens: 10_001 + remaining });
    expect(h.phases[1]).toBe(phase);
    expect(h.prompts[1]!.at(-1)?.content?.includes(warning)).toBe(warn);
  });

  it('关闭动态预算恢复 M1，第 8、9 轮允许写入，仅第 10 轮保留提交', async () => {
    const h = setup([...writes(), [finish]], simulatedUsage);
    await h.run({ enableDynamicBudget: false });
    expect(h.phases).toEqual([...Array(9).fill('work'), 'commit_only']);
    expect(h.conditions.edits).toBe(9);
    expect(h.prompts[6]!.at(-1)?.content).not.toContain(warning);
    expect(h.prompts[7]!.at(-1)?.content).not.toContain(convergence);
    expect(h.prompts[8]!.at(-1)?.content).toContain('最后一次改稿机会，第 10 轮仅核验并提交 finish');
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('关闭保留轮后余额很低也能改稿，触及硬预算后不再发起请求', async () => {
    const h = setup([[edit]]);
    await h.run({ reserveFinalCommitRound: false, maxRevisionTokens: 125 });
    expect(h.phases).toEqual(['work']);
    expect(h.conditions.edits).toBe(1);
    expect(h.prompts[0]!.at(-1)?.content).not.toContain(warning);
    expect(h.states.at(-1)?.exitStatus).toBe('budget_exhausted');
  });

  it('达标时在待办首行建议核实事实后早收，仍可改稿，出现偏空页后撤下提示', async () => {
    const h = setup([[tool('read_source', { unitId: 's0' })], [edit], [finish]]);
    h.deck.blocks[0]!.text = '任何错误都重试，完美。';
    h.conditions.thin = true;
    await h.run();
    expect(h.prompts[0]!.at(-1)?.content).toContain('禁用词');
    expect(h.prompts[0]!.at(-1)?.content).not.toContain(convergence);
    const firstLine = h.prompts[1]!.at(-1)?.content?.split('待办：').at(-1)?.split('\n')[0];
    expect(firstLine).toContain(convergence + '；如已核对关键事实无遗漏，请本轮直接单独调用 finish，避免无意义微调消耗预算');
    expect(h.conditions.edits).toBe(1);
    expect(h.prompts[2]!.at(-1)?.content).not.toContain(convergence);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('估算包含截断轮的用量，若重试已进入提交轮就不能再提示修改单块', async () => {
    const h = setup([[edit], [finish]], [{ promptTokens: 7_808, completionTokens: 8_192 }]);
    const step = h.api.step;
    h.api.step = async (...args) => {
      const res = await step(...args);
      return h.prompts.length === 1 ? { ...res, finishReason: 'length' } : res;
    };
    await h.run({ maxRevisionTokens: 36_000 });
    expect(h.phases).toEqual(['work', 'commit_only']);
    expect(h.prompts[1]!.at(-1)?.content).toContain('不得补写');
    expect(h.prompts[1]!.at(-1)?.content).not.toContain('仅允许修改单个块');
    expect(h.conditions.edits).toBe(0);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it.each([
    ['工具调用', true, [edit], undefined, true],
    ['无工具且未报告推理用量', true, [], undefined, true],
    ['推理只占部分输出', true, [], 8_191, true],
    ['推理耗尽输出', true, [], 8_192, false],
    ['M1 工具调用', false, [edit], undefined, false],
  ] as const)('length 截断（%s）按推理用量判断是否单块降级，重试后撤下提示', async (_, enableDynamicBudget, calls, reasoningTokens, degrade) => {
    const h = setup([[...calls], [edit], [finish]], [{ promptTokens: 1_000, completionTokens: 8_192, reasoningTokens }]);
    const step = h.api.step;
    h.api.step = async (...args) => {
      const res = await step(...args);
      return h.prompts.length === 1 ? { ...res, finishReason: 'length' } : res;
    };
    await h.run({ enableDynamicBudget });
    const retry = h.prompts[1]!.at(-1)?.content;
    expect(retry).toContain('被截断');
    if (degrade) expect(retry).toMatch(/仅允许修改单个块（最多 1[~～]2 条精简补丁），避免整页重写或一次提交多块大文本/);
    else {
      expect(retry).toContain('本轮请只提交一项简短操作');
      expect(retry).not.toContain('仅允许修改单个块');
    }
    expect(h.prompts[2]!.at(-1)?.content).not.toContain('仅允许修改单个块');
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });
});

describe('P0 编辑窗口与提交约束', () => {
  it('第九轮提示截止，最后一轮提交后才成功', async () => {
    const h = setup([...writes(), [finish]]);
    await h.run();
    expect(h.prompts[8]!.at(-1)!.content).toContain('最后一次改稿');
    expect(h.phases).toEqual([...Array(9).fill('work'), 'commit_only']);
    expect(h.states.at(-1)).toMatchObject({ round: 10, exitStatus: 'completed' });
  });

  it.each(['revise_blocks','revise_cover','adjust_settings','split_code','checkpoint'] as const)('第十轮伪造 %s 不可写', async name => {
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
    expect(h.prompts[0]!.at(-1)?.content).not.toContain('当前硬校验与版面指标已全部达标');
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
    // 旧模式在测高时已有一次临时写入，候选试排现在要求正式稿连临时写入也没有。
    expect(writes).toBe(0);
    expect(h.conditions.edits).toBe(0);
    expect(measured).toBe(2);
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

function rawPage(blockIds:string[], index=0): LayoutPage {
  return { index, blockIds, section:'', continued:false, fill:0.8, overflow:false };
}

function guarded(script:AgentToolCall[][]) {
  const h = setup(script);
  const deck:DeckCheckpoint = h.deck;
  h.ctx.userEditSeq = () => 0;
  h.ctx.currentPages = () => [rawPage(deck.blocks.map(b => b.id))];
  const reply = (round:number) => JSON.parse(h.prompts[round]!.at(-2)!.content!);
  const lock = (blockIds:string[]) => {
    deck.lockedPages = [{id:'first', pageIndex:0, blockIds, metricsKey:metricsKeyOfSettings(deck.settings)}];
  };
  return { ...h, deck, reply, lock };
}

const save = tool('checkpoint',{action:'save',label:'原稿'});
const restore = tool('checkpoint',{action:'restore',checkpointId:'cp_1'});

describe('M2-P0 批量试排与句柄提交', () => {
  const preview = (candidates: PreviewVariantsArgs['candidates'], includeSplitMerge = false) =>
    tool('preview_variants', { reason:'离线对比', candidates, includeSplitMerge });
  const apply = (variantId = 'v1_1') => tool('checkpoint', { action:'apply_variant', variantId });
  const rewrite = { label:'改一段', patches:[{ op:'replace' as const, blockId:'p', block:{ kind:'p' as const, text:'仅超时重试。' } }] };
  const font = { label:'调字号', settings:{ fontSize:38 } };

  it('三种方案均从同一底稿出发，不触发保存、撤销或 AI 快照更新，模型仅收到紧凑表', async () => {
    const h = guarded([[preview([rewrite, font, { ...rewrite, ...font, label:'组合' }])], [finish]]);
    h.deck.aiSnapshot = takeAiSnapshot(h.deck.cover, h.deck.blocks);
    const editor = createDeckEditor({ ...h.deck, id:'d', articleId:'a', contentType:'opinion', version:7,
      status:'ready', disabledBlockIds:[], overlays:[], lockedBlockIds:[], lockedPages:[], createdAt:'', updatedAt:'' },
    vi.fn(), () => null);
    const initial = structuredClone(editor.snapshot().deck);
    const changed = vi.fn();
    editor.subscribe(changed);
    const unmount = editor.mount();
    const trials: DeckCheckpoint[] = [];
    h.ctx.checkpoint = () => editor.snapshot().deck;
    h.ctx.commitCandidate = vi.fn((_, next:DeckCheckpoint) => {
      editor.updateAgentDeck(prev => ({ ...prev, ...next }));
      return true;
    });
    h.ctx.previewCandidate = async next => {
      trials.push(next);
      return { pages:[rawPage(['p'])], snapshot:await h.ctx.measure() };
    };
    try { await h.run(); } finally { unmount(); }
    expect(trials.map(t => [t.blocks[0]?.text,t.settings.fontSize])).toEqual([
      ['仅超时重试。',initial.settings.fontSize], ['任何错误都重试。',38], ['仅超时重试。',38],
    ]);
    const table = h.reply(1);
    expect(table.variants).toHaveLength(3);
    expect(table.variants[0]).toMatchObject({ variantId:'v1_1', label:'改一段', source:'patches', cards:4,
      cardsDelta:0, overflowPages:[], thinPages:[], minFill:0.81, avgFill:0.82, layoutHealthy:true, lockOk:true, codeOk:true });
    expect(JSON.stringify(table).length).toBeLessThanOrEqual(3_000);
    expect(JSON.stringify(table)).not.toMatch(/"(snapshot|pages|blocks|report|aiSnapshot|settings)"|仅超时重试/);
    expect(h.prompts[1]![0]?.content).toContain('canvasVersion=0');
    expect(h.ctx.commitCandidate).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(editor.snapshot()).toEqual({ deck:initial, saveState:'saved', userEditSeq:0, canUndo:false, canRedo:false });
    expect(h.conditions).toMatchObject({ edits:0, restores:0 });
  });

  it('保存试排时的实际 ID 和清洗结果，只提交一次，重新测量并废弃全部旧观察', async () => {
    const candidate = { label:'补一句', patches:[{ op:'insert' as const, blockId:'p',
      block:{ kind:'p' as const, text:'  已核实的条件。  ' } }], settings:{ fontSize:38 } };
    const h = guarded([[tool('inspect_deck'), tool('measure_layout'), preview([candidate])], [apply()], [apply()], [finish]]);
    const seen: DeckCheckpoint[] = [];
    const original = h.ctx.previewCandidate!;
    h.ctx.previewCandidate = async (next, signal) => {
      seen.push(structuredClone(next));
      return original(next, signal);
    };
    const measure = h.ctx.measure;
    h.ctx.measure = async () => {
      const snap = await measure();
      if (h.conditions.edits) snap.report.avgFill = 0.93;
      return snap;
    };
    await h.run();
    expect(seen).toHaveLength(2);
    expect(h.deck.blocks).toEqual(seen[0]?.blocks);
    expect(h.deck.blocks).toEqual(seen[1]?.blocks);
    expect(h.deck.settings.fontSize).toBe(38);
    expect(h.reply(2)).toMatchObject({ ok:true, action:'apply_variant', variantId:'v1_1', canvasVersion:1,
      settingsChanged:true, changed:true, report:{avgFill:0.93},
      changes:[{ op:'insert', newBlockId:'n0', after:{ text:'已核实的条件。' } }] });
    const old = h.prompts[2]!.filter(m => m.role === 'tool').slice(0, 3);
    expect(old).toHaveLength(3);
    expect(old.every(m => JSON.parse(m.content!).status === 'stale')).toBe(true);
    expect(h.reply(3).code).toBe('STALE_OBSERVATION');
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('拆分过的受保护代码在应用候选后仍按同一组检查，篡改不能成为新基准', async () => {
    const split = tool('split_code', { blockId:'p', afterLines:[1] });
    const corrupt = { label:'篡改首行', patches:[{ op:'replace' as const, blockId:'p', block:{ code:'bad\n' } }] };
    const h = guarded([[split], [preview([font])], [apply()], [preview([corrupt])], [apply('v2_1')], [finish]]);
    h.deck.blocks = [{ id:'p', kind:'code', code:'a\nb\nc', lang:'ts' }];
    await h.run({ codeFidelity:'verbatim_full' });
    expect(h.reply(3)).toMatchObject({ ok:true, changes:[], settingsChanged:true, canvasVersion:2 });
    expect(h.reply(4).variants[0]).toMatchObject({ lockOk:true, codeOk:false, blockedReason:expect.stringContaining('CODE_FIDELITY') });
    expect(h.reply(5).code).toBe('CODE_FIDELITY');
    expect(h.deck.blocks.map(b => b.code)).toEqual(['a\n','b\nc']);
    expect(h.conditions.edits).toBe(2);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it.each(['内容锁','页面锁'])('违反%s的候选标红，强行应用不得写入', async kind => {
    const content = kind === '内容锁';
    const h = guarded([[preview([content ? rewrite : font])], [apply()], [finish]]);
    if (content) h.deck.lockedBlockIds = ['p'];
    else h.lock(['p']);
    const before = structuredClone(h.deck);
    const measure = vi.fn(h.ctx.previewCandidate!);
    h.ctx.previewCandidate = measure;
    await h.run();
    const code = content ? 'LOCKED_CONTENT_VIOLATION' : 'LOCKED_PAGE_VIOLATION';
    expect(h.reply(1).variants[0]).toMatchObject({ lockOk:false, blockedReason:expect.stringContaining(code) });
    expect(h.reply(2).code).toBe(code);
    expect(measure).toHaveBeenCalledTimes(content ? 0 : 1);
    expect(h.conditions.edits).toBe(0);
    expect(h.deck).toEqual(before);
  });

  it('申请应用时重新离屏验锁，不能直接相信第一次试排的通过标志', async () => {
    const h = guarded([[preview([rewrite])], [apply()], [finish]]);
    h.deck.blocks.push({ id:'q', kind:'p', text:'第二页' });
    h.lock(['q']);
    h.ctx.currentPages = () => [rawPage(['p']), rawPage(['q'],1)];
    let count = 0;
    h.ctx.previewCandidate = async () => ({ snapshot:await h.ctx.measure(),
      pages:++count === 1 ? h.ctx.currentPages!() : [rawPage(['p','q'])] });
    await h.run();
    expect(h.reply(1).variants[0].lockOk).toBe(true);
    expect(h.reply(2).code).toBe('LOCKED_PAGE_VIOLATION');
    expect(h.conditions.edits).toBe(0);
  });

  it.each(['仅编辑序号','手改','加锁','素材','二次测量'])('试排后%s变更，拒绝提交旧句柄', async kind => {
    const h = guarded([[preview([rewrite])], [apply()]]);
    let seq = 0, version = 'a';
    h.ctx.userEditSeq = () => seq;
    h.ctx.sourceVersion = () => version;
    const step = h.api.step;
    h.api.step = async (...args) => {
      if (h.prompts.length === 1) {
        if (kind === '仅编辑序号') seq++;
        if (kind === '手改') h.deck.blocks[0]!.text = '用户输入';
        if (kind === '加锁') h.lock(['p']);
        if (kind === '素材') version = 'b';
      }
      return step(...args);
    };
    const trial = h.ctx.previewCandidate!;
    h.ctx.previewCandidate = async (...args) => {
      if (kind === '二次测量' && h.prompts.length === 2) seq++;
      return trial(...args);
    };
    const onDecision = vi.fn();
    await h.run({ onDecision });
    expect(onDecision).toHaveBeenCalledWith(expect.objectContaining({ status:'blocked', reason:'STALE_OBSERVATION', changed:false }));
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
    expect(h.conditions.edits).toBe(0);
    expect(h.deck.blocks[0]!.text).toBe(kind === '手改' ? '用户输入' : '任何错误都重试。');
  });

  it.each(['覆盖旧批次','普通写入','恢复检查点'])('%s之后旧编号失效', async kind => {
    const next = kind === '覆盖旧批次' ? preview([font]) : kind === '普通写入' ? edit :
      tool('checkpoint', { action:'restore', checkpointId:'cp_initial' });
    const h = guarded([[preview([rewrite])], [next], [apply()], [finish]]);
    await h.run();
    expect(h.reply(3).code).toBe('STALE_OBSERVATION');
    expect(h.conditions.edits).toBe(kind === '覆盖旧批次' ? 0 : 1);
  });

  it('开关关闭时拒绝伪造试排和句柄，仍允许正常保存检查点', async () => {
    const h = guarded([[preview([rewrite])], [apply()], [save], [finish]]);
    const step = vi.fn(h.api.step);
    h.api.step = step;
    await h.run({ enablePreviewVariants:false });
    expect(step.mock.calls.every(args => args[6] === false)).toBe(true);
    expect(h.reply(1).code).toBe('VARIANTS_DISABLED');
    expect(h.reply(2).code).toBe('VARIANTS_DISABLED');
    expect(h.reply(3)).toMatchObject({ ok:true, canvasVersion:0 });
    expect(h.conditions.edits).toBe(0);
  });

  it.each([preview([rewrite]), apply()])('提交轮屏蔽 $name', async call => {
    const h = guarded([[call]]);
    await h.run({ maxRevisionTokens:10_000 });
    expect(h.states.at(-1)).toMatchObject({ exitStatus:'needs_input', note:expect.stringContaining('禁止继续写入') });
    expect(h.conditions.edits).toBe(0);
  });

  it('非法设置、畸形补丁、超量候选和缺失编号都不能产生可用句柄', async () => {
    for (const candidates of [[font, font, font, font], [{ label:'未知', settings:{ marker:true } }],
      [{ label:'异常', patches:[{ op:'replace', blockId:'p', block:{entries:{}} }] }]]) {
      const h = guarded([[tool('preview_variants', { reason:'非法', candidates })],
        [tool('checkpoint', {action:'apply_variant'})], [finish]]);
      await h.run();
      expect(h.reply(1).code).toBe('INVALID_VARIANTS');
      expect(h.reply(2).code).toBe('STALE_OBSERVATION');
      expect(h.conditions.edits).toBe(0);
    }
  });

  it('图片替换即使省略 kind 也必须先确认，拒绝后无写入', async () => {
    const image = { id:'pic', origin:'source', url:'photo.png', width:1000, height:700 };
    const h = guarded([[preview([{ label:'替图', patches:[{ op:'replace', blockId:'img', block:{imageId:'pic'} }] }])], [apply()]]);
    h.deck.blocks.push({ id:'img', kind:'image', imageId:'old' });
    const semanticConfirm = vi.fn(async () => 'reject' as const);
    await h.run({ source:{ markdown:'', images:new Map([[image.id,image]]), imageUnits:new Map() }, semanticConfirm });
    expect(semanticConfirm).toHaveBeenCalledOnce();
    expect(h.deck.blocks[1]?.imageId).toBe('old');
    expect(h.conditions.edits).toBe(0);
  });

  it.each(['超时','取消'])('第二个试排%s时整批作废，迟到的测高不得写入', async kind => {
    const h = guarded([[preview([rewrite, font])], [apply()], [finish]]);
    const control = new AbortController();
    const requests: TrialMeasureRequest[] = [];
    const queue = new TrialQueue(request => {
      if (!request) return;
      requests.push(request);
      if (requests.length === 1) request.onMeasure({ heights:{ p:100 }, tails:{}, pictures:{}, grows:{} }, request.blocks);
      else if (kind === '取消') control.abort();
    }, 10, control.signal);
    h.ctx.previewCandidate = async (cp, signal) => {
      const m = await queue.enqueue(cp.blocks, cp.settings, signal);
      return m ? { snapshot:await h.ctx.measure(), pages:[rawPage(['p'])] } : null;
    };
    await h.run({ signal:control.signal });
    expect(requests).toHaveLength(2);
    requests[1]!.onMeasure({ heights:{ p:100 }, tails:{}, pictures:{}, grows:{} }, requests[1]!.blocks);
    if (kind === '超时') {
      expect(h.reply(1).code).toBe('PREVIEW_FAILED');
      expect(h.reply(2).code).toBe('STALE_OBSERVATION');
    } else expect(h.prompts).toHaveLength(1);
    expect(h.conditions.edits).toBe(0);
  });

  it('FIFO 不抢占队首，跳过取消项并忽略过期回调', async () => {
    const requests: TrialMeasureRequest[] = [];
    const queue = new TrialQueue(request => { if (request) requests.push(request); });
    const { blocks, settings } = guarded([]).deck;
    const control = new AbortController();
    const first = queue.enqueue(blocks, settings);
    const second = queue.enqueue(blocks, settings, control.signal);
    const third = queue.enqueue(blocks, settings);
    control.abort();
    expect(await second).toBeNull();
    expect(requests).toHaveLength(1);
    const measurements = { heights:{ p:100 }, tails:{}, pictures:{}, grows:{} };
    requests[0]!.onMeasure(measurements, blocks);
    expect(await first).toBe(measurements);
    expect(requests).toHaveLength(2);
    requests[0]!.onMeasure(measurements, blocks);
    requests[1]!.onMeasure({ ...measurements, heights:{} }, blocks);
    expect(await third).toBeNull();
  });
});

describe('M1.3 统一写入校验', () => {
  it.each(['join','fontSize'])('锁页禁止间接改动 %s，拒绝后仍可正常交付原稿', async kind => {
    const join = tool('revise_blocks',{patches:[{op:'setBreak',blockId:'h2',hint:'join'}]});
    const font = tool('adjust_settings',{fontSize:18});
    const h = guarded([[kind === 'join' ? join : font],[finish]]);
    (font.args as {fontSize:number}).fontSize = h.deck.settings.fontSize + 1;
    h.deck.blocks = [{id:'h1',kind:'h2',text:'一'},{id:'p1',kind:'p',text:'内容'},{id:'h2',kind:'h2',text:'二'}];
    h.lock(['h1','p1']);
    h.ctx.currentPages = () => [rawPage(['h1','p1']),rawPage(['h2'],1)];
    const measure = h.ctx.measure;
    h.ctx.measure = async () => ({...await measure(), pages:h.ctx.currentPages!().map(p => ({
      ...p, blocks:h.deck.blocks.filter(b => p.blockIds.includes(b.id)).map(b => ({id:b.id,kind:b.kind,text:b.text!})),
    }))});
    const before = structuredClone(h.deck);
    await h.run();
    expect(h.reply(1)).toMatchObject({code:'LOCKED_PAGE_VIOLATION',pageIndex:0,expectedBlockIds:['h1','p1']});
    expect(h.conditions).toMatchObject({edits:0,drafts:0,restores:0});
    expect(h.deck).toEqual(before);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('直接修改锁块在试排前拦截，inspect_deck 可见锁清单', async () => {
    const h = guarded([[edit],[tool('inspect_deck')],[finish]]);
    h.deck.lockedBlockIds = ['p'];
    h.ctx.previewCandidate = async () => { throw new Error('不应试排'); };
    await h.run();
    expect(h.reply(1)).toMatchObject({code:'LOCKED_CONTENT_VIOLATION',blockIds:['p']});
    expect(JSON.parse(h.reply(2).data.text)).toMatchObject({lockedBlockIds:['p'],lockedPages:[]});
    expect(h.conditions.edits).toBe(0);
  });

  it.each(['edit','lock','timeout','cancel','unavailable'])('试排中 %s 不得落稿', async kind => {
    const h = guarded([[edit],[finish]]);
    const control = new AbortController();
    let seq = 0;
    h.ctx.userEditSeq = () => seq;
    const preview = h.ctx.previewCandidate!;
    h.ctx.previewCandidate = async (...args) => {
      if (kind === 'timeout') throw new Error('timeout');
      if (kind === 'cancel') control.abort();
      if (kind === 'unavailable') return null;
      if (kind === 'edit') { seq++; h.deck.blocks[0]!.text = '保留手改'; }
      if (kind === 'lock') h.lock(['p']);
      return preview(...args);
    };
    await h.run({signal:control.signal});
    expect(h.conditions).toMatchObject({edits:0,restores:0});
    expect(h.deck.blocks[0]!.text).toBe(kind === 'edit' ? '保留手改' : '任何错误都重试。');
    if (kind === 'timeout') expect(h.reply(1).code).toBe('PREVIEW_FAILED');
    if (kind === 'unavailable') expect(h.reply(1).code).toBe('PREVIEW_UNAVAILABLE');
    if (kind === 'lock') expect(h.deck.lockedPages).toHaveLength(1);
    if (kind === 'edit' || kind === 'lock') expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it.each(['previewCandidate','commitCandidate'] as const)('无锁稿件缺少 %s 也禁止绕过试排', async key => {
    const h = guarded([[edit],[finish]]);
    delete h.ctx[key];
    await h.run();
    expect(h.reply(1).code).toBe('PREVIEW_UNAVAILABLE');
    expect(h.conditions).toMatchObject({edits:0,restores:0});
    expect(h.deck.blocks[0]!.text).toBe('任何错误都重试。');
  });

  it('超大检查点差异压缩后保留恢复标识与版本', () => {
    const turn = ExplorationTurn.create([restore]) as ExplorationTurn;
    const changes = blockChanges([{id:'p',kind:'p',text:'原'.repeat(20_000)}],[]);
    turn.add(restore,{ok:true,action:'restore',checkpointId:'cp_1',canvasVersion:2,changes});
    expect(JSON.parse(turn.replies[0]!.content!)).toMatchObject({
      ok:true,action:'restore',checkpointId:'cp_1',canvasVersion:2,truncated:true,
    });
  });

  it('结束时重新校验真实分页，缺失锁页不能交付', async () => {
    const h = guarded([[finish],[finish],[finish]]);
    h.lock(['p']);
    h.ctx.currentPages = () => [];
    await h.run();
    expect(JSON.stringify(h.prompts[1])).toContain('LOCK_VIOLATION');
    expect(h.states.at(-1)?.exitStatus).not.toBe('completed');
  });
});

describe('M1.3 检查点与素材失效', () => {
  it('保存、切分、恢复、不同切点再拆分，换行和代码谱系均无损', async () => {
    const split = (line:number) => tool('split_code',{blockId:'p',afterLines:[line]});
    const h = guarded([[save],[split(1)],[restore],[split(3)],[finish]]);
    const code = 'a\r\n\nb\nc';
    h.deck.blocks = [{id:'p',kind:'code',lang:'ts',code}];
    await h.run();
    expect(h.reply(1)).toMatchObject({checkpointId:'cp_1',canvasVersion:0});
    expect(h.reply(3)).toMatchObject({checkpointId:'cp_1',action:'restore',canvasVersion:2});
    expect(h.conditions.edits).toBe(3);
    expect(h.deck.blocks.map(b => b.code)).toEqual(['a\r\n\nb\n','c']);
    expect(h.deck.blocks.map(b => b.code).join('')).toBe(code);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('最多五份，优先淘汰最旧的手动检查点，初始态仍可恢复', async () => {
    const h = guarded([[save],[save],[save],[save],[save],[restore],
      [tool('checkpoint',{action:'restore',checkpointId:'cp_initial'})],[finish]]);
    await h.run();
    expect(h.reply(6).code).toBe('UNKNOWN_CHECKPOINT');
    expect(h.reply(7)).toMatchObject({checkpointId:'cp_initial',canvasVersion:1});
    expect(h.conditions.edits).toBe(1);
  });

  it('保存后用户手改不能被旧检查点覆盖', async () => {
    const h = guarded([[save],[restore],[finish]]);
    let seq = 0;
    h.ctx.userEditSeq = () => seq;
    const step = h.api.step;
    h.api.step = async (...args) => {
      if (h.prompts.length === 1) { seq++; h.deck.blocks[0]!.text = '手改'; }
      return step(...args);
    };
    await h.run();
    expect(h.reply(2).code).toBe('STALE_USER_EDIT');
    expect(h.deck.blocks[0]!.text).toBe('手改');
    expect(h.conditions.edits).toBe(0);
  });

  it('恢复时按当前新加的页面锁复核，不能用历史锁清单覆盖', async () => {
    const h = guarded([[save],[edit],[restore],[finish]]);
    const step = h.api.step;
    h.api.step = async (...args) => {
      if (h.prompts.length === 2) h.lock(['p']);
      return step(...args);
    };
    await h.run();
    expect(h.reply(3).code).toBe('LOCKED_PAGE_VIOLATION');
    expect(h.deck.lockedPages?.[0]?.blockIds).toEqual(['p']);
    expect(h.deck.blocks[0]!.text).toBe('只在超时后重试。');
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it.each(['模型','观察','试排','初稿'])('%s 期间素材变化阻断旧操作', async stage => {
    const h = guarded([[save],[tool('read_source',{unitId:'s0'})],[edit]]);
    let version = 'v1';
    h.ctx.sourceVersion = () => version;
    const draft = h.api.draft;
    const step = h.api.step;
    const preview = h.ctx.previewCandidate!;
    if (stage === '初稿') h.api.draft = async (...args) => { version = 'v2'; return draft(...args); };
    if (stage === '模型') h.api.step = async (...args) => ({
      ...await step(...args), sourceVersion:h.prompts.length === 3 ? 'v2' : 'v1',
    });
    if (stage === '观察') h.api.observe = async () => ({
      ok:true,data:{sourceVersion:'v2',text:'新版原文',unitId:'s0',offset:0,hasMore:false},
    });
    if (stage === '试排') h.ctx.previewCandidate = async (...args) => {version = 'v2'; return preview(...args);};
    await h.run();
    expect(h.states.at(-1)).toMatchObject({exitStatus:'needs_input',note:expect.stringContaining('素材')});
    expect(h.conditions.edits).toBe(0);
    if (stage === '初稿') expect(h.conditions.drafts).toBe(0);
  });

  it.each(['…','...'])('初稿代码截断 %s 在问题块和检查页中提示原文，允许节选', async marker => {
    const prefix = 'TR-109,cedar,slate-04,compa';
    const source = buildArticleIndex({id:'a',title:'csv',markdown:'',images:[],createdAt:'',updatedAt:'',
      blocks:[{kind:'code',id:'csv',code:prefix+'ct,15',lang:'csv'}]});
    const h = guarded([[tool('inspect_deck',{pageIndex:0})],[finish]]);
    h.deck.blocks = [{id:'p',kind:'code',code:prefix+marker,lang:'csv'}];
    const measure = h.ctx.measure;
    h.ctx.measure = async () => {
      const snap = await measure();
      snap.report.thinPages = [0];
      return snap;
    };
    await h.run({source,codeFidelity:'excerpt_allowed'});
    expect(h.prompts[0]!.at(-1)!.content).toContain('truncatedFromSourceUnit');
    expect(JSON.parse(h.reply(1).data.text).blocks[0]).toMatchObject({truncatedFromSourceUnit:'s0',code:prefix+marker});
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
    expect(h.deck.blocks[0]!).not.toHaveProperty('truncatedFromSourceUnit');
  });
});

describe('M3.1 源码讲解确定性溯源', () => {
  const javaLines = [
    'package demo;', // 1
    'public class Demo {', // 2
    '  private int x;', // 3
    '  void run() {', // 4
    '    helper();', // 5
    '  }', // 6
    '}', // 7
  ];
  const javaRaw = javaLines.join('\n');
  const meta = {
    language: 'java' as const, fileName: 'Demo.java', instruction: '讲清楚调用链',
    lineCount: javaLines.length, hasSyntaxError: false, imports: [],
    symbols: [{ id: 'sym_0', kind: 'class' as const, name: 'Demo', signature: 'public class Demo', startLine: 2, endLine: 7 }],
  };
  const codeArticle: SourceArticle = {
    id: 'article-code', title: 'Demo', markdown: javaRaw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: meta,
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'Demo.java' },
      { id: 'sb1', kind: 'code', lang: 'java', code: javaRaw },
    ],
  };
  const codeIndex = buildArticleIndex(codeArticle);

  function codeFixture(script: AgentToolCall[][], blocks?: CardBlock[]) {
    const h = setup(script);
    const draftBlocks: CardBlock[] = blocks ?? [
      { id: 'h', kind: 'h2', text: 'Demo.java', sources: ['s0'] },
      { id: 'p', kind: 'p', text: '这里节选核心实现，省略其余代码。' },
      {
        id: 'c', kind: 'code', lang: 'java', code: javaRaw,
        sourceRef: { file: 'Demo.java', startLine: 1, endLine: 7 }, highlightLines: [2, 7],
      },
    ];
    h.deck.blocks = structuredClone(draftBlocks);
    const draft = h.api.draft;
    h.api.draft = async (...args) => ({ ...(await draft(...args)), blocks: structuredClone(draftBlocks) });
    const reply = (round: number) => JSON.parse(h.prompts[round]!.at(-2)!.content!);
    return { ...h, reply };
  }

  it('revise_blocks 仅传 sourceRef 时自动水合真实源码切片，手传篡改代码被硬拒写', async () => {
    const call = tool('revise_blocks', {
      reason: '改为引用核心实现',
      patches: [{
        op: 'replace', blockId: 'c',
        block: { kind: 'code', sourceRef: { file: 'Demo.java', startLine: 2, endLine: 5 }, highlightLines: [3, 5] },
      }],
    });
    const h = codeFixture([[call], [finish]]);
    await h.run({ source: codeIndex });
    const hydrated = h.deck.blocks.find(b => b.id === 'c')!;
    expect(hydrated).toMatchObject({
      code: javaLines.slice(1, 5).join('\n'), lang: 'java',
      sourceRef: { file: 'Demo.java', startLine: 2, endLine: 5 }, highlightLines: [3, 5],
    });
    expect(h.reply(1).applied).toBe(1);
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');

    const tampered = tool('revise_blocks', {
      reason: '篡改代码',
      patches: [{
        op: 'replace', blockId: 'c',
        block: {
          kind: 'code', code: 'public class Demo {\n  TAMPERED\n}',
          sourceRef: { file: 'Demo.java', startLine: 2, endLine: 5 },
        },
      }],
    });
    const bad = codeFixture([[tampered], [finish]]);
    await bad.run({ source: codeIndex });
    expect(bad.reply(1)).toMatchObject({ applied: 0, skipped: [expect.stringContaining('不一致')] });
    expect(bad.deck.blocks.find(b => b.id === 'c')!.code).toBe(javaRaw);
    expect(bad.conditions.edits).toBe(0);
    expect(bad.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('split_code 同步切分 sourceRef 区间并按区间分流 highlightLines', async () => {
    const split = tool('split_code', { blockId: 'c', afterLines: [2, 4] });
    const h = codeFixture([[split], [finish]]);
    await h.run({ source: codeIndex });
    const parts = h.deck.blocks.filter(b => b.kind === 'code');
    expect(parts).toHaveLength(3);
    expect(parts.map(b => b.code).join('')).toBe(javaRaw);
    expect(parts.map(b => b.sourceRef)).toEqual([
      { file: 'Demo.java', startLine: 1, endLine: 2 },
      { file: 'Demo.java', startLine: 3, endLine: 4 },
      { file: 'Demo.java', startLine: 5, endLine: 7 },
    ]);
    expect(parts[0]!.highlightLines).toEqual([2]);
    expect(parts[1]!.highlightLines).toBeUndefined();
    expect(parts[2]!.highlightLines).toEqual([7]);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('Finish Gate 拦截缺失 sourceRef、越界高亮与错误文件名', async () => {
    const cases: Array<[CardBlock[], string]> = [
      [[
        { id: 'h', kind: 'h2', text: 'Demo.java', sources: ['s0'] },
        { id: 'c', kind: 'code', lang: 'java', code: javaRaw },
      ], 'MISSING_SOURCE_REF'],
      [[
        { id: 'h', kind: 'h2', text: 'Demo.java', sources: ['s0'] },
        {
          id: 'c', kind: 'code', lang: 'java', code: javaRaw,
          sourceRef: { file: 'Demo.java', startLine: 1, endLine: 7 }, highlightLines: [99],
        },
      ], 'INVALID_HIGHLIGHT_LINES'],
      [[
        { id: 'h', kind: 'h2', text: 'Demo.java', sources: ['s0'] },
        {
          id: 'c', kind: 'code', lang: 'java', code: javaRaw,
          sourceRef: { file: 'Other.java', startLine: 1, endLine: 7 },
        },
      ], 'INVALID_SOURCE_REF_FILE'],
    ];
    for (const [blocks, code] of cases) {
      const h = codeFixture([[finish], [finish]], blocks);
      await h.run({ source: codeIndex });
      expect(h.prompts[1]!.some(m => m.role === 'tool' && m.content?.includes(code))).toBe(true);
      expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
    }
  });

  it('preview_variants 预检源码溯源并拒绝应用违规候选', async () => {
    const candidate = {
      label: '坏引用', patches: [{
        op: 'replace', blockId: 'p',
        block: { kind: 'p', text: '这里节选核心实现，省略其余代码。', sourceRef: { file: 'Other.java', startLine: 1, endLine: 1 } },
      }],
    };
    const h = codeFixture([
      [tool('preview_variants', { reason: '检查引用', candidates: [candidate] })],
      [tool('checkpoint', { action: 'apply_variant', variantId: 'v1_1' })],
      [finish],
    ]);
    await h.run({ source: codeIndex });
    const table = h.reply(1);
    expect(table.variants[0]).toMatchObject({
      codeOk: false,
      blockedReason: expect.stringContaining('INVALID_SOURCE_REF_FILE'),
    });
    expect(h.reply(2)).toMatchObject({ ok: false, code: 'CODE_GROUNDING' });
    expect(h.conditions.edits).toBe(0);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('按需探索首轮未调用任何读工具时不发送 suggestFinish 早收提示', async () => {
    const convergence = '当前硬校验与版面指标已全部达标';
    const h = setup([[tool('inspect_deck', { pageIndex: 0 })], [tool('read_source', { unitId: 's0' })], [finish]]);
    await h.run();
    expect(h.prompts[0]!.at(-1)?.content).not.toContain(convergence);
    expect(h.prompts[0]!.at(-1)?.content).not.toContain('suggestFinish');
    expect(h.prompts[1]!.at(-1)?.content).not.toContain(convergence);
    expect(h.prompts[2]!.at(-1)?.content).toContain(convergence);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  describe('M3.1 Batch 2 delegate_review 独立审查', () => {
    const sampleReport = (summary = '请核对事务边界'): ReviewReport => ({
      verdict: 'needs_fix',
      summary,
      issues: [{
        severity: 'major',
        category: 'technical_fact',
        blockId: 'p',
        sourceLines: [4, 5],
        claim: '画布对调用链的描述不完整',
        evidence: '源码第 4-5 行可见 helper 调用',
        suggestion: '补充 helper 调用与返回值说明',
      }],
      checkedAtCanvasVersion: 0,
      sourceVersion: codeIndex.sourceVersion!,
      usage: { promptTokens: 700, completionTokens: 300 },
    });
    const reviewCall = (id: string, focus?: string): AgentToolCall => ({
      id, name: 'delegate_review', args: focus ? { focus } : {},
    });
    const wrapStep = (h: ReturnType<typeof codeFixture>) => {
      const flags: (boolean | undefined)[] = [];
      const step = h.api.step;
      h.api.step = async (...args) => {
        flags.push(args[7] as boolean | undefined);
        return step(...args);
      };
      return flags;
    };

    it('源码模式默认独立调用审查、回传结构化建议且 usage 强制并入修版预算与剩余额度', async () => {
      const h = codeFixture([[reviewCall('r1', '核对边界')], [finish]]);
      const flags = wrapStep(h);
      const reviewMock = vi.fn(async (_deckId: string, _input: CodeReviewCanvasInput) => sampleReport());
      h.api.review = reviewMock;

      await h.run({ source: codeIndex, maxRevisionTokens: 20_000, enableDynamicBudget: false });

      expect(flags).toEqual([true, true]);
      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(reviewMock.mock.calls[0]![0]).toBe('d');
      expect(reviewMock.mock.calls[0]![1]).toMatchObject({
        blocks: h.deck.blocks,
        disabledBlockIds: [],
        canvasVersion: 0,
        focus: '核对边界',
        cover: h.deck.cover,
      });
      const toolReply = h.prompts[1]!.find(m => m.role === 'tool' && m.toolCallId === 'r1');
      expect(toolReply?.content).toBeTruthy();
      expect(JSON.parse(toolReply!.content!)).toMatchObject({
        verdict: 'needs_fix',
        summary: '请核对事务边界',
        issues: [{ blockId: 'p', sourceLines: [4, 5] }],
        sourceVersion: codeIndex.sourceVersion,
        usage: { promptTokens: 700, completionTokens: 300 },
      });
      // 审查意见只作为建议回写，不阻断 Finish Gate。
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      // 1000 review Tokens 立即从剩余修版预算扣除：20000 - 125(step1) - 1000 = 18875。
      expect(h.prompts[1]!.at(-1)!.content).toContain('还剩 18875 Token');
      const telemetry = h.states.at(-1)!.telemetry!;
      expect(telemetry.revisionPromptTokens).toBe(105 + 700 + 105);
      expect(telemetry.revisionCompletionTokens).toBe(20 + 300 + 20);
      expect(telemetry.totalPromptTokens).toBe(105 + 700 + 105);
      expect(telemetry.totalCompletionTokens).toBe(20 + 300 + 20);
      expect(telemetry.rounds[0]!.usage).toEqual({ promptTokens: 805, completionTokens: 320 });
    });

    it('Markdown 默认关闭 delegate_review，可通过 RunOptions 独立开启；源码模式也可显式关闭', async () => {
      const markdown = setup([[finish]]);
      const markdownFlags: (boolean | undefined)[] = [];
      const markdownStep = markdown.api.step;
      markdown.api.step = async (...args) => {
        markdownFlags.push(args[7] as boolean | undefined);
        return markdownStep(...args);
      };
      await markdown.run();
      expect(markdownFlags).toEqual([false]);

      const enabledMarkdown = setup([[reviewCall('r1')], [finish]]);
      const reviewMock = vi.fn(async () => sampleReport('Markdown 审查'));
      enabledMarkdown.api.review = reviewMock;
      const enabledFlags: (boolean | undefined)[] = [];
      const enabledStep = enabledMarkdown.api.step;
      enabledMarkdown.api.step = async (...args) => {
        enabledFlags.push(args[7] as boolean | undefined);
        return enabledStep(...args);
      };
      await enabledMarkdown.run({ enableDelegateReview: true });
      expect(enabledFlags).toEqual([true, true]);
      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(enabledMarkdown.states.at(-1)?.exitStatus).toBe('completed');
    });

    it('显式关闭开关后拒绝 delegate_review，不调用审查接口且继续允许 finish', async () => {
      const h = codeFixture([[reviewCall('r1', '核对边界')], [finish]]);
      const flags = wrapStep(h);
      const reviewMock = vi.fn(async () => sampleReport());
      h.api.review = reviewMock;
      await h.run({ source: codeIndex, enableDelegateReview: false });
      expect(flags).toEqual([false, false]);
      expect(reviewMock).not.toHaveBeenCalled();
      const reply = JSON.parse(h.prompts[1]!.find(m => m.role === 'tool' && m.toolCallId === 'r1')!.content!);
      expect(reply).toMatchObject({ ok: false, code: 'REVIEW_DISABLED', error: expect.stringContaining('delegate_review') });
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it('单次运行最多调用 2 次 delegate_review，第 3 次直接拒绝并说明上限', async () => {
      const h = codeFixture([
        [reviewCall('r1', '第一次')],
        [reviewCall('r2', '第二次')],
        [reviewCall('r3', '第三次')],
        [finish],
      ]);
      let count = 0;
      const reviewMock = vi.fn(async () => sampleReport('审查结论-' + (++count)));
      h.api.review = reviewMock;
      await h.run({ source: codeIndex });

      expect(reviewMock).toHaveBeenCalledTimes(2);
      const third = JSON.parse(h.prompts[3]!.find(m => m.role === 'tool' && m.toolCallId === 'r3')!.content!);
      expect(third).toMatchObject({
        ok: false,
        code: 'REVIEW_LIMIT',
        error: expect.stringContaining('2 次'),
      });
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      const telemetry = h.states.at(-1)!.telemetry!;
      expect(telemetry.revisionPromptTokens).toBe(4 * 105 + 2 * 700);
      expect(telemetry.revisionCompletionTokens).toBe(4 * 20 + 2 * 300);
    });

    it('commit_only 阶段禁用 delegate_review，直接拒绝并给出说明，不调用审查接口', async () => {
      const h = codeFixture([[reviewCall('r1', '最终轮禁止')]]);
      const flags = wrapStep(h);
      const reviewMock = vi.fn(async () => sampleReport());
      h.api.review = reviewMock;
      await h.run({ source: codeIndex, maxRevisionTokens: 12_500 });
      expect(h.phases).toEqual(['commit_only']);
      expect(flags).toEqual([true]);
      expect(reviewMock).not.toHaveBeenCalled();
      expect(h.states.at(-1)).toMatchObject({
        exitStatus: 'needs_input',
        note: expect.stringMatching(/commit_only.*delegate_review|delegate_review.*commit_only/),
      });
    });

    it('画布写入后旧审查结果在上下文中自动标 stale 并折叠为占位', async () => {
      const h = codeFixture([[reviewCall('r1', '核对旧稿')], [edit], [finish]]);
      const reviewMock = vi.fn(async () => sampleReport('旧审查结论-XYZ'));
      h.api.review = reviewMock;
      await h.run({ source: codeIndex });
      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      const thirdPrompt = JSON.stringify(h.prompts[2]);
      expect(thirdPrompt).toContain('旧审查结论已过期');
      expect(thirdPrompt).not.toContain('旧审查结论-XYZ');
      expect(h.prompts[2]!.some(m => m.role === 'tool' && m.toolCallId === 'r1')).toBe(true);
    });
  });

  describe('M3.1.1 自动审查门禁与偏空页打靶', () => {
    const sampleReport = (summary = '请核对事务边界'): ReviewReport => ({
      verdict: 'needs_fix',
      summary,
      issues: [{
        severity: 'major',
        category: 'technical_fact',
        blockId: 'p',
        sourceLines: [4, 5],
        claim: '画布对调用链的描述不完整',
        evidence: '源码第 4-5 行可见 helper 调用',
        suggestion: '补充 helper 调用与返回值说明',
      }],
      checkedAtCanvasVersion: 0,
      sourceVersion: codeIndex.sourceVersion!,
      usage: { promptTokens: 700, completionTokens: 300 },
    });
    const passedReport = (summary = '审查通过'): ReviewReport => ({
      ...sampleReport(summary),
      verdict: 'pass',
      issues: [],
    });
    const reviewCall = (id: string, focus?: string): AgentToolCall => ({
      id, name: 'delegate_review', args: focus ? { focus } : {},
    });
    const withUsage = (report: ReviewReport, promptTokens: number, completionTokens: number): ReviewReport => ({
      ...report,
      usage: { promptTokens, completionTokens },
    });
    const write = (text: string) => tool('revise_blocks', {
      patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text } }],
    });
    const withAuto = (h: ReturnType<typeof codeFixture>) => {
      const telemetry = h.states.at(-1)!.telemetry!;
      return telemetry as typeof telemetry & {
        autoReview: {
          triggers: Array<{ round: number; trigger: 'A' | 'B'; outcome: string; verdict?: string; issueCount?: number }>;
          skippedReasons: string[];
          unhandledIssues: string[];
        };
        unhandledReviewIssues: string[];
      };
    };

    it('触发 A：工作轮 pass 且无 issues 当轮完成，零多余 step，审查用量回填本轮与修版 Token', async () => {
      const h = codeFixture([[finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => passedReport());
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(1);
      expect(h.phases).toEqual(['work']);
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_PASS' }));
      const telemetry = h.states.at(-1)!.telemetry!;
      expect(telemetry.revisionPromptTokens).toBe(105 + 700);
      expect(telemetry.revisionCompletionTokens).toBe(20 + 300);
      expect(telemetry.totalPromptTokens).toBe(105 + 700);
      expect(telemetry.totalCompletionTokens).toBe(20 + 300);
      expect(telemetry.rounds).toHaveLength(1);
      expect(telemetry.rounds[0]!.usage).toEqual({ promptTokens: 805, completionTokens: 320 });

      const off = codeFixture([[finish]]);
      const offReview = vi.fn(async (): Promise<ReviewReport> => passedReport());
      off.api.review = offReview;
      await off.run({ source: codeIndex });
      expect(offReview).not.toHaveBeenCalled();
      expect(off.states.at(-1)?.telemetry?.rounds).toHaveLength(1);
    });

    it('触发 A：issues 拦截 finish，经 2 轮只读仍保留，改稿后标 stale 且二次 finish 不再拦', async () => {
      const h = codeFixture([
        [finish],
        [tool('inspect_deck', { pageIndex: 0 })],
        [tool('inspect_deck', { pageIndex: 0 })],
        [edit],
        [finish],
      ]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport('审查结论-A-未改'));
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      const intercepted = h.prompts[1]!.find(m => m.role === 'tool' && m.toolCallId === 'call_finish');
      expect(JSON.parse(intercepted!.content!)).toMatchObject({
        ok: false,
        reviewTriggered: true,
        report: { verdict: 'needs_fix', summary: '审查结论-A-未改' },
        hint: expect.any(String),
      });
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_ISSUES' }));
      expect(JSON.stringify(h.prompts[3])).toContain('审查结论-A-未改');
      expect(JSON.stringify(h.prompts[3])).toContain('画布对调用链的描述不完整');
      const afterEdit = JSON.stringify(h.prompts[4]);
      expect(afterEdit).toContain('旧审查结论已过期');
      expect(afterEdit).not.toContain('审查结论-A-未改');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it('触发 A：不改稿直接反驳后二次 finish 放行且不重复审查', async () => {
      const h = codeFixture([[finish], [finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport('审查结论-反驳'));
      h.api.review = reviewMock;
      await h.run({ source: codeIndex, enableAutoReviewGate: true });
      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(2);
      expect(JSON.stringify(h.prompts[1])).toContain('审查结论-反驳');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it.each([
      ['余额归零', 39000, 1000],
      ['下一轮将进入 commit_only', 29000, 1000],
    ] as const)('触发 A：审查发现意见但已无修稿空间（%s）时保留健康 completed 交稿并记录未处理意见', async (label, promptTokens, completionTokens) => {
      const h = codeFixture([[finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> =>
        withUsage(sampleReport(`无修稿空间-${label}`), promptTokens, completionTokens));
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, maxRevisionTokens: 40_000, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(1);
      expect(h.states.at(-1)).toMatchObject({
        exitStatus: 'completed',
        note: expect.stringContaining(`无修稿空间-${label}`),
      });
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_NO_EDIT_BUDGET' }));
      const telemetry = withAuto(h);
      expect(telemetry.unhandledReviewIssues).toEqual(expect.arrayContaining([
        expect.stringContaining('画布对调用链的描述不完整'),
      ]));
      expect(telemetry.autoReview.triggers).toEqual([
        expect.objectContaining({ trigger: 'A', round: 1, outcome: 'AUTO_REVIEW_NO_EDIT_BUDGET' }),
      ]);
      expect(telemetry.rounds[0]!.usage).toEqual({
        promptTokens: 105 + promptTokens,
        completionTokens: 20 + completionTokens,
      });
    });

    it('触发 B：第 8 轮 api.step 前自动审查一次，注入工作集、改稿后 stale，并在 commit_only 正常提交', async () => {
      const script = [
        ...Array.from({ length: 7 }, (_, i) => [write('版本' + i)]),
        [write('修复A')],
        [write('修复B')],
        [finish],
      ];
      const h = codeFixture(script);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport('检查点审查-B'));
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(10);
      expect(h.phases).toEqual([...Array(9).fill('work'), 'commit_only']);
      expect(JSON.stringify(h.prompts[7])).toContain('检查点审查-B');
      expect(JSON.stringify(h.prompts[7])).toContain('画布对调用链的描述不完整');
      expect(JSON.stringify(h.prompts[8])).toContain('旧审查结论已过期');
      expect(JSON.stringify(h.prompts[8])).not.toContain('检查点审查-B');
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_ISSUES' }));
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      const telemetry = withAuto(h);
      expect(telemetry.autoReview.triggers).toEqual([
        expect.objectContaining({ trigger: 'B', round: 8, outcome: 'AUTO_REVIEW_ISSUES' }),
      ]);
    });

    it('触发 B：检查点审查跨多轮只读保留，改稿后标 stale', async () => {
      const h = codeFixture([
        [tool('inspect_deck', { pageIndex: 0 })],
        [tool('inspect_deck', { pageIndex: 0 })],
        [edit],
        [finish],
      ]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport('检查点只读保留-B'));
      h.api.review = reviewMock;
      await h.run({ source: codeIndex, enableAutoReviewGate: true, maxRevisionTokens: 30_000 });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(h.prompts[0])).toContain('检查点只读保留-B');
      expect(JSON.stringify(h.prompts[1])).toContain('检查点只读保留-B');
      expect(JSON.stringify(h.prompts[2])).toContain('检查点只读保留-B');
      expect(JSON.stringify(h.prompts[3])).toContain('旧审查结论已过期');
      expect(JSON.stringify(h.prompts[3])).not.toContain('检查点只读保留-B');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it('触发 B：est=10000 且余额 16000 不满足统一准入底线时跳过并只记录一次 AUTO_REVIEW_SKIPPED_BUDGET', async () => {
      const h = codeFixture([[finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport());
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, maxRevisionTokens: 16_000, onDecision: e => decisions.push(e) });

      expect(reviewMock).not.toHaveBeenCalled();
      expect(h.prompts).toHaveLength(1);
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      expect(decisions.filter(e => e.reason === 'AUTO_REVIEW_SKIPPED_BUDGET')).toHaveLength(1);
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_SKIPPED_BUDGET' }));
      expect(withAuto(h).autoReview.skippedReasons).toEqual(['AUTO_REVIEW_SKIPPED_BUDGET']);
    });

    it('触发 B：审查后余额耗尽时严禁发 api.step，按 budget_exhausted 退出并记录未处理意见', async () => {
      const h = codeFixture([[finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> =>
        withUsage(sampleReport('余额归零审查结论'), 24000, 1000));
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, maxRevisionTokens: 25_000, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(0);
      expect(h.phases).toEqual([]);
      expect(h.states.at(-1)).toMatchObject({
        exitStatus: 'budget_exhausted',
        note: expect.stringContaining('余额归零审查结论'),
      });
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_NO_EDIT_BUDGET' }));
      const telemetry = withAuto(h);
      expect(telemetry.revisionPromptTokens).toBe(24000);
      expect(telemetry.revisionCompletionTokens).toBe(1000);
      expect(telemetry.unhandledReviewIssues).toEqual(expect.arrayContaining([
        expect.stringContaining('画布对调用链的描述不完整'),
      ]));
      expect(telemetry.autoReview.triggers).toEqual([
        expect.objectContaining({ trigger: 'B', round: 1, outcome: 'AUTO_REVIEW_NO_EDIT_BUDGET' }),
      ]);
      expect(telemetry.rounds).toHaveLength(1);
      expect(telemetry.rounds[0]!.usage).toEqual({ promptTokens: 24000, completionTokens: 1000 });
    });

    it('模型已在工作轮主动调用 delegate_review 时，触发 A 与触发 B 均不重复触发', async () => {
      const h = codeFixture([
        [reviewCall('r1', '主动审查')],
        ...Array.from({ length: 7 }, (_, i) => [write('主动' + i)]),
        [finish],
      ]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => sampleReport('主动审查结果'));
      h.api.review = reviewMock;
      await h.run({ source: codeIndex, enableAutoReviewGate: true });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(9);
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
      const telemetry = withAuto(h);
      expect(telemetry.autoReview.triggers).toEqual([]);
      expect(telemetry.autoReview.skippedReasons).toEqual([]);
    });

    it('自动审查服务抛错且无并发修改时 fail-open 放行并记录 AUTO_REVIEW_FAILED', async () => {
      const h = codeFixture([[finish]]);
      const reviewMock = vi.fn(async (): Promise<ReviewReport> => { throw new Error('审查服务超时'); });
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, enableAutoReviewGate: true, onDecision: e => decisions.push(e) });

      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(h.prompts).toHaveLength(1);
      expect(h.states.at(-1)).toMatchObject({
        exitStatus: 'completed',
        note: expect.stringContaining('AUTO_REVIEW_FAILED'),
      });
      expect(decisions).toContainEqual(expect.objectContaining({ status: 'executed', reason: 'AUTO_REVIEW_FAILED' }));
      const telemetry = withAuto(h);
      expect(telemetry.autoReview.triggers).toEqual([
        expect.objectContaining({ trigger: 'A', round: 1, outcome: 'AUTO_REVIEW_FAILED' }),
      ]);
      expect(telemetry.revisionPromptTokens).toBe(105);
      expect(telemetry.revisionCompletionTokens).toBe(20);
    });

    it('同轮先 revise_blocks 再手动 delegate_review 正常执行，不误判为用户手改', async () => {
      const h = codeFixture([[edit, reviewCall('r1', '同轮审查')], [finish]]);
      const reviewMock = vi.fn(async (_deckId: string, _input: CodeReviewCanvasInput): Promise<ReviewReport> =>
        sampleReport('同轮审查结果'));
      h.api.review = reviewMock;
      const decisions: Array<{ status: string; reason?: string }> = [];
      await h.run({ source: codeIndex, onDecision: e => decisions.push(e) });

      expect(h.conditions.edits).toBe(1);
      expect(reviewMock).toHaveBeenCalledTimes(1);
      expect(reviewMock.mock.calls[0]![1]).toMatchObject({
        blocks: expect.arrayContaining([expect.objectContaining({ id: 'p', text: '只在超时后重试。' })]),
      });
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]!.some(m => m.role === 'tool' && m.toolCallId === 'r1' && m.content?.includes('同轮审查结果'))).toBe(true);
      expect(decisions.some(e => e.reason?.includes('稿件已更新'))).toBe(false);
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it.each(['用户手改成功返回', '用户手改异常分支', '源码版本变化异常分支'] as const)(
      '自动审查并发保护：%s 时立即停机保护现场',
      async scenario => {
        const h = codeFixture([[finish]]);
        let seq = 0;
        let version = codeIndex.sourceVersion!;
        h.ctx.userEditSeq = () => seq;
        h.ctx.sourceVersion = () => version;
        h.api.review = (async (): Promise<ReviewReport> => {
          if (scenario === '用户手改成功返回') {
            seq = 1;
            return passedReport('并发审查结果');
          }
          if (scenario === '用户手改异常分支') {
            seq = 1;
            throw new Error('并发修改+审查异常');
          }
          version = 'v2';
          throw new Error('源码变更+审查异常');
        }) as RunnerApi['review'];
        const decisions: Array<{ status: string; reason?: string }> = [];
        await h.run({
          source: codeIndex,
          enableAutoReviewGate: true,
          maxRevisionTokens: scenario === '用户手改成功返回' ? undefined : 25_000,
          onDecision: e => decisions.push(e),
        });

        expect(h.states.at(-1)).toMatchObject({
          exitStatus: 'needs_input',
          note: expect.stringContaining(scenario === '源码版本变化异常分支' ? '素材版本已变化' : '稿件已更新'),
        });
        expect(decisions.some(e => e.reason === 'AUTO_REVIEW_FAILED' || e.reason === 'AUTO_REVIEW_PASS')).toBe(false);
      },
    );

    it('偏空页打靶提示：无硬错误且非 lastEdit 时输出精确文案并消除 layoutTodo 旧建议，lastEdit 轮不输出', async () => {
      const h = setup([[tool('inspect_deck', { pageIndex: 0 })], [finish]]);
      const measure = h.ctx.measure;
      h.ctx.measure = async () => {
        const snap = await measure();
        snap.report.thinPages = [0];
        return snap;
      };
      await h.run({ maxRevisionTokens: 22_625 });
      const first = h.prompts[0]!.at(-1)!.content!;
      expect(first).toContain('当前无硬错误，但 index 为 0 的页偏空。建议调用 preview_variants({includeSplitMerge:true, reason:"优化偏空页"})。优先考虑 layoutHealthy、lockOk、codeOk 均为 true 的候选，确认内容合理后再应用。没有合适候选可以保留原稿。');
      expect(first).not.toContain('页过空，照各页的 advice 做');
      const second = h.prompts[1]!.at(-1)!.content!;
      expect(second).not.toContain('reason:"优化偏空页"');
      expect(second).toContain('剩余额度即将进入最终提交轮');
    });

    it('偏空页打靶提示：调用过 preview_variants 后的同一画布不再输出，有效改稿后重置', async () => {
      const preview = tool('preview_variants', {
        reason: '优化偏空页',
        includeSplitMerge: true,
        candidates: [{
          label: '试排候选',
          patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text: '仅超时重试。' } }],
        }],
      });
      const h = setup([[preview], [edit], [finish]]);
      const measure = h.ctx.measure;
      h.ctx.measure = async () => {
        const snap = await measure();
        snap.report.thinPages = [0];
        return snap;
      };
      await h.run();
      expect(h.prompts[0]!.at(-1)!.content).toContain('reason:"优化偏空页"');
      expect(h.prompts[1]!.at(-1)!.content).not.toContain('reason:"优化偏空页"');
      expect(h.prompts[2]!.at(-1)!.content).toContain('reason:"优化偏空页"');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });
  });

  describe('M3.1.2 审查意见优先与最终提交轮明确指令', () => {
    const report: ReviewReport = {
      verdict: 'needs_fix',
      summary: '请优先修复事实越界',
      issues: [{
        severity: 'major',
        category: 'technical_fact',
        blockId: 'p',
        sourceLines: [4, 5],
        claim: '画布对调用链的描述不完整',
        evidence: '源码第 4-5 行可见 helper 调用',
        suggestion: '补充 helper 调用与返回值说明',
      }],
      checkedAtCanvasVersion: 0,
      sourceVersion: codeIndex.sourceVersion!,
      usage: { promptTokens: 700, completionTokens: 300 },
    };

    it('needs_fix 审查后下一可写轮 todo 首行输出优先核验并屏蔽偏空页 previewHint，改稿后恢复', async () => {
      const h = codeFixture([
        [{ id: 'review_1', name: 'delegate_review', args: {} }],
        [edit],
        [finish],
      ]);
      const measure = h.ctx.measure;
      h.ctx.measure = async () => {
        const snap = await measure();
        snap.report.thinPages = [0];
        return snap;
      };
      h.api.review = vi.fn(async (): Promise<ReviewReport> => report);
      await h.run({ source: codeIndex });

      const secondFull = h.prompts[1]!.at(-1)!.content!;
      const secondTodo = secondFull.split('待办：').at(-1)!;
      const firstLine = secondTodo.split('\n')[0]!;
      expect(firstLine).toContain('[优先核验·独立审查]');
      expect(firstLine).toContain('共 1 条，其中 critical/major 1 条');
      expect(firstLine).toContain('[major@p] 画布对调用链的描述不完整 -> 补充 helper 调用与返回值说明');
      expect(firstLine).toContain('先不要做偏空页试排');
      expect(secondFull).not.toContain('reason:"优化偏空页"');
      expect(secondFull).not.toContain('页过空，照各页的 advice 做');

      const thirdFull = h.prompts[2]!.at(-1)!.content!;
      const thirdTodo = thirdFull.split('待办：').at(-1)!;
      expect(thirdTodo.split('\n')[0]).not.toContain('[优先核验·独立审查]');
      expect(thirdFull).toContain('reason:"优化偏空页"');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });

    it('commit_only 轮 todo 首行输出仅调用 finish 的明确指令', async () => {
      const h = setup([[finish]]);
      await h.run({ maxRevisionTokens: 12_500 });
      expect(h.phases).toEqual(['commit_only']);
      const todo = h.prompts[0]!.at(-1)!.content!.split('待办：').at(-1)!;
      const firstLine = todo.split('\n')[0]!;
      expect(firstLine).toContain('[最终提交轮·仅调用 finish]');
      expect(firstLine).toContain('严禁再调用 inspect_deck / read_source / measure_layout 或任何写入工具');
      expect(firstLine).toContain('请立即基于当前画布单独调用 finish');
      expect(todo).toContain('剩余修版额度已接近上限，本轮为最终提交轮，请核对当前画布并单独调用 finish');
      expect(h.states.at(-1)?.exitStatus).toBe('completed');
    });
  });
});

describe('M4 对话式指令与审查意见转修', () => {
  const convergence = '当前硬校验与版面指标已全部达标';
  const directive = '把第 2 页的描述改成仅在超时后重试';

  it('skipDraft 跳过 api.draft 与 applyDraft，直接对现稿进入 explore 修订循环', async () => {
    const h = setup([[edit], [finish]]);
    const draftSpy = vi.fn(h.api.draft);
    h.api.draft = draftSpy;
    await h.run({ skipDraft: true, userDirective: directive });
    expect(draftSpy).not.toHaveBeenCalled();
    expect(h.conditions.drafts).toBe(0);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]![0]!.content).toContain('用户指令（必须完成，不可忽略）');
    expect(h.prompts[0]![0]!.content).toContain(directive);
    const todo = h.prompts[0]!.at(-1)!.content!.split('待办：').at(-1)!;
    expect(todo.split('\n')[0]).toContain('[用户指令·必须完成]');
    expect(todo.split('\n')[0]).toContain(directive);
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('存在 userDirective 且尚未改稿时即使版面健康也不发 suggestFinish，改稿后恢复', async () => {
    const h = setup([[tool('read_source', { unitId: 's0' })], [edit], [finish]]);
    await h.run({ userDirective: directive });
    expect(h.prompts[0]!.at(-1)!.content).toContain('[用户指令·必须完成]');
    expect(h.prompts[0]!.at(-1)!.content).not.toContain(convergence);
    const round2 = h.prompts[1]!.at(-1)!.content!;
    expect(round2).toContain('已取回原文片段');
    expect(round2).not.toContain(convergence);
    expect(round2.split('待办：').at(-1)!.split('\n')[0]).toContain('[用户指令·必须完成]');
    expect(round2.split('待办：').at(-1)!.split('\n')[0]).toContain('尚未按指令改稿');
    expect(h.prompts[2]!.at(-1)!.content).toContain(convergence);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('无 userDirective 时健康画布读后仍正常发出 suggestFinish（回归保护）', async () => {
    const h = setup([[tool('read_source', { unitId: 's0' })], [edit], [finish]]);
    await h.run();
    expect(h.prompts[1]!.at(-1)!.content).toContain(convergence);
  });

  it('initialReviewReport 在第 1 轮 todo 顶部注入优先核验，改稿后清空且审查折叠为 stale', async () => {
    const report: ReviewReport = {
      verdict: 'needs_fix',
      summary: '旧审查结论-M4',
      issues: [{
        severity: 'major', category: 'technical_fact', blockId: 'p', sourceLines: [2, 3],
        claim: '画布描述不完整', evidence: '源码第 2-3 行', suggestion: '补充重试条件',
      }],
      checkedAtCanvasVersion: 0,
      sourceVersion: 'v1',
      usage: { promptTokens: 700, completionTokens: 300 },
    };
    const h = setup([[edit], [finish]]);
    await h.run({ initialReviewReport: report });
    const first = h.prompts[0]!.at(-1)!.content!;
    expect(first.split('待办：').at(-1)!.split('\n')[0]).toContain('[优先核验·独立审查]');
    expect(first).toContain('画布描述不完整');
    expect(JSON.stringify(h.prompts[0])).toContain('旧审查结论-M4');
    const second = JSON.stringify(h.prompts[1]);
    expect(second).toContain('旧审查结论已过期');
    expect(second).not.toContain('旧审查结论-M4');
    expect(h.prompts[1]!.at(-1)!.content!.split('待办：').at(-1)!.split('\n')[0]).not.toContain('[优先核验·独立审查]');
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });

  it('传 initialReviewReport 且 done 时仍先执行改稿指令而非早收', async () => {
    const report: ReviewReport = {
      verdict: 'pass', summary: '无问题', issues: [],
      checkedAtCanvasVersion: 0, sourceVersion: 'v1',
    };
    const h = setup([[tool('read_source', { unitId: 's0' })], [edit], [finish]]);
    await h.run({ initialReviewReport: report, userDirective: directive });
    expect(h.prompts[0]!.at(-1)!.content).not.toContain(convergence);
    expect(h.prompts[1]!.at(-1)!.content).not.toContain(convergence);
    expect(h.conditions.edits).toBe(1);
    expect(h.states.at(-1)?.exitStatus).toBe('completed');
  });
});
