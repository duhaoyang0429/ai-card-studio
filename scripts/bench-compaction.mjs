#!/usr/bin/env node
/**
 * 基于真实示例数据（examples/jev-deck-draft.json，14 张卡片）的零 API 成本离线基准脚本：
 * 对比修版 Agent 在 1~5 轮迭代中「旧版全量追加 messages[]」与「新版滑动上下文压缩」的
 * Prompt 字符数、估算 Token 数与压缩率。
 *
 * 运行方式（需先构建 @rcs/shared）：
 *   pnpm bench:compaction
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSlidingMessages,
  estimateMessagesChars,
  layoutScore,
  layoutTodo,
  summarizeRound,
} from '../packages/shared/dist/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const draft = JSON.parse(readFileSync(join(root, 'examples/jev-deck-draft.json'), 'utf8'));

/** 将真实初稿块按章节切成页面，并构造贴近真实 14 张（5 页偏空）场景的快照 */
function buildRealisticSnapshot(blocks, thinPageSet, overflowPageSet) {
  const grouped = [];
  for (const b of blocks) {
    if (b.kind === 'h2' || grouped.length === 0) grouped.push([b]);
    else grouped[grouped.length - 1].push(b);
  }

  const fills = grouped.map((_, idx) => {
    if (overflowPageSet.has(idx)) return 1.06;
    if (thinPageSet.has(idx)) return 0.56;
    return 0.86;
  });

  const overflowPages = [...overflowPageSet].filter((i) => i < grouped.length);
  const thinPages = [...thinPageSet].filter((i) => i < grouped.length);
  const usedImgs = new Set(blocks.filter((b) => b.kind === 'image' && b.imageId).map((b) => b.imageId));
  const unusedImages = Array.from({ length: 18 }, (_, i) => `img${i}`)
    .filter((id) => !usedImgs.has(id))
    .map((id, i) => ({ id, source: `s${(i % 8) + 1}` }));

  const report = {
    totalCards: grouped.length + 1,
    contentPages: grouped.length,
    overflowPages,
    thinPages,
    avgFill: Number((fills.reduce((a, b) => a + b, 0) / fills.length).toFixed(3)),
    fills,
    exceedsPlatformLimit: grouped.length + 1 > 18,
    withinTarget: grouped.length + 1 <= 14,
    imagesUsed: usedImgs.size,
    imagesMin: 6,
    imagesMax: 10,
  };

  const pages = grouped.map((pageBlocks, index) => ({
    index,
    fill: fills[index],
    overflow: overflowPageSet.has(index),
    blocks: pageBlocks.map((b) => ({
      id: b.id,
      kind: b.kind,
      text: (b.text ?? b.entries?.map((e) => e.title ?? e.value ?? '').join(' / ') ?? b.rows?.[0]?.join(' / ') ?? '').slice(
        0,
        40,
      ),
      ...(b.sources?.length ? { sources: b.sources } : {}),
    })),
    ...(thinPageSet.has(index)
      ? { advice: '本页还差约 5 行（110 字）。优先补充原文同节截图或组件，实在没有再扩写段落。' }
      : {}),
  }));

  return { report, pages, unusedImages };
}

// 模拟 5 轮典型修版轨迹（从 5 页偏空 + 1 页溢出逐步收敛）
const roundStates = [
  { thin: new Set([1, 4, 6, 8, 10]), overflow: new Set([2]) },
  { thin: new Set([4, 6, 8, 10]), overflow: new Set([]) },
  { thin: new Set([6, 8, 10]), overflow: new Set([]) },
  { thin: new Set([8, 10]), overflow: new Set([]) },
  { thin: new Set([10]), overflow: new Set([]) },
];

const blocks = draft.blocks;
let currentSnapshot = buildRealisticSnapshot(blocks, roundStates[0].thin, roundStates[0].overflow);
const history = [];

// 对照基线：旧版全量追加 messages[]（每轮累积完整工具调用参数 + 完整 measure_layout 快照 + 反馈消息）
const naiveMessages = [
  { role: 'assistant', content: JSON.stringify({ contentType: draft.contentType, targetCards: draft.settings.targetCards }) },
  {
    role: 'user',
    content: `这是刚才那份初稿的真实排版体检结果：\n${JSON.stringify(currentSnapshot)}\n\n这一轮要做：\n${layoutTodo(currentSnapshot, blocks)}\n一次改到位，然后 measure_layout 或 finish。`,
  },
];

let totalNaiveChars = 0;
let totalCompactedChars = 0;
const rows = [];

for (let round = 1; round <= 5; round++) {
  const todo = layoutTodo(currentSnapshot, blocks);
  const scoreBefore = layoutScore(currentSnapshot.report);

  const { compactedChars } = buildSlidingMessages({
    contentType: draft.contentType,
    targetCards: draft.settings.targetCards,
    history,
    latestSnapshot: currentSnapshot,
    blocks,
    todo,
    stalledLastRound: round === 4,
  });

  const naiveChars = estimateMessagesChars(naiveMessages);
  const savedChars = Math.max(0, naiveChars - compactedChars);
  const ratio = naiveChars > 0 ? ((savedChars / naiveChars) * 100).toFixed(1) : '0.0';

  totalNaiveChars += naiveChars;
  totalCompactedChars += compactedChars;

  rows.push({
    round,
    naiveChars,
    compactedChars,
    savedChars,
    ratio: `${ratio}%`,
    // 中英混排 JSON 经验换算约 1.8 字符 ≈ 1 token
    savedTokensEst: Math.round(savedChars / 1.8),
  });

  // 模拟模型本轮调用 revise_blocks + measure_layout
  const sampleBlocks = blocks.slice((round - 1) * 2, (round - 1) * 2 + 2);
  const mockToolCalls = [
    {
      id: `call_revise_${round}`,
      name: 'revise_blocks',
      args: {
        reason: `第 ${round} 轮压缩溢出页并补厚偏空页`,
        patches: sampleBlocks.map((b) => ({ op: 'replace', blockId: b.id, block: { text: b.text ?? '优化后的精简表达' } })),
      },
    },
    {
      id: `call_measure_${round}`,
      name: 'measure_layout',
      args: {},
    },
  ];

  const nextState = roundStates[Math.min(round, roundStates.length - 1)];
  const nextSnapshot = buildRealisticSnapshot(blocks, nextState.thin, nextState.overflow);
  const scoreAfter = layoutScore(nextSnapshot.report);

  naiveMessages.push({ role: 'assistant', toolCalls: mockToolCalls });
  naiveMessages.push({
    role: 'tool',
    toolCallId: `call_revise_${round}`,
    content: JSON.stringify({ applied: 2, skipped: [], report: nextSnapshot.report }),
  });
  naiveMessages.push({
    role: 'tool',
    toolCallId: `call_measure_${round}`,
    content: JSON.stringify({ ...nextSnapshot, report: nextSnapshot.report }),
  });
  if (round === 3) {
    naiveMessages.push({
      role: 'user',
      content: `这一轮排版没有变好：${JSON.stringify(nextSnapshot.report)}。换个办法再做一次：\n${layoutTodo(nextSnapshot, blocks)}`,
    });
  }

  history.push(
    summarizeRound({
      round,
      toolNames: ['revise_blocks', 'measure_layout'],
      appliedPatches: 2,
      skippedReasons: round === 2 ? ['截图 img5 不能跨章节配图'] : [],
      scoreBefore,
      scoreAfter,
      improved: scoreAfter < scoreBefore,
      snapshot: nextSnapshot,
    }),
  );

  currentSnapshot = nextSnapshot;
}

const totalSaved = totalNaiveChars - totalCompactedChars;
const totalRatio = ((totalSaved / totalNaiveChars) * 100).toFixed(1);

console.log('=== 修版 Agent 上下文压缩离线基准（真实样本：examples/jev-deck-draft.json） ===\n');
console.log('| 轮次 | 旧版全量追加 (字符) | 新版滑动压缩 (字符) | 节省字符 | 压缩率 | 估算省 Token |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
for (const r of rows) {
  console.log(
    `| 第 ${r.round} 轮 | ${r.naiveChars.toLocaleString()} | ${r.compactedChars.toLocaleString()} | -${r.savedChars.toLocaleString()} | ${r.ratio} | ~${r.savedTokensEst.toLocaleString()} |`,
  );
}
console.log(
  `| **5 轮累计** | **${totalNaiveChars.toLocaleString()}** | **${totalCompactedChars.toLocaleString()}** | **-${totalSaved.toLocaleString()}** | **${totalRatio}%** | **~${Math.round(totalSaved / 1.8).toLocaleString()}** |`,
);
