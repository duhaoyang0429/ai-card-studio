import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aggregatePairwiseVerdict, computeCompositeScore, parseLooseJson } from '../eval-judge.mjs';

describe('eval-judge: Pairwise debiasing & weighted composite score', () => {
  it('declares A winner only when both original and swapped passes agree on A', () => {
    const verdict = aggregatePairwiseVerdict(
      {
        winner: 'first',
        firstScores: { faithfulness: 4.5, structure: 4.5, naturalness: 4.0, pacing: 4.5 },
        secondScores: { faithfulness: 3.5, structure: 3.5, naturalness: 3.5, pacing: 3.5 },
        reason: '方案一事实更全',
      },
      {
        winner: 'second', // 交换顺序后 A 在 second
        firstScores: { faithfulness: 3.5, structure: 3.5, naturalness: 3.5, pacing: 3.5 },
        secondScores: { faithfulness: 4.5, structure: 4.5, naturalness: 4.5, pacing: 4.5 },
        reason: '方案二结构更好',
      },
    );

    expect(verdict.winner).toBe('A');
    expect(verdict.consistent).toBe(true);
    expect(verdict.positionBiasDetected).toBe(false);
    expect(verdict.scoreA.overall).toBeGreaterThan(verdict.scoreB.overall);
  });

  it('detects position bias and forces tie when model always picks first', () => {
    const verdict = aggregatePairwiseVerdict(
      {
        winner: 'first',
        firstScores: { faithfulness: 4.0, structure: 4.0, naturalness: 4.0, pacing: 4.0 },
        secondScores: { faithfulness: 3.5, structure: 3.5, naturalness: 3.5, pacing: 3.5 },
        reason: 'pass1 picked first',
      },
      {
        winner: 'first', // 交换后依然盲选 first -> 典型位置偏置
        firstScores: { faithfulness: 4.0, structure: 4.0, naturalness: 4.0, pacing: 4.0 },
        secondScores: { faithfulness: 3.5, structure: 3.5, naturalness: 3.5, pacing: 3.5 },
        reason: 'pass2 also picked first',
      },
    );

    expect(verdict.winner).toBe('tie');
    expect(verdict.consistent).toBe(false);
    expect(verdict.positionBiasDetected).toBe(true);
  });

  it('computes configurable weighted composite score accurately', () => {
    const scoreDefault = computeCompositeScore({
      completionRate: 0.9,
      efficiencyScore: 0.8,
      safetyRate: 1.0,
    });
    // 0.9*0.5 + 0.8*0.3 + 1.0*0.2 = 0.45 + 0.24 + 0.20 = 0.89 -> 89.0
    expect(scoreDefault).toBe(89);

    const scoreSafetyFirst = computeCompositeScore({
      completionRate: 0.8,
      efficiencyScore: 0.5,
      safetyRate: 1.0,
      weights: { completion: 0.3, efficiency: 0.1, safety: 0.6 },
    });
    // 0.24 + 0.05 + 0.60 = 0.89 -> 89.0
    expect(scoreSafetyFirst).toBe(89);
  });

  it('parses fenced or slightly noisy JSON responses safely', () => {
    const parsed = parseLooseJson('以下是评判结果：\n```json\n{"winner":"second","reason":"更自然"}\n```');
    expect(parsed).toEqual({ winner: 'second', reason: '更自然' });
  });

  it('validates all offline eval cases in evals/cases have required metadata', () => {
    const dir = join(process.cwd(), 'evals/cases');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(6);

    for (const f of files) {
      const data = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      expect(data.id).toBeTruthy();
      expect(data.category).toMatch(/^(opinion|listicle|review|tutorial)$/);
      expect(data.article?.title).toBeTruthy();
      expect(Boolean(data.article?.markdown || data.article?.markdownFile)).toBe(true);
    }
  });
});
