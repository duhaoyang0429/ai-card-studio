import { describe, expect, it } from 'vitest';
import { verifySingleVariableDiff } from '../card-recovery-feedback-control.mjs';

describe('single-variable feedback control diff checker', () => {
  it('accepts identical Round 1 messages with no hint or suggestion leakage', () => {
    const msgs = [
      { role: 'assistant', content: '{"contentType":"opinion","targetCards":4}' },
      { role: 'user', content: '体检结果\n这一轮要做：\n1. index 为 0 的页过空' },
    ];
    expect(verifySingleVariableDiff(msgs, structuredClone(msgs))).toEqual({ identical: true, feedbackLine: null });
  });

  it('accepts Round 2 messages differing ONLY by the single specific feedback line', () => {
    const ctrl = [
      { role: 'assistant', content: '{"contentType":"opinion","targetCards":4}' },
      { role: 'user', content: '历史台账：第 1 轮 跳过原因：动作未生效' },
      { role: 'user', content: '最新体检结果\n这一轮要做：\n1. index 为 0 的页过空\n请一次性精准提交' },
    ];
    const treat = structuredClone(ctrl);
    treat[2]!.content =
      '最新体检结果\n这一轮要做：\n1. index 为 0 的页过空\n近期操作：setBreak h0=join（正文首块没有上一页可并入）\n请一次性精准提交';
    expect(verifySingleVariableDiff(ctrl, treat)).toEqual({
      identical: false,
      feedbackLine: '近期操作：setBreak h0=join（正文首块没有上一页可并入）',
    });
  });

  it('rejects leakage of alternative suggestion or round-1 hint', () => {
    const ctrl = [
      { role: 'assistant', content: '{}' },
      { role: 'user', content: '当前统一字号 36。正文首块 h0 没有上一页' },
    ];
    expect(() => verifySingleVariableDiff(ctrl, structuredClone(ctrl))).toThrow(/round-1/);

    const ctrl2 = [
      { role: 'assistant', content: '{}' },
      { role: 'user', content: '待办' },
    ];
    const treat2 = [
      { role: 'assistant', content: '{}' },
      { role: 'user', content: '待办\n近期操作：setBreak h0=join（无效）\n可检查 index=2 页的 h1 能否并入前页。' },
    ];
    expect(() => verifySingleVariableDiff(ctrl2, treat2)).toThrow(/alternative suggestion/);
  });
});
