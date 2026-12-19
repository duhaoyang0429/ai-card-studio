import { describe, expect, it, vi } from 'vitest';
import {
  applyPatches,
  defaultDeckSettings,
  isRevisionDone,
  layoutScore,
  type AgentRunState,
  type ArticleIndex,
  type CardBlock,
  type DraftProposal,
  type LayoutSnapshot,
} from '@rcs/shared';
import { paginate } from '../../layout/paginate';
import { buildSnapshot } from '../../layout/report';
import { runAgent, type AgentContext, type DeckCheckpoint, type PreviewPatches, type RunnerApi } from '../runner';

const SOURCE: ArticleIndex = {
  images: new Map([['img1', { id: 'img1', origin: 'source', url: 'data:image/svg+xml,<svg/>', width: 936, height: 340 }]]),
  imageUnits: new Map([['img1', 's1']]),
  markdown: '',
};

function makeDraft(blocks: CardBlock[]): DraftProposal {
  return {
    contentType: 'opinion',
    targetCards: 4,
    rationale: '测试稿',
    blocks,
    cover: { title: '封面', variant: 'poster' },
    themeId: 'memo',
    accentId: 'red',
  };
}

function makeShotHarness(opts: {
  initialBlocks?: CardBlock[];
  shotImproves?: boolean;
  onSecondMeasure?: (ctrl: AbortController, mutateUser: () => void) => void | Promise<void>;
  isolated?: boolean;
  onPreview?: (ctrl: AbortController, mutateUser: () => void) => Promise<LayoutSnapshot | null> | LayoutSnapshot | null;
}) {
  const initialBlocks: CardBlock[] = opts.initialBlocks ?? [
    { id: 'h0', kind: 'h2', text: '小节一', sources: ['s1'] },
    { id: 'p0', kind: 'p', text: '正文内容' },
  ];
  const controller = new AbortController();
  const states: AgentRunState[] = [];
  const persistEvents: Array<{ op: string; persist: boolean; blocks: string[] }> = [];
  let deck: DeckCheckpoint = {
    blocks: structuredClone(initialBlocks),
    cover: { title: '封面', variant: 'poster' },
    settings: { ...defaultDeckSettings(), targetCards: 4 },
  };
  let measureCount = 0;
  let patchCalls = 0;
  let restoreCalls = 0;
  let commitTentativeCalls = 0;

  const snapFor = (blocks: CardBlock[]): LayoutSnapshot => {
    const hasImage = blocks.some((b) => b.kind === 'image');
    const fill = hasImage ? (opts.shotImproves ? 0.86 : 1.25) : 0.6;
    const overflow = hasImage && !opts.shotImproves;
    const pages = [
      { index: 0, blockIds: blocks.map((b) => b.id), section: '小节一', continued: false, fill, overflow },
      { index: 1, blockIds: [], section: 's2', continued: false, fill: 0.85, overflow: false },
      { index: 2, blockIds: [], section: 's3', continued: false, fill: 0.85, overflow: false },
    ];
    const usage = hasImage ? { used: 1, unused: [] } : { used: 0, unused: [{ id: 'img1', source: 's1' }] };
    return buildSnapshot(pages, blocks, 'opinion', deck.settings, usage);
  };

  let userEditSeq = 0;
  const mutateUser = () => {
    userEditSeq++;
    deck = {
      ...deck,
      blocks: deck.blocks.map((b) => (b.id === 'p0' ? { ...b, text: `用户手动修改的正文-${userEditSeq}` } : b)),
    };
  };

  const ctx: AgentContext = {
    applyDraft: (p) => {
      deck = {
        blocks: structuredClone(p.blocks),
        cover: { ...p.cover },
        settings: { ...deck.settings, targetCards: p.targetCards },
      };
    },
    checkpoint: () => structuredClone(deck),
    restore: (cp, restoreOpts) => {
      restoreCalls++;
      deck = structuredClone(cp);
      persistEvents.push({
        op: 'restore',
        persist: restoreOpts?.persist ?? true,
        blocks: deck.blocks.map((b) => b.kind),
      });
    },
    applyPatches: (args, patchOpts) => {
      patchCalls++;
      const res = applyPatches(deck.blocks, args.patches ?? [], SOURCE);
      if (res.applied) {
        deck = { ...deck, blocks: res.blocks };
        persistEvents.push({
          op: patchOpts?.tentative ? 'tentative_patch' : 'patch',
          persist: !patchOpts?.tentative,
          blocks: deck.blocks.map((b) => b.kind),
        });
      }
      return { applied: res.applied, skipped: res.skipped };
    },
    commitTentative: () => {
      commitTentativeCalls++;
      persistEvents.push({
        op: 'commit_tentative',
        persist: true,
        blocks: deck.blocks.map((b) => b.kind),
      });
    },
    applyCover: (c) => {
      deck = { ...deck, cover: { ...deck.cover, ...c } };
    },
    applySettings: (s) => {
      deck = { ...deck, settings: { ...deck.settings, ...s } };
    },
    measure: async () => {
      measureCount++;
      if (measureCount === 2 && opts.onSecondMeasure) {
        await opts.onSecondMeasure(controller, mutateUser);
      }
      return snapFor(deck.blocks);
    },
    onState: (s) => states.push(s),
  };

  const previewPatches: PreviewPatches | undefined = opts.isolated
    ? async (cp, args) => {
        const res = applyPatches(cp.blocks, args.patches ?? [], SOURCE);
        if (!res.applied) return null;
        if (opts.onPreview) return opts.onPreview(controller, mutateUser);
        return snapFor(res.blocks);
      }
    : undefined;

  const stepMock = vi.fn().mockResolvedValue({
    message: { role: 'assistant', toolCalls: [{ id: 'fin', name: 'finish', args: {} }] },
    finishReason: 'tool_calls',
  });

  const api: RunnerApi = {
    draft: vi.fn().mockResolvedValue(makeDraft(initialBlocks)),
    step: stepMock,
  };

  return {
    ctx,
    api,
    stepMock,
    controller,
    states,
    persistEvents,
    previewPatches,
    getDeck: () => deck,
    getCounts: () => ({ measureCount, patchCalls, restoreCalls, commitTentativeCalls }),
  };
}

describe('fillWithShots interruption, isolation, and user-edit safety', () => {
  it('commits and persists when auto-shot improves score (in-place & isolated)', async () => {
    for (const isolated of [false, true]) {
      const h = makeShotHarness({ shotImproves: true, isolated });
      await runAgent(h.ctx, {
        deckId: 'd1',
        signal: h.controller.signal,
        api: h.api,
        previewPatches: h.previewPatches,
      });
      expect(h.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p', 'image']);
      expect(h.getCounts().restoreCalls).toBe(0);
      expect(h.getCounts().commitTentativeCalls).toBe(1);
      expect(h.persistEvents.some((e) => e.op === 'commit_tentative' && e.persist)).toBe(true);
      expect(h.states.at(-1)?.phase).toBe('done');
    }
  });

  it('never mutates official deck when isolated trial worsens score', async () => {
    const h = makeShotHarness({ shotImproves: false, isolated: true });
    await runAgent(h.ctx, {
      deckId: 'd2',
      signal: h.controller.signal,
      api: h.api,
      previewPatches: h.previewPatches,
    });
    expect(h.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(h.getCounts().patchCalls).toBe(0);
    expect(h.getCounts().restoreCalls).toBe(0);
    expect(h.persistEvents).toEqual([]);
  });

  it('restores without persisting when in-place trial worsens score', async () => {
    const h = makeShotHarness({ shotImproves: false, isolated: false });
    await runAgent(h.ctx, { deckId: 'd3', signal: h.controller.signal, api: h.api });
    expect(h.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    // 初始和 settle 各尝试补图一次、均因溢出无持久化撤回
    expect(h.getCounts().restoreCalls).toBe(2);
    expect(h.persistEvents.every((e) => e.persist === false)).toBe(true);
  });

  it('restores cleanly on cancel and timeout in in-place mode without persisting', async () => {
    const cancelled = makeShotHarness({
      shotImproves: false,
      isolated: false,
      onSecondMeasure: (ctrl) => ctrl.abort(),
    });
    await runAgent(cancelled.ctx, { deckId: 'd4', signal: cancelled.controller.signal, api: cancelled.api });
    expect(cancelled.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(cancelled.getCounts().restoreCalls).toBe(1);
    expect(cancelled.persistEvents.every((e) => e.persist === false)).toBe(true);
    expect(cancelled.stepMock).not.toHaveBeenCalled();

    const timedOut = makeShotHarness({
      shotImproves: false,
      isolated: false,
      onSecondMeasure: () => {
        throw new Error('测量超时');
      },
    });
    await expect(
      runAgent(timedOut.ctx, { deckId: 'd5', signal: timedOut.controller.signal, api: timedOut.api }),
    ).rejects.toThrow('测量超时');
    expect(timedOut.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(timedOut.getCounts().restoreCalls).toBe(1);
    expect(timedOut.persistEvents.every((e) => e.persist === false)).toBe(true);
  });

  it('never touches official deck on cancel or timeout during isolated preview', async () => {
    const cancelled = makeShotHarness({
      shotImproves: true,
      isolated: true,
      onPreview: (ctrl) => {
        ctrl.abort();
        return null;
      },
    });
    await runAgent(cancelled.ctx, {
      deckId: 'd6',
      signal: cancelled.controller.signal,
      api: cancelled.api,
      previewPatches: cancelled.previewPatches,
    });
    expect(cancelled.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(cancelled.getCounts().patchCalls).toBe(0);
    expect(cancelled.persistEvents).toEqual([]);

    const timedOut = makeShotHarness({
      shotImproves: true,
      isolated: true,
      onPreview: () => {
        throw new Error('试排超时');
      },
    });
    await expect(
      runAgent(timedOut.ctx, {
        deckId: 'd7',
        signal: timedOut.controller.signal,
        api: timedOut.api,
        previewPatches: timedOut.previewPatches,
      }),
    ).rejects.toThrow('试排超时');
    expect(timedOut.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(timedOut.getCounts().patchCalls).toBe(0);
    expect(timedOut.persistEvents).toEqual([]);
  });

  it('does not roll back user manual edits made during shot measurement or preview', async () => {
    // 1. In-place mode: user edits while measure() is in flight -> cancel must NOT clobber user edit
    const inPlace = makeShotHarness({
      shotImproves: false,
      isolated: false,
      onSecondMeasure: (ctrl, mutateUser) => {
        mutateUser();
        ctrl.abort();
      },
    });
    await runAgent(inPlace.ctx, { deckId: 'd8', signal: inPlace.controller.signal, api: inPlace.api });
    expect(inPlace.getCounts().restoreCalls).toBe(0);
    expect(inPlace.getDeck().blocks.find((b) => b.id === 'p0')?.text).toBe('用户手动修改的正文-1');

    // 2. Isolated mode: user edits while previewPatches() is in flight -> winning shot must NOT commit over user edit
    const isolated = makeShotHarness({
      shotImproves: true,
      isolated: true,
      onPreview: (_ctrl, mutateUser) => {
        mutateUser();
        return buildSnapshot(
          [
            { index: 0, blockIds: ['h0', 'p0', 'img_new'], section: '小节一', continued: false, fill: 0.86, overflow: false },
            { index: 1, blockIds: [], section: 's2', continued: false, fill: 0.85, overflow: false },
            { index: 2, blockIds: [], section: 's3', continued: false, fill: 0.85, overflow: false },
          ],
          [
            { id: 'h0', kind: 'h2', text: '小节一', sources: ['s1'] },
            { id: 'p0', kind: 'p', text: '正文内容' },
            { id: 'img_new', kind: 'image', imageId: 'img1', text: '' },
          ],
          'opinion',
          { ...defaultDeckSettings(), targetCards: 4 },
          { used: 1, unused: [] },
        );
      },
    });
    await runAgent(isolated.ctx, {
      deckId: 'd9',
      signal: isolated.controller.signal,
      api: isolated.api,
      previewPatches: isolated.previewPatches,
    });
    expect(isolated.getCounts().patchCalls).toBe(0);
    expect(isolated.getDeck().blocks.map((b) => b.kind)).toEqual(['h2', 'p']);
    expect(isolated.getDeck().blocks.find((b) => b.id === 'p0')?.text).toMatch(/^用户手动修改的正文-/);
  });

  it('prevents an aborted task from clobbering a restarted task deck or state', async () => {
    let deck: DeckCheckpoint = {
      blocks: [
        { id: 'h0', kind: 'h2', text: '小节一', sources: ['s1'] },
        { id: 'p0', kind: 'p', text: '初稿一' },
      ],
      cover: { title: '封面', variant: 'poster' },
      settings: { ...defaultDeckSettings(), targetCards: 4 },
    };
    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();
    let releaseTask1Measure!: () => void;
    let task1Measures = 0;

    const snap = (blocks: CardBlock[], fill: number, overflow: boolean, hasImg: boolean) =>
      buildSnapshot(
        [
          { index: 0, blockIds: blocks.map((b) => b.id), section: '小节一', continued: false, fill, overflow },
          { index: 1, blockIds: [], section: 's2', continued: false, fill: 0.85, overflow: false },
          { index: 2, blockIds: [], section: 's3', continued: false, fill: 0.85, overflow: false },
        ],
        blocks,
        'opinion',
        deck.settings,
        hasImg ? { used: 1, unused: [] } : { used: 0, unused: [{ id: 'img1', source: 's1' }] },
      );

    let activeRun = 1;
    let task1Restores = 0;
    const states2: AgentRunState[] = [];

    const ctx1: AgentContext = {
      applyDraft: () => {},
      checkpoint: () => structuredClone(deck),
      restore: (cp) => {
        if (activeRun !== 1) return;
        task1Restores++;
        deck = structuredClone(cp);
      },
      applyPatches: (args) => {
        const res = applyPatches(deck.blocks, args.patches ?? [], SOURCE);
        deck = { ...deck, blocks: res.blocks };
        return { applied: res.applied, skipped: res.skipped };
      },
      applyCover: () => {},
      applySettings: () => {},
      measure: async () => {
        task1Measures++;
        if (task1Measures === 2) {
          await new Promise<void>((resolve) => {
            releaseTask1Measure = resolve;
          });
        }
        const hasImg = deck.blocks.some((b) => b.kind === 'image');
        return snap(deck.blocks, hasImg ? 1.25 : 0.6, hasImg, hasImg);
      },
      onState: () => {},
    };

    const task1 = runAgent(ctx1, {
      deckId: 'restart',
      signal: ctrl1.signal,
      api: {
        draft: async () => makeDraft(deck.blocks),
        step: async () => ({ message: { role: 'assistant', toolCalls: [{ id: 'f', name: 'finish', args: {} }] }, finishReason: 'tool_calls' }),
      },
    });

    // 等 task1 进入第二次测量（已试插临时图）
    await vi.waitFor(() => expect(task1Measures).toBe(2));

    // 用户停止 task1 并立即启动 task2 写入新初稿
    ctrl1.abort();
    activeRun = 2;
    const newBlocks: CardBlock[] = [
      { id: 'h0', kind: 'h2', text: '新任务章节' },
      { id: 'p0', kind: 'p', text: '新任务正文' },
    ];
    const ctx2: AgentContext = {
      applyDraft: (p) => {
        deck = { blocks: structuredClone(p.blocks), cover: { ...p.cover }, settings: deck.settings };
      },
      checkpoint: () => structuredClone(deck),
      restore: (cp) => {
        deck = structuredClone(cp);
      },
      applyPatches: () => ({ applied: 0, skipped: [] }),
      applyCover: () => {},
      applySettings: () => {},
      measure: async () => snap(deck.blocks, 0.86, false, true),
      onState: (s) => states2.push(s),
    };
    await runAgent(ctx2, {
      deckId: 'restart',
      signal: ctrl2.signal,
      api: { draft: async () => makeDraft(newBlocks), step: vi.fn() },
    });

    // 现在 task1 的晚到测量终于返回，绝不能回滚 task2 的成果
    releaseTask1Measure();
    await task1;
    expect(task1Restores).toBe(0);
    expect(deck.blocks).toEqual(newBlocks);
    expect(states2.at(-1)?.phase).toBe('done');
  });

  it('preserves valid split-then-merge intermediate degradation with production paginate', async () => {
    const heights: Record<string, number> = {
      A: 100, a: 700, b: 300, c: 100, B: 100, d: 600, e: 300, C: 100, f: 900,
    };
    const blocks: CardBlock[] = Array.from('AabcBdeCf', (id) => ({
      id,
      kind: /[A-Z]/.test(id) ? ('h2' as const) : ('p' as const),
      text: id,
    }));
    let cp: DeckCheckpoint = {
      blocks: structuredClone(blocks),
      cover: { title: '封面', variant: 'poster' },
      settings: { ...defaultDeckSettings(), targetCards: 4 },
    };
    const states: AgentRunState[] = [];
    const measureNow = () => {
      const pages = paginate(cp.blocks, { heights, tails: {}, pictures: {}, grows: {} });
      return buildSnapshot(pages, cp.blocks, 'opinion', cp.settings, { used: 0, unused: [] });
    };
    const initialSnap = measureNow();
    const initialScore = layoutScore(initialSnap.report);
    expect(isRevisionDone(initialSnap, cp.blocks)).toBe(false);

    let round = 0;
    const ctx: AgentContext = {
      applyDraft: () => {},
      checkpoint: () => structuredClone(cp),
      restore: (next) => {
        cp = structuredClone(next);
      },
      applyPatches: (args) => {
        const res = applyPatches(cp.blocks, args.patches ?? [], { images: new Map(), imageUnits: new Map(), markdown: '' });
        cp = { ...cp, blocks: res.blocks };
        return { applied: res.applied, skipped: res.skipped };
      },
      applyCover: () => {},
      applySettings: () => {},
      measure: async () => measureNow(),
      onState: (s) => states.push(s),
    };
    const api: RunnerApi = {
      draft: async () => makeDraft(blocks),
      step: async () => {
        round++;
        // 第 1 轮先在 b 处 break（中间态分数 8.77 → 9.20 变差），第 2 轮把 B join 进来使整稿分数归零达标
        const patch =
          round === 1
            ? { op: 'setBreak' as const, blockId: 'b', hint: 'break' as const }
            : { op: 'setBreak' as const, blockId: 'B', hint: 'join' as const };
        return {
          message: {
            role: 'assistant',
            toolCalls: [{ id: `c${round}`, name: 'revise_blocks', args: { patches: [patch] } }],
          },
          finishReason: 'tool_calls',
        };
      },
    };

    await runAgent(ctx, { deckId: 'split-merge', api });
    const final = states.at(-1)!;
    const traj = final.telemetry!.scoreTrajectory;
    expect(traj[0]).toBeCloseTo(initialScore, 2);
    expect(traj[1]!).toBeGreaterThan(traj[0]!);
    expect(traj.at(-1)).toBe(0);
    expect(isRevisionDone(measureNow(), cp.blocks)).toBe(true);
    expect(final.telemetry?.rolledBackToBest).toBe(false);
  });

  it('isolates single-variable feedbackMode so Round 1 is byte-identical and Round 2 differs only by feedback line', async () => {
    const blocks: CardBlock[] = [
      { id: 'h0', kind: 'h2', text: '小节零' },
      { id: 'p0', kind: 'p', text: '内容' },
    ];
    const thin = buildSnapshot(
      [
        { index: 0, blockIds: ['h0'], section: '小节零', continued: false, fill: 0.1, overflow: false },
        { index: 1, blockIds: ['p0'], section: '小节零', continued: false, fill: 0.85, overflow: false },
        { index: 2, blockIds: [], section: 's', continued: false, fill: 0.85, overflow: false },
      ],
      blocks,
      'opinion',
      { ...defaultDeckSettings(), targetCards: 4 },
      { used: 0, unused: [] },
    );

    const capture = async (feedbackMode: 'none' | 'specific-only') => {
      const seen: unknown[][] = [];
      let cp: DeckCheckpoint = {
        blocks: structuredClone(blocks),
        cover: { title: '封面', variant: 'poster' },
        settings: { ...defaultDeckSettings(), targetCards: 4 },
      };
      const ctx: AgentContext = {
        applyDraft: () => {},
        checkpoint: () => structuredClone(cp),
        restore: (n) => {
          cp = structuredClone(n);
        },
        applyPatches: () => ({ applied: 0, skipped: [] }),
        applyCover: () => {},
        applySettings: () => {},
        measure: async () => thin,
        onState: () => {},
      };
      const api: RunnerApi = {
        draft: async () => makeDraft(blocks),
        step: async (_id, messages) => {
          seen.push(structuredClone(messages));
          return {
            message: {
              role: 'assistant',
              toolCalls: [
                {
                  id: `r${seen.length}`,
                  name: 'revise_blocks',
                  args: { patches: [{ op: 'setBreak', blockId: 'h0', hint: 'join' }] },
                },
              ],
            },
            finishReason: 'tool_calls',
          };
        },
      };
      await runAgent(ctx, { deckId: 'ablation', api, feedbackMode });
      return seen;
    };

    const ctrl = await capture('none');
    const treat = await capture('specific-only');
    expect(ctrl).toHaveLength(2);
    expect(treat).toHaveLength(2);
    // 第 1 轮完全字节一致
    expect(JSON.stringify(ctrl[0])).toBe(JSON.stringify(treat[0]));
    // 第 2 轮锚点与历史台账完全一致，仅最新 user 消息末尾多出一行近期操作反馈，无替代建议
    expect(JSON.stringify(ctrl[1]!.slice(0, 2))).toBe(JSON.stringify(treat[1]!.slice(0, 2)));
    const ctrlLast = (ctrl[1]![2] as { content: string }).content;
    const treatLast = (treat[1]![2] as { content: string }).content;
    expect(treatLast).toContain('近期操作：setBreak h0=join（正文首块没有上一页可并入）');
    expect(treatLast).not.toContain('可检查 index=');
    expect(treatLast.replace('\n近期操作：setBreak h0=join（正文首块没有上一页可并入）', '')).toBe(ctrlLast);
  });
});
