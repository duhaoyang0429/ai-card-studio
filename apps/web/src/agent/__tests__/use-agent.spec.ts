import { describe, expect, it, vi } from 'vitest';
import {
  buildArticleIndex,
  defaultCover,
  defaultDeckSettings,
  type AgentMessage,
  type AgentToolCall,
  type CardBlock,
  type Deck,
  type LayoutSnapshot,
  type SourceArticle,
} from '@rcs/shared';
import type { DeckLayout } from '../../layout/useDeckLayout';
import { createDeckEditor, type UpdateDeck } from '../../editor/useDeckEditor';
import type { RunnerApi } from '../runner';
import { useAgent, type AgentDecisionEntry, type UseAgentResult } from '../useAgent';

// node 测试环境没有 DOM。这里用最小 hook 调度器直接调用 useAgent，
// 模拟 React 重渲染与 effect，把真实 Agent 循环接到 createDeckEditor 上验证撤销快照。
const H = vi.hoisted(() => {
  interface EffectSlot {
    deps?: readonly unknown[];
    cleanup?: void | (() => void);
  }
  interface PendingEffect {
    index: number;
    fn: () => void | (() => void);
    deps?: readonly unknown[];
  }
  const state = {
    slots: [] as unknown[],
    callbackSlots: [] as Array<{ fn: unknown; deps?: readonly unknown[] }>,
    effectSlots: [] as EffectSlot[],
    pending: [] as PendingEffect[],
    cursor: 0,
    measureFor: null as null | ((blocks: unknown[]) => unknown),
  };
  return { state };
});

vi.mock('react', () => {
  const s = H.state;
  const React = {
    useState(init: unknown) {
      const index = s.cursor++;
      if (!(index in s.slots)) s.slots[index] = typeof init === 'function' ? (init as () => unknown)() : init;
      const set = (value: unknown) => {
        const prev = s.slots[index];
        const next = typeof value === 'function' ? (value as (p: unknown) => unknown)(prev) : value;
        s.slots[index] = next;
        const trial = next as { blocks?: unknown[]; onMeasure?: (m: unknown, blocks: unknown[]) => void } | null;
        if (trial && typeof trial === 'object' && Array.isArray(trial.blocks) &&
            typeof trial.onMeasure === 'function' && s.measureFor) {
          queueMicrotask(() => trial.onMeasure!(s.measureFor!(trial.blocks!), trial.blocks!));
        }
      };
      return [s.slots[index], set];
    },
    useRef(init: unknown) {
      const index = s.cursor++;
      if (!(index in s.slots)) s.slots[index] = { current: init };
      return s.slots[index] as { current: unknown };
    },
    useCallback(fn: unknown, deps?: readonly unknown[]) {
      const index = s.cursor++;
      const prev = s.callbackSlots[index];
      if (prev && deps && prev.deps && prev.deps.length === deps.length &&
          deps.every((dep, i) => Object.is(dep, prev.deps![i]))) {
        return prev.fn;
      }
      s.callbackSlots[index] = { fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const index = s.cursor++;
      const prev = s.effectSlots[index];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length ||
        deps.some((dep, i) => !Object.is(dep, prev.deps![i]));
      if (changed) s.pending.push({ index, fn, deps });
    },
    useSyncExternalStore() {
      s.cursor++;
      return null;
    },
    useDebugValue() {},
    useMemo(fn: () => unknown) {
      s.cursor++;
      return fn();
    },
  };
  return { ...React, default: React };
});

const tool = (name: AgentToolCall['name'], args: unknown = {}): AgentToolCall => ({ id: 'call_' + name, name, args });
const finish = tool('finish', { summary: '已按指令修订' });
const replaceP = (text: string) => tool('revise_blocks', {
  patches: [{ op: 'replace', blockId: 'p', block: { kind: 'p', text } }],
});

function snapshotFor(deck: Deck): LayoutSnapshot {
  const blocks = deck.blocks.map(block => ({ id: block.id, kind: block.kind, text: block.text ?? '' }));
  return {
    report: {
      totalCards: 2, contentPages: 1, overflowPages: [], thinPages: [], fills: [0.8], avgFill: 0.8,
      exceedsPlatformLimit: false, withinTarget: true, imagesUsed: 0, imagesMin: 0, imagesMax: 0,
    },
    pages: [{ index: 0, fill: 0.8, overflow: false, blocks }],
    unusedImages: [],
  };
}

function setupHarness(script: AgentToolCall[][], hooks: {
  source?: SourceArticle;
  onStep?: (round: number, current: () => UseAgentResult) => void;
} = {}) {
  const article: SourceArticle = hooks.source ?? {
    id: 'a', title: '指令测试', markdown: '仅在超时后重试。', images: [], createdAt: '', updatedAt: '',
    blocks: [{ id: 'ab', kind: 'p', text: '仅在超时后重试。' }],
  };
  const source = buildArticleIndex(article);
  const initialBlocks: CardBlock[] = [
    { id: 'p', kind: 'p', text: '任何错误都重试。' },
    { id: 'q', kind: 'p', text: '第二块。' },
  ];
  const initialDeck: Deck = {
    id: 'd', articleId: 'a', version: 1, settings: defaultDeckSettings(), cover: defaultCover('指令测试'),
    contentType: 'opinion', blocks: structuredClone(initialBlocks), disabledBlockIds: [], overlays: [],
    lockedBlockIds: [], lockedPages: [], status: 'ready', createdAt: '', updatedAt: '',
  };
  const editor = createDeckEditor(initialDeck, () => {}, () => null);
  const unmount = editor.mount();

  H.state.slots = [];
  H.state.callbackSlots = [];
  H.state.effectSlots = [];
  H.state.pending = [];
  H.state.cursor = 0;
  H.state.measureFor = (blocks: unknown[]) => ({
    heights: Object.fromEntries((blocks as CardBlock[]).map(block => [block.id, 120])),
    tails: Object.fromEntries((blocks as CardBlock[]).map(block => [block.id, 0])),
    pictures: {}, grows: {},
  });

  const prompts: AgentMessage[][] = [];
  const modes: Array<string | undefined> = [];
  let current: UseAgentResult;

  const render = (): UseAgentResult => {
    H.state.cursor = 0;
    H.state.pending = [];
    current = useAgent(editor.snapshot().deck, updateDeck, layout, source, {
      isolatedTrial: true,
      api,
      userEditSeq: () => editor.snapshot().userEditSeq,
      measureTimeoutMs: 1000,
    });
    flushEffects();
    return current;
  };

  const updateDeck: UpdateDeck = (updater, opts) => {
    editor.updateAgentDeck(updater, opts);
    render();
  };

  const flushEffects = () => {
    for (const { index, fn, deps } of H.state.pending.splice(0)) {
      const prev = H.state.effectSlots[index];
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = fn();
      H.state.effectSlots[index] = { deps, cleanup };
    }
  };

  const layout = {
    settled: true,
    pages: [{ index: 0, blockIds: initialBlocks.map(b => b.id), section: '', continued: false, fill: 0.8, overflow: false }],
    snapshot: () => snapshotFor(editor.snapshot().deck),
    activeBlocks: initialBlocks,
    onMeasure: () => {},
  } as unknown as DeckLayout;

  const api: RunnerApi = {
    draft: vi.fn(async () => { throw new Error('instruct 不应调用 draft'); }),
    step: vi.fn(async (_deckId: string, messages: AgentMessage[], _model?: string, _signal?: AbortSignal, mode?: string) => {
      modes.push(mode);
      prompts.push(messages);
      const calls = script[prompts.length - 1];
      if (!calls) throw new Error('多余的模型请求');
      hooks.onStep?.(prompts.length, () => render());
      return {
        message: { role: 'assistant' as const, toolCalls: calls },
        finishReason: 'tool_calls' as const,
        usage: { promptTokens: 100, completionTokens: 20 },
      };
    }),
    observe: vi.fn(async (_deckId, _name, args) => ({
      ok: true as const,
      data: {
        ...((args as { unitId?: string })?.unitId ? { unitId: (args as { unitId: string }).unitId } : {}),
        text: '证据', offset: 0, hasMore: false,
      },
    })),
  };

  const waitFor = async (predicate: (agent: UseAgentResult) => boolean, label = 'condition') => {
    for (let i = 0; i < 600; i++) {
      const agent = render();
      if (predicate(agent)) return agent;
      if (agent.state.phase === 'failed') throw new Error('Agent failed: ' + (agent.state.error ?? agent.state.note));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const last = render();
    throw new Error('等待超时：' + label + ' ' + JSON.stringify({
      phase: last.state.phase, round: last.state.round, note: last.state.note, error: last.state.error,
      running: last.running, prompts: prompts.length, decisions: last.decisions,
    }));
  };

  render();
  return {
    editor,
    api,
    prompts,
    modes,
    render,
    waitFor,
    current: () => current,
    dispose: () => {
      unmount();
      for (const slot of H.state.effectSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup();
      }
    },
  };
}

describe('M4 useAgent.instruct 对话式指令', () => {
  it('强制 explore + skipDraft，实时收集 decisions，多步修改只产生 1 条撤销快照且 1 次 undo 完整还原', async () => {
    const secondEdit = tool('revise_blocks', {
      patches: [
        { op: 'replace', blockId: 'p', block: { kind: 'p', text: '超过三次再报错。' } },
        { op: 'replace', blockId: 'q', block: { kind: 'p', text: '补充说明。' } },
      ],
    });
    const script: AgentToolCall[][] = [[replaceP('只在超时后重试。')], [secondEdit], [finish]];
    const captured = { decisions: [] as AgentDecisionEntry[], seq: -1 };
    let harness: ReturnType<typeof setupHarness> | null = null;
    const h = setupHarness(script, {
      onStep: (round, current) => {
        if (round === 2) {
          captured.decisions = current().decisions;
          captured.seq = harness!.editor.snapshot().userEditSeq;
        }
      },
    });
    harness = h;
    try {
      const before = structuredClone(h.editor.snapshot().deck.blocks);
      const originalInstruct = h.current().instruct;
      originalInstruct('把文案改成超过三次再报错', {
        reviewReport: {
          verdict: 'needs_fix', summary: '请修正重试次数', issues: [{
            severity: 'major', category: 'technical_fact', blockId: 'p', sourceLines: [1, 1],
            claim: '重试次数描述错误', evidence: '源码显示最多三次', suggestion: '改为超过三次再报错',
          }],
          checkedAtCanvasVersion: 0, sourceVersion: 'v1',
        },
      });

      const done = await h.waitFor(agent => !agent.running && agent.state.phase === 'done', 'instruct done');

      expect(h.api.draft).not.toHaveBeenCalled();
      expect(h.modes).toEqual(['explore', 'explore', 'explore']);
      expect(h.prompts).toHaveLength(3);
      // 第 1 轮 pinned 与待办顶部都携带用户指令，并注入初始审查报告
      expect(h.prompts[0]![0]!.content).toContain('用户指令（必须完成，不可忽略）');
      expect(h.prompts[0]![0]!.content).toContain('把文案改成超过三次再报错');
      const firstTodo = h.prompts[0]!.at(-1)!.content!.split('待办：').at(-1)!;
      expect(firstTodo.split('\n')[0]).toContain('[用户指令·必须完成]');
      expect(firstTodo).toContain('[优先核验·独立审查]');
      expect(JSON.stringify(h.prompts[0])).toContain('重试次数描述错误');

      // 第 2 轮请求发出前已实时收集到第 1 轮的工具决策轨迹
      expect(captured.decisions).toContainEqual(expect.objectContaining({
        round: 1, tool: 'revise_blocks', status: 'executed', changed: true,
      }));
      // 运行期间不递增 userEditSeq（绝不误判为用户手改）
      expect(captured.seq).toBe(0);
      expect(h.editor.snapshot().userEditSeq).toBe(0);

      // 多步修改后画布为最终版本
      expect(h.editor.snapshot().deck.blocks.map(b => b.text)).toEqual(['超过三次再报错。', '补充说明。']);
      expect(h.editor.snapshot().canUndo).toBe(true);
      expect(done.lastRunChanged).toBe(true);
      expect(done.decisions).toEqual([
        expect.objectContaining({ round: 1, tool: 'revise_blocks', status: 'executed', changed: true }),
        expect.objectContaining({ round: 2, tool: 'revise_blocks', status: 'executed', changed: true }),
        expect.objectContaining({ round: 3, tool: 'finish', status: 'executed', changed: false }),
      ]);

      // 仅 1 条撤销快照：按一次 undo 完整回到指令前，之后不可再撤销
      h.editor.undo();
      expect(h.editor.snapshot().deck.blocks).toEqual(before);
      expect(h.editor.snapshot().canUndo).toBe(false);
    } finally {
      h.dispose();
    }
  });

  it('instruct 空指令直接忽略，不产生任何请求', async () => {
    const h = setupHarness([[finish]]);
    try {
      const agent = h.render();
      agent.instruct('   ');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(h.api.step).not.toHaveBeenCalled();
      expect(h.api.draft).not.toHaveBeenCalled();
      expect(h.current().state.phase).toBe('idle');
    } finally {
      h.dispose();
    }
  });

  it('普通 start 不走 skipDraft，仍会调用 api.draft 并重置 lastRunChanged', async () => {
    const h = setupHarness([[finish]]);
    try {
      (h.api.draft as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
        contentType: 'opinion', targetCards: 2, rationale: '初稿',
        cover: defaultCover('指令测试'),
        blocks: [{ id: 'p', kind: 'p', text: '任何错误都重试。' }, { id: 'q', kind: 'p', text: '第二块。' }],
      }));
      h.current().start();
      const done = await h.waitFor(agent => !agent.running && agent.state.phase === 'done', 'start done');
      expect(h.api.draft).toHaveBeenCalledTimes(1);
      expect(done.lastRunChanged).toBe(false);
    } finally {
      h.dispose();
    }
  });
});
