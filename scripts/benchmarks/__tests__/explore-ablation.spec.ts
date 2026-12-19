import { describe, expect, it, vi } from 'vitest';
import { ablationQueue, createPairedRequester, readingModes } from '../explore-ablation.mjs';
import { exploreCases } from '../explore-cases.mjs';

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
