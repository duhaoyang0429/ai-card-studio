import { describe, expect, it } from 'vitest';
import { markFailedRetries } from '../repair-metrics.mjs';

function attempt(fontSize: number, size: number, after = 4, tool = 'adjust_settings') {
  return {
    state: { fontSize, hints: {} },
    args: { fontSize: size },
    tool,
    before: 4,
    after,
    skipped: [],
    invalid: false,
    repeat: false,
    consecutiveFailedRetry: false,
  };
}
describe('autonomous layout repair', () => {
  it('distinguishes consecutive ineffective moves from a retry in exactly the same state', () => {
    const steps = [attempt(36, 40), attempt(40, 40), attempt(40, 40)];
    expect(markFailedRetries(steps)).toBe(1);
    expect(steps.map((s) => s.consecutiveFailedRetry)).toEqual([false, true, true]);
    expect(steps.map((s) => s.repeat)).toEqual([false, false, true]);
  });
  it('does not register an improvement or finish as a failed action', () => {
    const steps = [attempt(36, 40, 2), attempt(36, 40), attempt(40, 40, 4, 'finish')];
    expect(markFailedRetries(steps)).toBe(0);
    expect(steps.some((s) => s.consecutiveFailedRetry)).toBe(false);
  });
});
