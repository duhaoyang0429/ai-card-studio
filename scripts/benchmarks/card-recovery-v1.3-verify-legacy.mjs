// Phase 1.3 Legacy SplitMerge Zero-Regression Verifier.
// Runs the exact same SplitMerge deterministic evaluation as card-recovery-v1.2.mjs
// on the modified v1.3 workspace product code (loadProduct('B')), and asserts exact
// equivalence with frozen evals/benchmarks/card-recovery-v1.2/{split-merge-summary,pagination-required-per-deck}.json
// (ignoring only non-deterministic timestamps & wall-clock timing).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { decks as shpDecks, measureBlocks as measureShpBlocks } from './card-repair-fixtures.mjs';
import { buildFreshScifactDecks, measureBlocksWithImages } from './card-recovery-v1.1-fixtures.mjs';
import { loadProduct } from './card-recovery-source.mjs';
import { runSplitMergeOperator } from './card-recovery-split-merge.mjs';
import { out, sum } from './common.mjs';

const v11Dir = out + 'card-recovery-v1.1/';
const v12Dir = out + 'card-recovery-v1.2/';
const v13Dir = out + 'card-recovery-v1.3/';
mkdirSync(v13Dir, { recursive: true });

const sha = (s) => createHash('sha256').update(s).digest('hex');

const product = await loadProduct('B');
const { shared } = product;

const oldSummary = JSON.parse(readFileSync(v12Dir + 'split-merge-summary.json', 'utf8'));
const oldPagReq = JSON.parse(readFileSync(v12Dir + 'pagination-required-per-deck.json', 'utf8'));

const diagDev = shpDecks(60).map((d) => ({ ...d, stratum: 'shp-dev', images: [] }));
const diagHoldout = shpDecks(33, 60).map((d) => ({ ...d, stratum: 'shp-holdout', images: [] }));
const { tasks: freshTasks } = buildFreshScifactDecks();

const loadV11Jsonl = (name) =>
  readFileSync(v11Dir + name + '.jsonl', 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

const suites = [
  { name: 'diag-dev', tasks: diagDev, v11Rows: loadV11Jsonl('diag-dev'), measure: () => measureShpBlocks(diagDev, shared.CONTENT_W) },
  { name: 'diag-holdout', tasks: diagHoldout, v11Rows: loadV11Jsonl('diag-holdout'), measure: () => measureShpBlocks(diagHoldout, shared.CONTENT_W) },
  { name: 'fresh-scifact', tasks: freshTasks, v11Rows: loadV11Jsonl('fresh-scifact'), measure: () => measureBlocksWithImages(freshTasks, shared.CONTENT_W) },
];

const BUDGETS = [20, 40, 60, 80, 160];
const stripTimingBudget = ({ elapsedMs: _e, ...rest }) => rest;
const stripTimingPerDeck = (row) => {
  const next = structuredClone(row);
  for (const b of Object.keys(next.splitMerge)) {
    delete next.splitMerge[b].general.elapsedMs;
    delete next.splitMerge[b].compoundOnly.elapsedMs;
  }
  return next;
};

const newSuites = {};
const newPagReq = [];

for (const s of suites) {
  const heights = s.measure();
  const v11ById = new Map(s.v11Rows.map((r) => [r.id, r]));
  const byBudget = [];

  for (const budget of BUDGETS) {
    const runs = [];
    for (const deck of s.tasks) {
      const v11 = v11ById.get(deck.id);
      const r = runSplitMergeOperator(product, deck, heights, budget, { includeFontOnly: true });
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

    byBudget.push({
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
    });
  }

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
          winningTag: rPure.winningTag,
          winningConfig: rPure.winningConfig,
        },
      };
    }
    newPagReq.push({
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

  newSuites[s.name] = {
    suiteName: s.name,
    domReadsShared: heights.domReads,
    byBudget,
  };
}

const oldCanonicalSuites = Object.fromEntries(
  Object.entries(oldSummary.suites).map(([k, v]) => [
    k,
    { suiteName: v.suiteName, domReadsShared: v.domReadsShared, byBudget: v.byBudget.map(stripTimingBudget) },
  ]),
);
const oldCanonicalPagReq = oldPagReq.map(stripTimingPerDeck);

const oldSuitesJson = JSON.stringify(oldCanonicalSuites);
const newSuitesJson = JSON.stringify(newSuites);
const oldPagReqJson = JSON.stringify(oldCanonicalPagReq);
const newPagReqJson = JSON.stringify(newPagReq);

assert.equal(newSuitesJson, oldSuitesJson, 'SplitMerge summary drifted from v1.2!');
assert.equal(newPagReqJson, oldPagReqJson, 'SplitMerge per-deck pagination-required results drifted from v1.2!');

const report = {
  verifiedAt: new Date().toISOString(),
  zeroRegressionVerified: true,
  suitesEvaluated: Object.keys(newSuites),
  totalDecks: 60 + 33 + 60,
  budgetsEvaluated: BUDGETS,
  v12SuitesCanonicalSha256: sha(oldSuitesJson),
  v13SuitesCanonicalSha256: sha(newSuitesJson),
  v12PagReqCanonicalSha256: sha(oldPagReqJson),
  v13PagReqCanonicalSha256: sha(newPagReqJson),
  byteIdenticalExcludingTimestamps: true,
};
writeFileSync(v13Dir + 'legacy-split-merge-zero-regression.json', JSON.stringify(report, null, 2) + '\n');
console.log('Legacy SplitMerge zero-regression verified 100% byte-identical!', {
  suitesSha: report.v13SuitesCanonicalSha256,
  pagReqSha: report.v13PagReqCanonicalSha256,
});
