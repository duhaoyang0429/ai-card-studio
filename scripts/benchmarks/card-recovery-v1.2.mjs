// Phase 1.2 Offline Evaluation:
// 1) Deterministic "Split-Group + Merge" (拆组-合并) compound operator on frozen policy-v1.1.json suites.
//    Tests all pagination_required_solvable drafts (14 total across diag-dev, diag-holdout, fresh-scifact)
//    AND full suites under equal budget (B=20) and explicitly labeled higher budgets (B=40, B=80, B=160).
// 2) Semantic need categorization of fresh-scifact unresolved_in_bounded_grid drafts.
// Zero model calls, zero network calls; preserves card-recovery/ and card-recovery-v1.1/ untouched.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { decks as shpDecks, measureBlocks as measureShpBlocks } from './card-repair-fixtures.mjs';
import {
  buildFreshScifactDecks,
  fonts,
  measureBlocksWithImages,
  sourceForDeck,
} from './card-recovery-v1.1-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import {
  applyBreakHints,
  layoutWithSource,
  runAutoShotsPrepass,
  runSplitMergeOperator,
} from './card-recovery-split-merge.mjs';
import { out, sum } from './common.mjs';

const v11Dir = out + 'card-recovery-v1.1/';
const outDir = out + 'card-recovery-v1.2/';
mkdirSync(outDir, { recursive: true });

const sha = (data) => createHash('sha256').update(data).digest('hex');
const ms = (n) => Number(n.toFixed(3));

const product = await loadProduct('B');
const { shared } = product;

// Verify strict consistency with frozen policy-v1.1.json
const policyV11 = JSON.parse(readFileSync(v11Dir + 'policy-v1.1.json', 'utf8'));
for (const [name, hash] of Object.entries(policyV11.productFiles)) {
  assert.equal(product.files[name], hash, `Product file drifted from policy-v1.1.json: ${name}`);
}

const diagDev = shpDecks(60).map((d) => ({ ...d, stratum: 'shp-dev', images: [] }));
const diagHoldout = shpDecks(33, 60).map((d) => ({ ...d, stratum: 'shp-holdout', images: [] }));
const { tasks: freshTasks } = buildFreshScifactDecks();
assert.equal(sha(JSON.stringify(freshTasks)), policyV11.freshTasksSha256, 'Fresh SciFact tasks drifted from policy-v1.1.json');

const loadV11Jsonl = (name) =>
  readFileSync(v11Dir + name + '.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

const suites = [
  {
    name: 'diag-dev',
    tasks: diagDev,
    v11Rows: loadV11Jsonl('diag-dev'),
    measure: () => measureShpBlocks(diagDev, shared.CONTENT_W),
  },
  {
    name: 'diag-holdout',
    tasks: diagHoldout,
    v11Rows: loadV11Jsonl('diag-holdout'),
    measure: () => measureShpBlocks(diagHoldout, shared.CONTENT_W),
  },
  {
    name: 'fresh-scifact',
    tasks: freshTasks,
    v11Rows: loadV11Jsonl('fresh-scifact'),
    measure: () => measureBlocksWithImages(freshTasks, shared.CONTENT_W),
  },
];

const BUDGETS = [20, 40, 60, 80, 160];

const summary = {
  generatedAt: new Date().toISOString(),
  offlineOnly: true,
  paidCalls: 0,
  policyV11Sha256: sha(readFileSync(v11Dir + 'policy-v1.1.json', 'utf8').replaceAll('\r\n', '\n')),
  budgetsEvaluated: BUDGETS,
  accountingNote: 'totalLayouts = regularMeasures + candidatePreviews (includes commitReMeasures), identical to Phase 1.1',
  suites: {},
};

const paginationRequiredPerDeck = [];
const traces = {};
let freshHeightsRef = null;
let freshUnresolvedBySplitMerge = [];

for (const s of suites) {
  const tMeasure = performance.now();
  const heights = s.measure();
  const premeasureMs = ms(performance.now() - tMeasure);
  if (s.name === 'fresh-scifact') freshHeightsRef = heights;

  const v11ById = new Map(s.v11Rows.map((r) => [r.id, r]));
  const byBudget = {};

  for (const budget of BUDGETS) {
    const runs = [];
    for (const deck of s.tasks) {
      const v11 = v11ById.get(deck.id);
      const r = runSplitMergeOperator(product, deck, heights, budget, { includeFontOnly: true });
      assert.equal(r.damaged, false, `Integrity damaged on ${deck.id}`);
      assert.equal(r.degraded, false, `Initial passing degraded on ${deck.id}`);
      runs.push({
        id: deck.id,
        deckStratum: deck.stratum,
        v11Category: v11.classification.category,
        v11SubCategory: v11.classification.subCategory,
        ...r,
      });
    }

    const failed = runs.filter((r) => !r.initialDone);
    const fontOnly = failed.filter((r) => r.v11Category === 'font_only_solvable');
    const pagReq = failed.filter((r) => r.v11Category === 'pagination_required_solvable');
    const unres = failed.filter((r) => r.v11Category === 'unresolved_in_bounded_grid');

    byBudget[`SplitMerge-B${budget}`] = {
      strategy: `SplitMerge-B${budget}`,
      budget,
      decks: runs.length,
      initiallyFailed: failed.length,
      fixed: failed.filter((r) => r.fixed).length,
      fixedFontOnly: `${fontOnly.filter((r) => r.fixed).length}/${fontOnly.length}`,
      fixedPaginationReq: `${pagReq.filter((r) => r.fixed).length}/${pagReq.length}`,
      bonusFromV11Unresolved: `${unres.filter((r) => r.fixed).length}/${unres.length}`,
      bonusIds: unres.filter((r) => r.fixed).map((r) => ({ id: r.id, totalLayouts: r.totalLayouts, winningConfig: r.winningConfig, winningTag: r.winningTag })),
      missedPaginationReqIds: pagReq.filter((r) => !r.fixed).map((r) => r.id),
      damaged: runs.filter((r) => r.damaged).length,
      degraded: runs.filter((r) => r.degraded).length,
      regularMeasures: sum(runs.map((r) => r.regularMeasures)),
      commitReMeasures: sum(runs.map((r) => r.commitReMeasures)),
      candidatePreviews: sum(runs.map((r) => r.candidatePreviews)),
      totalLayouts: sum(runs.map((r) => r.totalLayouts)),
      avgLayoutsPerFailed: failed.length ? Number((sum(failed.map((r) => r.totalLayouts)) / failed.length).toFixed(2)) : 0,
      modelCalls: 0,
      elapsedMs: ms(sum(runs.map((r) => r.elapsedMs))),
    };

    if (s.name === 'fresh-scifact' && budget === 160) {
      freshUnresolvedBySplitMerge = runs.filter((r) => r.v11Category === 'unresolved_in_bounded_grid');
    }
  }

  // Per-deck detailed table for ALL pagination_required_solvable drafts in this suite
  for (const deck of s.tasks) {
    const v11 = v11ById.get(deck.id);
    if (v11.classification.category !== 'pagination_required_solvable') continue;
    const j20 = v11.runs.find((x) => x.strategy === 'Joint-B20');
    const resultsByBudget = {};
    for (const budget of BUDGETS) {
      const rGen = runSplitMergeOperator(product, deck, heights, budget, { includeFontOnly: true });
      const rPure = runSplitMergeOperator(product, deck, heights, budget, { includeFontOnly: false });
      resultsByBudget[`B${budget}`] = {
        general: {
          fixed: rGen.fixed,
          regularMeasures: rGen.regularMeasures,
          commitReMeasures: rGen.commitReMeasures,
          candidatePreviews: rGen.candidatePreviews,
          totalLayouts: rGen.totalLayouts,
          distinctFontMeasures: rGen.distinctFontMeasures,
          elapsedMs: rGen.elapsedMs,
          winningTag: rGen.winningTag,
          winningConfig: rGen.winningConfig,
        },
        compoundOnly: {
          fixed: rPure.fixed,
          regularMeasures: rPure.regularMeasures,
          commitReMeasures: rPure.commitReMeasures,
          candidatePreviews: rPure.candidatePreviews,
          totalLayouts: rPure.totalLayouts,
          distinctFontMeasures: rPure.distinctFontMeasures,
          elapsedMs: rPure.elapsedMs,
          winningTag: rPure.winningTag,
          winningConfig: rPure.winningConfig,
        },
      };
    }

    // Record full step-by-step trace for every pagination_required_solvable deck at B=160
    const traced = runSplitMergeOperator(product, deck, heights, 160, {
      includeFontOnly: true,
      recordTrace: true,
    });
    traces[deck.id] = {
      suite: s.name,
      subCategory: v11.classification.subCategory,
      v11Witness: v11.classification.paginationWitness,
      fixed: traced.fixed,
      totalLayouts: traced.totalLayouts,
      winningTag: traced.winningTag,
      winningConfig: traced.winningConfig,
      trace: traced.trace,
    };

    paginationRequiredPerDeck.push({
      suite: s.name,
      id: deck.id,
      deckStratum: deck.stratum,
      hasImages: (deck.images?.length ?? 0) > 0,
      v11SubCategory: v11.classification.subCategory,
      v11Witness: v11.classification.paginationWitness,
      v11JointB20: {
        fixed: j20.fixed,
        totalLayouts: j20.totalLayouts,
        initialScore: j20.initialScore,
        finalScore: j20.finalScore,
      },
      splitMerge: resultsByBudget,
    });
  }

  summary.suites[s.name] = {
    suiteName: s.name,
    premeasureMs,
    domReadsShared: heights.domReads,
    byBudget: Object.values(byBudget),
  };
}

// Step 2 Helper: Detailed semantic-need audit of fresh-scifact unresolved_in_bounded_grid (34 decks)
const freshById = new Map(freshTasks.map((d) => [d.id, d]));
const defaults = shared.defaultDeckSettings();
const semanticAuditRows = [];

for (const run of freshUnresolvedBySplitMerge) {
  const deck = freshById.get(run.id);
  const source = sourceForDeck(deck);
  const pre = runAutoShotsPrepass(product, freshHeightsRef, deck.blocks, defaults, source);
  const startBlocks = pre.blocks;
  const initSnap = pre.snapshot;
  const initReport = initSnap.report;
  const imgGap = shared.imageGap(initReport);

  // Measure across all 9 fonts (no breaks) + all interior h2 join
  const allJoinBlocks = applyBreakHints(
    startBlocks,
    startBlocks.filter((b, i) => i > 0 && b.kind === 'h2').map((b) => [b.id, 'join']),
  );

  let bestScoreNoBreak = Infinity;
  let bestSnapNoBreak = null;
  let bestFontNoBreak = 36;
  let anyNoOverflowAt30 = false;
  let anyWithinTarget = false;
  let minCardsAchievable = Infinity;
  let maxCardsAchievable = 0;
  let hasContinuationThin = false;
  let hasChapterThin = false;
  let hasOverflowAt36 = initReport.overflowPages.length > 0;

  for (const blocksCandidate of [startBlocks, allJoinBlocks]) {
    for (const fontSize of fonts) {
      const snap = layoutWithSource(product, freshHeightsRef, blocksCandidate, { ...defaults, fontSize }, source);
      const sc = shared.layoutScore(snap.report);
      if (sc < bestScoreNoBreak) {
        bestScoreNoBreak = sc;
        bestSnapNoBreak = snap;
        bestFontNoBreak = fontSize;
      }
      if (fontSize === 30 && snap.report.overflowPages.length === 0) anyNoOverflowAt30 = true;
      if (snap.report.withinTarget) anyWithinTarget = true;
      if (snap.report.totalCards < minCardsAchievable) minCardsAchievable = snap.report.totalCards;
      if (snap.report.totalCards > maxCardsAchievable) maxCardsAchievable = snap.report.totalCards;
    }
  }

  const bestRep = bestSnapNoBreak.report;
  for (const p of bestSnapNoBreak.pages) {
    if (!bestRep.thinPages.includes(p.index)) continue;
    if (p.blocks[0]?.kind === 'h2') hasChapterThin = true;
    else hasContinuationThin = true;
  }

  // Check if force-inserting the unused source image (semantic action: insert image) helps imageGap decks
  let manualImageInsertResult = null;
  if (imgGap > 0 && initSnap.unusedImages.length > 0) {
    const shot = initSnap.unusedImages[0];
    // Find chapter whose sources includes shot.source and insert after its first paragraph
    const h2Idx = startBlocks.findIndex((b) => b.kind === 'h2' && (b.sources ?? []).includes(shot.source));
    const anchorIdx = h2Idx >= 0 ? Math.min(h2Idx + 1, startBlocks.length - 1) : 0;
    const anchorId = startBlocks[anchorIdx].id;
    const patched = shared.applyPatches(
      startBlocks,
      [{ op: 'insert', blockId: anchorId, block: { kind: 'image', imageId: shot.id, text: '' } }],
      source,
    );
    if (patched.applied) {
      const snapAfter = layoutWithSource(product, freshHeightsRef, patched.blocks, defaults, source);
      // Also check if SplitMerge-B80 solves it AFTER inserting the image!
      const deckWithImg = { ...deck, blocks: patched.blocks };
      const smAfterImg = runSplitMergeOperator(product, deckWithImg, freshHeightsRef, 80, { includeFontOnly: true });
      manualImageInsertResult = {
        anchorId,
        shotId: shot.id,
        scoreBefore: Number(shared.layoutScore(initReport).toFixed(2)),
        scoreAfter36: Number(shared.layoutScore(snapAfter.report).toFixed(2)),
        doneAt36: shared.isRevisionDone(snapAfter, patched.blocks),
        imageGapAfter: shared.imageGap(snapAfter.report),
        solvedAfterImgPlusSplitMergeB80: smAfterImg.fixed || smAfterImg.initialDone,
        smAfterImgWinningConfig: smAfterImg.winningConfig,
        smAfterImgLayouts: smAfterImg.totalLayouts,
      };
    }
  }

  // Classify primary semantic editing need
  let semanticNeed;
  const secondaryNeeds = [];
  if (run.fixed) {
    semanticNeed = 'newly_solved_by_split_merge_b160';
  } else if (imgGap > 0) {
    semanticNeed = 'image_gap_requires_insert_image';
    if (manualImageInsertResult && !manualImageInsertResult.solvedAfterImgPlusSplitMergeB80) {
      secondaryNeeds.push('also_needs_text_or_component_edit_after_image');
    }
  } else if (!anyNoOverflowAt30) {
    semanticNeed = 'overflow_even_at_30px_requires_text_condense';
  } else if (!anyWithinTarget) {
    semanticNeed = minCardsAchievable > 9 ? 'too_many_cards_requires_text_condense' : 'too_few_cards_requires_expand_or_component';
  } else if (hasContinuationThin && !hasChapterThin) {
    semanticNeed = 'continuation_spill_requires_condense_or_component';
  } else if (hasChapterThin && !hasContinuationThin) {
    semanticNeed = 'chapter_too_thin_requires_expand_or_component';
  } else {
    semanticNeed = 'mixed_chapter_and_continuation_imbalance_requires_text_or_component';
  }

  semanticAuditRows.push({
    id: run.id,
    deckStratum: deck.stratum,
    v11SubCategory: run.v11SubCategory,
    solvedBySplitMergeB160: run.fixed,
    splitMergeB160Config: run.winningConfig,
    splitMergeB160Layouts: run.totalLayouts,
    initialReport: {
      totalCards: initReport.totalCards,
      fills: initReport.fills,
      thinPages: initReport.thinPages,
      overflowPages: initReport.overflowPages,
      avgFill: initReport.avgFill,
      imageGap: imgGap,
      shotsInsertedPrepass: pre.shotsInserted,
    },
    bestNoBreakOrAllJoin: {
      fontSize: bestFontNoBreak,
      score: Number(bestScoreNoBreak.toFixed(2)),
      totalCards: bestRep.totalCards,
      thinPages: bestRep.thinPages,
      overflowPages: bestRep.overflowPages,
      fills: bestRep.fills,
      hasChapterThin,
      hasContinuationThin,
    },
    hasOverflowAt36,
    anyNoOverflowAt30,
    minCardsAchievable,
    maxCardsAchievable,
    manualImageInsertResult,
    semanticNeed,
    secondaryNeeds,
  });
}

const semanticNeedCounts = {};
for (const row of semanticAuditRows) {
  semanticNeedCounts[row.semanticNeed] = (semanticNeedCounts[row.semanticNeed] ?? 0) + 1;
}

const semanticAuditSummary = {
  generatedAt: new Date().toISOString(),
  totalV11UnresolvedInFreshScifact: semanticAuditRows.length,
  newlySolvedBySplitMergeB160: semanticAuditRows.filter((r) => r.solvedBySplitMergeB160).length,
  remainingTrulyUnresolvedByLayoutParams: semanticAuditRows.filter((r) => !r.solvedBySplitMergeB160).length,
  semanticNeedCounts,
  rows: semanticAuditRows,
};

writeFileSync(outDir + 'split-merge-summary.json', JSON.stringify(summary, null, 2) + '\n');
writeFileSync(outDir + 'pagination-required-per-deck.json', JSON.stringify(paginationRequiredPerDeck, null, 2) + '\n');
writeFileSync(outDir + 'fresh-unresolved-semantic-audit.json', JSON.stringify(semanticAuditSummary, null, 2) + '\n');
writeFileSync(outDir + 'traces.json', JSON.stringify(traces, null, 2) + '\n');

console.log('\n=== SUMMARY BY SUITE & BUDGET ===');
for (const [name, data] of Object.entries(summary.suites)) {
  console.log(`\n[${name}]`);
  console.table(
    data.byBudget.map((b) => ({
      strategy: b.strategy,
      fixed: `${b.fixed}/${b.initiallyFailed}`,
      fontOnly: b.fixedFontOnly,
      pagReq: b.fixedPaginationReq,
      bonusUnres: b.bonusFromV11Unresolved,
      totalLayouts: b.totalLayouts,
      avgPerFailed: b.avgLayoutsPerFailed,
      elapsedMs: b.elapsedMs,
    })),
  );
}

console.log('\n=== ALL 14 pagination_required_solvable PER-DECK RESULTS ===');
console.table(
  paginationRequiredPerDeck.map((d) => ({
    suite: d.suite,
    id: d.id,
    sub: d.v11SubCategory === 'break_only_at_36' ? 'break@36' : 'joint',
    j20: d.v11JointB20.fixed ? `OK(${d.v11JointB20.totalLayouts})` : `FAIL(${d.v11JointB20.totalLayouts})`,
    SM_B20: d.splitMerge.B20.general.fixed ? `OK(${d.splitMerge.B20.general.totalLayouts})` : `FAIL(${d.splitMerge.B20.general.totalLayouts})`,
    SM_B40: d.splitMerge.B40.general.fixed ? `OK(${d.splitMerge.B40.general.totalLayouts})` : `FAIL(${d.splitMerge.B40.general.totalLayouts})`,
    SM_B60: d.splitMerge.B60.general.fixed ? `OK(${d.splitMerge.B60.general.totalLayouts})` : `FAIL(${d.splitMerge.B60.general.totalLayouts})`,
    SM_B80: d.splitMerge.B80.general.fixed ? `OK(${d.splitMerge.B80.general.totalLayouts})` : `FAIL(${d.splitMerge.B80.general.totalLayouts})`,
    pureB60: d.splitMerge.B60.compoundOnly.fixed ? `OK(${d.splitMerge.B60.compoundOnly.totalLayouts})` : `FAIL(${d.splitMerge.B60.compoundOnly.totalLayouts})`,
    tag: d.splitMerge.B160.general.winningTag ?? '-',
  })),
);

console.log('\n=== FRESH-SCIFACT UNRESOLVED SEMANTIC AUDIT (34 decks) ===');
console.log(JSON.stringify(semanticNeedCounts, null, 2));
console.log('Image-gap manual insert check:');
for (const r of semanticAuditRows.filter((x) => x.manualImageInsertResult)) {
  console.log(' ', r.id, JSON.stringify(r.manualImageInsertResult));
}
