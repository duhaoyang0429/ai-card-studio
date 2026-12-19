/**
 * Pairwise LLM-as-a-Judge（带位置交换去偏）与加权综合评估打分工具。
 *
 * 设计要点（对齐 Agent 评估工程实践）：
 * 1. 显式 4 维度 Rubric 评分标准，避免裁判模型自由发挥；
 * 2. 位置交换去偏（Position-Swap Debiasing）：同一组 (A, B) 交换顺序跑两次，
 *    仅当两次胜者一致时判胜，不一致自动判平并标记 positionBiasDetected；
 * 3. 可配置的业务加权综合分公式：成功率 × 0.5 + 效率分 × 0.3 + 安全护栏分 × 0.2。
 */

import { createHash } from 'node:crypto';

export const REVIEW_INSTRUCTION =
  'Independently check both answers against the original requirements. Identify the most consequential concrete error or omission before choosing. If neither is meaningfully better, choose tie. Include a brief reason in your JSON.';

// Canonical, content-based order keeps the reviewer blind to the initial A/B allocation.
export function reviewSwapped(a, b) {
  const hash = value => createHash('sha256').update(value).digest('hex');
  return hash(a) > hash(b);
}

export async function resolveDisagreement(verdict, swapped, review) {
  if (verdict.consistent) return { ...verdict, reviewed: false };
  const pass = await review(swapped);
  if (!['first', 'second', 'tie'].includes(pass?.winner)) throw Error('Invalid review verdict');
  return {
    ...verdict, winner: mapWinner(pass.winner, swapped), reviewed: true,
    reviewWinner: pass.winner, reviewSwapped: swapped,
    reasons: [pass.reason, ...verdict.reasons].filter(Boolean),
  };
}

export const DEFAULT_SCORE_WEIGHTS = {
  completion: 0.5,
  efficiency: 0.3,
  safety: 0.2,
};

export const JUDGE_RUBRIC = `你是资深小红书知识卡片主编，负责盲测对比两份 AI 根据同一篇原文生成的卡片初稿（方案一 vs 方案二）。
请严格按以下 4 个维度打分（每项 1~5 分，允许 0.5 步长），并给出最终胜者：
1. 信息忠实与完整性（权重 30%）：是否覆盖原文核心章节与关键数据，有无编造原文不存在的数字、专有名词或结论。
2. 视觉结构与组件适配（权重 25%）：是否合理穿插 steps / stats / cards / table / callout 等组件，而非大段纯文字堆砌。
3. 口语化与去 AI 味（权重 25%）：表达是否自然像真人分享，避免“赋能、抓手、闭环、底层逻辑”等八股词、破折号和生硬排比。
4. 封面钩子与小红书节奏（权重 20%）：封面标题是否有信息量且不标题党，分页节奏是否适合移动端滑屏阅读。

严禁因为字数更长就给高分（抗长度偏置）；若两份稿件差距极微，请直接判 "tie"。
只输出合法 JSON，不要输出 Markdown 围栏或多余解释：
{
  "winner": "first | second | tie",
  "firstScores": { "faithfulness": 4.5, "structure": 4.0, "naturalness": 4.0, "pacing": 4.5 },
  "secondScores": { "faithfulness": 4.0, "structure": 4.0, "naturalness": 3.5, "pacing": 4.0 },
  "reason": "不超过 80 字的一句话核心判据"
}`;

/**
 * 计算 Agent 四维度加权综合得分（0~100）。
 * @param {{ completionRate: number; efficiencyScore: number; safetyRate: number; weights?: typeof DEFAULT_SCORE_WEIGHTS }} input
 */
export function computeCompositeScore(input) {
  const w = input.weights ?? DEFAULT_SCORE_WEIGHTS;
  const weightSum = w.completion + w.efficiency + w.safety;
  const norm = weightSum > 0 ? weightSum : 1;
  const score =
    (clamp01(input.completionRate) * w.completion +
      clamp01(input.efficiencyScore) * w.efficiency +
      clamp01(input.safetyRate) * w.safety) /
    norm;
  return Number((score * 100).toFixed(1));
}

/**
 * 合并两次交换位置后的 Pairwise Judge 结果，消除位置偏置（Position Bias）。
 * - pass1：first = A, second = B
 * - pass2：first = B, second = A
 */
export function aggregatePairwiseVerdict(pass1, pass2) {
  const v1 = mapWinner(pass1?.winner, false);
  const v2 = mapWinner(pass2?.winner, true);

  const consistent = v1 === v2;
  const positionBiasDetected = !consistent && v1 !== 'tie' && v2 !== 'tie';

  let winner = 'tie';
  if (consistent) {
    winner = v1;
  } else if (v1 === 'tie' || v2 === 'tie') {
    // 一次分出胜负、一次打平视为弱优势，按保守策略记为 tie 以保高置信度
    winner = 'tie';
  }

  const scoreA = averageScores(pass1?.firstScores, pass2?.secondScores);
  const scoreB = averageScores(pass1?.secondScores, pass2?.firstScores);

  return {
    winner,
    consistent,
    positionBiasDetected,
    pass1Mapped: v1,
    pass2Mapped: v2,
    scoreA,
    scoreB,
    reasons: [pass1?.reason, pass2?.reason].filter(Boolean),
  };
}

/** 构造单次盲测对比 Prompt */
export function buildPairwisePrompt({ articleTitle, articleExcerpt, firstDraft, secondDraft }) {
  return [
    `## 原文标题：${articleTitle}`,
    `## 原文摘录（前 3000 字）：\n${articleExcerpt.slice(0, 3000)}`,
    '',
    '## 方案一（first）：',
    JSON.stringify(compactDraftForJudge(firstDraft)),
    '',
    '## 方案二（second）：',
    JSON.stringify(compactDraftForJudge(secondDraft)),
  ].join('\n');
}

/**
 * 执行一次完整的位置交换 Pairwise LLM-as-a-Judge 评测。
 * @param {(messages: Array<{role: string, content: string}>, opts?: {model?: string, temperature?: number, jsonMode?: boolean}) => Promise<{content: string, usage?: {promptTokens: number, completionTokens: number}, latencyMs: number}>} chatFn
 */
export async function runPairwiseJudge(chatFn, { model, articleTitle, articleExcerpt, draftA, draftB, reviewConflicts = false }) {
  const prompt1 = buildPairwisePrompt({ articleTitle, articleExcerpt, firstDraft: draftA, secondDraft: draftB });
  const prompt2 = buildPairwisePrompt({ articleTitle, articleExcerpt, firstDraft: draftB, secondDraft: draftA });

  const [res1, res2] = await Promise.all([
    chatFn(
      [
        { role: 'system', content: JUDGE_RUBRIC },
        { role: 'user', content: prompt1 },
      ],
      { model, temperature: 0.1, jsonMode: true },
    ),
    chatFn(
      [
        { role: 'system', content: JUDGE_RUBRIC },
        { role: 'user', content: prompt2 },
      ],
      { model, temperature: 0.1, jsonMode: true },
    ),
  ]);

  const parsed1 = parseLooseJson(res1.content);
  const parsed2 = parseLooseJson(res2.content);
  let verdict = aggregatePairwiseVerdict(parsed1, parsed2);
  let review;
  if (reviewConflicts) {
    if (![parsed1, parsed2].every(p => ['first','second','tie'].includes(p?.winner))) {
      throw Error('Invalid initial judge verdict');
    }
    const swapped = reviewSwapped(JSON.stringify(compactDraftForJudge(draftA)), JSON.stringify(compactDraftForJudge(draftB)));
    verdict = await resolveDisagreement(verdict, swapped, async reverse => {
      review = await chatFn([
        { role: 'system', content: JUDGE_RUBRIC + '\n' + REVIEW_INSTRUCTION },
        { role: 'user', content: reverse ? prompt2 : prompt1 },
      ], { model, temperature: 0.1, jsonMode: true });
      return parseLooseJson(review.content);
    });
  }

  return {
    ...verdict,
    latencyMs: res1.latencyMs + res2.latencyMs + (review?.latencyMs ?? 0),
    usage: {
      promptTokens: (res1.usage?.promptTokens ?? 0) + (res2.usage?.promptTokens ?? 0) + (review?.usage?.promptTokens ?? 0),
      completionTokens: (res1.usage?.completionTokens ?? 0) + (res2.usage?.completionTokens ?? 0) + (review?.usage?.completionTokens ?? 0),
    },
  };
}

export function parseLooseJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return {};
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return {};
  }
}

function compactDraftForJudge(draft) {
  return {
    contentType: draft.contentType,
    targetCards: draft.targetCards,
    cover: draft.cover,
    blocks: (draft.blocks ?? []).map(({ id: _id, ...rest }) => rest),
  };
}

function mapWinner(raw, swapped) {
  if (raw === 'first') return swapped ? 'B' : 'A';
  if (raw === 'second') return swapped ? 'A' : 'B';
  return 'tie';
}

function averageScores(s1, s2) {
  const keys = ['faithfulness', 'structure', 'naturalness', 'pacing'];
  const out = {};
  let weightedSum = 0;
  const weights = { faithfulness: 0.3, structure: 0.25, naturalness: 0.25, pacing: 0.2 };

  for (const k of keys) {
    const vals = [s1?.[k], s2?.[k]].filter((v) => typeof v === 'number' && Number.isFinite(v));
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    out[k] = Number(avg.toFixed(2));
    weightedSum += avg * weights[k];
  }
  out.overall = Number(weightedSum.toFixed(2));
  return out;
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}
