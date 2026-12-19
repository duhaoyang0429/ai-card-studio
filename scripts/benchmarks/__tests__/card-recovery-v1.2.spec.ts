import { describe, expect, it } from 'vitest';
import { paginate } from '../../../apps/web/src/layout/paginate';
import { buildSnapshot } from '../../../apps/web/src/layout/report';
import * as shared from '@rcs/shared';
import { buildCompoundConfigs, runSplitMergeOperator } from '../card-recovery-split-merge.mjs';
import {
  buildSemanticRequest,
  liveSemanticDecider,
  parseSemanticAction,
  semanticActionToTool,
  verifyRound1ByteIdentity,
} from '../card-recovery-semantic-control.mjs';

describe('Phase 1.2 deterministic split-merge compound operator', () => {
  const product = { shared, paginate, buildSnapshot };

  it('derives forward and backward split-merge candidates without breaking headings or images', () => {
    const blocks = [
      { id: 'h0', kind: 'h2', text: 'Ch 0', sources: ['s0'] },
      { id: 'p0-0', kind: 'p', text: 'Intro 0' },
      { id: 'img0', kind: 'image', imageId: 'im0', text: '' },
      { id: 'p0-1', kind: 'p', text: 'Body 0' },
      { id: 'h1', kind: 'h2', text: 'Ch 1', sources: ['s1'] },
      { id: 'p1-0', kind: 'p', text: 'Intro 1' },
      { id: 'p1-1', kind: 'p', text: 'Body 1' },
    ];
    const snap = {
      report: { thinPages: [1], overflowPages: [], fills: [0.9, 0.5] },
      pages: [
        { index: 0, blocks: blocks.slice(0, 4).map((b) => ({ id: b.id, kind: b.kind, text: '' })) },
        { index: 1, blocks: blocks.slice(4).map((b) => ({ id: b.id, kind: b.kind, text: '' })) },
      ],
    };
    const configs = buildCompoundConfigs(blocks, snap);
    const keys = configs.map((c) => c.hintEntries.map(([id, h]) => `${id}:${h}`).join(','));
    // Must include forward split-merge (h1:join + p1-1:break) and backward split-merge (h1:join + p0-1:break)
    expect(keys).toContain('h1:join,p1-1:break');
    expect(keys).toContain('h1:join,p0-1:break');
    // Must never assign break to image or paragraph immediately after h2
    for (const c of configs) {
      for (const [id, hint] of c.hintEntries) {
        if (hint === 'break') {
          expect(id).not.toBe('img0');
          expect(id).not.toBe('p0-0');
          expect(id).not.toBe('p1-0');
        }
      }
    }
  });

  it('solves a split-then-merge deck under strict totalLayouts budget with zero damage and zero model calls', () => {
    // Construct a 3-chapter deck where h1's atomic group [h1, p1-0, p1-1] is too tall to fit after p0-1,
    // pure font scaling cannot fix it (all fonts keep a thin or out-of-range page),
    // and only { p1-1: break, h1: join } at 36px resolves all 3 content pages >= 0.76 (4 cards total).
    const deck = {
      id: 'synthetic-split-merge',
      images: [],
      blocks: [
        { id: 'h0', kind: 'h2', text: 'Chapter 0', sources: ['s0'] },
        { id: 'p0-0', kind: 'p', text: 'A'.repeat(20) },
        { id: 'p0-1', kind: 'p', text: 'B'.repeat(20) },
        { id: 'h1', kind: 'h2', text: 'Chapter 1', sources: ['s1'] },
        { id: 'p1-0', kind: 'p', text: 'C'.repeat(20) },
        { id: 'p1-1', kind: 'p', text: 'D'.repeat(20) },
        { id: 'h2', kind: 'h2', text: 'Chapter 2', sources: ['s2'] },
        { id: 'p2-0', kind: 'p', text: 'E'.repeat(20) },
      ],
    };

    // CONTENT_H = 1200, PACK_H = 1184, MIN_FILL = 0.76 -> 912px
    const baseHeights: Record<string, number> = {
      h0: 120,
      'p0-0': 960, // P0 = [h0, p0-0] = 1080 - 20 = 1060 (0.883 fill)
      'p0-1': 320, // P1 = [p0-1] = 300 (0.25 thin!)
      h1: 120,
      'p1-0': 560, // [h1, p1-0] = 680; with p0-1 => 1000 - 20 = 980 (0.817 fill!)
      'p1-1': 380, // [h1, p1-0, p1-1] = 1060; 320 + 1060 - 20 = 1360 > 1184 (cannot merge without breaking p1-1!)
      h2: 120,
      'p2-0': 500, // P3 = [h2, p2-0] = 620 - 20 = 600 (0.50 thin!); with p1-1 => 1000 - 20 = 980 (0.817 fill!)
    };

    const heights = (blocks: Array<{ id: string }>, fontSize: number) => {
      // Scale heights gently with fontSize so pure font alone cannot make all pages pass without split-merge
      const factor = fontSize === 36 ? 1 : fontSize < 36 ? 0.55 : 1.45;
      const h: Record<string, number> = {};
      const tails: Record<string, number> = {};
      for (const b of blocks) {
        tails[b.id] = 20;
        h[b.id] = Math.round((baseHeights[b.id] ?? 100) * factor);
      }
      return { heights: h, tails, pictures: {}, grows: {} };
    };

    const res = runSplitMergeOperator(product, deck, heights, 40, { includeFontOnly: true, recordTrace: true });
    expect(res.fixed).toBe(true);
    expect(res.damaged).toBe(false);
    expect(res.degraded).toBe(false);
    expect(res.modelCalls).toBe(0);
    expect(res.totalLayouts).toBeLessThanOrEqual(40);
    expect(res.totalLayouts).toBe(res.regularMeasures + res.candidatePreviews);
    expect(res.finalFontSize).toBe(36);
    expect(res.finalHints).toEqual({ h1: 'join', 'p1-1': 'break' });
    expect(res.trace?.at(-1)?.done).toBe(true);
  });
});

describe('Phase 1.2 semantic online control harness', () => {
  it('blocks live paid decider when CARD_RECOVERY_PAID is not yes', () => {
    const prev = process.env.CARD_RECOVERY_PAID;
    delete process.env.CARD_RECOVERY_PAID;
    try {
      expect(() => liveSemanticDecider({ model: 'deepseek-flash', maxCalls: 10 })).toThrow('Paid decisions disabled');
    } finally {
      if (prev !== undefined) process.env.CARD_RECOVERY_PAID = prev;
    }
  });

  it('parses and converts semantic insertImage and removeBlock actions cleanly', () => {
    const parsed = parseSemanticAction({
      finish_reason: 'stop',
      message: { content: JSON.stringify({ op: 'insertImage', blockId: 'p0-0', imageId: 'shot-0-0', text: '' }) },
    });
    expect(parsed).toEqual({ op: 'insertImage', blockId: 'p0-0', imageId: 'shot-0-0', text: '' });
    const tool = semanticActionToTool(parsed, 1);
    expect(tool).toEqual({
      id: 's1',
      name: 'revise_blocks',
      args: {
        patches: [{ op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-0-0', text: '' } }],
        reason: 'insert unused source image to satisfy imageGap',
      },
    });
  });

  it('verifies Round-1 byte identity and rejects prompt leakage', () => {
    const messages = [
      { role: 'assistant', content: '{"contentType":"opinion","targetCards":4}' },
      { role: 'user', content: 'snapshot {"unusedImages":[{"id":"shot-0-0","source":"s0"}]}' },
    ];
    const state = { fontSize: 36, hints: {}, imagesUsed: [] };
    const prompt = buildSemanticRequest(messages, state);
    const serialized = JSON.stringify(prompt);
    const req = { prompt, serialized, promptHash: 'abc' };
    expect(verifyRound1ByteIdentity(req, structuredClone(req)).byteIdentical).toBe(true);

    const leaked = buildSemanticRequest(
      [
        { role: 'assistant', content: '{}' },
        { role: 'user', content: '当前统一字号 36 unusedImages 近期操作：x' },
      ],
      state,
    );
    expect(() =>
      verifyRound1ByteIdentity(
        { prompt: leaked, serialized: JSON.stringify(leaked), promptHash: 'x' },
        { prompt: leaked, serialized: JSON.stringify(leaked), promptHash: 'x' },
      ),
    ).toThrow(/Leaked/);
  });
});
