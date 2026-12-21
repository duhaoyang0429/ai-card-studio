import { describe, expect, it } from 'vitest';
import { formatAgentNotice } from '../AgentStatus';

describe('formatAgentNotice', () => {
  it('翻译单个错误码，并保留 totalCards 兜底', () => {
    expect(formatAgentNotice('仍有未解决的硬错误，请检查 TOO_MANY_CARDS', 20)).toBe(
      '当前共 20 张，超过平台 18 张上限',
    );
    expect(formatAgentNotice('TOO_MANY_CARDS')).toBe('卡片总数超过平台 18 张上限');
    expect(formatAgentNotice('仍有未解决的硬错误，请检查 CONTENT_CLIPPED 1,3')).toBe(
      '部分页面内容溢出，需要删短或拆页',
    );
    expect(formatAgentNotice('CODE_FIDELITY b2 第 18 行 代码被改写')).toBe(
      '部分代码块未通过源码溯源校验',
    );
  });

  it('多个错误码去重后用中文分号合并，且不残留裸错误码', () => {
    const note =
      '仍有未解决的硬错误，请检查 CONTENT_CLIPPED 1、CODE_FIDELITY b2 第 18 行 改写、' +
      'MISSING_SOURCE_REF b3、SOURCE_REF_CODE_MISMATCH b4 不一致、CONTENT_CLIPPED 2、TOO_MANY_CARDS';
    const text = formatAgentNotice(note, 21);
    expect(text).toBe(
      '部分页面内容溢出，需要删短或拆页；部分代码块未通过源码溯源校验；当前共 21 张，超过平台 18 张上限',
    );
    expect(text).not.toMatch(/\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/);
  });

  it('普通中文文案原样返回，空值返回空字符串', () => {
    expect(formatAgentNotice('连续重复操作没有新结果，已暂停，请检查当前稿件')).toBe(
      '连续重复操作没有新结果，已暂停，请检查当前稿件',
    );
    expect(formatAgentNotice('探索修版已结束，排版未溢出', 6)).toBe('探索修版已结束，排版未溢出');
    expect(formatAgentNotice(undefined, 10)).toBe('');
  });
});
