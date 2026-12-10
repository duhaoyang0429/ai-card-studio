import { describe, expect, it } from 'vitest';
import type { CardBlock, LayoutSnapshot } from '@rcs/shared';
import {
  buildSlidingMessages,
  estimateMessagesChars,
  extractProblemBlocks,
  formatHistoryLedger,
  summarizeRound,
  type CompactedRoundSummary,
} from '../context-compactor';

function makeSnapshot(overrides: Partial<LayoutSnapshot> = {}): LayoutSnapshot {
  return {
    report: {
      totalCards: 10,
      contentPages: 9,
      overflowPages: [2],
      thinPages: [5],
      avgFill: 0.78,
      fills: [0.85, 0.88, 1.08, 0.86, 0.84, 0.52, 0.82, 0.87, 0.89],
      exceedsPlatformLimit: false,
      withinTarget: true,
      imagesUsed: 4,
      imagesMin: 4,
      imagesMax: 7,
    },
    pages: [
      { index: 0, fill: 0.85, overflow: false, blocks: [{ id: 'b0', kind: 'h2', text: '健康页一' }] },
      { index: 2, fill: 1.08, overflow: true, blocks: [{ id: 'b2', kind: 'p', text: '溢出页正文' }] },
      { index: 5, fill: 0.52, overflow: false, blocks: [{ id: 'b5', kind: 'p', text: '偏空页正文' }], advice: '补 4 行细节' },
    ],
    unusedImages: [{ id: 'img9', source: 's3' }],
    ...overrides,
  };
}

describe('sliding context compaction', () => {
  it('extracts only blocks on overflow/thin pages or with copy issues', () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '健康页一' },
      { id: 'b1', kind: 'p', text: '完全正常的段落。' },
      { id: 'b2', kind: 'p', text: '溢出页正文内容很长。' },
      { id: 'b5', kind: 'p', text: '偏空页正文。' },
      { id: 'b8', kind: 'p', text: '这一段赋能业务构建底层逻辑。' },
    ];
    const problem = extractProblemBlocks(blocks, makeSnapshot());
    expect(problem.map((b) => b.id)).toEqual(['b2', 'b5', 'b8']);
  });

  it('keeps sliding window message count bounded and folds old snapshots into compact ledger lines', () => {
    const blocks: CardBlock[] = [
      { id: 'b0', kind: 'h2', text: '健康页一' },
      { id: 'b2', kind: 'p', text: '溢出页正文' },
      { id: 'b5', kind: 'p', text: '偏空页正文' },
    ];
    const snap = makeSnapshot();

    const history: CompactedRoundSummary[] = [
      summarizeRound({
        round: 1,
        toolNames: ['revise_blocks'],
        appliedPatches: 2,
        skippedReasons: ['截图 img2 不能跨章节配图'],
        scoreBefore: 16.4,
        scoreAfter: 12.1,
        improved: true,
        snapshot: snap,
      }),
      summarizeRound({
        round: 2,
        toolNames: ['revise_blocks', 'measure_layout'],
        appliedPatches: 1,
        skippedReasons: [],
        scoreBefore: 12.1,
        scoreAfter: 6.4,
        improved: true,
        snapshot: snap,
      }),
    ];

    const ledger = formatHistoryLedger(history);
    expect(ledger).toContain('第 1 轮');
    expect(ledger).toContain('16.40 → 12.10（改善）');
    expect(ledger).toContain('截图 img2 不能跨章节配图');
    expect(ledger).toContain('第 2 轮');

    const result = buildSlidingMessages({
      contentType: 'tutorial',
      targetCards: 10,
      history,
      latestSnapshot: snap,
      blocks,
      todo: '1. 删短第 2 页\n2. 补厚第 5 页',
      stalledLastRound: true,
    });

    // 无论跑了多少轮，发给模型的消息恒为 3 条：初稿锚点 + 历史折叠台账 + 最新一轮快照
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0]?.role).toBe('assistant');
    expect(result.messages[1]?.content).toContain('第 1 轮');
    expect(result.messages[2]?.content).toContain('上一轮排版没有变好');
    expect(result.messages[2]?.content).toContain('"overflowPages":[2]');
    expect(result.messages[2]?.content).toContain('"id":"b2"');
    expect(result.messages[2]?.content).not.toContain('"id":"b1"');
    expect(result.compactedChars).toBe(estimateMessagesChars(result.messages));
  });

  it('produces significantly smaller context than naive multi-round snapshot appending', () => {
    const bigPages = Array.from({ length: 12 }, (_, i) => ({
      index: i,
      fill: i === 3 ? 0.5 : 0.88,
      overflow: false,
      blocks: [
        { id: `h${i}`, kind: 'h2' as const, text: `第 ${i + 1} 章节核心结论摘要与案例对比` },
        { id: `p${i}`, kind: 'p' as const, text: `详细内容摘要第 ${i + 1} 段，包含性能指标与工程实践细节。` },
      ],
      ...(i === 3 ? { advice: '本页还差 5 行，建议补充组件或细节' } : {}),
    }));
    const snap = makeSnapshot({
      report: {
        totalCards: 13,
        contentPages: 12,
        overflowPages: [],
        thinPages: [3],
        avgFill: 0.84,
        fills: bigPages.map((p) => p.fill),
        exceedsPlatformLimit: false,
        withinTarget: true,
        imagesUsed: 4,
        imagesMin: 4,
        imagesMax: 7,
      },
      pages: bigPages,
    });
    const blocks: CardBlock[] = bigPages.flatMap((p) => [
      { id: p.blocks[0]!.id, kind: 'h2', text: p.blocks[0]!.text },
      { id: p.blocks[1]!.id, kind: 'p', text: p.blocks[1]!.text },
    ]);

    const history = [1, 2, 3].map((round) =>
      summarizeRound({
        round,
        toolNames: ['revise_blocks', 'measure_layout'],
        appliedPatches: 2,
        skippedReasons: [],
        scoreBefore: 10 - round,
        scoreAfter: 9 - round,
        improved: true,
        snapshot: snap,
      }),
    );

    const compacted = buildSlidingMessages({
      contentType: 'tutorial',
      targetCards: 12,
      history,
      latestSnapshot: snap,
      blocks,
      todo: '1. 补厚第 3 页',
    });

    // 模拟旧版 3 轮全量追加（4 份完整快照 JSON）
    const naiveChars = JSON.stringify(snap).length * 4 + 1200;
    expect(compacted.compactedChars).toBeLessThan(naiveChars * 0.55);
  });
});
