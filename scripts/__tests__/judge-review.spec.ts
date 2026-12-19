import { describe, expect, it, vi } from 'vitest';
import { reviewSwapped, runPairwiseJudge } from '../eval-judge.mjs';

const options = {
  model: 'offline-test',
  articleTitle: 'test',
  articleExcerpt: 'source',
  draftA: { cover: 'Alpha' },
  draftB: { cover: 'Beta' },
  reviewConflicts: true,
};

function mockChat(...winners: string[]) {
  return vi.fn(async () => ({
    content: JSON.stringify({ winner: winners.shift(), reason: 'blind rationale' }),
    usage: { promptTokens: 50, completionTokens: 10 },
    latencyMs: 1,
  }));
}

describe('optional blind conflict review', () => {
  it('keeps two-call consensus including unanimous ties', async () => {
    for (const [a, b, expected] of [
      ['first', 'second', 'A'],
      ['tie', 'tie', 'tie'],
    ]) {
      const chat = mockChat(a, b);
      expect(await runPairwiseJudge(chat, options)).toMatchObject({ winner: expected, reviewed: false });
      expect(chat).toHaveBeenCalledTimes(2);
    }
  });

  it('remaps an independent third vote and counts usage for all calls', async () => {
    const chat = mockChat('second', 'second', 'first');
    const verdict = await runPairwiseJudge(chat, options);
    const swapped = reviewSwapped(JSON.stringify(options.draftA), JSON.stringify(options.draftB));
    expect(reviewSwapped(JSON.stringify(options.draftB), JSON.stringify(options.draftA))).toBe(!swapped);
    expect(verdict).toMatchObject({
      winner: swapped ? 'B' : 'A',
      reviewed: true,
      consistent: false,
      positionBiasDetected: true,
      usage: { promptTokens: 150, completionTokens: 30 },
    });
    const third = chat.mock.calls.at(-1) as unknown as [Array<{ content: string }>];
    expect(third[0]).toHaveLength(2);
    expect(third[0][1].content).not.toContain('blind rationale');
  });

  it('preserves default conservative ties and refuses malformed review votes', async () => {
    expect(
      await runPairwiseJudge(mockChat('first', 'tie'), { ...options, reviewConflicts: false }),
    ).toMatchObject({ winner: 'tie' });
    await expect(runPairwiseJudge(mockChat('first', 'tie', 'invalid'), options)).rejects.toThrow(
      'Invalid review',
    );
  });
});
