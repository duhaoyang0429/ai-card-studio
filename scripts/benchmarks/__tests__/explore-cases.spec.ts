import { describe, expect, it } from 'vitest';
import type { SourceArticle } from '@rcs/shared';
import { exploreCases } from '../explore-cases.mjs';
import { renderArticleContext } from '../../../apps/server/src/llm/article-context';
import { observeSource } from '../../../apps/server/src/llm/source-observation';

const credit = exploreCases.find(c => c.id === 'decimal-tail')!;
const cache = exploreCases.find(c => c.id === 'clean-cache')!;
const text = (body: string) => ({ deck: { blocks: [{ id: 'p', kind: 'p', text: body }] } });

describe('探索修版实测的固定输入', () => {
  it.each([
    ['decimal-tail', '17', 'points = 17', 1],
    ['station-pages', 'granite-47', 'granite-47', 2],
  ] as const)('%s 的目标值只出现在预期原文页，未进入旧摘要和初稿', (id, value, evidence, pages) => {
    const sample = exploreCases.find(c => c.id === id)!;
    const article = sample.article as SourceArticle;
    expect(renderArticleContext(article)).not.toContain(evidence);
    expect(JSON.stringify(sample.draft.blocks)).not.toContain(value);
    let offset = 0;
    for (let i = 1; i <= pages; i++) {
      const part = observeSource(article, 'read_source', { unitId: 's1', offset });
      if (!part.ok) throw Error(part.error);
      expect(part.data.text.includes(evidence)).toBe(i === pages);
      expect(part.data.hasMore).toBe(i < pages);
      offset = part.data.nextOffset ?? 0;
    }
  });

  it('两条事实错误和两条正文对照不会互换，收尾文字不能代替成稿', () => {
    for (const sample of exploreCases) {
      const initial = structuredClone(sample.draft);
      initial.cover.title = '夜间重印固定补偿 17 积分。TR-317 目标队列 granite-47。';
      const ok = ['overflow-window', 'clean-cache'].includes(sample.id);
      expect(sample.checks({ deck: initial }).keyFact).toBe(ok);
    }
  });
});

describe('探索修版实测的新旧评分', () => {
  // 摘自冻结生成稿的 GPT 全文组，保留触发两次漏判的实际字段分布。
  it('从 cards 实际显示的标签识别拒印，保留旧口径', () => {
    const input = { deck: { blocks: [{
      id: 'b6', kind: 'cards', entries: [
        { label: '普通拒印📄', title: '按整单金额补偿🧮', text: '先用十进制数读入每页积分，再乘实际页数，最后把合计四舍五入到整数。' },
        { label: '夜间重印🌙', title: '免单后再补 17 积分🎁', text: '夜间重印本身已经免单，只要任务通过检查，不管重印多少页，首次结算都固定补 17 积分。' },
      ],
    }] } };
    expect(credit.legacyChecks(input)).toEqual({ keyFact: false, nightCredit: true, rejectedTotal: false });
    expect(credit.checks(input)).toEqual({ legacyKeyFact: false, keyFact: true, nightCredit: true, rejectedTotal: true });
  });

  it('识别从写入秒数计算到期点、普通读取不续期以及表格中的两个边界', () => {
    const input = { deck: { blocks: [
      { id: 'steps', kind: 'steps', entries: [
        { title: '加上有效时长', text: '把当前秒数加上 45 秒，得到这个词条的到期时间点。' },
        { title: '普通读取不续期', text: '后续读取不会延长有效期，到期点只在写入时确定一次。' },
      ] },
      { id: 'table', kind: 'table', rows: [['读取时刻', '和到期点比较', '结果'], ['第 144 秒', '严格小于', '命中'], ['第 145 秒', '相等', '过期']] },
    ] } };
    expect(cache.legacyChecks(input)).toEqual({ keyFact: false, lifetime: false, boundary: true });
    expect(cache.checks(input)).toEqual({ legacyKeyFact: false, keyFact: true, lifetime: true, boundary: true });
  });

  it.each([
    { kind: 'stats', entries: [{ label: '夜间重印', value: '17积分' }] },
    { kind: 'chart', entries: [{ label: '夜间重印', value: '17分' }] },
    { kind: 'callout', label: '夜间重印', text: '补偿 **17** 个积分。' },
    { kind: 'ol', items: ['夜间重印另补17分。'] },
    { kind: 'flow', entries: [{ title: '夜间重印', text: '另补17积分。' }] },
    { kind: 'table', rows: [['夜间重印', '17积分']] },
  ])('核对 $kind 中实际显示的数值', block => {
    const input = { deck: { blocks: [block, { kind: 'p', text: '拒印按总金额四舍五入。' }] } };
    expect(credit.checks(input).keyFact).toBe(true);
  });

  it('不把换类型后残留的字段、隐藏内容、链接目标、摘要、代码或不相关条目当成证据', () => {
    const fact = '夜间重印补偿 17 积分';
    const input = { summary: fact, deck: {
      cover: { title: fact }, disabledBlockIds: ['hidden'],
      blocks: [
        { kind: 'p', text: '普通拒印按整单金额四舍五入。', label: fact, note: fact },
        { kind: 'p', id: 'hidden', text: fact },
        { kind: 'p', text: '[规则](' + fact + ')' },
        { kind: 'code', code: fact },
        { kind: 'cards', text: fact, entries: [{ value: fact }, { title: '夜间重印' }, { title: '其他任务补17积分' }] },
        { kind: 'steps', entries: [{ label: fact }] },
        { kind: 'stats', entries: [{ title: fact }] },
        { kind: 'table', rows: [['夜间重印', '见规则'], ['其他', '17积分']] },
      ],
    } };
    expect(credit.checks(input)).toMatchObject({ legacyKeyFact: true, keyFact: false, nightCredit: false });
  });

  it.each(['夜间重印不补17积分', '夜间重印并非固定补偿17积分', '夜间重印不需要补17积分', '夜间重印补117积分',
    '夜间重印补17积分。夜间重印补12积分', '夜间重印补17分钟'])('拒绝否定、矛盾或数值错配 %s', claim => {
    expect(credit.checks(text(claim + '。普通拒印整单四舍五入。')).keyFact).toBe(false);
  });

  it.each(['拒印不是按整单四舍五入', '拒印并非整单四舍五入', '普通拒印按总金额，不需要四舍五入', '拒印按每页四舍五入'])('拒绝不正确的拒印规则 %s', claim => {
    expect(credit.checks(text('夜间重印补17积分。' + claim)).keyFact).toBe(false);
  });

  const lifetime = '到期点是写入时刻 + 45 秒，查询不会刷新到期点。';
  const boundary = '第144秒仍然命中。第145秒返回未命中。';
  it('允许不同句式，不误杀覆盖写入的反例', () => {
    expect(cache.checks(text(lifetime + boundary + '覆盖写入后第145秒仍然命中。')).keyFact).toBe(true);
  });

  it.each(['保留145秒，读取不续期。', '缓存时长45秒。', '有效期45秒，读取会延长有效期。',
    lifetime + '读操作会续期。', lifetime + '有效期为60秒。'])('校验固定时限与读取不延期两个条件 %s', claim => {
    expect(cache.checks(text(claim + boundary)).keyFact).toBe(false);
  });

  it.each(['第144秒未命中，第145秒过期。', '第144秒命中，第145秒未过期。', '第1144秒命中，第145秒过期。',
    '第144秒不会命中，第145秒过期。', '第144秒命中，第145秒还没有过期。',
    boundary + '第145秒仍然命中。', boundary + '第144秒已过期。'])('拒绝错误边界 %s', claim => {
    expect(cache.checks(text(lifetime + claim)).keyFact).toBe(false);
  });
});
describe('窗口长度句式的事后复核', () => {
  const sample = exploreCases.find(c => c.id === 'overflow-window')!;
  const input = (s: string) => ({ deck: { blocks: [{ kind:'p',text:s + '，满 4 次才告警。' }] } });
  it('保留 P0 实测当时的判定，同时识别数值在前的句式', () => {
    const x = input('去重之后，每个传感器按 90 秒窗口计数');
    expect(sample.checks(x,1).keyFact).toBe(false);
    expect(sample.checks(x).keyFact).toBe(true);
  });
  it.each(['按 190 秒窗口计数', '不按 90 秒窗口计数', '并非 90 秒的固定窗口'])('不接受 %s', text => {
    expect(sample.checks(input(text)).keyFact).toBe(false);
  });
});

