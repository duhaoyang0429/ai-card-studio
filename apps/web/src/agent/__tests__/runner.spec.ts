import { describe, expect, it, vi } from 'vitest';
import {
  defaultDeckSettings,
  type AgentRunState,
  type AgentToolCall,
  type CardBlock,
  type DraftProposal,
  type LayoutSnapshot,
} from '@rcs/shared';
import { runAgent, type AgentContext, type DeckCheckpoint, type RunnerApi, type RunOptions } from '../runner';

function makeProposal(blocks: CardBlock[]): DraftProposal {
  return {
    contentType: 'opinion',
    targetCards: 4,
    rationale: '观点类短文',
    blocks,
    cover: { title: '测试封面', variant: 'poster' },
    themeId: 'memo',
    accentId: 'red',
    metrics: {
      latencyMs: 1200,
      gapRetries: 1,
      model: 'deepseek-chat',
      usage: { promptTokens: 1500, completionTokens: 600 },
    },
  };
}

function makeSnapshot(opts: {
  thinPages?: number[];
  overflowPages?: number[];
  fills?: number[];
  blocks?: CardBlock[];
}): LayoutSnapshot {
  const fills = opts.fills ?? [0.85, 0.88, 0.86];
  const thinPages = opts.thinPages ?? [];
  const overflowPages = opts.overflowPages ?? [];
  const blocks = opts.blocks ?? [
    { id: 'b0', kind: 'h2', text: '章节一' },
    { id: 'b1', kind: 'p', text: '正常段落内容。' },
  ];
  return {
    report: {
      totalCards: fills.length + 1,
      contentPages: fills.length,
      overflowPages,
      thinPages,
      avgFill: Number((fills.reduce((a, b) => a + b, 0) / fills.length).toFixed(3)),
      fills,
      exceedsPlatformLimit: false,
      withinTarget: true,
      imagesUsed: 2,
      imagesMin: 2,
      imagesMax: 4,
    },
    pages: fills.map((fill, index) => ({
      index,
      fill,
      overflow: overflowPages.includes(index),
      blocks: blocks.map((b) => ({ id: b.id, kind: b.kind, text: b.text ?? '' })),
    })),
    unusedImages: [],
  };
}

function createHarness(snapshots: LayoutSnapshot[]) {
  const states: AgentRunState[] = [];
  let state: DeckCheckpoint = {
    blocks: [],
    cover: { title: '初始', variant: 'poster' },
    settings: defaultDeckSettings(),
  };
  let measureIdx = 0;
  const restored: DeckCheckpoint[] = [];

  const ctx: AgentContext = {
    applyDraft: (p) => {
      state = {
        blocks: [...p.blocks],
        cover: { ...p.cover },
        settings: { ...state.settings, targetCards: p.targetCards },
      };
    },
    checkpoint: () => ({
      blocks: state.blocks.map((b) => ({ ...b })),
      cover: { ...state.cover },
      settings: { ...state.settings },
    }),
    restore: (cp) => {
      restored.push(cp);
      state = cp;
    },
    applyPatches: ({ patches }) => {
      let applied = 0;
      const skipped: string[] = [];
      const next = [...state.blocks];
      for (const p of patches) {
        const idx = next.findIndex((b) => b.id === p.blockId);
        if (p.op === 'replace' && idx >= 0 && p.block) {
          next[idx] = { ...next[idx]!, ...p.block, id: next[idx]!.id };
          applied++;
        } else {
          skipped.push(`无法应用 ${p.op} ${p.blockId}`);
        }
      }
      state = { ...state, blocks: next };
      return { applied, skipped };
    },
    applyCover: (cover) => {
      state = { ...state, cover: { ...state.cover, ...cover } };
    },
    applySettings: (settings) => {
      state = { ...state, settings: { ...state.settings, ...settings } };
    },
    measure: async () => {
      const snap = snapshots[Math.min(measureIdx, snapshots.length - 1)]!;
      measureIdx++;
      return snap;
    },
    onState: (s) => states.push(s),
  };

  return { ctx, states, restored, getState: () => state };
}

describe('runAgent with context compaction and telemetry', () => {
  it('stops immediately when initial draft is healthy and records draft metrics', async () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '章节一' },
      { id: 'b1', kind: 'p', text: '平实自然的表达。' },
    ];
    const harness = createHarness([makeSnapshot({ blocks })]);
    const stepMock = vi.fn();
    const api: RunnerApi = {
      draft: vi.fn().mockResolvedValue(makeProposal(blocks)),
      step: stepMock,
    };

    await runAgent(harness.ctx, { deckId: 'deck_1', api });

    expect(stepMock).not.toHaveBeenCalled();
    const final = harness.states.at(-1)!;
    expect(final.phase).toBe('done');
    expect(final.round).toBe(0);
    expect(final.telemetry?.draftLatencyMs).toBe(1200);
    expect(final.telemetry?.draftGapRetries).toBe(1);
    expect(final.telemetry?.totalPromptTokens).toBe(1500);
    expect(final.telemetry?.totalCompletionTokens).toBe(600);
    expect(final.telemetry?.scoreTrajectory).toEqual([0]);
    expect(final.telemetry?.rolledBackToBest).toBe(false);
  });

  it('compacts historical context across revision rounds and records token/latency telemetry', async () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '章节一' },
      { id: 'b1', kind: 'p', text: '原始内容很长导致溢出。' },
    ];
    const snapInitial = makeSnapshot({ overflowPages: [0], thinPages: [2], fills: [1.05, 0.86, 0.45], blocks });
    const snapRound1 = makeSnapshot({ overflowPages: [], thinPages: [2], fills: [0.88, 0.86, 0.55], blocks });
    const snapRound2 = makeSnapshot({ overflowPages: [], thinPages: [], fills: [0.88, 0.86, 0.84], blocks });

    const harness = createHarness([snapInitial, snapRound1, snapRound2]);
    const sentMessagesPerRound: number[] = [];

    const api: RunnerApi = {
      draft: vi.fn().mockResolvedValue(makeProposal(blocks)),
      step: vi.fn().mockImplementation(async (_deckId, messages) => {
        sentMessagesPerRound.push(messages.length);
        const callIndex = sentMessagesPerRound.length;
        return {
          message: {
            role: 'assistant',
            toolCalls: [
              {
                id: `call_${callIndex}`,
                name: 'revise_blocks',
                args: {
                  reason: `第 ${callIndex} 轮修订`,
                  patches: [{ op: 'replace', blockId: 'b1', block: { text: `修订版 ${callIndex}` } }],
                },
              },
            ],
          },
          finishReason: 'tool_calls',
          latencyMs: 900 + callIndex * 100,
          model: 'deepseek-chat',
          usage: { promptTokens: 800, completionTokens: 200 },
        };
      }),
    };

    await runAgent(harness.ctx, { deckId: 'deck_2', api });

    // 第 1 轮 2 条消息（初稿锚点 + 最新快照），第 2 轮 3 条（初稿锚点 + 历史压缩台账 + 最新快照）
    expect(sentMessagesPerRound).toEqual([2, 3]);

    const final = harness.states.at(-1)!;
    expect(final.phase).toBe('done');
    expect(final.round).toBe(2);
    expect(final.telemetry?.rounds).toHaveLength(2);
    expect(final.telemetry?.totalPromptTokens).toBe(1500 + 800 * 2);
    expect(final.telemetry?.totalCompletionTokens).toBe(600 + 200 * 2);
    expect(final.telemetry?.scoreTrajectory[0]).toBeGreaterThan(final.telemetry!.scoreTrajectory[1]!);
    expect(final.telemetry?.scoreTrajectory.at(-1)).toBe(0);
    expect(final.telemetry?.totalSavedContextChars).toBeGreaterThan(0);
    expect(final.telemetry?.rolledBackToBest).toBe(false);
  });

  it('rolls back to the best checkpoint (Best-of-N) when subsequent rounds degrade layoutScore', async () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '章节一' },
      { id: 'b1', kind: 'p', text: '初始段落。' },
    ];
    // 初始分数约 4.6（1 个薄页） -> R1 变好到 2.6 -> R2 变差（出现溢出 12.6） -> R3 仍差（14.6） -> 触发连续 2 轮停机并回退到 R1
    const snapInitial = makeSnapshot({ thinPages: [2], fills: [0.86, 0.88, 0.5], blocks });
    const snapBest = makeSnapshot({ thinPages: [2], fills: [0.86, 0.88, 0.7], blocks });
    const snapWorse1 = makeSnapshot({ overflowPages: [0], thinPages: [2], fills: [1.08, 0.88, 0.7], blocks });
    const snapWorse2 = makeSnapshot({ overflowPages: [0], thinPages: [2], fills: [1.08, 0.88, 0.5], blocks });

    // 测量顺序：initial -> R1(snapBest) -> R2(snapWorse1) -> R3(snapWorse2) -> settle rollback measure(snapBest)
    const harness = createHarness([snapInitial, snapBest, snapWorse1, snapWorse2, snapBest]);
    let round = 0;

    const api: RunnerApi = {
      draft: vi.fn().mockResolvedValue(makeProposal(blocks)),
      step: vi.fn().mockImplementation(async () => {
        round++;
        return {
          message: {
            role: 'assistant',
            toolCalls: [
              {
                id: `c_${round}`,
                name: 'revise_blocks',
                args: {
                  reason: `R${round}`,
                  patches: [{ op: 'replace', blockId: 'b1', block: { text: `版本-${round}` } }],
                },
              },
            ],
          },
          finishReason: 'tool_calls',
          latencyMs: 500,
          usage: { promptTokens: 500, completionTokens: 120 },
        };
      }),
    };

    await runAgent(harness.ctx, { deckId: 'deck_3', api });

    expect(harness.restored).toHaveLength(1);
    expect(harness.getState().blocks.find((b) => b.id === 'b1')?.text).toBe('版本-1');

    const final = harness.states.at(-1)!;
    expect(final.phase).toBe('done');
    expect(final.note).toContain('已退回最好的一版');
    expect(final.telemetry?.rolledBackToBest).toBe(true);
  });
});

describe('finish summary in the final telemetry snapshot', () => {
  const thin = makeSnapshot({ thinPages: [1], fills: [0.9, 0.6, 0.8] });
  const measure: AgentToolCall = { id: 'measure', name: 'measure_layout', args: {} };
  const finish = (summary: unknown, id = 'finish'): AgentToolCall => ({ id, name: 'finish', args: { summary } });

  function run(ctx: AgentContext, toolCalls: AgentToolCall[], options: Partial<RunOptions> = {}) {
    return runAgent(ctx, {
      deckId: 'summary',
      api: {
        draft: async () => makeProposal([
          { id: 'b0', kind: 'h2', text: '章节一', sources: ['s0'] },
          { id: 'b1', kind: 'p', text: '正常段落内容。' },
        ]),
        step: async () => ({ message: { role: 'assistant', toolCalls }, finishReason: 'tool_calls' }),
      },
      ...options,
    });
  }

  it('keeps the last valid summary even when layout passes in the same round, then clears it on rerun', async () => {
    const h = createHarness([thin, makeSnapshot({})]);
    await run(h.ctx, [measure, finish('旧摘要', 'f1'), finish('  已调整\n  <b>标题</b>  ', 'f2'), finish(' ')]);
    expect(h.states.slice(0, -1).every(s => !s.telemetry?.finishSummary)).toBe(true);
    expect(h.states.at(-1)).toMatchObject({ phase: 'done', telemetry: { finishSummary: '已调整 <b>标题</b>' } });
    expect(h.states.at(-1)?.note).toContain('全部达标');
    await run(h.ctx, []);
    expect(h.states.at(-1)?.telemetry).not.toHaveProperty('finishSummary');
  });

  it.each([200, 201])('limits %i Unicode code points without splitting emoji', async count => {
    const h = createHarness([thin]);
    await run(h.ctx, [finish('📚'.repeat(count))]);
    expect(h.states.at(-1)?.telemetry?.finishSummary).toBe(count === 200 ? '📚'.repeat(200) : '📚'.repeat(199) + '…');
  });

  it('ignores malformed, empty and failed calls without changing the stop reason', async () => {
    const h = createHarness([thin]);
    await run(h.ctx, [
      { ...finish('参数损坏', 'f1'), parseError: 'truncated' },
      { id: 'f2', name: 'finish', args: null },
      { id: 'f3', name: 'finish', args: {} },
      finish(42, 'f4'), finish('  \n '),
    ]);
    expect(h.states.at(-1)?.note).toContain('结束迭代');
    expect(h.states.at(-1)?.telemetry).not.toHaveProperty('finishSummary');
  });

  it('discards the summary when the final layout rolls back', async () => {
    const h = createHarness([thin, makeSnapshot({ overflowPages: [0] }), thin]);
    await run(h.ctx, [measure, finish('末稿说明')]);
    expect(h.states.at(-1)?.telemetry?.rolledBackToBest).toBe(true);
    expect(h.states.at(-1)?.telemetry).not.toHaveProperty('finishSummary');
  });

  it('does not publish a captured summary after cancellation', async () => {
    const h = createHarness([thin]);
    const controller = new AbortController();
    await run(h.ctx, [finish('未完成')], { signal: controller.signal, onDecision: () => controller.abort() });
    expect(h.states.some(s => s.phase === 'done' || s.telemetry?.finishSummary)).toBe(false);
  });

  it('suppresses an earlier finish when the user rejects an image edit in the same round', async () => {
    const h = createHarness([thin]);
    await run(h.ctx, [finish('已配图'), {
      id: 'insert', name: 'revise_blocks',
      args: { patches: [{ op: 'insert', blockId: 'b1', block: { kind: 'image', imageId: 'shot' } }] },
    }], {
      semanticConfirm: async () => 'reject',
      source: {
        images: new Map([['shot', { id: 'shot', origin: 'source', url: 'data:image/svg+xml,<svg/>', width: 936, height: 360 }]]),
        imageUnits: new Map([['shot', 's0']]),
        markdown: '正常段落内容。',
      },
    });
    expect(h.states.at(-1)?.note).toContain('拒绝');
    expect(h.states.every(s => !s.telemetry?.finishSummary)).toBe(true);
  });
});

describe('isolated font previews after a stall', () => {
  const thin = makeSnapshot({ thinPages: [1], fills: [0.9, 0.6, 0.8] });
  const ok = makeSnapshot({});
  function setup(text = '保持原文。') {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '章节一' },
      { id: 'b1', kind: 'p', text, note: '人工批注', breakHint: 'break' },
    ];
    const h = createHarness([thin]);
    const controller = new AbortController();
    const writes = vi.spyOn(h.ctx, 'applySettings');
    const measure = vi.spyOn(h.ctx, 'measure');
    const preview = vi.fn<NonNullable<RunOptions['previewFont']>>(async () => thin);
    const run = (finish = false) => runAgent(h.ctx, {
      deckId: 'deck', signal: controller.signal, previewFont: preview,
      api: {
        draft: async () => makeProposal(blocks),
        step: async () => ({
          message: { role: 'assistant', toolCalls: [
            { id: 't', name: finish ? 'finish' : 'adjust_settings', args: { fontSize: 36 } },
          ] },
          finishReason: 'tool_calls',
        }),
      },
    });
    return { ...h, blocks, controller, writes, measure, preview, run };
  }

  it('uses at most four distinct neighbors and leaves an unsolved checkpoint untouched', async () => {
    const h = setup();
    await h.run();
    expect(h.preview.mock.calls.map(([, size]) => size)).toEqual([38, 34, 40, 32]);
    expect(h.writes).not.toHaveBeenCalled();
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)?.report).toEqual(thin.report);
  });

  it('tries a smaller font on overflow, commits only that field, and revalidates', async () => {
    const h = setup();
    h.measure.mockResolvedValueOnce(makeSnapshot({ overflowPages: [1] })).mockResolvedValueOnce(ok);
    h.preview.mockResolvedValueOnce(ok);
    await h.run();
    expect(h.preview).toHaveBeenCalledTimes(1);
    expect(h.writes.mock.calls).toEqual([[{ fontSize: 34 }]]);
    expect(h.getState().blocks).toEqual(h.blocks);
    expect(h.getState().settings).toEqual({ ...defaultDeckSettings(), targetCards: 4, fontSize: 34 });
    expect(h.states.at(-1)?.report).toEqual(ok.report);
    expect(h.states.at(-1)?.telemetry?.scoreTrajectory.at(-1)).toBe(0);
  });

  it.each(['mismatch', 'abort', 'timeout'])('undoes a preview commit on %s', async mode => {
    const h = setup();
    h.preview.mockResolvedValueOnce(ok);
    h.measure.mockResolvedValueOnce(thin).mockImplementationOnce(async () => {
      if (mode === 'timeout') throw Error('timeout');
      if (mode === 'abort') h.controller.abort();
      return thin;
    });
    if (mode === 'timeout') await expect(h.run()).rejects.toThrow('timeout');
    else await h.run();
    expect(h.writes.mock.calls).toEqual([[{ fontSize: 38 }], [{ fontSize: 36 }]]);
    expect(h.getState().settings.fontSize).toBe(36);
    expect(h.getState().blocks).toEqual(h.blocks);
    if (mode === 'mismatch') {
      expect(h.measure).toHaveBeenCalledTimes(3);
      expect(h.states.at(-1)?.report).toEqual(thin.report);
    } else expect(h.states.some(s => s.phase === 'done')).toBe(false);
  });

  it('does not write a candidate when cancelled during preview', async () => {
    const h = setup();
    h.preview.mockImplementationOnce(async () => { h.controller.abort(); return ok; });
    await h.run();
    expect(h.preview).toHaveBeenCalledTimes(1);
    expect(h.writes).not.toHaveBeenCalled();
    expect(h.states.some(s => s.phase === 'done')).toBe(false);
  });

  it('respects finish and skips font-only search when the copy cannot pass', async () => {
    const finish = setup(), copy = setup('赋能');
    await finish.run(true);
    await copy.run();
    expect(finish.preview).not.toHaveBeenCalled();
    expect(copy.preview).not.toHaveBeenCalled();
  });
});

describe('整稿覆盖保护', () => {
  it('legacy 遇到带锁稿件在初稿前停下，不能触发整稿恢复', async () => {
    const h = createHarness([makeSnapshot({})]);
    const checkpoint = h.ctx.checkpoint;
    h.ctx.checkpoint = () => ({...checkpoint(), lockedBlockIds:['b1']});
    const api = { draft:vi.fn(), step:vi.fn() };
    await runAgent(h.ctx, { deckId:'d', api });
    expect(api.draft).not.toHaveBeenCalled();
    expect(api.step).not.toHaveBeenCalled();
    expect(h.restored).toHaveLength(0);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });

  it.each(['explore','legacy'] as const)('%s 初稿在途新增锁，不得 applyDraft', async mode => {
    const h = createHarness([makeSnapshot({})]);
    const checkpoint = h.ctx.checkpoint;
    const lockedBlockIds: string[] = [];
    h.ctx.checkpoint = () => ({...checkpoint(), lockedBlockIds:[...lockedBlockIds]});
    const api = { draft:async () => { lockedBlockIds.push('b1'); return makeProposal([]); }, step:vi.fn() };
    const apply = vi.spyOn(h.ctx, 'applyDraft');
    await runAgent(h.ctx, { deckId:'d', api, mode });
    expect(apply).not.toHaveBeenCalled();
    expect(h.restored).toHaveLength(0);
    expect(h.states.at(-1)?.exitStatus).toBe('needs_input');
  });
});
