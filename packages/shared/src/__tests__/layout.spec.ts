import { describe, expect, it } from 'vitest';
import {
  MIN_FILL,
  cleanBodyText,
  copyIssues,
  groundedCaption,
  imageGap,
  isCoreUnit,
  isLayoutHealthy,
  isRevisionDone,
  layoutScore,
  layoutTodo,
  sourceUnits,
  type CardBlock,
  type LayoutReport,
  type LayoutSnapshot,
  type SourceBlock,
} from '../index.js';

function healthyReport(overrides: Partial<LayoutReport> = {}): LayoutReport {
  return {
    totalCards: 8,
    contentPages: 7,
    overflowPages: [],
    thinPages: [],
    avgFill: 0.88,
    fills: [0.85, 0.9, 0.88, 0.86, 0.91, 0.84, 0.92],
    exceedsPlatformLimit: false,
    withinTarget: true,
    imagesUsed: 4,
    imagesMin: 3,
    imagesMax: 6,
    ...overrides,
  };
}

describe('layout scoring and health evaluation', () => {
  it('scores a healthy report as 0 and marks it healthy', () => {
    const report = healthyReport();
    expect(imageGap(report)).toBe(0);
    expect(isLayoutHealthy(report)).toBe(true);
    expect(layoutScore(report)).toBe(0);
  });

  it('penalizes overflow, thin deficit depth, platform limit, target mismatch, and image gap', () => {
    const slightlyThin = healthyReport({
      thinPages: [0],
      fills: [MIN_FILL - 0.05, 0.9, 0.88, 0.86, 0.91, 0.84, 0.92],
    });
    const veryThin = healthyReport({
      thinPages: [0],
      fills: [0.3, 0.9, 0.88, 0.86, 0.91, 0.84, 0.92],
    });
    const overflowing = healthyReport({
      overflowPages: [1],
      exceedsPlatformLimit: true,
      withinTarget: false,
      imagesUsed: 1,
      imagesMin: 3,
    });

    expect(isLayoutHealthy(slightlyThin)).toBe(false);
    expect(layoutScore(veryThin)).toBeGreaterThan(layoutScore(slightlyThin));
    expect(layoutScore(overflowing)).toBe(10 + 8 + 2 + 2);
    expect(imageGap(overflowing)).toBe(2);
    expect(imageGap(healthyReport({ imagesUsed: 8, imagesMax: 6 }))).toBe(-2);
  });

  it('detects AI-style copy issues while ignoring code blocks and "参与"', () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'p', text: '大家一起参与测试，效果很好。' },
      { id: 'b1', kind: 'code', code: 'const msg = "赋能闭环—底层逻辑与抓手";' },
      { id: 'b2', kind: 'p', text: '这个方法能够赋能业务——构建底层逻辑与闭环。' },
    ];

    const issues = copyIssues(blocks);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.blockId).toBe('b2');
    expect(issues[0]?.problems.some((p) => p.includes('禁用词'))).toBe(true);
    expect(issues[0]?.problems.some((p) => p.includes('破折号'))).toBe(true);
    expect(issues[0]?.problems.some((p) => p.includes('换成“和”'))).toBe(true);
  });

  it('combines layout health and copy checks in isRevisionDone and layoutTodo', () => {
    const blocks: CardBlock[] = [{ id: 'b0', kind: 'p', text: '这是一段赋能业务的干货满满介绍。' }];
    const snapshot: LayoutSnapshot = {
      report: healthyReport({ overflowPages: [2], thinPages: [4], imagesUsed: 2, imagesMin: 4 }),
      pages: [],
      unusedImages: [{ id: 'img3', source: 's1' }],
    };

    expect(isRevisionDone({ ...snapshot, report: healthyReport() }, blocks)).toBe(false);
    expect(isRevisionDone({ ...snapshot, report: healthyReport() }, [{ id: 'b0', kind: 'p', text: '平实自然的表达。' }])).toBe(
      true,
    );

    const todo = layoutTodo(snapshot, blocks);
    expect(todo).toContain('index 为 2 的页装不下');
    expect(todo).toContain('index 为 4 的页过空');
    expect(todo).toContain('还要补 2 张');
    expect(todo).toContain('AI 腔');
  });
});

describe('groundedCaption, cleanBodyText, and sourceUnits', () => {
  it('validates image captions against source markdown entities, numbers, quotes, and max length', () => {
    const source = 'TypeSafe 发布的 Jev 模型响应时间在 70 到 500 毫秒之间，官方称为「系统一模型」。';

    expect(groundedCaption('TypeSafe 的 Jev 响应在 70 到 500 毫秒', source)).toBe('TypeSafe 的 Jev 响应在 70 到 500 毫秒');
    expect(groundedCaption('官方称 Jev 为「系统一模型」', source)).toBe('官方称 Jev 为「系统一模型」');
    // 编造了原文没有的英文名或数字
    expect(groundedCaption('Claude 跑分达到 98.5', source)).toBeUndefined();
    // 超过 40 字直接拒绝
    expect(groundedCaption('这是一段超过四十个字的图注用来测试模型是否在自己编造画面里的各种界面细节和按钮位置', source)).toBeUndefined();
  });

  it('strips self-notes and standalone source lines from body text', () => {
    expect(cleanBodyText('数据来自官方测评｜图注：架构示意图')).toBe('数据来自官方测评');
    expect(cleanBodyText('图注未提供，留空')).toBe('');
    expect(cleanBodyText('数据来源：TypeSafe 官方博客')).toBe('');
    expect(cleanBodyText('普通正文段落原样保留')).toBe('普通正文段落原样保留');
  });

  it('splits source blocks into chapter units and distinguishes core units', () => {
    const sourceBlocks: SourceBlock[] = [
      { id: 'sb0', kind: 'p', text: '简短开篇。', section: '', sub: '' },
      { id: 'sb1', kind: 'h2', text: '核心章节', section: '核心章节', sub: '' },
      { id: 'sb2', kind: 'p', text: '正'.repeat(180), section: '核心章节', sub: '' },
      { id: 'sb3', kind: 'image', imageId: 'img0', section: '核心章节', sub: '' },
      { id: 'sb4', kind: 'h3', text: '子节', section: '核心章节', sub: '子节' },
      { id: 'sb5', kind: 'code', code: 'x'.repeat(500), section: '核心章节', sub: '子节' },
    ];

    const units = sourceUnits(sourceBlocks);
    expect(units).toHaveLength(3);
    expect(units[0]?.title).toBe('开篇');
    expect(isCoreUnit(units[0]!)).toBe(false);
    expect(units[1]?.title).toBe('核心章节');
    expect(units[1]?.imageIds).toEqual(['img0']);
    expect(isCoreUnit(units[1]!)).toBe(true);
    // 代码块不计入正文字数
    expect(units[2]?.title).toBe('核心章节 / 子节');
    expect(units[2]?.chars).toBe(0);
    expect(isCoreUnit(units[2]!)).toBe(false);
  });
});
