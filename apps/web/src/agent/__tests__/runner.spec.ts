import { describe, expect, it, vi } from 'vitest';
import {
  defaultDeckSettings,
  type AgentRunState,
  type CardBlock,
  type DraftProposal,
  type LayoutSnapshot,
} from '@rcs/shared';
import { runAgent, type AgentContext, type DeckCheckpoint, type RunnerApi } from '../runner';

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
