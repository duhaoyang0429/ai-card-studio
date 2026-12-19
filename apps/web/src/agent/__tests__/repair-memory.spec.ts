import { describe, expect, it, vi } from 'vitest';
import {
  applyPatches, clampSettings, defaultDeckSettings, isRevisionDone,
  type AgentMessage, type AgentRunState, type AgentToolCall, type BlockPatch, type CardBlock,
} from '@rcs/shared';
import { paginate } from '../../layout/paginate';
import { buildSnapshot } from '../../layout/report';
import { runAgent, type AgentContext, type DeckCheckpoint, type RunOptions } from '../runner';

const revise = (...patches: BlockPatch[]): AgentToolCall => ({
  id: 'patch', name: 'revise_blocks', args: { patches, reason: '调整分页' },
});
const set = (blockId: string, hint: BlockPatch['hint'] = 'join') =>
  revise({ op: 'setBreak', blockId, hint });
const font = (fontSize: number): AgentToolCall => ({ id: 'font', name: 'adjust_settings', args: { fontSize } });
const finish: AgentToolCall = { id: 'end', name: 'finish', args: {} };

// Uppercase IDs are chapter headings. Only the DOM heights are fixed, even
// across font changes, to isolate changes in settings from changes in layout.
function harness(prefix = '') {
  const heights = { A: 100, a: 700, b: 300, c: 100, B: 100, d: 600, e: 300, C: 100, f: 900, x: 100, n0: 100 };
  const blocks: CardBlock[] = Array.from(prefix + 'AabcBdeCf', id => ({
    id, text: id, kind: /[A-Z]/.test(id) ? 'h2' : 'p',
  }));
  const cover = { title: '封面', variant: 'poster' as const };
  let deck: DeckCheckpoint = { blocks, cover, settings: defaultDeckSettings() };
  const snapshot = () => {
    const active = deck.blocks.filter(b => b.id !== 'z'); // disabled in the editor
    const pages = paginate(active, { heights, tails: {}, grows: {}, pictures: {} });
    return buildSnapshot(pages, active, 'opinion', deck.settings, { used: 0, unused: [] });
  };
  const states: AgentRunState[] = [];
  const prompts: AgentMessage[][] = [];
  const events: Parameters<NonNullable<RunOptions['onDecision']>>[0][] = [];
  const controller = new AbortController();
  const patch = vi.fn<AgentContext['applyPatches']>(({ patches }) => {
    const result = applyPatches(deck.blocks, patches, { images: new Map(), imageUnits: new Map(), markdown: '' });
    deck = { ...deck, blocks: result.blocks };
    return result;
  });
  const measure = vi.fn(async () => snapshot());
  const ctx: AgentContext = {
    applyDraft: () => {},
    checkpoint: () => deck,
    restore: cp => { deck = cp; },
    applyPatches: patch,
    applyCover: vi.fn(),
    applySettings: changes => { deck = { ...deck, settings: clampSettings({ ...deck.settings, ...changes }) }; },
    measure,
    onState: s => states.push(s),
  };
  const run = (...rounds: AgentToolCall[][]) => runAgent(ctx, {
    deckId: 'test', signal: controller.signal, onDecision: e => events.push(e),
    api: {
      draft: async () => ({ blocks, cover, contentType: 'opinion', targetCards: 4, rationale: '' }),
      step: async (_, messages) => {
        const round = prompts.push(messages);
        const calls = rounds[round - 1];
        if (!calls) throw Error('Unexpected extra round');
        const toolCalls = calls.map((c, i) => ({ ...c, id: `${round}-${i}` }));
        return { message: { role: 'assistant', toolCalls }, finishReason: 'tool_calls' };
      },
    },
  });
  return { run, controller, patch, measure, snapshot, states, prompts, events, deck: ctx.checkpoint };
}

describe('runAgent state-aware repair', () => {
  it('blocks joining the first visible block without writing a hint or measuring again', async () => {
    const h = harness('z');
    await h.run([set('A')], [set('A')]);
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.measure).toHaveBeenCalledTimes(1);
    expect(h.events.map(e => e.status)).toEqual(['blocked', 'blocked']);
    const feedback = h.prompts[1]!.at(-1)!.content;
    expect(feedback).toContain('setBreak A=join');
    expect(feedback).toContain('没有上一页');
    expect(feedback).toContain('改试');
    expect(h.states.at(-1)?.telemetry?.rounds[1]?.skippedPatches).toBe(1);
  });

  it('allows the first heading to join when a visible introduction precedes it', async () => {
    const h = harness('x');
    await h.run([set('x')], [set('A'), finish]);
    expect(h.prompts[1]!.at(-1)!.content).toContain('A 能否并入前页');
    expect(h.deck().blocks.find(b => b.id === 'A')?.breakHint).toBe('join');
    expect(h.patch).toHaveBeenCalledTimes(1);
  });

  it('recognizes equivalent auto hints and clamped settings, allowing a different target', async () => {
    const h = harness();
    await h.run([
      set('C', null), revise({ op: 'setBreak', blockId: 'C' }),
      font(46), font(48), set('C'), set('C'), set('B'),
    ]);
    expect(h.events.map(e => e.status)).toEqual([
      'blocked', 'blocked', 'executed', 'blocked', 'executed', 'blocked', 'executed',
    ]);
    expect(h.measure).toHaveBeenCalledTimes(4);
    expect(h.deck().settings.fontSize).toBe(46);
  });

  it.each([false, true])('reconsiders an ineffective join only after settings change (%s)', async changed => {
    const h = harness();
    const retry: AgentToolCall = {
      id: 'retry', name: 'revise_blocks',
      args: { reason: '换一种说法', patches: [{ hint: 'join', blockId: 'C', op: 'setBreak' }] },
    };
    await h.run([set('C'), set('C', null), ...(changed ? [font(34)] : [])], [retry, finish]);
    expect(h.events[0]?.reason).toContain('实测分页与填充未变');
    expect(h.events.find(e => e.round === 2)?.status).toBe(changed ? 'executed' : 'blocked');
    expect(h.patch).toHaveBeenCalledTimes(changed ? 3 : 2);
    expect(h.deck().blocks.find(b => b.id === 'C')?.breakHint).toBe(changed ? 'join' : undefined);
  });

  it('lets a worse split proceed to a successful join on the next round', async () => {
    const h = harness();
    await h.run([set('b', 'break')], [set('B')]);
    const scores = h.states.at(-1)!.telemetry!.scoreTrajectory;
    expect(scores[1]).toBeGreaterThan(scores[0]!);
    expect(h.events.map(e => e.status)).toEqual(['executed', 'executed']);
    expect(isRevisionDone(h.snapshot(), h.deck().blocks)).toBe(true);
    expect(scores.at(-1)).toBe(0);
  });

  it('allows a previously reversed split that changed layout despite making the score worse', async () => {
    const h = harness();
    await h.run([set('b', 'break'), set('b', null)], [set('b', 'break'), set('B')]);
    expect(h.events.map(e => e.status)).toEqual(['executed', 'executed', 'executed', 'executed']);
    expect(isRevisionDone(h.snapshot(), h.deck().blocks)).toBe(true);
  });

  it('keeps patch order and does not poison a valid retry after truncated JSON', async () => {
    const h = harness();
    const batch = revise(
      { op: 'insert', blockId: '', block: { kind: 'p', text: '导语' } },
      { op: 'setBreak', blockId: 'A', hint: 'join' },
    );
    await h.run([{ ...batch, parseError: 'truncated' }], [batch, set('A'), finish]);
    expect(h.events.map(e => e.status)).toEqual(['invalid', 'executed', 'blocked', 'executed']);
    expect(h.events[2]?.reason).toContain('相同分页设置');
    expect(h.patch).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)?.telemetry?.rounds[1]).toMatchObject({ appliedPatches: 2, skippedPatches: 1 });
    // The inserted introduction produced another thin page, so best-of-N must undo the whole batch.
    expect(h.states.at(-1)?.telemetry?.rolledBackToBest).toBe(true);
    expect(h.deck().blocks[0]).toEqual({ id: 'A', kind: 'h2', text: 'A' });
  });

  it('does not treat an unknown patch outcome as proof of failure', async () => {
    const h = harness();
    h.patch.mockReturnValueOnce({ applied: 0, skipped: [] });
    await h.run([set('C')], [set('C')]);
    expect(h.patch).toHaveBeenCalledTimes(2);
    expect(h.events[0]?.reason).toContain('未确认');
    expect(h.deck().blocks.find(b => b.id === 'C')?.breakHint).toBe('join');
  });

  it('normalizes equivalent settings after a no-effect change and distinguishes a new target', async () => {
    const h = harness();
    await h.run([font(50), font(36)], [
      { id: 'again', name: 'adjust_settings', args: { reason: '再试', imageScale: 100, fontSize: 46 } },
      font(40), finish,
    ]);
    expect(h.events.map(e => e.status)).toEqual(['executed', 'executed', 'blocked', 'executed', 'executed']);
    expect(h.deck().settings.fontSize).toBe(40);
  });

  it('remembers a deterministic patch rejection across reordered keys but scopes it to its target', async () => {
    const h = harness();
    await h.run(
      [revise({ op: 'remove', blockId: 'A' })],
      [revise({ blockId: 'A', op: 'remove' }), revise({ op: 'remove', blockId: 'C' })],
    );
    expect(h.events.map(e => e.status)).toEqual(['executed', 'blocked', 'executed']);
    expect(h.patch).toHaveBeenCalledTimes(2);
    expect(h.states.at(-1)?.telemetry?.rounds[1]).toMatchObject({ appliedPatches: 0, skippedPatches: 2 });
  });

  it.each(['abort', 'timeout'])('stops on %s during measurement before the next tool', async mode => {
    const h = harness();
    h.measure.mockResolvedValueOnce(h.snapshot()).mockImplementationOnce(async () => {
      if (mode === 'timeout') throw Error('measurement timed out');
      h.controller.abort();
      return h.snapshot();
    });
    const result = h.run([font(34), set('B')]);
    if (mode === 'timeout') await expect(result).rejects.toThrow('measurement timed out');
    else await result;
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
    expect(h.states.some(s => s.phase === 'done')).toBe(false);
  });
});
