import { describe, expect, it, vi } from 'vitest';
import { buildTrajectoryWindow, type AgentMessage } from '@rcs/shared';
import { sample, p95 } from '../common.mjs';
import { exactRestaurantState, irAtK } from '../metrics.mjs';
import { customerHistoryPrompt, dialoguePrompt } from '../dialogue-window.mjs';
import { aggregatePairwiseVerdict } from '../../eval-judge.mjs';

describe('benchmark metric contracts', () => {
  it('counts every relevant document in recall and grades discounted gain', () => {
    const m = irAtK(['other', 'a', 'b'], { a: 1, b: 2 });
    expect(m.recall1).toBe(0);
    expect(m.recall3).toBe(1);
    expect(m.mrr10).toBe(0.5);
    expect(m.ndcg10).toBeCloseTo((1 / Math.log2(3) + 3 / 2) / (3 + 1 / Math.log2(3)));
    expect(irAtK(['a'], { a: 1, b: 1 }).recall1).toBe(0.5);
  });
  it('scores abstentions and top-ten misses as zero', () => {
    for (const ids of [[], [...Array.from({ length: 10 }, (_, i) => String(i)), 'hit']]) {
      expect(irAtK(ids, { hit: 1 })).toEqual({ recall1: 0, recall3: 0, mrr10: 0, ndcg10: 0 });
    }
  });
  it('draws unique repeatable prefixes and uses nearest-rank P95', () => {
    const all = Array.from({ length: 100 }, (_, i) => i);
    expect(sample(all, 10)).toEqual(sample(all, 60).slice(0, 10));
    expect(new Set(sample(all, 60)).size).toBe(60);
    expect(p95(all)).toBe(94);
  });
  it('requires all three output slots and distinguishes dontcare from unspecified', () => {
    const pred = { food: 'thai', area: null, 'price range': 'dontcare' };
    const gold = { food: 'thai', 'price range': 'dontcare' };
    expect(exactRestaurantState(pred, gold, 'stop')).toBe(true);
    expect(exactRestaurantState(gold, gold, 'stop')).toBe(false);
    expect(exactRestaurantState({ ...pred, 'price range': null }, gold, 'stop')).toBe(false);
    expect(exactRestaurantState(pred, gold, 'length')).toBe(false);
  });
  it('maps both orders to candidate identity before comparing with human labels', () => {
    const verdict = aggregatePairwiseVerdict({ winner: 'second' }, { winner: 'first' });
    expect([verdict.pass1Mapped, verdict.pass2Mapped, verdict.winner]).toEqual(['B', 'B', 'B']);
    expect(aggregatePairwiseVerdict({ winner: 'first' }, { winner: 'first' }).positionBiasDetected).toBe(
      true,
    );
  });
});

describe('generic trajectory window', () => {
  it('adds only the antecedent of a short historical reply and leaves the current turn intact', () => {
    const history = [
      {
        system_transcript: 'First question?',
        transcript: 'I would like to find something interesting downtown.',
      },
      { system_transcript: 'What price range?', transcript: 'Any.' },
    ];
    const current = { system_transcript: 'Anything else?', transcript: 'No.' };
    const oldWindow = dialoguePrompt(history, current, 'C2');
    const paired = dialoguePrompt(history, current, 'C3');
    expect(oldWindow[1].content).toBe(history.map((t) => t.transcript).join('\n'));
    expect(customerHistoryPrompt(history, current)).toEqual(oldWindow);
    const excerpt = dialoguePrompt(history, current, 'head-tail')[1].content;
    expect(excerpt.startsWith('Staff: First')).toBe(true);
    expect(excerpt.endsWith('Any.')).toBe(true);
    expect(excerpt.match(/\S+/g)?.length).toBe(oldWindow[1].content.match(/\S+/g)?.length);
    expect(paired[1].content).toBe(history[0].transcript + '\nStaff: What price range?\nCustomer: Any.');
    expect(paired.at(-1)).toEqual(oldWindow.at(-1));
    expect(dialoguePrompt(history, current, 'C1')).toHaveLength(3);
    expect(dialoguePrompt(history, current, 'C0')).toHaveLength(4);
  });
  const anchor: AgentMessage[] = [{ role: 'system', content: 'task' }];
  const latest: AgentMessage[] = [
    { role: 'assistant', toolCalls: [{ id: 'x', name: 'search', args: {} }] },
    { role: 'tool', toolCallId: 'x', content: 'observation' },
  ];
  it('preserves anchors and complete latest tool interaction around the deterministic ledger', () => {
    expect(buildTrajectoryWindow(anchor, [1, 2], (history) => history.join('/'), latest)).toEqual([
      ...anchor,
      { role: 'user', content: '1/2' },
      ...latest,
    ]);
  });
  it('does not invoke the summarizer or add a ledger at turn one', () => {
    const ledger = vi.fn();
    expect(buildTrajectoryWindow(anchor, [], ledger, latest)).toEqual([...anchor, ...latest]);
    expect(ledger).not.toHaveBeenCalled();
  });
});
