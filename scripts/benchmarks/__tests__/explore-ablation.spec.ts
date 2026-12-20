import { describe, expect, it, vi } from 'vitest';
import { ablationQueue, conditions, createPairedRequester, frozenRun, planAblationResume, readingModes } from '../explore-ablation.mjs';
import { exploreCases } from '../explore-cases.mjs';

describe('P0 消融续跑', () => {
  const queue = ablationQueue(exploreCases, 'offline');
  function checkpoint(count: number, failedIndex = -1) {
    const rows = queue.slice(0, count).map(({ c, arm, condition }, index) => ({
      id:c.id, arm, condition, ...(index === failedIndex && { error:'interrupted' }),
    }));
    const calls = rows.map(({ id, arm, condition }) => ({ id, label:arm, condition, prompt:100 }));
    return { live:true, draftRun:frozenRun, concurrency:1, shareThrough:8, conditions, rows, calls,
      order:queue.map(({ c, arm, condition }) => [c.id, arm, condition]) };
  }

  it('保留前 15 行，仅将中断行的全部请求转入中止记录', () => {
    const prior = checkpoint(16, 15);
    const failed = { ...prior.calls[15], prompt:0, error:429 };
    const previous = { ...failed, retry:1 };
    const plan = planAblationResume({ ...prior, calls:[...prior.calls, failed], abortedCalls:[previous] }, queue);
    expect(plan.keptRows).toEqual(prior.rows.slice(0, 15));
    expect(plan.keptCalls).toEqual(prior.calls.slice(0, 15));
    expect(plan.abortedCalls).toEqual([previous, prior.calls[15], failed]);
    expect(plan.remainingQueue).toHaveLength(17);
    expect(plan.remainingQueue).toEqual(queue.slice(15));
  });

  it('已有行全部成功时，多次续跑仍保留中止记录', () => {
    const prior = checkpoint(16);
    const abortedCalls = [{ ...prior.calls[15], error:429 }];
    const first = planAblationResume({ ...prior, abortedCalls }, queue);
    const second = planAblationResume({ ...prior, rows:first.keptRows, calls:first.keptCalls,
      abortedCalls:first.abortedCalls }, queue);
    expect(second).toEqual({ keptRows:prior.rows, keptCalls:prior.calls, abortedCalls, remainingQueue:queue.slice(16) });
  });

  it('拒绝非末行错误', () => {
    expect(() => planAblationResume(checkpoint(16, 2), queue)).toThrow(/non-trailing/i);
  });
  it('拒绝队列顺序不一致', () => {
    expect(() => planAblationResume(checkpoint(16), queue.slice().reverse())).toThrow(/order/i);
  });
  it('拒绝保留行中未配对的 A 或 C', () => {
    expect(() => planAblationResume(checkpoint(1), queue)).toThrow(/unpaired A\/C/i);
    expect(() => planAblationResume(checkpoint(6, 5), queue)).toThrow(/unpaired A\/C/i);
  });
});

describe('P0 消融配对', () => {
  it('两种阅读方式内部各自平衡运行位置和相邻顺序', () => {
    const jobs = ablationQueue(exploreCases, 'offline');
    expect(jobs).toHaveLength(32);
    for (const mode of readingModes) {
      const orders = exploreCases.map(c => jobs.filter(j => j.c.id === c.id && j.arm === mode).map(j => j.condition));
      for (let i = 0; i < 4; i++) {
        expect(orders[i].slice().sort().join('')).toBe('ABCD');
        expect(orders.map(o => o[i]).sort().join('')).toBe('ABCD');
      }
      expect(new Set(orders.flatMap(o => o.slice(1).map((v, i) => o[i] + v))).size).toBe(12);
    }
  });
  const sample = { id:'sample', arm:'generated-full', round:8, condition:'C' };
  it('同一题同一模式前八轮使用原始回复的深拷贝，允许 C 先运行', async () => {
    const dispatch = createPairedRequester();
    const send = vi.fn(async () => ({ answer: ['original'] }));
    const first = await dispatch(sample, {}, send);
    first.reply.answer.pop();
    const second = await dispatch({ ...sample, condition:'A' }, {}, send);
    expect(second.reply.answer).toEqual(['original']);
    expect(second.reusedFrom).toBe('C');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('实际请求体有变化就拒绝复用，不追加付费调用', async () => {
    const dispatch = createPairedRequester();
    const send = vi.fn(async () => ({}));
    await dispatch(sample, { tools:['a'] }, send);
    await expect(dispatch({ ...sample, condition:'A' }, { tools:['b'] }, send)).rejects.toThrow(/payloads differ/);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('不同题、阅读方式及分叉后的轮次不会共用回复', async () => {
    const dispatch = createPairedRequester();
    const send = vi.fn(async () => ({}));
    for (const change of [{}, { condition:'A', id:'other' }, { condition:'A', arm:'generated-explore' },
      { condition:'B' }, { condition:'D' }, { round:9 }, { condition:'A', round:9 }]) {
      await dispatch({ ...sample, ...change }, {}, send);
    }
    expect(send).toHaveBeenCalledTimes(7);
  });
});
