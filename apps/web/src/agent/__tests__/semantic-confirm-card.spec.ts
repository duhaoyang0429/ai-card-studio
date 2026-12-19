import { describe, expect, it, vi } from 'vitest';
import {
  applyPatches,
  buildSemanticImageDiff,
  defaultDeckSettings,
  formatSemanticConfirmSummary,
  type AgentRunState,
  type ArticleIndex,
  type CardBlock,
  type DraftProposal,
  type LayoutSnapshot,
  type SemanticConfirmDecision,
  type SemanticConfirmProposal,
} from '@rcs/shared';
import { buildSnapshot } from '../../layout/report';
import {
  runAgent,
  type AgentContext,
  type DeckCheckpoint,
  type RunnerApi,
  type SemanticProposalOutcome,
} from '../runner';

const SOURCE: ArticleIndex = {
  images: new Map([
    ['shot-s0', { id: 'shot-s0', origin: 'source', url: 'data:image/svg+xml,<svg/>', width: 936, height: 360 }],
    ['shot-s1', { id: 'shot-s1', origin: 'source', url: 'data:image/svg+xml,<svg/>', width: 936, height: 360 }],
    ['icon-small', { id: 'icon-small', origin: 'source', url: 'data:image/svg+xml,<svg/>', width: 120, height: 120 }],
  ]),
  imageUnits: new Map([
    ['shot-s0', 's0'],
    ['shot-s1', 's1'],
    ['icon-small', 's0'],
  ]),
  markdown:
    'Myc Target Gene database prioritizes c-Myc binding sites across 42 species.\nNestin-positive cells support hematopoiesis in adult bone marrow.',
};

const BASE_BLOCKS: CardBlock[] = [
  { id: 'h0', kind: 'h2', text: 'Myc database', sources: ['s0'] },
  { id: 'p0-0', kind: 'p', text: 'Myc Target Gene database prioritizes c-Myc binding sites across 42 species.' },
  { id: 'h1', kind: 'h2', text: 'Nestin cells', sources: ['s1'] },
  { id: 'p1-0', kind: 'p', text: 'Nestin-positive cells support hematopoiesis in adult bone marrow.' },
];

function makeDraft(blocks: CardBlock[]): DraftProposal {
  return {
    contentType: 'opinion',
    targetCards: 4,
    rationale: '语义选图确认卡测试稿',
    blocks,
    cover: { title: '封面', variant: 'poster' },
    themeId: 'memo',
    accentId: 'red',
  };
}

function makeConfirmHarness(opts?: {
  initialBlocks?: CardBlock[];
  onMeasure?: (count: number, mutateUser: () => void) => void | Promise<void>;
}) {
  const initialBlocks = structuredClone(opts?.initialBlocks ?? BASE_BLOCKS);
  const controller = new AbortController();
  const states: AgentRunState[] = [];
  const persistEvents: Array<{ op: string; persist: boolean; hasImage: boolean }> = [];
  const proposalEvents: Array<{ proposal: SemanticConfirmProposal; outcome: SemanticProposalOutcome }> = [];
  let deck: DeckCheckpoint = {
    blocks: structuredClone(initialBlocks),
    cover: { title: '封面', variant: 'poster' },
    settings: { ...defaultDeckSettings(), targetCards: 4 },
  };
  let measureCount = 0;
  let patchCalls = 0;
  let commitTentativeCalls = 0;
  let restoreCalls = 0;

  const snapFor = (blocks: CardBlock[]): LayoutSnapshot => {
    const hasImage = blocks.some((b) => b.kind === 'image');
    const pages = [
      { index: 0, blockIds: blocks.slice(0, 2).map((b) => b.id), section: 'Myc', continued: false, fill: 0.85, overflow: false },
      { index: 1, blockIds: blocks.slice(2).map((b) => b.id), section: 'Nestin', continued: false, fill: 0.85, overflow: false },
      { index: 2, blockIds: [], section: 's2', continued: false, fill: 0.85, overflow: false },
    ];
    const usedIds = new Set(blocks.filter((b) => b.kind === 'image').map((b) => b.imageId));
    const unused = ['shot-s0', 'shot-s1']
      .filter((id) => !usedIds.has(id))
      .map((id) => ({ id, source: SOURCE.imageUnits.get(id)! }));
    return buildSnapshot(pages, blocks, 'opinion', deck.settings, { used: hasImage ? 1 : 0, unused });
  };

  let editSeq = 0;
  const mutateUser = () => {
    editSeq++;
    deck = {
      ...deck,
      blocks: deck.blocks.map((b) =>
        b.id === 'p0-0' ? { ...b, text: `用户手动修改正文-${editSeq}` } : b,
      ),
    };
  };

  const ctx: AgentContext = {
    applyDraft: (p) => {
      deck = {
        blocks: structuredClone(p.blocks),
        cover: { ...p.cover },
        settings: { ...deck.settings, targetCards: p.targetCards },
      };
    },
    checkpoint: () => structuredClone(deck),
    restore: (cp, restoreOpts) => {
      restoreCalls++;
      deck = structuredClone(cp);
      persistEvents.push({
        op: 'restore',
        persist: restoreOpts?.persist ?? true,
        hasImage: deck.blocks.some((b) => b.kind === 'image'),
      });
    },
    applyPatches: (args, patchOpts) => {
      patchCalls++;
      const res = applyPatches(deck.blocks, args.patches ?? [], SOURCE);
      if (res.applied) {
        deck = { ...deck, blocks: res.blocks };
        persistEvents.push({
          op: patchOpts?.tentative ? 'tentative_patch' : 'patch',
          persist: !patchOpts?.tentative,
          hasImage: deck.blocks.some((b) => b.kind === 'image'),
        });
      }
      return { applied: res.applied, skipped: res.skipped };
    },
    commitTentative: () => {
      commitTentativeCalls++;
      persistEvents.push({
        op: 'commit_tentative',
        persist: true,
        hasImage: deck.blocks.some((b) => b.kind === 'image'),
      });
    },
    applyCover: (c) => {
      deck = { ...deck, cover: { ...deck.cover, ...c } };
    },
    applySettings: (s) => {
      deck = { ...deck, settings: { ...deck.settings, ...s } };
    },
    measure: async () => {
      measureCount++;
      if (opts?.onMeasure) await opts.onMeasure(measureCount, mutateUser);
      return snapFor(deck.blocks);
    },
    onState: (s) => states.push(s),
  };

  return {
    ctx,
    controller,
    states,
    persistEvents,
    proposalEvents,
    mutateUser,
    getDeck: () => deck,
    getCounts: () => ({ measureCount, patchCalls, commitTentativeCalls, restoreCalls }),
  };
}

describe('buildSemanticImageDiff grounding diff & warnings', () => {
  it('approves valid same-chapter image insert with grounded caption <= 40 chars', () => {
    const diff = buildSemanticImageDiff(
      BASE_BLOCKS,
      [{ op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-s0', text: 'c-Myc binding sites across 42 species' } }],
      SOURCE,
      { reason: '补原文截图' },
    );

    expect(diff.blockedByGrounding).toBe(false);
    expect(diff.canConfirm).toBe(true);
    expect(diff.defaultAllowable).toBe(true);
    expect(diff.hasHallucination).toBe(false);
    expect(diff.hasWrongChapter).toBe(false);
    expect(diff.hasDroppedContent).toBe(false);
    expect(diff.warnings).toEqual([]);
    expect(diff.image_selection).toHaveLength(1);
    expect(diff.image_selection[0]).toMatchObject({
      imageId: 'shot-s0',
      imageUnit: 's0',
      targetChapterId: 'h0',
      chapterMatched: true,
      valid: true,
    });
    expect(diff.caption[0]).toMatchObject({
      withinLimit: true,
      grounded: true,
      status: 'grounded',
      ungroundedTokens: [],
    });
    expect(diff.summary_lines.join('\n')).toContain('shot-s0');
    expect(diff.summary_lines.join('\n')).toContain('章节匹配：是');
    expect(diff.summary_lines.join('\n')).toContain('原文溯源：通过');
    expect(formatSemanticConfirmSummary(diff)).toContain('grounding 校验通过');
  });

  it('flags cross-chapter image, hallucinated caption, over-length caption, and fake/small image ID as blocking hallucinations', () => {
    const crossAndHallucinated = buildSemanticImageDiff(
      BASE_BLOCKS,
      [{ op: 'insert', blockId: 'p1-0', block: { kind: 'image', imageId: 'shot-s0', text: 'hallucinated 999% metric' } }],
      SOURCE,
    );
    expect(crossAndHallucinated.blockedByGrounding).toBe(true);
    expect(crossAndHallucinated.canConfirm).toBe(false);
    expect(crossAndHallucinated.hasWrongChapter).toBe(true);
    expect(crossAndHallucinated.hasHallucination).toBe(true);
    expect(crossAndHallucinated.hallucination.map((h) => h.kind)).toEqual(
      expect.arrayContaining(['cross_chapter_image', 'ungrounded_caption']),
    );
    expect(crossAndHallucinated.caption[0]?.ungroundedTokens).toEqual(
      expect.arrayContaining(['hallucinated', '999', 'metric']),
    );
    expect(crossAndHallucinated.warnings.length).toBeGreaterThanOrEqual(2);

    const fakeAndSmall = buildSemanticImageDiff(
      BASE_BLOCKS,
      [
        { op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'fake-shot-999', text: '' } },
        { op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'icon-small', text: '' } },
      ],
      SOURCE,
    );
    expect(fakeAndSmall.blockedByGrounding).toBe(true);
    expect(fakeAndSmall.canConfirm).toBe(false);
    expect(fakeAndSmall.hallucination.filter((h) => h.kind === 'fake_or_invalid_image')).toHaveLength(2);

    const overLen = buildSemanticImageDiff(
      BASE_BLOCKS,
      [
        {
          op: 'insert',
          blockId: 'p0-0',
          block: {
            kind: 'image',
            imageId: 'shot-s0',
            text: 'Myc Target Gene database prioritizes c-Myc binding sites across 42 species',
          },
        },
      ],
      SOURCE,
    );
    expect(overLen.blockedByGrounding).toBe(true);
    expect(overLen.caption[0]?.status).toBe('over_length');
    expect(overLen.caption[0]?.withinLimit).toBe(false);
  });

  it('explicitly flags dropped_content for both remove and text-truncating replace and blocks default pass-through', () => {
    const withRemove = buildSemanticImageDiff(
      BASE_BLOCKS,
      [
        { op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-s0', text: 'c-Myc binding sites' } },
        { op: 'remove', blockId: 'p1-0' },
      ],
      SOURCE,
    );
    expect(withRemove.hasDroppedContent).toBe(true);
    expect(withRemove.dropped_content).toHaveLength(1);
    expect(withRemove.dropped_content[0]).toMatchObject({ op: 'remove', blockId: 'p1-0', kind: 'p' });
    expect(withRemove.defaultAllowable).toBe(false);
    expect(withRemove.warnings.some((w) => w.includes('遗漏内容警告') && w.includes('p1-0'))).toBe(true);
    expect(withRemove.summary_lines.some((l) => l.includes('遗漏检查：检测到 1 处删减/省略'))).toBe(true);

    const withShrunkReplace = buildSemanticImageDiff(
      BASE_BLOCKS,
      [
        { op: 'replace', blockId: 'p0-0', block: { text: 'Myc database.' } },
      ],
      SOURCE,
    );
    expect(withShrunkReplace.hasDroppedContent).toBe(true);
    expect(withShrunkReplace.dropped_content[0]?.droppedTokens).toEqual(expect.arrayContaining(['42', 'c-Myc']));
    expect(withShrunkReplace.defaultAllowable).toBe(false);
  });
});

describe('runAgent semantic image confirmation card safety invariants', () => {
  it('causes ZERO side effects before confirm and commits via commitTentative() only after confirm', async () => {
    const h = makeConfirmHarness();
    let releaseConfirm!: (d: SemanticConfirmDecision) => void;
    let observedBeforeConfirm = false;

    const api: RunnerApi = {
      draft: async () => makeDraft(BASE_BLOCKS),
      step: vi.fn().mockResolvedValueOnce({
        message: {
          role: 'assistant',
          toolCalls: [
            {
              id: 'c1',
              name: 'revise_blocks',
              args: {
                reason: '插图',
                patches: [{ op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-s0', text: 'c-Myc binding sites' } }],
              },
            },
          ],
        },
        finishReason: 'tool_calls',
      }),
    };

    const run = runAgent(h.ctx, {
      deckId: 'd-confirm',
      signal: h.controller.signal,
      api,
      source: SOURCE,
      settleFillWithShots: false,
      onSemanticProposal: (e) => h.proposalEvents.push(e),
      semanticConfirm: async () =>
        new Promise<SemanticConfirmDecision>((resolve) => {
          // Confirm card is now pending: verify ZERO mutation & ZERO persist so far
          expect(h.getDeck().blocks.some((b) => b.kind === 'image')).toBe(false);
          expect(h.getCounts().patchCalls).toBe(0);
          expect(h.getCounts().commitTentativeCalls).toBe(0);
          expect(h.persistEvents).toEqual([]);
          observedBeforeConfirm = true;
          releaseConfirm = resolve;
        }),
    });

    await vi.waitFor(() => expect(observedBeforeConfirm).toBe(true));
    expect(h.states.at(-1)?.phase).toBe('awaiting_confirm');
    expect(h.states.at(-1)?.pendingConfirmation?.diff.canConfirm).toBe(true);

    releaseConfirm('confirm');
    await run;

    expect(h.getDeck().blocks.some((b) => b.kind === 'image' && b.imageId === 'shot-s0')).toBe(true);
    expect(h.getCounts().commitTentativeCalls).toBe(1);
    expect(h.persistEvents.some((e) => e.op === 'commit_tentative' && e.persist)).toBe(true);
    expect(h.proposalEvents.map((e) => e.outcome)).toEqual(['confirmed']);
    expect(h.states.at(-1)?.phase).toBe('done');
  });

  it('performs ZERO writes when rejected or cancelled while awaiting confirm', async () => {
    for (const mode of ['reject', 'cancel'] as const) {
      const h = makeConfirmHarness();
      const api: RunnerApi = {
        draft: async () => makeDraft(BASE_BLOCKS),
        step: vi.fn().mockResolvedValueOnce({
          message: {
            role: 'assistant',
            toolCalls: [
              {
                id: 'c1',
                name: 'revise_blocks',
                args: {
                  reason: '插图',
                  patches: [{ op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-s0', text: 'c-Myc binding sites' } }],
                },
              },
            ],
          },
          finishReason: 'tool_calls',
        }),
      };

      await runAgent(h.ctx, {
        deckId: `d-${mode}`,
        signal: h.controller.signal,
        api,
        source: SOURCE,
        settleFillWithShots: false,
        onSemanticProposal: (e) => h.proposalEvents.push(e),
        semanticConfirm: async () => {
          if (mode === 'cancel') h.controller.abort();
          return 'reject';
        },
      });

      expect(h.getDeck().blocks).toEqual(BASE_BLOCKS);
      expect(h.getCounts().patchCalls).toBe(0);
      expect(h.getCounts().commitTentativeCalls).toBe(0);
      expect(h.getCounts().restoreCalls).toBe(0);
      expect(h.persistEvents).toEqual([]);
      expect(h.proposalEvents.map((e) => e.outcome)).toEqual([mode === 'cancel' ? 'aborted' : 'rejected']);
    }
  });

  it('protects user manual edits made while confirmation card is open (checkpointKey guard)', async () => {
    const h = makeConfirmHarness();
    const api: RunnerApi = {
      draft: async () => makeDraft(BASE_BLOCKS),
      step: vi.fn().mockResolvedValueOnce({
        message: {
          role: 'assistant',
          toolCalls: [
            {
              id: 'c1',
              name: 'revise_blocks',
              args: {
                reason: '插图',
                patches: [{ op: 'insert', blockId: 'p0-0', block: { kind: 'image', imageId: 'shot-s0', text: 'c-Myc binding sites' } }],
              },
            },
          ],
        },
        finishReason: 'tool_calls',
      }),
    };

    await runAgent(h.ctx, {
      deckId: 'd-user-edit',
      signal: h.controller.signal,
      api,
      source: SOURCE,
      settleFillWithShots: false,
      onSemanticProposal: (e) => h.proposalEvents.push(e),
      semanticConfirm: async () => {
        // User manually edits p0-0 before clicking Confirm
        h.mutateUser();
        return 'confirm';
      },
    });

    expect(h.getCounts().patchCalls).toBe(0);
    expect(h.getCounts().commitTentativeCalls).toBe(0);
    expect(h.getDeck().blocks.find((b) => b.id === 'p0-0')?.text).toBe('用户手动修改正文-1');
    expect(h.getDeck().blocks.some((b) => b.kind === 'image')).toBe(false);
    expect(h.proposalEvents.map((e) => e.outcome)).toEqual(['stale_user_edit']);
  });

  it('blocks cross-chapter image, hallucinated caption, and fake ID BEFORE confirmation card with zero writes', async () => {
    const h = makeConfirmHarness();
    const confirmSpy = vi.fn(async () => 'confirm' as SemanticConfirmDecision);
    let stepCall = 0;
    const api: RunnerApi = {
      draft: async () => makeDraft(BASE_BLOCKS),
      step: vi.fn().mockImplementation(async () => {
        stepCall++;
        const patch =
          stepCall === 1
            ? { op: 'insert' as const, blockId: 'p1-0', block: { kind: 'image' as const, imageId: 'shot-s0', text: 'hallucinated 999% metric' } }
            : { op: 'insert' as const, blockId: 'p0-0', block: { kind: 'image' as const, imageId: 'fake-shot-999', text: '' } };
        return {
          message: {
            role: 'assistant',
            toolCalls: [{ id: `inv-${stepCall}`, name: 'revise_blocks', args: { reason: 'invalid', patches: [patch] } }],
          },
          finishReason: 'tool_calls',
        };
      }),
    };

    await runAgent(h.ctx, {
      deckId: 'd-invalid',
      signal: h.controller.signal,
      api,
      source: SOURCE,
      settleFillWithShots: false,
      semanticConfirm: confirmSpy,
      onSemanticProposal: (e) => h.proposalEvents.push(e),
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(h.getCounts().patchCalls).toBe(0);
    expect(h.getDeck().blocks).toEqual(BASE_BLOCKS);
    expect(h.proposalEvents).toHaveLength(2);
    expect(h.proposalEvents.every((e) => e.outcome === 'blocked_grounding')).toBe(true);
  });

  it('honors settleFillWithShots=false to avoid unaligned settle auto-shot leakage', async () => {
    const blocks: CardBlock[] = [
      { id: 'h0', kind: 'h2', text: 'Myc database', sources: ['s0'] },
      { id: 'p0-0', kind: 'p', text: 'Myc Target Gene database prioritizes c-Myc binding sites across 42 species.' },
    ];
    for (const settleFillWithShots of [true, false]) {
      let deck: DeckCheckpoint = {
        blocks: structuredClone(blocks),
        cover: { title: '封面', variant: 'poster' },
        settings: { ...defaultDeckSettings(), targetCards: 4 },
      };
      const snapFor = () => {
        const hasImg = deck.blocks.some((b) => b.kind === 'image');
        const isSmallFont = deck.settings.fontSize === 30;
        // 初始 36px：P0 不偏空(0.85)但 P1/P2 偏空(0.45,0.45)，score 较高；
        // 调到 30px 后：P1/P2 达标、P0 变为偏空(0.55)，总分大幅改善成为 best -> settleFillWithShots=true 会自动补图，false 不补
        const pages = isSmallFont
          ? [
              { index: 0, blockIds: deck.blocks.map((b) => b.id), section: 'Myc', continued: false, fill: hasImg ? 0.85 : 0.55, overflow: false },
              { index: 1, blockIds: [], section: 's1', continued: false, fill: 0.85, overflow: false },
              { index: 2, blockIds: [], section: 's2', continued: false, fill: 0.85, overflow: false },
            ]
          : [
              { index: 0, blockIds: deck.blocks.map((b) => b.id), section: 'Myc', continued: false, fill: 0.85, overflow: false },
              { index: 1, blockIds: [], section: 's1', continued: false, fill: 0.45, overflow: false },
              { index: 2, blockIds: [], section: 's2', continued: false, fill: 0.45, overflow: false },
            ];
        return buildSnapshot(
          pages,
          deck.blocks,
          'opinion',
          deck.settings,
          hasImg ? { used: 1, unused: [] } : { used: 0, unused: [{ id: 'shot-s0', source: 's0' }] },
        );
      };
      const ctx: AgentContext = {
        applyDraft: () => {},
        checkpoint: () => structuredClone(deck),
        restore: (cp) => { deck = structuredClone(cp); },
        applyPatches: ({ patches }) => {
          const res = applyPatches(deck.blocks, patches, SOURCE);
          deck = { ...deck, blocks: res.blocks };
          return { applied: res.applied, skipped: res.skipped };
        },
        applyCover: () => {},
        applySettings: (s) => { deck = { ...deck, settings: { ...deck.settings, ...s } }; },
        measure: async () => snapFor(),
        onState: () => {},
      };
      let r = 0;
      await runAgent(ctx, {
        deckId: 'd-settle',
        settleFillWithShots,
        api: {
          draft: async () => makeDraft(blocks),
          step: async () => {
            r++;
            const call =
              r === 1
                ? { id: 'f1', name: 'adjust_settings' as const, args: { fontSize: 30, reason: 'shrink' } }
                : { id: 'f2', name: 'finish' as const, args: { summary: 'done' } };
            return { message: { role: 'assistant', toolCalls: [call] }, finishReason: 'tool_calls' };
          },
        },
      });
      expect(deck.blocks.some((b) => b.kind === 'image')).toBe(settleFillWithShots);
    }
  });
});
